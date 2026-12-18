using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Inventory;

internal sealed record InventoryIdentity(string Id, string AnchorMac)
{
    private static string? _hardware;

    internal static string? CurrentHardwareHash(bool fullSnapshot) => ResolveHardwareHash(ref _hardware, fullSnapshot, ReadHardware);

    private static string? ReadHardware()
    {
        var rows = Wmi.Query(Wmi.CimV2, "SELECT UUID FROM Win32_ComputerSystemProduct");
        return rows.Count == 0 ? null : HardwareHash(Wmi.Str(rows[0], "UUID"));
    }

    internal static string? ResolveHardwareHash(ref string? cached, bool fullSnapshot, Func<string?> read)
    {
        var value = Volatile.Read(ref cached);
        if (value is not null || !fullSnapshot) return value;
        value = read();
        if (value is not null) return Interlocked.CompareExchange(ref cached, value, null) ?? value;
        return Volatile.Read(ref cached);
    }

    internal static InventoryIdentity? Resolve(AgentPaths paths, string initialMac, bool persist)
    {
        if (persist && paths.UsedTempFallback)
        {
            throw new InvalidDataException("Inventory identity requires persistent storage.");
        }
        var directory = Path.GetFullPath(paths.AgentRoot);
        var path = Path.Combine(directory, "inventory_identity.json");
        CheckAncestors(directory);
        var existing = Read(path);
        if (existing is not null || !persist)
        {
            return existing;
        }
        if (!IsValidMac(initialMac))
        {
            throw new InvalidDataException("Inventory identity requires a valid MAC address.");
        }
        Directory.CreateDirectory(directory);
        CheckAncestors(directory);
        var identity = new InventoryIdentity(Guid.NewGuid().ToString("N"), initialMac.ToUpperInvariant());
        var temporary = Path.Combine(directory, "inventory_identity." + Guid.NewGuid().ToString("N") + ".tmp");
        var created = false;
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                created = true;
                var bytes = JsonSerializer.SerializeToUtf8Bytes(identity);
                stream.Write(bytes);
                stream.Flush(true);
            }
            try
            {
                File.Move(temporary, path, overwrite: false);
                created = false;
                return identity;
            }
            catch (IOException)
            {
                var winner = Read(path);
                if (winner is null) throw;
                return winner;
            }
        }
        finally
        {
            if (created) File.Delete(temporary);
        }
    }

    private static InventoryIdentity? Read(string path)
    {
        // A concurrent first enrollment may still hold the just-renamed file.
        const int sharingViolation = unchecked((int)0x80070020);
        for (var attempt = 0; ; attempt++)
        {
            try { return ReadOnce(path); }
            catch (IOException ex) when (ex.HResult == sharingViolation && attempt < 20)
            {
                Thread.Sleep(5);
            }
        }
    }

    private static InventoryIdentity? ReadOnce(string path)
    {
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(path);
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
        {
            throw new InvalidDataException("Invalid inventory identity file.");
        }
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (stream.Length > 1024)
        {
            throw new InvalidDataException("Invalid inventory identity file.");
        }
        try
        {
            var identity = JsonSerializer.Deserialize<InventoryIdentity>(stream);
            if (identity is null || !Guid.TryParseExact(identity.Id, "N", out var id)
                || identity.Id != id.ToString("N") || identity.Id[12] != '4'
                || "89ab".IndexOf(identity.Id[16]) < 0 || !IsValidMac(identity.AnchorMac))
            {
                throw new InvalidDataException("Invalid inventory identity file.");
            }
            return identity;
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException("Invalid inventory identity file.", ex);
        }
    }

    private static void CheckAncestors(string path)
    {
        for (var current = new DirectoryInfo(path); current is not null; current = current.Parent)
        {
            try
            {
                var attributes = File.GetAttributes(current.FullName);
                if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) == 0)
                {
                    throw new InvalidDataException("Invalid inventory identity directory.");
                }
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }

    internal static bool IsValidMac(string? value)
    {
        if (value is null || value.Length != 17 || value[2] != '-' || value[5] != '-'
            || value[8] != '-' || value[11] != '-' || value[14] != '-') return false;
        try
        {
            var bytes = Convert.FromHexString(value.Replace("-", ""));
            return bytes.Length == 6 && (bytes[0] & 1) == 0 && bytes.Any(b => b != 0);
        }
        catch (FormatException) { return false; }
    }

    internal static string? HardwareHash(string? raw)
        => Guid.TryParse(raw, out var id) && id != Guid.Empty && id != Guid.Parse("ffffffff-ffff-ffff-ffff-ffffffffffff")
            ? Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes("hub-it/inventory/v1:" + id.ToString("N")))).ToLowerInvariant()
            : null;

    internal static void Apply(Dictionary<string, object?> runtime, InventoryIdentity identity, string observedMac, string? hardwareHash)
    {
        runtime["inventory_agent_id"] = identity.Id;
        runtime["observed_mac_address"] = observedMac;
        if (hardwareHash is not null) runtime["inventory_hardware_hash"] = hardwareHash;
    }
}
