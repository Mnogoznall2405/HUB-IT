using Microsoft.Win32;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class DesktopObservationTests
{
    [Fact]
    public void ChoosesHigherRegisteredVersionAcrossViews()
    {
        var result = DesktopObservation.Observe(view => view == RegistryView.Registry64 ? "0.1.9" : "0.1.57", 1234);

        Assert.Equal("installed", result["state"]);
        Assert.Equal("0.1.57", result["version"]);
        Assert.Equal(1234L, result["checked_at"]);
    }

    [Fact]
    public void MissingKeysAreNotRegisteredNotProofOfAbsence()
    {
        var result = DesktopObservation.Observe(_ => null, 1234);

        Assert.Equal("not_registered", result["state"]);
        Assert.Null(result["version"]);
    }

    [Fact]
    public void BadValuesOrAccessFailuresAreUnknown()
    {
        foreach (var lookup in new Func<RegistryView, string?>[] { _ => "not-a-version", _ => throw new UnauthorizedAccessException() })
        {
            var result = DesktopObservation.Observe(lookup, 1234);
            Assert.Equal("unknown", result["state"]);
            Assert.Null(result["version"]);
        }
    }

    [Fact]
    public void OneValidRegistrationPlusMissingViewIsInstalled()
    {
        var result = DesktopObservation.Observe(view => view == RegistryView.Registry64 ? "0.1.57" : null, 5678);

        Assert.Equal("installed", result["state"]);
        Assert.Equal("0.1.57", result["version"]);
        Assert.Equal(5678L, result["checked_at"]);
    }
}
