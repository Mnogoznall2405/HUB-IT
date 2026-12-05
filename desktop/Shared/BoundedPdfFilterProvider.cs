using System.Buffers;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using UglyToad.PdfPig.Filters;
using UglyToad.PdfPig.Tokens;

namespace Hub.Shared.DocumentValidation;

public sealed class BoundedPdfFilterProvider : BaseFilterProvider
{
    internal const int MaxDecodedStreamBytes = 16 * 1024 * 1024;
    internal const long MaxTotalDecodedBytes = 32L * 1024 * 1024;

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

        var budget = new DecodeBudget();
        var ascii85 = new BoundedAscii85Filter(budget);
        AddPair(NameToken.Ascii85Decode, NameToken.Ascii85DecodeAbbreviation, ascii85);
        var asciiHex = new BoundedAsciiHexFilter(budget);
        AddPair(NameToken.AsciiHexDecode, NameToken.AsciiHexDecodeAbbreviation, asciiHex);
        AddPair(NameToken.DctDecode, NameToken.DctDecodeAbbreviation, defaults[nameof(DctDecodeFilter)]);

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

    private sealed class BoundedAsciiHexFilter : IFilter
    {
        private readonly DecodeBudget budget;

        public BoundedAsciiHexFilter(DecodeBudget budget)
        {
            this.budget = budget;
        }

        public bool IsSupported => true;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            using var output = new MemoryStream();
            var highNibble = -1;
            var ended = false;
            foreach (var value in input.Span)
            {
                if (ended)
                {
                    if (!IsPdfWhiteSpace(value)) throw new InvalidDataException("ASCIIHexDecode has non-whitespace data after the end marker.");
                    continue;
                }

                if (IsPdfWhiteSpace(value)) continue;
                if (value == (byte)'>')
                {
                    if (highNibble >= 0) WriteByte(output, (byte)(highNibble << 4));
                    ended = true;
                    continue;
                }

                var digit = value switch
                {
                    >= (byte)'0' and <= (byte)'9' => value - (byte)'0',
                    >= (byte)'a' and <= (byte)'f' => value - (byte)'a' + 10,
                    >= (byte)'A' and <= (byte)'F' => value - (byte)'A' + 10,
                    _ => -1,
                };
                if (digit < 0) throw new InvalidDataException("ASCIIHexDecode contains an invalid hexadecimal digit.");
                if (highNibble < 0)
                {
                    highNibble = digit;
                    continue;
                }

                WriteByte(output, (byte)((highNibble << 4) | digit));
                highNibble = -1;
            }

            if (!ended) throw new InvalidDataException("ASCIIHexDecode is missing its end marker.");
            return output.ToArray();

            void WriteByte(MemoryStream target, byte value)
            {
                budget.EnsureCanAdd(target.Length, 1, "ASCIIHexDecode");
                target.WriteByte(value);
            }
        }
    }

    private sealed class BoundedAscii85Filter : IFilter
    {
        private readonly DecodeBudget budget;

        public BoundedAscii85Filter(DecodeBudget budget)
        {
            this.budget = budget;
        }

        public bool IsSupported => true;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            using var output = new MemoryStream();
            var digits = new int[5];
            var count = 0;
            var ended = false;
            for (var index = 0; index < input.Length; index++)
            {
                var value = input.Span[index];
                if (ended)
                {
                    if (!IsPdfWhiteSpace(value)) throw new InvalidDataException("ASCII85Decode has non-whitespace data after the end marker.");
                    continue;
                }

                if (IsPdfWhiteSpace(value)) continue;
                if (value == (byte)'~' && index + 1 < input.Length && input.Span[index + 1] == (byte)'>')
                {
                    FlushPartial();
                    ended = true;
                    index++;
                    continue;
                }

                if (value == (byte)'z')
                {
                    if (count != 0) throw new InvalidDataException("ASCII85Decode zero shorthand is split across a group.");
                    budget.EnsureCanAdd(output.Length, 4, "ASCII85Decode");
                    output.WriteByte(0);
                    output.WriteByte(0);
                    output.WriteByte(0);
                    output.WriteByte(0);
                    continue;
                }

                var digit = value - (byte)'!';
                if (digit < 0 || digit > 84) throw new InvalidDataException("ASCII85Decode contains an invalid digit.");
                digits[count++] = digit;
                if (count == 5) FlushGroup(5);
            }

            if (!ended) throw new InvalidDataException("ASCII85Decode is missing its end marker.");
            return output.ToArray();

            void FlushPartial()
            {
                if (count == 0) return;
                if (count == 1) throw new InvalidDataException("ASCII85Decode ends with a single-digit partial group.");
                FlushGroup(count);
            }

            void FlushGroup(int groupLength)
            {
                ulong value = 0;
                for (var position = 0; position < 5; position++)
                {
                    value = value * 85 + (ulong)(position < groupLength ? digits[position] : 84);
                }
                if (value > uint.MaxValue) throw new InvalidDataException("ASCII85Decode group exceeds 32 bits.");

                var byteCount = groupLength == 5 ? 4 : groupLength - 1;
                budget.EnsureCanAdd(output.Length, byteCount, "ASCII85Decode");
                Span<byte> bytes = stackalloc byte[4];
                bytes[0] = (byte)(value >> 24);
                bytes[1] = (byte)(value >> 16);
                bytes[2] = (byte)(value >> 8);
                bytes[3] = (byte)value;
                output.Write(bytes[..byteCount]);
                count = 0;
            }
        }
    }

    private static bool IsPdfWhiteSpace(byte value) => value is 0 or 9 or 10 or 12 or 13 or 32;

    private sealed class RejectedCompressionFilter : IFilter
    {
        public bool IsSupported => false;

        public Memory<byte> Decode(Memory<byte> input, DictionaryToken streamDictionary, IFilterProvider filterProvider, int filterIndex)
        {
            throw new NotSupportedException("CCITT, JBIG2, JPX, LZWDecode and BrotliDecode are disabled until a bounded decoder is available.");
        }
    }
}





