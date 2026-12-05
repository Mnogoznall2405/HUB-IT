using Xunit;
using System.Text;
using Hub.Shared.DocumentValidation;
using UglyToad.PdfPig.Tokens;

namespace Hub.AgentTools.Tests.Documents;

public sealed class BoundedPdfFilterProviderTests
{
    [Fact]
    public void AsciiTransportFiltersDecodeWithinTheSameBudget()
    {
        var provider = new BoundedPdfFilterProvider();

        var ascii85 = Assert.Single(provider.GetNamedFilters([NameToken.Ascii85Decode]));
        Assert.True(ascii85.IsSupported);
        Assert.Equal(new byte[4], ascii85.Decode(Encoding.ASCII.GetBytes("z~>"), DictionaryToken.Empty, provider, 0).ToArray());

        var asciiHex = Assert.Single(provider.GetNamedFilters([NameToken.AsciiHexDecode]));
        Assert.True(asciiHex.IsSupported);
        Assert.Equal(new byte[] { 0x34, 0x32 }, asciiHex.Decode(Encoding.ASCII.GetBytes("3432>"), DictionaryToken.Empty, provider, 0).ToArray());
    }

}


