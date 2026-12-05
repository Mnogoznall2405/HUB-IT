using System.Reflection;
using PdfSharp.Fonts;

namespace Hub.AgentTools.Documents;

/// <summary>
/// Resolves the bundled OFL-licensed Noto Sans fonts used for deterministic offline PDF generation.
/// </summary>
public sealed class EmbeddedUnicodeFontResolver : IFontResolver
{
    private const string RegularFaceName = "HubAgentTools.NotoSans.Regular";
    private const string BoldFaceName = "HubAgentTools.NotoSans.Bold";
    private static readonly Assembly ResourceAssembly = typeof(EmbeddedUnicodeFontResolver).Assembly;
    private readonly object _sync = new();
    private byte[]? _regular;
    private byte[]? _bold;

    public FontResolverInfo? ResolveTypeface(string familyName, bool bold, bool italic)
    {
        if (!IsSupportedFamily(familyName))
        {
            return null;
        }

        return new FontResolverInfo(bold ? BoldFaceName : RegularFaceName, mustSimulateBold: false, mustSimulateItalic: italic);
    }

    public byte[]? GetFont(string faceName)
    {
        return faceName switch
        {
            RegularFaceName => LoadFont(ref _regular, "NotoSans-Regular.ttf"),
            BoldFaceName => LoadFont(ref _bold, "NotoSans-Bold.ttf"),
            _ => null,
        };
    }

    private static bool IsSupportedFamily(string familyName)
    {
        return familyName.Trim().Equals("Noto Sans", StringComparison.OrdinalIgnoreCase)
            || familyName.Trim().Equals("Segoe UI", StringComparison.OrdinalIgnoreCase)
            || familyName.Trim().Equals("Arial", StringComparison.OrdinalIgnoreCase)
            || familyName.Trim().Equals("Tahoma", StringComparison.OrdinalIgnoreCase);
    }

    private byte[] LoadFont(ref byte[]? cache, string fileName)
    {
        if (cache is not null)
        {
            return cache;
        }

        lock (_sync)
        {
            if (cache is not null)
            {
                return cache;
            }

            var resourceName = ResourceAssembly.GetManifestResourceNames()
                .FirstOrDefault(name => name.EndsWith(".Fonts." + fileName, StringComparison.Ordinal));
            if (resourceName is null)
            {
                throw new DocumentToolException($"Embedded Unicode font '{fileName}' is missing from Hub.AgentTools.");
            }

            using var stream = ResourceAssembly.GetManifestResourceStream(resourceName)
                ?? throw new DocumentToolException($"Embedded Unicode font '{fileName}' could not be opened.");
            using var memory = new MemoryStream();
            stream.CopyTo(memory);
            cache = memory.ToArray();
            return cache;
        }
    }
}
