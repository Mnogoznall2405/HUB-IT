using System.Runtime.InteropServices;

namespace Hub.Documents.Pdf;

// Experimental direct PDFium renderer (HUB_OCR_DIRECTRENDER=1): renders a page
// straight into caller-provided pinned memory, eliminating the SKBitmap layer
// from the pixel chain. Byte-exactness against the PDFtoImage path is verified
// by the differential harness before any production consideration — the flag
// stays opt-in until then. Semantics replicated from PDFtoImage 5.3.0 internals:
// flags=0 (defaults: annotations/grayscale off, full anti-aliasing), rotate=0
// (the pipeline handles orientation itself), opaque white background, BGRA
// pixel format, size = truncate((float)(pagePt * dpi / 72f)).
internal static class PdfiumDirect
{
    // ---- FPDF_FILEACCESS ABI (fpdfview.h, stable since 2014) ----
    // Windows x64: unsigned long is 4 bytes; pointers are 8 bytes.
    // layout: [0..4) m_FileLen u32, [4..8) pad, [8..16) m_GetBlock fnptr, [16..24) m_Param ptr
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int GetBlockDelegate(IntPtr param, uint position, IntPtr buffer, uint size);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr FPDF_LoadCustomDocument(ref FPDF_FILEACCESS_LAYOUT access, IntPtr password);

    // struct passed by ref as raw memory; layout controlled explicitly
    [StructLayout(LayoutKind.Sequential, Pack = 8)]
    private struct FPDF_FILEACCESS_LAYOUT
    {
        public uint FileLen;
        public uint Pad;
        public IntPtr GetBlock;
        public IntPtr Param;
    }

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr FPDF_LoadPage(IntPtr document, int pageIndex);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern void FPDF_ClosePage(IntPtr page);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern void FPDF_CloseDocument(IntPtr document);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern int FPDF_GetPageSizeByIndex(IntPtr document, int pageIndex, out double width, out double height);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr FPDFBitmap_CreateEx(int width, int height, int format, IntPtr firstScan, int stride);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern int FPDFBitmap_FillRect(IntPtr bitmap, int left, int top, int width, int height, uint color);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern void FPDF_RenderPageBitmap(IntPtr bitmap, IntPtr page, int startX, int startY, int sizeX, int sizeY, int rotate, int flags);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern void FPDFBitmap_Destroy(IntPtr bitmap);

    [DllImport("pdfium", CallingConvention = CallingConvention.Cdecl)]
    private static extern void FPDF_InitLibrary();

    private const int FPDFBitmapFormatBgra = 4; // FPDFBitmap_BGRA — matches PDFtoImage's choice

    private static int _initDone;

    public static bool IsAvailable
    {
        get
        {
            try
            {
                EnsureInit();
                return true;
            }
            catch
            {
                return false;
            }
        }
    }

    private static void EnsureInit()
    {
        if (Interlocked.Exchange(ref _initDone, 1) == 0)
            FPDF_InitLibrary();
    }

    /// <summary>
    /// Render page <paramref name="pageIndex"/> at <paramref name="dpi"/> into
    /// <paramref name="destBgra"/> (pinned for the duration) as BGRA, stride width*4.
    /// Returns (width, height) actually rendered, matching PDFtoImage's truncation math.
    /// </summary>
    public static (int Width, int Height) RenderPageBgraInto(
        Stream pdfStream, int pageIndex, double dpi, byte[] destBgra, int destLenBytes)
        => RenderPageInto(pdfStream, pageIndex, dpi, destBgra, destLenBytes, FPDFBitmapFormatBgra, 4);

    // experimental: pdfium BGR format renders 3 bytes per pixel directly — if the
    // bit-identity probe passes, the BGRA->BGR compaction copy can be eliminated
    public static (int Width, int Height) RenderPageBgrInto(
        Stream pdfStream, int pageIndex, double dpi, byte[] destBgr, int destLenBytes)
        => RenderPageInto(pdfStream, pageIndex, dpi, destBgr, destLenBytes, FPDFBitmapFormatBgr, 3);

    private const int FPDFBitmapFormatBgr = 2;

    // single-call render with internal allocation: one document open per page.
    // The rent factory receives the exact byte count (w*h*3) and returns the
    // destination plane — caller wires it to the engine pool for zero-copy adoption.
    public static (byte[] Plane, int Width, int Height) RenderPageBgrRented(
        Stream pdfStream, int pageIndex, double dpi, Func<int, byte[]> rent, Action<byte[]> returnBack)
    {
        EnsureInit();
        long streamLen = pdfStream.Length;
        if (streamLen > uint.MaxValue)
            throw new InvalidDataException("pdf too large for direct render file-access");

        GetBlockDelegate getBlock = (param, position, buffer, size) =>
        {
            var stream = (Stream)GCHandle.FromIntPtr(param).Target!;
            long remaining = stream.Length - position;
            int toRead = (int)Math.Min(size, Math.Max(0, remaining));
            if (toRead <= 0)
                return 0;
            stream.Position = position;
            unsafe { var span = new Span<byte>((void*)buffer, toRead); return stream.Read(span); }
        };
        var access = new FPDF_FILEACCESS_LAYOUT
        {
            FileLen = (uint)streamLen,
            Pad = 0,
            GetBlock = Marshal.GetFunctionPointerForDelegate(getBlock),
        };
        var streamHandle = GCHandle.Alloc(pdfStream);
        access.Param = GCHandle.ToIntPtr(streamHandle);

        IntPtr doc = IntPtr.Zero, page = IntPtr.Zero, bitmap = IntPtr.Zero;
        GCHandle pin = default;
        byte[]? plane = null;
        try
        {
            doc = FPDF_LoadCustomDocument(ref access, IntPtr.Zero);
            if (doc == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDF_LoadCustomDocument failed");
            if (FPDF_GetPageSizeByIndex(doc, pageIndex, out double pwPt, out double phPt) == 0)
                throw new InvalidDataException("pdfium direct: page size query failed");

            // PDFtoImage sizing semantics EXACTLY: width *= dpiX / 72f evaluates the
            // division first — float math is not associative and the order decides
            // off-by-one truncation on some page sizes (bit-identity depends on it)
            int w = (int)((float)pwPt * ((float)dpi / 72f));
            int h = (int)((float)phPt * ((float)dpi / 72f));
            if (w <= 0 || h <= 0)
                throw new InvalidDataException($"pdfium direct: degenerate render size {w}x{h}");
            long need = (long)w * h * 3;
            if (need > int.MaxValue)
                throw new InvalidDataException($"pdfium direct: render {w}x{h} exceeds plane limits");

            plane = rent((int)need);
            if (plane.Length < need)
                throw new InvalidDataException("pdfium direct: rent factory returned undersized plane");

            page = FPDF_LoadPage(doc, pageIndex);
            if (page == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDF_LoadPage failed");

            pin = GCHandle.Alloc(plane, GCHandleType.Pinned);
            bitmap = FPDFBitmap_CreateEx(w, h, FPDFBitmapFormatBgr, pin.AddrOfPinnedObject(), w * 3);
            if (bitmap == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDFBitmap_CreateEx failed");
            if (FPDFBitmap_FillRect(bitmap, 0, 0, w, h, 0xFFFFFFFF) == 0)
                throw new InvalidOperationException("pdfium direct: fillrect failed");

            // ceiling-sized render region inside truncated bitmap — PDFtoImage semantics
            int renderW = (int)Math.Ceiling((float)pwPt * ((float)dpi / 72f));
            int renderH = (int)Math.Ceiling((float)phPt * ((float)dpi / 72f));
            FPDF_RenderPageBitmap(bitmap, page, 0, 0, renderW, renderH, 0, 0);
            var result = (plane, w, h);
            plane = null; // ownership transfers to caller on success
            return result;
        }
        finally
        {
            if (bitmap != IntPtr.Zero) FPDFBitmap_Destroy(bitmap);
            if (pin.IsAllocated) pin.Free();
            if (page != IntPtr.Zero) FPDF_ClosePage(page);
            if (doc != IntPtr.Zero) FPDF_CloseDocument(doc);
            if (streamHandle.IsAllocated) streamHandle.Free();
            if (plane != null) returnBack(plane); // render failed after rent — no leak
            GC.KeepAlive(getBlock);
        }
    }

    private static unsafe (int Width, int Height) RenderPageInto(
        Stream pdfStream, int pageIndex, double dpi, byte[] destBgra, int destLenBytes, int format, int bytesPerPixel)
    {
        EnsureInit();
        long streamLen = pdfStream.Length;
        if (streamLen > uint.MaxValue)
            throw new InvalidDataException("pdf too large for direct render file-access");

        GetBlockDelegate getBlock = (param, position, buffer, size) =>
        {
            var stream = (Stream)GCHandle.FromIntPtr(param).Target!;
            long remaining = stream.Length - position;
            int toRead = (int)Math.Min(size, Math.Max(0, remaining));
            if (toRead <= 0)
                return 0;
            stream.Position = position;
            // pdfium expects the buffer fully populated; partial reads return what was read
            var span = new Span<byte>((void*)buffer, toRead);
            return stream.Read(span);
        };

        var access = new FPDF_FILEACCESS_LAYOUT
        {
            FileLen = (uint)streamLen,
            Pad = 0,
            GetBlock = Marshal.GetFunctionPointerForDelegate(getBlock),
            Param = GCHandle.ToIntPtr(GCHandle.Alloc(pdfStream)),
        };
        GCHandle streamHandle = GCHandle.FromIntPtr(access.Param);
        // NB: delegate kept alive by local reference through the render scope

        IntPtr doc = IntPtr.Zero, page = IntPtr.Zero, bitmap = IntPtr.Zero;
        GCHandle pin = default;
        try
        {
            doc = FPDF_LoadCustomDocument(ref access, IntPtr.Zero);
            if (doc == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDF_LoadCustomDocument failed");

            if (FPDF_GetPageSizeByIndex(doc, pageIndex, out double pwPt, out double phPt) == 0)
                throw new InvalidDataException("pdfium direct: page size query failed");

            // PDFtoImage sizing semantics: float math then truncation
            int w = (int)((float)pwPt * ((float)dpi / 72f));
            int h = (int)((float)phPt * ((float)dpi / 72f));
            if (w <= 0 || h <= 0)
                throw new InvalidDataException($"pdfium direct: degenerate render size {w}x{h}");
            long need = (long)w * h * bytesPerPixel;
            if (need > destLenBytes)
                throw new InvalidDataException($"pdfium direct: destination {destLenBytes} too small for {w}x{h} format{format} ({need})");

            page = FPDF_LoadPage(doc, pageIndex);
            if (page == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDF_LoadPage failed");

            pin = GCHandle.Alloc(destBgra, GCHandleType.Pinned);
            IntPtr pixels = pin.AddrOfPinnedObject();
            bitmap = FPDFBitmap_CreateEx(w, h, format, pixels, w * bytesPerPixel);
            if (bitmap == IntPtr.Zero)
                throw new InvalidDataException("pdfium direct: FPDFBitmap_CreateEx failed");

            // opaque white — alpha 255 keeps the downstream premultiply step unnecessary
            if (FPDFBitmap_FillRect(bitmap, 0, 0, w, h, 0xFFFFFFFF) == 0)
                throw new InvalidOperationException("pdfium direct: fillrect failed");

            // PDFtoImage render-bounds semantics: the page is scaled into a
            // CEILING-sized region while the bitmap dimensions are truncated —
            // PDFium clips the overflow. Sub-pixel scale fidelity depends on this
            // distinction (bit-identity probe caught +/-1 AA differences otherwise).
            int renderW = (int)Math.Ceiling((float)pwPt * ((float)dpi / 72f));
            int renderH = (int)Math.Ceiling((float)phPt * ((float)dpi / 72f));
            FPDF_RenderPageBitmap(bitmap, page, 0, 0, renderW, renderH, 0, 0);
            return (w, h);
        }
        finally
        {
            if (bitmap != IntPtr.Zero) FPDFBitmap_Destroy(bitmap);
            if (pin.IsAllocated) pin.Free();
            if (page != IntPtr.Zero) FPDF_ClosePage(page);
            if (doc != IntPtr.Zero) FPDF_CloseDocument(doc);
            if (streamHandle.IsAllocated) streamHandle.Free();
            GC.KeepAlive(getBlock);
        }
    }

    // single native document handle across all pages of one document: eliminates
    // per-page xref/object re-parsing (P0 investigation item). Owns its stream for
    // the session lifetime; pages render sequentially through the same session.
    internal sealed class Session : IDisposable
    {
        private readonly Stream _stream;
        private readonly IntPtr _doc;
        private readonly GCHandle _streamHandle;
        private readonly GetBlockDelegate _getBlock; // keeps the delegate alive

        private Session(Stream stream, IntPtr doc, GCHandle streamHandle, GetBlockDelegate getBlock)
        {
            _stream = stream;
            _doc = doc;
            _streamHandle = streamHandle;
            _getBlock = getBlock;
        }

        public static Session Open(Stream pdfStream)
        {
            EnsureInit();
            long streamLen = pdfStream.Length;
            if (streamLen > uint.MaxValue)
                throw new InvalidDataException("pdf too large for direct render file-access");
            GetBlockDelegate getBlock = (param, position, buffer, size) =>
            {
                var stream = (Stream)GCHandle.FromIntPtr(param).Target!;
                long remaining = stream.Length - position;
                int toRead = (int)Math.Min(size, Math.Max(0, remaining));
                if (toRead <= 0)
                    return 0;
                stream.Position = position;
                unsafe { var span = new Span<byte>((void*)buffer, toRead); return stream.Read(span); }
            };
            var access = new FPDF_FILEACCESS_LAYOUT
            {
                FileLen = (uint)streamLen,
                Pad = 0,
                GetBlock = Marshal.GetFunctionPointerForDelegate(getBlock),
            };
            var streamHandle = GCHandle.Alloc(pdfStream);
            access.Param = GCHandle.ToIntPtr(streamHandle);
            IntPtr doc = FPDF_LoadCustomDocument(ref access, IntPtr.Zero);
            if (doc == IntPtr.Zero)
            {
                if (streamHandle.IsAllocated) streamHandle.Free();
                GC.KeepAlive(getBlock);
                throw new InvalidDataException("pdfium direct: FPDF_LoadCustomDocument failed");
            }
            return new Session(pdfStream, doc, streamHandle, getBlock);
        }

        public (byte[] Plane, int Width, int Height) RenderPage(
            int pageIndex, double dpi, Func<int, byte[]> rent, Action<byte[]> returnBack)
        {
            IntPtr page = IntPtr.Zero, bitmap = IntPtr.Zero;
            GCHandle pin = default;
            byte[]? plane = null;
            try
            {
                if (FPDF_GetPageSizeByIndex(_doc, pageIndex, out double pwPt, out double phPt) == 0)
                    throw new InvalidDataException("pdfium direct: page size query failed");
                int w = (int)((float)pwPt * ((float)dpi / 72f));
                int h = (int)((float)phPt * ((float)dpi / 72f));
                if (w <= 0 || h <= 0)
                    throw new InvalidDataException($"pdfium direct: degenerate render size {w}x{h}");
                long need = (long)w * h * 3;
                if (need > int.MaxValue)
                    throw new InvalidDataException($"pdfium direct: render {w}x{h} exceeds plane limits");
                plane = rent((int)need);
                if (plane.Length < need)
                    throw new InvalidDataException("pdfium direct: rent factory returned undersized plane");

                page = FPDF_LoadPage(_doc, pageIndex);
                if (page == IntPtr.Zero)
                    throw new InvalidDataException("pdfium direct: FPDF_LoadPage failed");
                pin = GCHandle.Alloc(plane, GCHandleType.Pinned);
                bitmap = FPDFBitmap_CreateEx(w, h, FPDFBitmapFormatBgr, pin.AddrOfPinnedObject(), w * 3);
                if (bitmap == IntPtr.Zero)
                    throw new InvalidDataException("pdfium direct: FPDFBitmap_CreateEx failed");
                if (FPDFBitmap_FillRect(bitmap, 0, 0, w, h, 0xFFFFFFFF) == 0)
                    throw new InvalidOperationException("pdfium direct: fillrect failed");
                int renderW = (int)Math.Ceiling((float)pwPt * ((float)dpi / 72f));
                int renderH = (int)Math.Ceiling((float)phPt * ((float)dpi / 72f));
                FPDF_RenderPageBitmap(bitmap, page, 0, 0, renderW, renderH, 0, 0);
                var result = (plane, w, h);
                plane = null;
                return result;
            }
            finally
            {
                if (bitmap != IntPtr.Zero) FPDFBitmap_Destroy(bitmap);
                if (pin.IsAllocated) pin.Free();
                if (page != IntPtr.Zero) FPDF_ClosePage(page);
                if (plane != null) returnBack(plane);
            }
        }

        public void Dispose()
        {
            if (_doc != IntPtr.Zero) FPDF_CloseDocument(_doc);
            if (_streamHandle.IsAllocated) _streamHandle.Free();
            _stream.Dispose();
            GC.KeepAlive(_getBlock);
        }
    }

}
