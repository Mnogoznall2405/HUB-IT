using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// Permission-matrix tests for the broker admission policy. These cases cannot be covered by a UI
/// boundary test because the policy is the security boundary that decides what may reach OpenCode.
/// </summary>
public sealed class OpenCodeApiEndpointPolicyTests
{
    private const string SessionId = "ses_0123456789abcdefABCDEF0123";
    private const string SessionPath = "/api/session/" + SessionId;
    private const string LocationPair = "location%5Bdirectory%5D=C%3A%5Cworkspace%5Cproject";

    [Theory]
    [InlineData("GET", "/api/info")]
    [InlineData("GET", "/api/event")]
    [InlineData("GET", "/api/session")]
    [InlineData("POST", "/api/session")]
    [InlineData("GET", "/api/session/active")]
    [InlineData("GET", SessionPath)]
    [InlineData("POST", SessionPath + "/model")]
    [InlineData("POST", SessionPath + "/prompt")]
    [InlineData("GET", SessionPath + "/message")]
    [InlineData("POST", SessionPath + "/interrupt")]
    [InlineData("POST", "/api/experimental/session/" + SessionId + "/wait")]
    [InlineData("GET", "/api/location")]
    [InlineData("GET", "/api/location?" + LocationPair)]
    [InlineData("GET", "/api/location?location[directory]=C%3A%5Cworkspace%5Cproject")]
    [InlineData("GET", "/api/project")]
    [InlineData("GET", "/api/project?archived=true")]
    [InlineData("GET", "/api/project?archived=false")]
    [InlineData("GET", "/api/agent")]
    [InlineData("GET", "/api/agent?" + LocationPair)]
    [InlineData("GET", "/api/model/default")]
    [InlineData("GET", "/api/model/default?" + LocationPair)]
    [InlineData("GET", "/api/provider")]
    [InlineData("GET", "/api/provider?" + LocationPair)]
    [InlineData("GET", "/api/model?" + LocationPair)]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=chat")]
    [InlineData("GET", "/api/model?types=decision&" + LocationPair)]
    [InlineData("GET", "/api/session?limit=500&order=desc&search=alpha%20beta&parentID=null&archived=false&directory=C%3A%5Cworkspace&project=global&subpath=src%2Fapp&cursor=eyJhbmNob3J9")]
    [InlineData("GET", "/api/session?limit=1&order=asc&parentID=" + SessionId + "&archived=true")]
    [InlineData("GET", "/api/session?search=")]
    [InlineData("GET", "/api/session?project=global&subpath=")]
    [InlineData("GET", "/api/session?search=hello+world")]
    [InlineData("GET", "/api/session?search=%25")]
    [InlineData("GET", "/api/session?search=%E2%82%AC")]
    [InlineData("GET", SessionPath + "/message?limit=200&order=asc&type=user")]
    [InlineData("GET", SessionPath + "/message?limit=1&type=assistant&cursor=eyJpZCI6Im1zZyJ9")]
    [InlineData("GET", SessionPath + "/permission")]
    [InlineData("GET", SessionPath + "/form")]
    [InlineData("POST", SessionPath + "/view")]
    [InlineData("GET", "/api/form")]
    [InlineData("GET", "/api/form?" + LocationPair)]
    [InlineData("GET", "/api/experimental/job?sessionID=" + SessionId + "&status=running&descendants=true")]
    public void ReviewedBootstrapEndpointsAndQueriesAreAdmitted(string method, string requestTarget)
    {
        Assert.Null(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Fact]
    public void EveryPinnedMessageTypeEnumValueIsAdmitted()
    {
        foreach (var type in new[]
        {
            "agent-switched",
            "model-switched",
            "location-switched",
            "user",
            "synthetic",
            "system",
            "skill",
            "shell",
            "assistant",
            "compaction",
            "idle",
        })
        {
            var rejection = OpenCodeApiEndpointPolicy.Validate("GET", SessionPath + "/message?type=" + type);
            Assert.True(rejection is null, type + ": " + rejection);
        }
    }

    [Theory]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=image")]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=video")]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=embedding")]
    public void ModelTypesRemainOneBoundedOpaqueUpstreamValue(string method, string requestTarget)
    {
        Assert.Null(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Theory]
    [InlineData("GET", "/api/session?limit=1&limit=2")]
    [InlineData("GET", "/api/session?limit=1&%6Cimit=2")]
    [InlineData("GET", "/api/session?limit=1&&order=asc")]
    [InlineData("GET", "/api/session?limit=1&")]
    [InlineData("GET", "/api/session?&limit=1")]
    [InlineData("GET", "/api/session?")]
    [InlineData("GET", "/api/session?limit")]
    [InlineData("GET", "/api/session?=1")]
    [InlineData("GET", "/api/session?search=%")]
    [InlineData("GET", "/api/session?search=%2")]
    [InlineData("GET", "/api/session?search=%zz")]
    [InlineData("GET", "/api/session?search=%FF")]
    [InlineData("GET", "/api/session?search=%C0%AF")]
    [InlineData("GET", "/api/session?search=%E2%82")]
    [InlineData("GET", "/api/session?search=%00")]
    [InlineData("GET", "/api/session?search=%0A")]
    [InlineData("GET", "/api/session?search=%7F")]
    [InlineData("GET", "/api/session?search=hello world")]
    [InlineData("GET", "/api/session?search=hello\nworld")]
    [InlineData("GET", "/api/session?search=тест")]
    [InlineData("GET", "/api/session?search=a#b")]
    public void MalformedDuplicatedOrControlBearingQueriesAreRejected(string method, string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Fact]
    public void QueryValuesAreBounded()
    {
        Assert.Null(OpenCodeApiEndpointPolicy.Validate("GET", "/api/session?search=" + new string('a', 256)));
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate("GET", "/api/session?search=" + new string('a', 257)));
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate("GET", "/api/session?cursor=" + new string('a', 1025)));
    }

    [Theory]
    [InlineData("GET", "/api/model")]
    [InlineData("GET", "/api/model?types=chat")]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=")]
    [InlineData("GET", "/api/model?" + LocationPair + "&types=chat&types=image")]
    [InlineData("GET", "/api/model?" + LocationPair + "&unknown=1")]
    [InlineData("GET", "/api/model?location[directory]=C%3A%5Cworkspace&location%5Bdirectory%5D=C%3A%5Cother")]
    [InlineData("GET", "/api/model/default?types=chat")]
    [InlineData("GET", "/api/agent?types=chat")]
    [InlineData("GET", "/api/provider?types=chat")]
    [InlineData("GET", "/api/location?archived=false")]
    [InlineData("GET", "/api/location?location%5Bdirectory%5D=")]
    [InlineData("GET", "/api/location?location%5Bdirectory%5D=null")]
    [InlineData("GET", "/api/location?location%5Bdirectory%5D=%20")]
    [InlineData("GET", "/api/project?archived=yes")]
    [InlineData("GET", "/api/project?archived=True")]
    [InlineData("GET", "/api/project?archived=1")]
    [InlineData("GET", "/api/project?archived=true&archived=false")]
    [InlineData("GET", "/api/project?limit=1")]
    public void CatalogQueriesRemainExactlyScoped(string method, string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Theory]
    [InlineData("GET", "/api/session/active?limit=1")]
    [InlineData("GET", SessionPath + "?limit=1")]
    [InlineData("POST", SessionPath + "/prompt?resume=true")]
    [InlineData("POST", SessionPath + "/interrupt?force=true")]
    [InlineData("POST", "/api/experimental/session/" + SessionId + "/wait?timeout=1")]
    [InlineData("POST", "/api/session?title=x")]
    public void QuerylessBootstrapRoutesRejectQueries(string method, string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Theory]
    [InlineData("/api/session?unknown=1")]
    [InlineData("/api/session?parentid=null")]
    [InlineData("/api/session?limit=")]
    [InlineData("/api/session?limit=0")]
    [InlineData("/api/session?limit=-1")]
    [InlineData("/api/session?limit=+1")]
    [InlineData("/api/session?limit=1.5")]
    [InlineData("/api/session?limit=1e2")]
    [InlineData("/api/session?limit=abc")]
    [InlineData("/api/session?limit=501")]
    [InlineData("/api/session?limit=99999999999999999999")]
    [InlineData("/api/session?order=ascending")]
    [InlineData("/api/session?order=ASC")]
    [InlineData("/api/session?parentID=ses_test")]
    [InlineData("/api/session?parentID=NULL")]
    [InlineData("/api/session?parentID=ses_0123456789abcdefABCDEF012")]
    [InlineData("/api/session?archived=yes")]
    [InlineData("/api/session?archived=True")]
    [InlineData("/api/session?archived=1")]
    [InlineData("/api/session?directory=")]
    [InlineData("/api/session?directory=null")]
    [InlineData("/api/session?directory=%20")]
    [InlineData("/api/session?project=")]
    [InlineData("/api/session?project=a+b")]
    [InlineData("/api/session?cursor=")]
    [InlineData("/api/session?cursor=a+b")]
    public void SessionListQueryValuesAreStrictlyValidated(string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate("GET", requestTarget));
    }

    [Fact]
    public void SessionListPathLengthsAreBounded()
    {
        Assert.Null(OpenCodeApiEndpointPolicy.Validate(
            "GET",
            "/api/session?directory=" + Uri.EscapeDataString("C:\\" + new string('d', 509))));
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(
            "GET",
            "/api/session?directory=" + Uri.EscapeDataString("C:\\" + new string('d', 510))));
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(
            "GET",
            "/api/session?project=global&subpath=" + new string('s', 513)));
    }

    [Theory]
    [InlineData(SessionPath + "/message?unknown=1")]
    [InlineData(SessionPath + "/message?limit=")]
    [InlineData(SessionPath + "/message?limit=0")]
    [InlineData(SessionPath + "/message?limit=-1")]
    [InlineData(SessionPath + "/message?limit=201")]
    [InlineData(SessionPath + "/message?limit=501")]
    [InlineData(SessionPath + "/message?order=ascending")]
    [InlineData(SessionPath + "/message?order=ASC")]
    [InlineData(SessionPath + "/message?cursor=")]
    [InlineData(SessionPath + "/message?cursor=a+b")]
    [InlineData(SessionPath + "/message?cursor=abc&order=asc")]
    [InlineData(SessionPath + "/message?type=")]
    [InlineData(SessionPath + "/message?type=tool")]
    [InlineData(SessionPath + "/message?type=USER")]
    [InlineData(SessionPath + "/message?type=user&type=assistant")]
    public void MessageListQueryValuesAreStrictlyValidated(string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate("GET", requestTarget));
    }

    [Theory]
    [InlineData("DELETE", SessionPath)]
    [InlineData("PATCH", SessionPath)]
    [InlineData("POST", SessionPath + "/fork")]
    [InlineData("POST", SessionPath + "/move")]
    [InlineData("POST", SessionPath + "/share")]
    [InlineData("GET", SessionPath + "/diff")]
    [InlineData("GET", "/api/experimental/session/" + SessionId + "/log")]
    [InlineData("GET", SessionPath + "/inbox")]
    [InlineData("PATCH", SessionPath + "/inbox/inbox_test")]
    [InlineData("DELETE", SessionPath + "/inbox/inbox_test")]
    [InlineData("POST", SessionPath + "/agent")]
    [InlineData("POST", SessionPath + "/permission")]
    [InlineData("GET", "/api/config")]
    [InlineData("PATCH", "/api/experimental/config")]
    [InlineData("POST", SessionPath + "/command")]
    [InlineData("POST", "/api/integration/example/connect/key")]
    [InlineData("GET", "/api/mcp")]
    [InlineData("POST", "/api/plugin/update")]
    [InlineData("POST", "/api/fs/write")]
    [InlineData("POST", SessionPath + "/shell")]
    [InlineData("POST", "/api/pty")]
    [InlineData("GET", "/api/vcs")]
    [InlineData("GET", "/api/websearch/provider")]
    [InlineData("POST", "/api/websearch")]
    [InlineData("GET", "/api/credential/example")]
    [InlineData("POST", "/api/location/reload")]
    [InlineData("GET", "/api/location/reload")]
    [InlineData("POST", "/api/project")]
    [InlineData("PATCH", "/api/project/project_test")]
    [InlineData("GET", "/api/project/project_test")]
    [InlineData("GET", "/api/agent/build")]
    [InlineData("GET", "/api/provider/mock")]
    [InlineData("GET", SessionPath + "/context")]
    [InlineData("GET", SessionPath + "/message/msg_test")]
    public void MutationExecutionAndNonBootstrapReadRoutesRemainDenied(string method, string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Theory]
    [InlineData("get", "/api/info")]
    [InlineData("HEAD", "/api/info")]
    [InlineData("OPTIONS", "/api/info")]
    [InlineData("POST", "/api/location")]
    [InlineData("GET", "/API/location")]
    [InlineData("GET", "/api/%6Cocation")]
    [InlineData("GET", "/api//location")]
    [InlineData("GET", "/api/../api/location")]
    [InlineData("GET", "/api/location/")]
    [InlineData("GET", "/api/location#fragment")]
    [InlineData("GET", "/api/locat ion")]
    [InlineData("GET", "/api/session/ses_test/message")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123extra/message")]
    public void CanonicalPathMethodAndSessionIdRulesRemainStrict(string method, string requestTarget)
    {
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate(method, requestTarget));
    }

    [Fact]
    public void RequestTargetLengthIsBoundedWithoutRejectingTheLastValidByte()
    {
        var prefix = "/api/session?cursor=" + new string('c', 900)
            + "&subpath=" + new string('s', 500)
            + "&directory=" + new string('d', 300)
            + "&project=" + new string('p', 100)
            + "&parentID=null&archived=false&order=desc&limit=500&search=";
        var searchPaddingLength = 2048 - prefix.Length;
        Assert.InRange(searchPaddingLength, 0, 256);
        var maximumLengthTarget = prefix + new string('a', searchPaddingLength);

        Assert.Equal(2048, maximumLengthTarget.Length);
        Assert.Null(OpenCodeApiEndpointPolicy.Validate("GET", maximumLengthTarget));
        Assert.NotNull(OpenCodeApiEndpointPolicy.Validate("GET", maximumLengthTarget + "a"));
    }
}
