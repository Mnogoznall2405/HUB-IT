using System.Text.Json;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class AccountPolicyTests
{
    [Fact]
    public void MalformedRowsNeverInvalidateTheFullInventoryReport()
    {
        var rows = new object?[] { null, new { Name = " ", Kind = "local" },
            new { Name = new string('x', 257), Kind = "domain" }, new { Name = "bad", Kind = "other" },
            new { Name = "worker", Kind = "local" } };
        var data = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse(
            JsonSerializer.Serialize(new { Items = rows }), "PC", []));
        Assert.True(data.GetProperty("partial").GetBoolean());
        Assert.Equal("worker", Assert.Single(data.GetProperty("items").EnumerateArray()).GetProperty("name").GetString());
        Assert.Throws<InvalidDataException>(() => AccountPolicyCollector.Parse("""{"Items":[null]}""", "PC", []));
    }

    [Theory]
    [InlineData(256, false)]
    [InlineData(257, true)]
    public void AccountLimitPreservesAccurateTruncationStatus(int count, bool partial)
    {
        var rows = Enumerable.Range(0, count).Select(i => new { Name = $"user{i}", Kind = "local" });
        var data = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse(
            JsonSerializer.Serialize(new { Items = rows }), "PC", []));
        Assert.Equal(partial, data.GetProperty("partial").GetBoolean());
        Assert.Equal(256, data.GetProperty("items").GetArrayLength());
    }

    [Theory]
    [InlineData(-1, "", "timeout")]
    [InlineData(0, "not json", "")]
    [InlineData(0, "{\"Items\":[]}", "")]
    [InlineData(1, "", "provider error")]
    public void FailedProviderKeepsOnlyKnownLocalFacts(int exit, string output, string error)
    {
        var sample = AccountPolicyCollector.Resolve((exit, output, error), () =>
            AccountPolicyCollector.LocalFallback(3, () => [("worker", 0x20u), ("disabled", 0x10012u)]));
        var data = JsonSerializer.SerializeToElement(AccountPolicyCollector.Build(sample, "PC", null, null));
        Assert.True(data.GetProperty("partial").GetBoolean());
        var items = data.GetProperty("items");
        Assert.Equal(2, items.GetArrayLength());
        Assert.True(items[0].GetProperty("enabled").GetBoolean());
        Assert.False(items[0].GetProperty("password_required").GetBoolean());
        Assert.False(items[1].GetProperty("enabled").GetBoolean());
        Assert.True(items[1].GetProperty("locked").GetBoolean());
        Assert.False(items[1].GetProperty("password_expires").GetBoolean());
        foreach (var field in new[] { "direct_admin", "password_last_set", "password_expires", "last_logon_at" })
            Assert.Equal(JsonValueKind.Null, items[0].GetProperty(field).ValueKind);
    }

    [Theory]
    [InlineData(4)]
    [InlineData(5)]
    [InlineData(-1)]
    public void NeverEnumeratesDomainControllersOrUnknownRoles(int role)
    {
        Assert.Throws<InvalidDataException>(() =>
            AccountPolicyCollector.LocalFallback(role, () => throw new InvalidOperationException()));
    }

    [Fact]
    public void DisabledAndBuiltInAccountsWithoutProfilesAreRetainedAlongsideDomainProfiles()
    {
        var report = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse("""
            {"Items":[{"Name":"Guest","Kind":"local","Enabled":false,"Locked":false,"MayChange":false},
                      {"Name":"worker","Kind":"local","Enabled":true,"Locked":true,"MayChange":true,
                       "AccountExpiresAt":444,"ChangeableAt":222,"ProfileUsedAt":333},
                      {"Name":"ORG\\worker","Kind":"domain","Locked":true,"MayChange":true,"ProfileUsedAt":111}]}
            """, "PC", []));
        var items = report.GetProperty("items");
        Assert.Equal(3, items.GetArrayLength());
        Assert.False(items[0].GetProperty("enabled").GetBoolean());
        Assert.False(items[0].GetProperty("may_change_password").GetBoolean());
        Assert.True(items[1].GetProperty("locked").GetBoolean());
        Assert.Equal(444, items[1].GetProperty("account_expires_at").GetInt64());
        Assert.Equal(222, items[1].GetProperty("password_changeable_at").GetInt64());
        Assert.Equal(111, items[2].GetProperty("profile_used_at").GetInt64());
        Assert.Equal(JsonValueKind.Null, items[2].GetProperty("locked").ValueKind);
        Assert.Equal(JsonValueKind.Null, items[2].GetProperty("may_change_password").ValueKind);
    }

    [Fact]
    public void EffectiveLocalRulesAreNotAnAssertionAboutPasswordPresence()
    {
        var audit = new AccountAudit();
        audit.ParsePolicy(["[System Access]", "MinimumPasswordLength = 0", "MaximumPasswordAge = -1",
            "PasswordComplexity = 1", "PasswordHistorySize = invalid", "[Other]", "MinimumPasswordLength = 99"]);
        var report = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse(
            """{"Joined":false,"Items":[{"Name":"USER","Kind":"local","PasswordRequired":true,"LastSet":123,"LastLogon":456}]}""",
            "PC", [], audit));
        var policy = report.GetProperty("policy");
        Assert.Equal(0, policy.GetProperty("min_length").GetInt32());
        Assert.Equal(0, policy.GetProperty("max_age_days").GetInt32());
        Assert.True(policy.GetProperty("complexity").GetBoolean());
        Assert.False(policy.GetProperty("domain_joined").GetBoolean());
        Assert.Equal(JsonValueKind.Null, policy.GetProperty("history_length").ValueKind);
        Assert.Equal("unavailable", policy.GetProperty("security_log").GetString());
        Assert.Equal(456, report.GetProperty("items")[0].GetProperty("last_logon_at").GetInt64());
        Assert.DoesNotContain("password_present", report.GetRawText());
    }

    [Fact]
    public void SecurityEventsAreBoundBySidAndOnlyWhitelistedFactsLeaveTheDevice()
    {
        var audit = new AccountAudit();
        void Event(int id, string fields, string provider = "Microsoft-Windows-Security-Auditing") =>
            audit.AddEvent($"""
                <Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">
                  <System><Provider Name="{provider}"/><EventID>{id}</EventID>
                    <TimeCreated SystemTime="2025-01-01T00:00:00Z"/></System>
                  <EventData><Data Name="SubjectUserName">redacted</Data>{fields}</EventData>
                </Event>
                """, 1750000000);
        Event(4739, "<Data Name='LockoutThreshold'>5</Data><Data Name='MinPasswordLength'>-</Data>");
        Event(4739, "<Data Name='MinPasswordLength'>12</Data><Data Name='PasswordProperties'>0</Data>");
        Event(4738, "<Data Name='TargetSid'>S-1-5-21-1</Data>");
        Event(4720, "<Data Name='TargetSid'>S-1-5-21-1</Data>");
        Event(10004, "", "Microsoft-Windows-LAPS");
        var report = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse("""
            {"Items":[{"Name":"local","Kind":"local","Sid":"S-1-5-21-1"},
                      {"Name":"other","Kind":"local","Sid":"S-1-5-21-2"},
                      {"Name":"ORG\\local","Kind":"domain","Sid":"S-1-5-21-1","LastLogon":111}]}
            """, "PC", [], audit));
        var policy = report.GetProperty("policy");
        var changes = policy.GetProperty("password_changes");
        Assert.Equal(1, changes.GetArrayLength());
        Assert.Equal(2, changes[0].GetProperty("fields").GetArrayLength());
        Assert.True(policy.GetProperty("laps_cycle_ok").GetBoolean());
        Assert.Equal(JsonValueKind.Null, policy.GetProperty("laps_rotation_at").ValueKind);
        var items = report.GetProperty("items");
        Assert.Equal(1735689600, items[0].GetProperty("created_at").GetInt64());
        Assert.Equal(1, items[0].GetProperty("account_changes").GetArrayLength());
        Assert.Equal(JsonValueKind.Null, items[1].GetProperty("created_at").ValueKind);
        Assert.Equal(JsonValueKind.Null, items[2].GetProperty("account_changes").ValueKind);
        Assert.Equal(JsonValueKind.Null, items[2].GetProperty("last_logon_at").ValueKind);
        Assert.DoesNotContain("S-1-5-", report.GetRawText());
        Assert.DoesNotContain("redacted", report.GetRawText());
    }

    [Fact]
    public void SameLoginInTwoAuthoritiesDoesNotSharePolicyOrMembership()
    {
        const string sample = """
            {"Items":[{"Name":"test","Kind":"local","Enabled":true,"PasswordRequired":false,"Expires":false,"Extra":"ignored"},
                      {"Name":"ORG\\test","Kind":"domain","PasswordRequired":false}]}
            """;
        var data = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse(sample, "PC", [@"pc\TEST"]));
        var items = data.GetProperty("items");
        Assert.True(items[0].GetProperty("direct_admin").GetBoolean());
        Assert.False(items[0].GetProperty("password_required").GetBoolean());
        Assert.False(items[1].GetProperty("direct_admin").GetBoolean());
        Assert.Equal(JsonValueKind.Null, items[1].GetProperty("password_required").ValueKind);
        Assert.DoesNotContain("ignored", data.GetRawText());
    }

    [Fact]
    public void MissingProvidersAreNotNegativeAnswers()
    {
        var data = JsonSerializer.SerializeToElement(AccountPolicyCollector.Parse(
            """{"Items":[{"Name":"test","Kind":"local"}]}""", "PC", null));
        Assert.True(data.GetProperty("partial").GetBoolean());
        foreach (var field in new[] { "direct_admin", "password_required", "password_expires", "password_last_set" })
            Assert.Equal(JsonValueKind.Null, data.GetProperty("items")[0].GetProperty(field).ValueKind);
    }
}
