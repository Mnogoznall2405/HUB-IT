// Inventory websocket gateway: production-oriented, loopback-only, no synthetic
// endpoints. Durable state and HTTP remain authoritative; this process only
// checks identity against PostgreSQL and forwards durable refresh hints.
// No raw keys, headers, claims, SQL or error contents are ever logged.
using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Npgsql;
using NpgsqlTypes;

static int Fail(string message)
{
    Console.Error.WriteLine(message);
    return 1;
}

var database = Environment.GetEnvironmentVariable("HUB_WS_DATABASE") ?? "";
if (string.IsNullOrWhiteSpace(database)) return Fail("HUB_WS_DATABASE connection string is required");

var port = 48354;
var portVariable = Environment.GetEnvironmentVariable("HUB_WS_PORT");
if (portVariable is not null
    && (!int.TryParse(portVariable, out port) || port < 1 || port > 65535))
    return Fail("HUB_WS_PORT must be a valid TCP port");

var capacity = 5000;
var capacityVariable = Environment.GetEnvironmentVariable("HUB_WS_CAPACITY");
if (capacityVariable is not null
    && (!int.TryParse(capacityVariable, out capacity) || capacity < 1 || capacity > 5000))
    return Fail("HUB_WS_CAPACITY must be within 1..5000");

X509Certificate2? certificate = null;
var pfx = Environment.GetEnvironmentVariable("HUB_WS_PFX");
if (!string.IsNullOrEmpty(pfx))
{
    try
    {
        // Schannel TLS handshakes on Windows Server never complete for ephemeral
        // key storage; the user key set without persistence is the working shape
        // there, ephemeral remains correct everywhere else
        var storage = OperatingSystem.IsWindows()
            ? X509KeyStorageFlags.UserKeySet
            : X509KeyStorageFlags.EphemeralKeySet;
        certificate = new X509Certificate2(pfx, Environment.GetEnvironmentVariable("HUB_WS_PFX_PASSWORD"), storage);
        if (!certificate.HasPrivateKey) throw new InvalidOperationException("certificate has no private key");
    }
    catch (Exception)
    {
        return Fail("HUB_WS_PFX certificate could not be loaded");
    }
}
else if (Environment.GetEnvironmentVariable("HUB_WS_BEHIND_PROXY") != "1")
{
    return Fail("plaintext loopback requires explicit HUB_WS_BEHIND_PROXY=1");
}

string checkSql;
try
{
    using var resource = typeof(Program).Assembly.GetManifestResourceStream("check.sql")
        ?? throw new InvalidOperationException("missing embedded check.sql");
    using var streamReader = new StreamReader(resource, Encoding.UTF8);
    checkSql = streamReader.ReadToEnd();
    if (string.IsNullOrWhiteSpace(checkSql)) throw new InvalidOperationException("empty embedded check.sql");
}
catch (Exception)
{
    return Fail("embedded check.sql resource unavailable");
}

// Server-side ring keys must never be accepted as agent credentials; only their
// digests are retained, never the raw values.
static string DigestOf(string key) =>
    Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();

var ringDigests = new HashSet<string>(StringComparer.Ordinal);
foreach (var variable in new[] { "INVENTORY_SERVER_API_KEYS", "ITINV_AGENT_API_KEYS" })
    foreach (var entry in (Environment.GetEnvironmentVariable(variable) ?? "").Split(','))
    {
        var trimmed = entry.Trim();
        if (trimmed.Length > 0) ringDigests.Add(DigestOf(trimmed));
    }
foreach (var variable in new[] { "INVENTORY_SERVER_API_KEY", "ITINV_AGENT_API_KEY" })
{
    var single = (Environment.GetEnvironmentVariable(variable) ?? "").Trim();
    if (single.Length > 0) ringDigests.Add(DigestOf(single));
}

// Optional static host=key bindings, split on the first '='; hosts compare
// lowercase-invariant. Any digest configured more than once is poisoned and every
// handshake presenting it is rejected as ambiguous; the same normalized host
// configured twice is a startup error because it would silently reauthorize a
// stale key.
var configured = new Dictionary<string, string>(StringComparer.Ordinal);
var configuredHosts = new HashSet<string>(StringComparer.Ordinal);
var ambiguous = new HashSet<string>(StringComparer.Ordinal);
foreach (var entry in (Environment.GetEnvironmentVariable("INVENTORY_AGENT_API_KEYS") ?? "").Split(','))
{
    var trimmed = entry.Trim();
    var separator = trimmed.IndexOf('=');
    if (separator <= 0 || separator == trimmed.Length - 1) continue;
    var configuredHost = trimmed[..separator].Trim().ToLowerInvariant();
    var configuredKey = trimmed[(separator + 1)..].Trim();
    if (configuredHost.Length == 0 || configuredKey.Length == 0) continue;
    if (!configuredHosts.Add(configuredHost))
        return Fail("INVENTORY_AGENT_API_KEYS assigns the same host more than once");
    var digest = DigestOf(configuredKey);
    if (!configured.TryAdd(digest, configuredHost)) ambiguous.Add(digest);
}

var poolBuilder = new NpgsqlConnectionStringBuilder(database)
{
    MaxPoolSize = 24,
    Timeout = 4,
    IncludeErrorDetail = false,
};
var listenerBuilder = new NpgsqlConnectionStringBuilder(database)
{
    Pooling = false,
    Timeout = 4,
    KeepAlive = 10,
    ApplicationName = "hubit-ws-listener",
    IncludeErrorDetail = false,
};

var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
builder.Services.AddRouting();
builder.WebHost.UseKestrelCore().UseSockets().UseKestrelHttpsConfiguration();
builder.Logging.ClearProviders();
builder.Services.Configure<KestrelServerOptions>(options =>
{
    options.Listen(IPAddress.Loopback, port, listen =>
    {
        if (certificate is not null) listen.UseHttps(certificate);
    });
});
var app = builder.Build();
app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = Timeout.InfiniteTimeSpan });

var gate = new object();
var clients = new Dictionary<string, Conn>(StringComparer.Ordinal);
var handshakes = new SemaphoreSlim(64, 64);
long checks = 0, denied = 0, dbErrors = 0, notifications = 0, listenerEpoch = 0;
var listenerConnected = false;
var probeOk = false;
var stopping = app.Lifetime.ApplicationStopping;

static bool IdentityHeaders(HttpContext context, out string uid, out string host, out string mac,
    out string hardware, out string key)
{
    uid = host = mac = hardware = key = "";
    var headers = context.Request.Headers;
    if (headers["X-Inventory-Id"].Count != 1 || headers["X-Inventory-Host"].Count != 1
        || headers["X-Inventory-Mac"].Count != 1 || headers["X-Inventory-Hardware"].Count != 1
        || headers["X-API-Key"].Count != 1) return false;
    uid = headers["X-Inventory-Id"].ToString();
    host = headers["X-Inventory-Host"].ToString();
    mac = headers["X-Inventory-Mac"].ToString();
    hardware = headers["X-Inventory-Hardware"].ToString();
    key = headers["X-API-Key"].ToString().Trim();
    if (!Regex.IsMatch(uid, @"\A[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}\z")) return false;
    if (!Regex.IsMatch(host, @"\A[A-Za-z0-9_.\-]{1,255}\z")) return false;
    if (!Regex.IsMatch(mac, @"\A(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}\z")) return false;
    if (!Regex.IsMatch(hardware, @"\A[0-9a-f]{64}\z")) return false;
    if (key.Length == 0 || key.Length > 1024) return false;
    host = host.ToLowerInvariant();
    mac = mac.Replace("-", "").ToUpperInvariant();
    if (mac == "000000000000") return false;
    if ((Convert.ToByte(mac[..2], 16) & 1) != 0) return false;  // multicast bit set
    return true;
}

// One bounded identity check against durable state. Throws on any store failure;
// a false HasRow means the SQL contract denied the identity (zero rows).
static async Task<(bool HasRow, string? Pending)> Check(string checkSql, string digest, string host,
    string uid, string mac, string hardware, bool bound, NpgsqlConnection connection, CancellationToken ct)
{
    using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
    linked.CancelAfter(TimeSpan.FromSeconds(5));
    await using var command = new NpgsqlCommand(checkSql, connection);
    command.Parameters.Add(new NpgsqlParameter("digest", NpgsqlDbType.Text) { Value = digest });
    command.Parameters.Add(new NpgsqlParameter("host", NpgsqlDbType.Text) { Value = host });
    command.Parameters.Add(new NpgsqlParameter("uid", NpgsqlDbType.Text) { Value = uid });
    command.Parameters.Add(new NpgsqlParameter("mac", NpgsqlDbType.Text) { Value = mac });
    command.Parameters.Add(new NpgsqlParameter("hardware", NpgsqlDbType.Text) { Value = hardware });
    command.Parameters.Add(new NpgsqlParameter("configured", NpgsqlDbType.Boolean) { Value = bound });
    await using var rows = await command.ExecuteReaderAsync(linked.Token);
    if (!await rows.ReadAsync(linked.Token)) return (false, null);
    return (true, rows.IsDBNull(0) ? null : rows.GetString(0));
}

// Pooled check with uniform failure accounting: Ok=false means the store itself
// failed and every caller must close rather than guess. Probes pass countDenial
// false because an impossible identity always yields zero rows by design.
async Task<(bool Ok, bool HasRow, string? Pending)> TryCheck(string digest, string host, string uid,
    string mac, string hardware, bool bound, CancellationToken ct, bool countDenial = true)
{
    try
    {
        await using var connection = new NpgsqlConnection(poolBuilder.ConnectionString);
        await connection.OpenAsync(ct);
        Interlocked.Increment(ref checks);
        var (hasRow, pending) = await Check(checkSql, digest, host, uid, mac, hardware, bound, connection, ct);
        if (!hasRow && countDenial) Interlocked.Increment(ref denied);
        return (true, hasRow, pending);
    }
    catch (Exception)
    {
        Interlocked.Increment(ref dbErrors);
        return (false, false, null);
    }
}

// Schema probe with an impossible identity, continuously repeated every 10s after
// the first success: readiness reflects a store that stopped answering instead of
// freezing at the startup result.
_ = Task.Run(async () =>
{
    var delay = 0.5;
    while (!stopping.IsCancellationRequested)
    {
        var result = await TryCheck(new string('0', 64), "__probe__", new string('0', 32),
            "000000000001", new string('0', 64), false, stopping, countDenial: false);
        if (result.Ok)
        {
            Volatile.Write(ref probeOk, true);
            delay = 0.5;
            try { await Task.Delay(TimeSpan.FromSeconds(10), stopping); }
            catch (OperationCanceledException) { return; }
            continue;
        }
        Volatile.Write(ref probeOk, false);
        try { await Task.Delay(TimeSpan.FromSeconds(delay), stopping); }
        catch (OperationCanceledException) { return; }
        delay = Math.Min(30, delay * 2);
    }
}, stopping);

// Dedicated nonpooled LISTEN connection. Every (re)connect bumps the epoch and
// resignals every connected uid, because notifications committed during a reconnect
// window are invisible to LISTEN and must be re-read from durable state.
_ = Task.Run(async () =>
{
    var delay = 0.5;
    while (!stopping.IsCancellationRequested)
    {
        try
        {
            await using var connection = new NpgsqlConnection(listenerBuilder.ConnectionString);
            connection.Notification += (_, notice) =>
            {
                Interlocked.Increment(ref notifications);
                Conn? target;
                lock (gate) clients.TryGetValue(notice.Payload, out target);
                target?.Wake.Writer.TryWrite(1);
            };
            await connection.OpenAsync(stopping);
            await using (var listen = new NpgsqlCommand("LISTEN hubit_inventory_refresh_v1", connection))
                await listen.ExecuteNonQueryAsync(stopping);
            Volatile.Write(ref listenerConnected, true);
            Interlocked.Increment(ref listenerEpoch);
            Conn[] snapshot;
            lock (gate) snapshot = clients.Values.ToArray();
            foreach (var conn in snapshot) conn.Wake.Writer.TryWrite(1);
            delay = 0.5;
            while (!stopping.IsCancellationRequested) await connection.WaitAsync(stopping);
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested) { return; }
        catch (Exception)
        {
            Interlocked.Increment(ref dbErrors);
        }
        finally
        {
            Volatile.Write(ref listenerConnected, false);
        }
        try { await Task.Delay(TimeSpan.FromSeconds(delay), stopping); }
        catch (OperationCanceledException) { return; }
        delay = Math.Min(30, delay * 2);
    }
}, stopping);

app.Lifetime.ApplicationStopping.Register(() =>
{
    Conn[] snapshot;
    lock (gate) snapshot = clients.Values.ToArray();
    foreach (var conn in snapshot)
    {
        try { conn.Cts.Cancel(); }
        catch (ObjectDisposedException) { }  // teardown may already have disposed it
    }
});

var healthJson = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
app.MapGet("/health/ready", context =>
{
    int active;
    lock (gate) active = clients.Count;
    var ready = Volatile.Read(ref probeOk) && Volatile.Read(ref listenerConnected);
    context.Response.StatusCode = ready ? 200 : 503;
    context.Response.ContentType = "application/json";
    var payload = new
    {
        ready,
        active,
        capacity,
        checks = Interlocked.Read(ref checks),
        denied = Interlocked.Read(ref denied),
        db_errors = Interlocked.Read(ref dbErrors),
        notifications = Interlocked.Read(ref notifications),
        listener_epoch = Interlocked.Read(ref listenerEpoch),
    };
    return context.Response.WriteAsync(JsonSerializer.Serialize(payload, healthJson));
});

static async Task<bool> SendText(Conn conn, string text, CancellationToken ct)
{
    try
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        await conn.Socket!.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, timeout.Token);
        return true;
    }
    catch (Exception)
    {
        return false;  // the peer is dead either way; the connection teardown unregisters it
    }
}

async Task WriterLoop(Conn conn, string digest, string host, string uid, string mac, string hardware, bool bound)
{
    var ct = conn.Cts.Token;
    try
    {
        string? lastToken = null;
        var first = true;
        var periodic = true;
        var nextPeriodicMs = Environment.TickCount64 + 30_000;
        while (!ct.IsCancellationRequested)
        {
            var initialIteration = first;
            if (!first)
            {
                // The periodic deadline is a fixed wall-clock point that hint traffic
                // can never postpone; the wait itself uses one fully disposed linked
                // timer, so no read is ever stranded pending on the channel.
                var waitMs = Math.Max(1, nextPeriodicMs - Environment.TickCount64);
                using var idle = CancellationTokenSource.CreateLinkedTokenSource(ct);
                idle.CancelAfter(TimeSpan.FromMilliseconds(waitMs));
                try
                {
                    await conn.Wake.Reader.ReadAsync(idle.Token);
                    periodic = false;
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    periodic = true;
                    nextPeriodicMs = Environment.TickCount64 + 30_000;
                }
                // a wake at or past the deadline is still a periodic iteration: the
                // keepalive must never be starved by hint traffic arriving on time
                if (Environment.TickCount64 >= nextPeriodicMs)
                {
                    periodic = true;
                    nextPeriodicMs = Environment.TickCount64 + 30_000;
                }
            }
            first = false;

            var outcome = await TryCheck(digest, host, uid, mac, hardware, bound, ct);
            if (ct.IsCancellationRequested) break;
            if (!outcome.Ok)
            {
                conn.CloseStatus = WebSocketCloseStatus.InternalServerError;  // fail closed on store failure
                break;
            }
            if (!outcome.HasRow)
            {
                conn.CloseStatus = WebSocketCloseStatus.PolicyViolation;  // revoked, hidden or mismatched
                break;
            }
            var sent = false;
            if (outcome.Pending is not null && outcome.Pending != lastToken)
            {
                if (!await SendText(conn, "inventory.refresh", ct)) break;
                lastToken = outcome.Pending;  // only the fixed verb ever crosses the socket
                sent = true;
            }
            if (!sent && periodic && !initialIteration)
            {
                if (!await SendText(conn, "inventory.keepalive", ct)) break;
            }
        }
    }
    catch (OperationCanceledException) { }
    catch (WebSocketException) { }
    catch (ChannelClosedException) { }
    finally
    {
        conn.Cts.Cancel();  // a dead writer must always wake the receive loop
    }
}

app.MapGet("/api/v1/inventory", async context =>
{
    // every rejection happens before the upgrade: no 101 is ever committed for a
    // bad handshake and nothing ever redirects
    if (!context.WebSockets.IsWebSocketRequest
        || context.Request.Headers.ContainsKey("Origin")
        || context.Request.QueryString.HasValue)
    {
        context.Response.StatusCode = 403;
        return;
    }
    if (!IdentityHeaders(context, out var uid, out var host, out var mac, out var hardware, out var key))
    {
        context.Response.StatusCode = 403;
        return;
    }
    var digest = DigestOf(key);
    context.Request.Headers.Remove("X-API-Key");
    key = "";  // the raw key never outlives its validation frame
    if (ringDigests.Contains(digest) || ambiguous.Contains(digest))
    {
        context.Response.StatusCode = 403;
        return;
    }
    var bound = configured.TryGetValue(digest, out var configuredHost);
    if (bound && configuredHost != host)
    {
        context.Response.StatusCode = 403;
        return;
    }

    // the semaphore bounds only concurrent handshakes: it is released as soon as
    // the upgrade completes (or fails), never held for the session lifetime
    if (!await handshakes.WaitAsync(TimeSpan.FromSeconds(2), context.RequestAborted))
    {
        context.Response.StatusCode = 503;
        return;
    }
    Conn? conn = null;
    WebSocket? socket = null;
    try
    {
        var initial = await TryCheck(digest, host, uid, mac, hardware, bound, context.RequestAborted);
        if (!initial.Ok || !initial.HasRow)
        {
            context.Response.StatusCode = 403;
            return;
        }
        lock (gate)
        {
            // atomic single-slot reservation per uid: capacity and duplicates are
            // decided in this lock, so two concurrent handshakes can never both win
            if (clients.Count >= capacity || clients.ContainsKey(uid))
            {
                context.Response.StatusCode = 403;
                return;
            }
            conn = new Conn();
            clients.Add(uid, conn);
        }
        try
        {
            socket = await context.WebSockets.AcceptWebSocketAsync();
        }
        catch
        {
            lock (gate) clients.Remove(uid);
            conn.Cts.Dispose();
            conn = null;
            throw;
        }
    }
    finally
    {
        handshakes.Release();
    }
    if (conn is null || socket is null) return;
    {
        conn.Socket = socket;
        var writer = WriterLoop(conn, digest, host, uid, mac, hardware, bound);
        var buffer = new byte[64];
        try
        {
            while (!conn.Cts.IsCancellationRequested && socket.State == WebSocketState.Open)
            {
                WebSocketReceiveResult result;
                try
                {
                    result = await socket.ReceiveAsync(buffer, conn.Cts.Token);
                }
                catch (OperationCanceledException) { break; }
                catch (WebSocketException) { break; }
                if (result.MessageType == WebSocketMessageType.Close) break;
                conn.CloseStatus = WebSocketCloseStatus.PolicyViolation;  // inbound data rejects the peer
                break;
            }
        }
        finally
        {
            lock (gate)
            {
                if (clients.TryGetValue(uid, out var current) && ReferenceEquals(current, conn)) clients.Remove(uid);
            }
            conn.Cts.Cancel();
            try { await writer; }
            catch (Exception) { }
            // exactly one bounded close, only after the writer has exited
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                using var closeTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                try { await socket.CloseOutputAsync(conn.CloseStatus, "bye", closeTimeout.Token); }
                catch (Exception) { }
            }
            socket.Dispose();
            conn.Cts.Dispose();
        }
    }
});

app.Run();
certificate?.Dispose();
return 0;

sealed class Conn
{
    public Conn()
    {
        Cts = new CancellationTokenSource();
        Wake = Channel.CreateBounded<int>(new BoundedChannelOptions(1) { SingleReader = true });
    }

    public WebSocket? Socket;
    public CancellationTokenSource Cts { get; }
    public Channel<int> Wake { get; }
    public WebSocketCloseStatus CloseStatus = WebSocketCloseStatus.NormalClosure;
}
