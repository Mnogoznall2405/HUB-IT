using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class InventorySnapshotHashTests
{
    [Fact]
    public void ExistingDigestsPreserveCollectorSpecificNormalization()
    {
        var rows = new List<Dictionary<string, object?>>
        {
            new() { ["z"] = null, ["a"] = " \u0430\0\u0431 ", ["quoted"] = "a\"\\<>&", ["bool"] = true, ["number"] = 31.5 },
        };
        var culture = CultureInfo.CurrentCulture;
        try
        {
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("ru-RU");
            Assert.Equal("1047090ec4f6dadafaecf2bc9484a975127baff8a53ee6b915ec1676735ce1b7", SoftwareCollector.HashItems(rows));
            Assert.Equal("668457fb42c9fbfbae488fea899b69b37f4a94f5fe5494f01ca58105d912b86f", UsbCollector.HashItems(rows));
        }
        finally { CultureInfo.CurrentCulture = culture; }
    }

    [Theory]
    [InlineData(0)]
    [InlineData(2500)]
    public void CanonicalArrayKeepsRowOrderAcrossBufferBoundaries(int count)
    {
        var rows = Enumerable.Range(0, count).Select(i => new Dictionary<string, object?>
            { ["scope"] = "user", ["display_name"] = $"Tool-{i}" }).ToList();
        var canonical = "[" + string.Join(",", Enumerable.Range(0, count)
            .Select(i => $"{{\"display_name\":\"Tool-{i}\",\"scope\":\"user\"}}")) + "]";
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        Assert.Equal(digest, SoftwareCollector.HashItems(rows));
        Assert.Equal(digest, UsbCollector.HashItems(rows));
    }
}
