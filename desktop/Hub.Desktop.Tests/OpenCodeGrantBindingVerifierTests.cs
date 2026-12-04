using System.Text.Json;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeGrantBindingVerifierTests
{
    [Theory]
    [InlineData(281474976710655L, """{"user_id":7,"binding_id":"u7:g281474976710655","session_generation":281474976710655}""", true)]
    [InlineData(4L, """{"user_id":7,"binding_id":"u7:g4","session_generation":5}""", false)]
    [InlineData(5L, """{"user_id":7,"binding_id":"u7:g4","session_generation":5}""", false)]
    [InlineData(5L, """{"user_id":8,"binding_id":"u7:g5","session_generation":5}""", false)]
    [InlineData(0L, """{"user_id":7,"binding_id":"u7:g0","session_generation":0}""", false)]
    [InlineData(null, """{"user_id":7,"binding_id":"u7:g0"}""", false)]
    public void RequiresServerAttestationOfExactBinding(long? generation, string payload, bool expected)
    {
        using var response = JsonDocument.Parse(payload);
        var binding = new OpenCodeUserBinding(7, "hub-user", generation, "windows-user");

        Assert.Equal(expected, OpenCodeGrantBindingVerifier.PayloadMatchesBinding(response.RootElement, binding));
    }
}
