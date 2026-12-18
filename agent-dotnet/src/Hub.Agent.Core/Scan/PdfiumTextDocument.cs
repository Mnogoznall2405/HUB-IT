using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;

namespace Hub.Agent.Core.Scan;

internal sealed unsafe class PdfiumTextDocument : IDisposable
{
    internal static readonly object NativeSerialization = new();
    private static int _libraryReferences;

    private FileStream? _stream;
    private MemoryMappedFile? _map;
    private MemoryMappedViewAccessor? _view;
    private IntPtr _document;
    private byte* _pointer;
    private bool _pointerAcquired;
    private bool _libraryAcquired;
    private bool _disposed;
    private readonly int _numberOfPages;

    private PdfiumTextDocument(string path)
    {
        AcquireLibrary();
        _libraryAcquired = true;

        try
        {
            _stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.RandomAccess);
            var length = _stream.Length;
            if (length <= 0 || length > PdfWorker.MaxInputBytes)
            {
                throw new InvalidDataException("PDF input is empty or exceeds the worker input limit");
            }

            _map = MemoryMappedFile.CreateFromFile(
                _stream,
                mapName: null,
                capacity: 0,
                MemoryMappedFileAccess.Read,
                HandleInheritability.None,
                leaveOpen: true);
            _view = _map.CreateViewAccessor(0, length, MemoryMappedFileAccess.Read);
            _view.SafeMemoryMappedViewHandle.AcquirePointer(ref _pointer);
            _pointerAcquired = true;

            _document = FPDF_LoadMemDocument64((IntPtr)_pointer, (nuint)length, IntPtr.Zero);
            if (_document == IntPtr.Zero)
            {
                throw new InvalidDataException("PDFium could not load the document");
            }

            var pageCount = FPDF_GetPageCount(_document);
            if (pageCount < 0)
            {
                throw new InvalidDataException("PDFium returned an invalid page count");
            }

            _numberOfPages = pageCount;
        }
        catch
        {
            ReleaseResources();
            throw;
        }
    }

    public static PdfiumTextDocument Open(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            throw new ArgumentException("PDF path is empty", nameof(path));
        }

        return new PdfiumTextDocument(path);
    }

    public int NumberOfPages
    {
        get
        {
            ThrowIfDisposed();
            return _numberOfPages;
        }
    }

    public string GetText(int oneBasedPage, int limit, out bool truncated)
    {
        ThrowIfDisposed();
        if (limit < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limit));
        }

        if (oneBasedPage < 1 || oneBasedPage > _numberOfPages)
        {
            throw new ArgumentOutOfRangeException(nameof(oneBasedPage));
        }

        truncated = false;
        var page = FPDF_LoadPage(_document, oneBasedPage - 1);
        if (page == IntPtr.Zero)
        {
            throw new InvalidDataException("PDFium could not load a page");
        }

        try
        {
            var textPage = FPDFText_LoadPage(page);
            if (textPage == IntPtr.Zero)
            {
                throw new InvalidDataException("PDFium could not load page text");
            }

            try
            {
                var count = FPDFText_CountChars(textPage);
                if (count < 0)
                {
                    throw new InvalidDataException("PDFium returned an invalid character count");
                }

                var builder = new System.Text.StringBuilder(Math.Min(limit, 4096));
                for (var index = 0; index < count; index++)
                {
                    var code = FPDFText_GetUnicode(textPage, index);
                    if (code == 0)
                    {
                        continue;
                    }

                    if (code == '\r'
                        && index + 1 < count
                        && FPDFText_GetUnicode(textPage, index + 1) == '\n')
                    {
                        if (builder.Length + 1 > limit)
                        {
                            truncated = true;
                            break;
                        }

                        builder.Append('\n');
                        index++;
                        continue;
                    }

                    if (code is >= 0xD800 and <= 0xDBFF && index + 1 < count)
                    {
                        var low = FPDFText_GetUnicode(textPage, index + 1);
                        if (low is >= 0xDC00 and <= 0xDFFF)
                        {
                            code = (uint)char.ConvertToUtf32((char)code, (char)low);
                            index++;
                        }
                    }

                    var units = Utf16Units(code);
                    if (units == 0)
                    {
                        continue;
                    }

                    if (builder.Length + units > limit)
                    {
                        truncated = true;
                        break;
                    }

                    if (units == 1)
                    {
                        builder.Append((char)code);
                    }
                    else
                    {
                        builder.Append(char.ConvertFromUtf32((int)code));
                    }
                }

                return builder.ToString();
            }
            finally
            {
                FPDFText_ClosePage(textPage);
            }
        }
        finally
        {
            FPDF_ClosePage(page);
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        ReleaseResources();
    }

    private void ReleaseResources()
    {
        if (_document != IntPtr.Zero)
        {
            FPDF_CloseDocument(_document);
            _document = IntPtr.Zero;
        }

        if (_pointerAcquired)
        {
            _view?.SafeMemoryMappedViewHandle.ReleasePointer();
            _pointerAcquired = false;
            _pointer = null;
        }

        _view?.Dispose();
        _view = null;
        _map?.Dispose();
        _map = null;
        _stream?.Dispose();
        _stream = null;

        if (_libraryAcquired)
        {
            ReleaseLibrary();
            _libraryAcquired = false;
        }
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(PdfiumTextDocument));
        }
    }

    private static int Utf16Units(uint code)
    {
        if (code <= 0xD7FF || (code >= 0xE000 && code <= 0xFFFF))
        {
            return 1;
        }

        return code is > 0xFFFF and <= 0x10FFFF ? 2 : 0;
    }

    private static void AcquireLibrary()
    {
        lock (NativeSerialization)
        {
            if (_libraryReferences == 0)
            {
                FPDF_InitLibrary();
            }

            checked
            {
                _libraryReferences++;
            }
        }
    }

    private static void ReleaseLibrary()
    {
        lock (NativeSerialization)
        {
            if (_libraryReferences <= 0)
            {
                return;
            }

            _libraryReferences--;
            if (_libraryReferences == 0)
            {
                FPDF_DestroyLibrary();
            }
        }
    }

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern void FPDF_InitLibrary();

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern void FPDF_DestroyLibrary();

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern IntPtr FPDF_LoadMemDocument64(IntPtr dataBuffer, nuint size, IntPtr password);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern void FPDF_CloseDocument(IntPtr document);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern int FPDF_GetPageCount(IntPtr document);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern IntPtr FPDF_LoadPage(IntPtr document, int pageIndex);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern void FPDF_ClosePage(IntPtr page);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern IntPtr FPDFText_LoadPage(IntPtr page);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern void FPDFText_ClosePage(IntPtr textPage);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern int FPDFText_CountChars(IntPtr textPage);

    [DllImport("pdfium.dll", CallingConvention = CallingConvention.Winapi)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
    private static extern uint FPDFText_GetUnicode(IntPtr textPage, int index);
}
