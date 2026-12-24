using System.Text.Json;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Inventory.Collectors;

internal static class AccountPolicyCollector
{
    // Only local accounts and existing profiles; never infer a password from a missing date.
    private const string Command = """
        [Console]::OutputEncoding=[System.Text.Encoding]::UTF8
        $ErrorActionPreference='Stop'
        $role=(Get-CimInstance Win32_ComputerSystem -Property DomainRole).DomainRole
        if ($role -notin 0,1,2,3 -or $null -eq $role) { exit 2 }
        $partial=$false
        $state=@{}
        try {
            Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' -Property SID,PasswordExpires,Lockout |
                ForEach-Object { $state[$_.SID]=$_ }
        } catch { $partial=$true }
        function Stamp($date) {
            if ($date -and $date.Year -gt 1970 -and $date.Year -lt 9999) {
                return ([DateTimeOffset]$date).ToUnixTimeSeconds()
            }
            # Windows PowerShell 5.1 serializes a function with no output as {} in a hashtable.
            return $null
        }
        $profiles=@{}
        try {
            Get-CimInstance Win32_UserProfile -Filter 'Special=False' -Property SID,LastUseTime |
                ForEach-Object { $profiles[$_.SID]=(Stamp $_.LastUseTime) }
        } catch { $partial=$true }
        $users=@(Microsoft.PowerShell.LocalAccounts\Get-LocalUser)
        if ($users.Count -eq 0) { exit 2 }
        $items=@(foreach ($u in $users) {
            @{
                Name=$u.Name; Kind='local'; Enabled=$u.Enabled
                Sid=$u.SID.Value; LastLogon=(Stamp $u.LastLogon)
                PasswordRequired=$u.PasswordRequired
                LastSet=(Stamp $u.PasswordLastSet); ExpiresAt=(Stamp $u.PasswordExpires)
                Expires=$state[$u.SID.Value].PasswordExpires
                Locked=$state[$u.SID.Value].Lockout
                MayChange=$u.UserMayChangePassword
                ChangeableAt=(Stamp $u.PasswordChangeableDate)
                AccountExpiresAt=(Stamp $u.AccountExpires)
                ProfileUsedAt=$profiles[$u.SID.Value]
            }
        })
        # Only profiles already on this PC. An unresolved profile is not evidence of a domain account.
        if ($role -in 1,3) {
            try {
                $localSids=@($users | ForEach-Object { $_.SID.Value })
                foreach ($profile in $profiles.Keys) {
                    if ($profile -notlike 'S-1-5-21-*' -or $profile -in $localSids) { continue }
                    try {
                        $sid=[System.Security.Principal.SecurityIdentifier]::new($profile)
                        $name=$sid.Translate([System.Security.Principal.NTAccount]).Value
                        if ($name -notlike "$env:COMPUTERNAME\*") {
                            $items+=@{Name=$name; Kind='domain'; ProfileUsedAt=$profiles[$profile]}
                        }
                    } catch { $partial=$true }
                }
            } catch { $partial=$true }
        }
        ConvertTo-Json -Compress -Depth 3 -InputObject @{Items=$items; Partial=$partial; Joined=($role -in 1,3)}
        """;

    internal static object Collect(int timeout, List<string>? admins)
    {
        var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        var budget = System.Diagnostics.Stopwatch.StartNew();
        var result = ProcessRunner.RunResult(shell, new[] { "-NoProfile", "-NonInteractive", "-Command", Command },
            Math.Clamp(timeout - 2, 1, 8));
        var sample = Resolve(result, () => LocalFallback(LocalAccountReader.Role(), LocalAccountReader.Read));
        var remaining = timeout - (int)Math.Ceiling(budget.Elapsed.TotalSeconds);
        var audit = AccountAudit.Collect(Math.Min(remaining - 1, 5), sample.Joined == true);
        return Build(sample, Environment.MachineName, admins, audit);
    }

    internal static Sample Resolve((int ExitCode, string Stdout, string Stderr) result, Func<Sample> fallback)
    {
        if (result.ExitCode == 0)
        {
            try { return Read(result.Stdout); }
            catch (Exception ex) when (ex is JsonException or InvalidDataException) { }
        }
        try { return fallback(); }
        catch (InvalidDataException) when (result.ExitCode == -1 && result.Stderr == "timeout")
        {
            throw new TimeoutException();
        }
    }

    internal static Sample LocalFallback(int role, Func<IEnumerable<(string Name, uint Flags)>> read)
    {
        // A DC's account database is not a local SAM. Fail closed before enumeration.
        if (role is < 0 or > 3) throw new InvalidDataException();
        const uint disabled = 0x2, locked = 0x10, passwordOptional = 0x20, neverExpires = 0x10000;
        var items = read().Take(256).Select(user => new Account(
            user.Name, "local", (user.Flags & disabled) == 0, (user.Flags & passwordOptional) == 0,
            LastSet: null, Expires: (user.Flags & neverExpires) != 0 ? false : null,
            ExpiresAt: null, Sid: null, LastLogon: null, Locked: (user.Flags & locked) != 0,
            MayChange: null, ChangeableAt: null, AccountExpiresAt: null, ProfileUsedAt: null)).ToArray();
        if (items.Length == 0) throw new InvalidDataException();
        return new Sample(true, items, role is 1 or 3);
    }

    internal sealed record Sample(bool Partial, Account[] Items, bool? Joined);
    internal sealed record Account(string Name, string Kind, bool? Enabled, bool? PasswordRequired,
                                  long? LastSet, bool? Expires, long? ExpiresAt, string? Sid, long? LastLogon,
                                  bool? Locked, bool? MayChange, long? ChangeableAt, long? AccountExpiresAt,
                                  long? ProfileUsedAt);

    internal static object Parse(string json, string computer, List<string>? admins, AccountAudit? audit = null)
        => Build(Read(json), computer, admins, audit);

    private static Sample Read(string json)
    {
        var sample = JsonSerializer.Deserialize<Sample>(json.TrimStart('\uFEFF'));
        if (sample?.Items is not { Length: > 0 }) throw new InvalidDataException();
        return sample;
    }

    internal static object Build(Sample sample, string computer, List<string>? admins, AccountAudit? audit)
    {
        var members = admins?.ToHashSet(StringComparer.OrdinalIgnoreCase);
        const int limit = 256;
        // The server validates the entire snapshot, not individual accounts.
        var items = sample.Items.Where(user => user is not null && (user.Kind is "local" or "domain")
            && user.Name is { Length: <= 256 } && !string.IsNullOrWhiteSpace(user.Name)).Take(limit).Select(user =>
        {
            var local = user.Kind == "local";
            var principal = local ? $@"{computer}\{user.Name}" : user.Name;
            // Join by SID only on the device. A reused login must not inherit another user's history.
            var history = local && user.Sid is not null ? audit?.Accounts.GetValueOrDefault(user.Sid) : null;
            return new
            {
                name = user.Name,
                kind = user.Kind,
                enabled = local ? user.Enabled : null,
                password_required = local ? user.PasswordRequired : null,
                password_last_set = local ? user.LastSet : null,
                password_expires = local ? user.Expires : null,
                password_expires_at = local && user.Expires != false ? user.ExpiresAt : null,
                created_at = history?.Created,
                last_logon_at = local ? user.LastLogon : null,
                locked = local ? user.Locked : null,
                may_change_password = local ? user.MayChange : null,
                password_changeable_at = local ? user.ChangeableAt : null,
                account_expires_at = local ? user.AccountExpiresAt : null,
                profile_used_at = user.ProfileUsedAt,
                account_changes = history?.Changes,
                direct_admin = members?.Contains(principal),
            };
        }).ToArray();
        if (items.Length == 0) throw new InvalidDataException();
        return new
        {
            items, partial = sample.Partial || members is null || sample.Items.Length != items.Length,
            policy = audit?.Report(sample.Joined),
        };
    }
}
