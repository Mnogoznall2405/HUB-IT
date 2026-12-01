using System.Buffers;
using System.IO.Compression;
using System.Runtime.InteropServices;
using UglyToad.PdfPig.Filters;
using UglyToad.PdfPig.Tokens;

namespace Hub.AgentTools.Documents;

public sealed class BoundedPdfFilterProvider : BaseFilterProvider
{
    internal const int MaxDecodedStreamBytes = 32 * 1024 * 1024;
    internal const long MaxTotalDecodedBytes = 128L * 1024 * 1024;

    public BoundedPdfFilterProvider()
        : base(CreateFilters())
    {
    }

    private static Dictionary<string, IFilter> CreateFilters()
    {
        var defaults = DefaultFilterProvider.Instance.GetAllFilters().ToDictionary(filter => filter.GetType().Name);
        var result = new Dictionary<string, IFilter>();

        void Add(NameToken name, IFilter filter) => result[name.Data] = filter;
        void AddPair(NameToken name, NameToken abbreviation, IFilter filter)
        {
            Add(name, filter);
            Add(abbreviation, filter);
        }

        var rejectedAsciiTransport = new RejectedCompressionFilter();
        AddPair(NameToken.Ascii85Decode, NameToken.Ascii85DecodeAbbreviation, rejectedAsciiTransport);
        AddPair(NameToken.AsciiHexDecode, NameToken.AsciiHexDecodeAbbreviation, rejectedAsciiTransport);
        AddPair(NameToken.DctDecode, NameToken.DctDecodeAbbreviation, defaults[nameof(DctDecodeFilter)]);

        var budget = new DecodeBudget();
        var flate = new BoundedFlateFilter(budget);
        AddPair(NameToken.FlateDecode, NameToken.FlateDecodeAbbreviation, flate);

        var runLength = new BoundedRunLengthFilter(budget);
        AddPair(NameToken.RunLengthDecode, NameToken.RunLengthDecodeAbbreviation, runLength);

        var rejectedCompression = new RejectedCompressionFilter();
        AddPair(NameToken.CcittfaxDecode, NameToken.CcittfaxDecodeAbbreviation, rejectedCompression);
        Add(NameToken.Jbig2Decode, rejectedCompression);
        Add(NameToken.JpxDecode, rejectedCompression);
        AddPair(NameToken.LzwDecode, NameToken.LzwDecodeAbbreviation, rejectedCompression);
        Add(NameToken.BrotliDecode, rejectedCompression);
        return result;
    }

    private static void RejectPredictors(DictionaryToken streamDictionary, int filterIndex, string filterName)
    {
        var parameters = DecodeParameterResolver.GetFilterParameters(streamDictionary, filterIndex);
        if (parameters.Data.Count != 0)
        {
            throw new NotSupportedException($"{filterName} streams with predictor parameters are not supported by the bounded document parser.");
        }
    }

    private static MemoryStream AsReadOnlyMemoryStream(Memory<byte> input)
    {
        if (MemoryMarshal.TryGetArray((ReadOnlyMemory<byte>)input, out var segment) && segment.Array is not null)
        {
            return new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false);
        }

        return new MemoryStream(input.ToArray(), writable: false);
    }
    private sealed class DecodeBudget
    {
        private long totalBytes;

        public void EnsureCanAdd(long streamBytes, long additionalBytes, string filterName)
        {
            if (streamBytes + additionalBytes > MaxDecodedStreamBytes)
            {
                throw new InvalidDataException($"{filterName} stream exceeds the {MaxDecodedStreamBytes} byte decoded-stream limit.");
            }

            var total = Interlocked.Add(ref totalBytes, additionalBytes);
            if (total > MaxTotalDecodedBytes)
            {
                throw new InvalidDataException($"PDF exceeds the {MaxTotalDecodedBytes} byte total decoded-stream limit.");
            }
        }
    }

    private sealed class BoundedFlateFilter : IFilter
    {
        private readonly DecodeBudget budget;

        public BoundedFlateFilter(DecodeBudget budget)
        {
            this.budget = budget;
        }

        public bool IsSupported => true;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            RejectPredictors(streamDictionary, filterIndex, "FlateDecode");
            using var inputStream = AsReadOnlyMemoryStream(input);
            using var deflate = new ZLibStream(inputStream, CompressionMode.Decompress, leaveOpen: false);
            using var output = new MemoryStream();
            var buffer = new byte[64 * 1024];
            while (true)
            {
                var read = deflate.Read(buffer, 0, buffer.Length);
                if (read == 0)
                {
                    break;
                }

                budget.EnsureCanAdd(output.Length, read, "FlateDecode");
                output.Write(buffer, 0, read);
            }

            return output.ToArray();
        }
    }

    private sealed class BoundedRunLengthFilter : IFilter
    {
        private readonly DecodeBudget budget;

        public BoundedRunLengthFilter(DecodeBudget budget)
        {
            this.budget = budget;
        }

        public bool IsSupported => true;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            RejectPredictors(streamDictionary, filterIndex, "RunLengthDecode");
            using var output = new MemoryStream();
            var inputSpan = input.Span;
            var index = 0;
            while (index < input.Length)
            {
                var runLength = inputSpan[index++];
                if (runLength == 128)
                {
                    break;
                }

                if (runLength <= 127)
                {
                    var literalLength = runLength + 1;
                    if (index + literalLength > input.Length)
                    {
                        throw new InvalidDataException("Truncated RunLengthDecode literal run.");
                    }

                    budget.EnsureCanAdd(output.Length, literalLength, "RunLengthDecode");
                    output.Write(inputSpan.Slice(index, literalLength));
                    index += literalLength;
                    continue;
                }

                if (index >= input.Length)
                {
                    throw new InvalidDataException("Truncated RunLengthDecode repeated run.");
                }

                var repeatLength = 257 - runLength;
                budget.EnsureCanAdd(output.Length, repeatLength, "RunLengthDecode");
                var value = inputSpan[index++];
                for (var repeat = 0; repeat < repeatLength; repeat++)
                {
                    output.WriteByte(value);
                }
            }

            return output.ToArray();
        }
    }

    private sealed class RejectedCompressionFilter : IFilter
    {
        public bool IsSupported => false;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            throw new NotSupportedException("ASCII85Decode, ASCIIHexDecode, CCITT, JBIG2, JPX, LZWDecode and BrotliDecode are disabled until a bounded decoder is available.");
        }
    }
}





