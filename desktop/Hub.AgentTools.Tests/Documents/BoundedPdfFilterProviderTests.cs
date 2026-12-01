using Xunit;
using Hub.AgentTools.Documents;
using UglyToad.PdfPig.Tokens;

namespace Hub.AgentTools.Tests.Documents;

public sealed class BoundedPdfFilterProviderTests
{
    [Fact]
    public void AsciiTransportFiltersAreRejectedBeforeExpansion()
    {
        var provider = new BoundedPdfFilterProvider();

        foreach (var name in new[]
        {
            NameToken.Ascii85Decode,
            NameToken.AsciiHexDecode,
        })
        {
            var filter = Assert.Single(provider.GetNamedFilters([name]));
            Assert.False(filter.IsSupported);
            Assert.Throws<NotSupportedException>((Action)(() => filter.Decode(
                new byte[] { (byte)'z' },
                DictionaryToken.Empty,
                provider,
                0)));
        }
    }
}


