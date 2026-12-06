using System.Security.Principal;
using Hub.Desktop.Configuration;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class RegistryDesktopPolicyProviderTests
{
    [Fact]
    public void MissingPolicyReturnsUserChoiceAndSafeDefaults()
    {
        var registry = new FakeDesktopPolicyRegistry();
        var policy = new RegistryDesktopPolicyProvider(registry).Load();

        Assert.Equal(DesktopAutostartMode.UserChoice, policy.AutostartMode);
        Assert.True(policy.ResolveUpdatesEnabled(configuredDefault: true));
        Assert.False(policy.ResolveUpdatesEnabled(configuredDefault: false));
        Assert.Equal(24, policy.ResolveUpdateDeferralHours(defaultHours: 24));
        Assert.True(policy.ResolveDiagnosticsExportEnabled(defaultEnabled: true));
        Assert.True(policy.ResolveNotificationFallbackEnabled(defaultEnabled: true));
        Assert.False(policy.ResolveScreenCaptureProtectionEnabled(defaultEnabled: false));
        Assert.Equal(
            [
                "AutostartMode",
                "UpdatesEnabled",
                "UpdateDeferralHours",
                "DiagnosticsExportEnabled",
                "NotificationFallbackEnabled",
                "ScreenCaptureProtectionEnabled",
            ],
            registry.ReadNames);
    }

    [Fact]
    public void ReadsOnlyStrictDwordPolicyValues()
    {
        var registry = new FakeDesktopPolicyRegistry(new Dictionary<string, object?>
        {
            ["AutostartMode"] = 1,
            ["UpdatesEnabled"] = 0,
            ["UpdateDeferralHours"] = 72,
            ["DiagnosticsExportEnabled"] = 0,
            ["NotificationFallbackEnabled"] = 0,
            ["ScreenCaptureProtectionEnabled"] = 1,
        });

        var policy = new RegistryDesktopPolicyProvider(registry).Load();

        Assert.Equal(DesktopAutostartMode.ForcedOn, policy.AutostartMode);
        Assert.False(policy.ResolveUpdatesEnabled(configuredDefault: true));
        Assert.Equal(72, policy.ResolveUpdateDeferralHours(defaultHours: 24));
        Assert.False(policy.ResolveDiagnosticsExportEnabled(defaultEnabled: true));
        Assert.False(policy.ResolveNotificationFallbackEnabled(defaultEnabled: true));
        Assert.True(policy.ResolveScreenCaptureProtectionEnabled(defaultEnabled: false));
    }

    [Fact]
    public void RejectsInvalidTypesAndOutOfRangeValuesWithoutFailingOpen()
    {
        var registry = new FakeDesktopPolicyRegistry(new Dictionary<string, object?>
        {
            ["AutostartMode"] = 99,
            ["UpdatesEnabled"] = "0",
            ["UpdateDeferralHours"] = DesktopPolicy.MaximumUpdateDeferralHours + 1,
            ["DiagnosticsExportEnabled"] = -1,
            ["NotificationFallbackEnabled"] = 2,
            ["ScreenCaptureProtectionEnabled"] = 7,
        });

        var policy = new RegistryDesktopPolicyProvider(registry).Load();

        Assert.Equal(DesktopAutostartMode.UserChoice, policy.AutostartMode);
        Assert.True(policy.ResolveUpdatesEnabled(configuredDefault: true));
        Assert.Equal(24, policy.ResolveUpdateDeferralHours(defaultHours: 24));
        Assert.True(policy.ResolveDiagnosticsExportEnabled(defaultEnabled: true));
        Assert.True(policy.ResolveNotificationFallbackEnabled(defaultEnabled: true));
        Assert.False(policy.ResolveScreenCaptureProtectionEnabled(defaultEnabled: false));
    }

    [Theory]
    [InlineData(0, DesktopAutostartMode.UserChoice)]
    [InlineData(1, DesktopAutostartMode.ForcedOn)]
    [InlineData(2, DesktopAutostartMode.ForcedOff)]
    public void MapsDocumentedAutostartModes(int value, DesktopAutostartMode expected)
    {
        var registry = new FakeDesktopPolicyRegistry(new Dictionary<string, object?>
        {
            ["AutostartMode"] = value,
        });

        Assert.Equal(expected, new RegistryDesktopPolicyProvider(registry).Load().AutostartMode);
    }

    [Fact]
    public void AssistantDocumentExportRequiresCurrentWindowsProfileOwnerAndFailsClosedOnRevocation()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var key = "AssistantDocumentOwner-" + identity.User!.Value;
        var values = new Dictionary<string, object?>
        {
            [key] = "9145",
        };
        var registry = new FakeDesktopPolicyRegistry(values);
        var provider = new RegistryDesktopPolicyProvider(registry);

        Assert.True(provider.AllowsAssistantDocumentExport(9145));
        Assert.False(provider.AllowsAssistantDocumentExport(9144));
        Assert.False(provider.AllowsAssistantDocumentExport(0));

        registry.Remove(key);
        Assert.False(provider.AllowsAssistantDocumentExport(9145));

        registry.SetValue(key, "9144");
        Assert.False(provider.AllowsAssistantDocumentExport(9145));

        registry.SetValue(key, 9145);
        Assert.False(provider.AllowsAssistantDocumentExport(9145));
    }

    private sealed class FakeDesktopPolicyRegistry(
        IReadOnlyDictionary<string, object?>? values = null) : IDesktopPolicyRegistry
    {
        private readonly Dictionary<string, object?> _values =
            values is null ? [] : new Dictionary<string, object?>(values);

        public List<string> ReadNames { get; } = [];

        public void Remove(string valueName) => _values.Remove(valueName);

        public void SetValue(string valueName, object? value) => _values[valueName] = value;

        public object? Read(string valueName)
        {
            ReadNames.Add(valueName);
            return _values.TryGetValue(valueName, out var value) ? value : null;
        }
    }
}
