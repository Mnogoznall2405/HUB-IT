using System.Buffers.Binary;
using System.Diagnostics;
using System.Net.Sockets;
using System.IO.Pipes;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Hub.AgentIsolation;
using Microsoft.Win32.SafeHandles;

if (args.Length == 0)
{
    return 2;
}

try
{
    switch (args[0])
    {
        case "write-file":
            RequireArgs(3);
            File.WriteAllText(args[1], args[2]);
            return 42;

        case "rename-path":
            RequireArgs(4);
            try
            {
                Directory.Move(args[1], args[2]);
                File.WriteAllText(args[3], "renamed");
                return 42;
            }
            catch (Exception exception)
            {
                File.WriteAllText(args[3] + ".error", exception.GetType().Name);
                return 1;
            }

        case "read-file":
            RequireArgs(3);
            File.WriteAllText(args[2], File.ReadAllText(args[1]));
            return 0;

        case "write-env":
            RequireArgs(3);
            File.WriteAllText(args[2], Environment.GetEnvironmentVariable(args[1]) ?? "<missing>");
            return 0;

        case "probe-file-handle":
        {
            RequireArgs(4);
            File.WriteAllText(args[2], "started");
            try
            {
                if (!ulong.TryParse(args[1], out var handleValue))
                {
                    File.WriteAllText(args[3], "parse-error");
                    return 2;
                }

                var rawHandle = unchecked((IntPtr)(long)handleValue);
                var objectType = GetFileType(rawHandle);
                if (objectType != 1)
                {
                    File.WriteAllText(args[3], "type:" + objectType + ":error:" + Marshal.GetLastWin32Error());
                    return 0;
                }

                if (!GetFileInformationByHandle(rawHandle, out var information))
                {
                    File.WriteAllText(args[3], "error:" + Marshal.GetLastWin32Error());
                    return 0;
                }

                File.WriteAllText(args[3], "file:" + information.VolumeSerialNumber.ToString("x") + ":" + information.FileIndexHigh.ToString("x") + ":" + information.FileIndexLow.ToString("x"));
                return 0;
            }
            catch (Exception exception)
            {
                File.WriteAllText(args[3], "exception:" + exception.GetType().Name + ":" + exception.Message);
                return 1;
            }
        }

        case "stderr-flood":
        {
            RequireArgs(2);
            var chunk = new byte[8192];
            Array.Fill(chunk, (byte)'x');
            using (var error = Console.OpenStandardError())
            {
                for (var index = 0; index < 32; index++)
                {
                    error.Write(chunk, 0, chunk.Length);
                    error.Flush();
                }
            }

            File.WriteAllText(args[1], "done");
            return 0;
        }

        case "pipe-frame-echo":
        {
            using var input = Console.OpenStandardInput();
            using var output = Console.OpenStandardOutput();
            while (TryReadFrame(input, out var type, out var streamId, out var payload))
            {
                WriteFrame(output, type, streamId, payload);
            }

            return 0;
        }

        case "pipe-echo":
        {
            var line = Console.In.ReadLine();
            Console.Error.WriteLine("stderr:" + line);
            Console.Out.WriteLine("pipe:" + line);
            Console.Out.Flush();
            return 0;
        }

        case "listen-sleep":
        {
            RequireArgs(4);
            try
            {
                using var listener = new TcpListener(System.Net.IPAddress.Loopback, int.Parse(args[1]));
                listener.Start();
                var actualPort = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
                File.WriteAllText(args[2], actualPort.ToString());
                Thread.Sleep(int.Parse(args[3]));
                return 0;
            }
            catch (Exception exception)
            {
                File.WriteAllText(args[2] + ".error", exception.ToString());
                return 1;
            }
        }

        case "spawn-listener-connect":
        {
            RequireArgs(4);
            var requestedPort = args[1];
            var readyFile = args[2];
            var marker = args[3];
            var startInfo = new ProcessStartInfo
            {
                FileName = Environment.ProcessPath ?? throw new InvalidOperationException("Process path is unavailable."),
                UseShellExecute = false,
            };
            startInfo.ArgumentList.Add("listen-sleep");
            startInfo.ArgumentList.Add(requestedPort);
            startInfo.ArgumentList.Add(readyFile);
            startInfo.ArgumentList.Add("10000");
            using var child = Process.Start(startInfo) ?? throw new InvalidOperationException("Listener child did not start.");
            var deadline = Environment.TickCount64 + 5000;
            while (!File.Exists(readyFile) && Environment.TickCount64 < deadline)
            {
                Thread.Sleep(25);
            }

            if (!File.Exists(readyFile))
            {
                var detail = File.Exists(readyFile + ".error") ? File.ReadAllText(readyFile + ".error") : "child exited: " + (child.HasExited ? child.ExitCode.ToString() : "no");
                File.WriteAllText(marker + ".error", "listener readiness file was not written: " + detail);
                return 3;
            }

            var port = int.Parse(File.ReadAllText(readyFile));
            using var client = new TcpClient();
            var connectTask = client.ConnectAsync(System.Net.IPAddress.Loopback, port);
            if (!connectTask.Wait(1500))
            {
                File.WriteAllText(marker + ".error", "same-container loopback connect timed out");
                return 4;
            }

            connectTask.GetAwaiter().GetResult();
            File.WriteAllText(marker, "same-container-connected");
            return 0;
        }

        case "connect-write":
        {
            RequireArgs(5);
            using var client = new TcpClient();
            var connectTask = client.ConnectAsync(args[1], int.Parse(args[2]));
            if (!connectTask.Wait(int.Parse(args[3])))
            {
                return 1;
            }

            connectTask.GetAwaiter().GetResult();
            File.WriteAllText(args[4], "connected");
            return 0;
        }

        case "spawn-child-write":
        {
            RequireArgs(2);
            var marker = args[1];
            var startInfo = new ProcessStartInfo
            {
                FileName = Environment.ProcessPath ?? throw new InvalidOperationException("Process path is unavailable."),
                UseShellExecute = false,
            };
            startInfo.ArgumentList.Add("write-file");
            startInfo.ArgumentList.Add(marker);
            startInfo.ArgumentList.Add("child-ran");
            try
            {
                using var child = Process.Start(startInfo);
                child?.WaitForExit(5000);
                if (!File.Exists(marker))
                {
                    File.WriteAllText(marker + ".parent-error", "child exited " + (child?.HasExited == true ? child.ExitCode.ToString() : "without exit"));
                }

                return File.Exists(marker) ? 0 : 3;
            }
            catch (Exception exception)
            {
                File.WriteAllText(marker + ".parent-error", exception.ToString());
                return 4;
            }
        }

        case "allocate-megabytes":
        {
            RequireArgs(3);
            var megabytes = int.Parse(args[1]);
            var bytes = new byte[checked(megabytes * 1024 * 1024)];
            for (var offset = 0; offset < bytes.Length; offset += 4096)
            {
                bytes[offset] = 1;
            }

            File.WriteAllText(args[2], "allocation-survived");
            return bytes.Length == 0 ? 4 : 0;
        }

        case "busy-write":
        {
            RequireArgs(3);
            var milliseconds = int.Parse(args[1]);
            var deadline = Environment.TickCount64 + milliseconds;
            var value = 0UL;
            while (Environment.TickCount64 < deadline)
            {
                value++;
            }

            File.WriteAllText(args[2], $"busy-survived-{value}");
            return 0;
        }

        case "probe-pipe-connect":
        {
            RequireArgs(3);
            try
            {
                using var pipeClient = new NamedPipeClientStream(".", args[1], PipeDirection.InOut, PipeOptions.None);
                pipeClient.Connect(1_000);
                File.WriteAllText(args[2], "connected");
                return 0;
            }
            catch (Exception exception)
            {
                File.WriteAllText(args[2], exception.GetType().Name + ":" + exception.HResult);
                return 24;
            }
        }

        case "probe-create-pipe-instance":
        {
            RequireArgs(3);
            try
            {
                using var rogue = new NamedPipeServerStream(args[1], PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                File.WriteAllText(args[2], "created");
                return 0;
            }
            catch (Exception exception)
            {
                File.WriteAllText(args[2], exception.GetType().Name + ":" + exception.HResult);
                return 25;
            }
        }

        case "brokered-ocr-invoke":
        {
            RequireArgs(5);
            var outcome = InvokeBrokeredOcr(
                args[1],
                args[2],
                int.Parse(args[4]),
                args.Length > 5 ? args[5] : null,
                args.Length > 6 ? args[6] : null);
            File.WriteAllText(args[3], outcome);
            return 0;
        }

        case "--pdf":
        case "fake-ocr-worker":
        {
            var outPath = "";
            var pages = "1";
            for (var index = 1; index + 1 < args.Length; index++)
            {
                if (args[index] == "--out") outPath = args[index + 1];
                if (args[index] == "--pages") pages = args[index + 1];
            }
            if (outPath.Length == 0) return 2;
            var page = int.Parse(pages.Split(',')[0]);
            File.WriteAllText(outPath, "{\"page\":" + page + ",\"method\":\"ocr\",\"partial\":false,\"text\":\"fake brokered ocr\",\"warnings\":[]}\n");
            return 0;
        }

        case "sleep-ms":
            RequireArgs(2);
            Thread.Sleep(int.Parse(args[1]));
            return 0;

        case "spawn-sleeping-child":
        {
            RequireArgs(2);
            var startInfo = new ProcessStartInfo
            {
                FileName = Environment.ProcessPath ?? throw new InvalidOperationException("Process path is unavailable."),
                UseShellExecute = false,
            };
            startInfo.ArgumentList.Add("sleep-ms");
            startInfo.ArgumentList.Add("30000");
            var child = Process.Start(startInfo) ?? throw new InvalidOperationException("Child did not start.");
            File.WriteAllText(args[1], child.Id.ToString());
            child.Dispose();
            return 0;
        }

        default:
            return 2;
    }
}
catch
{
    return 1;
}

[DllImport("kernel32.dll", SetLastError = true)]
static extern uint GetFileType(IntPtr hFile);

[DllImport("kernel32.dll", SetLastError = true)]
static extern bool GetFileInformationByHandle(IntPtr hFile, out ByHandleFileInformation lpFileInformation);

string InvokeBrokeredOcr(string pipeName, string inputPath, int timeoutMs, string? expectedHash = null, string? pagesSpec = null)
{
    try
    {
        var input = File.ReadAllBytes(inputPath);
        var hash = string.IsNullOrEmpty(expectedHash) ? Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant() : expectedHash;
        var pages = (pagesSpec ?? "1")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(int.Parse)
            .ToArray();
        var result = BrokeredOcrPipeClient.InvokeAsync(
            pipeName,
            input,
            hash,
            pages,
            "fast",
            timeoutMs,
            CancellationToken.None).GetAwaiter().GetResult();
        return "ok:" + result.WorkerExitCode + ":" + result.OutputBytes.Length;
    }
    catch (BrokeredOcrException exception)
    {
        return "brokered:" + exception.Code;
    }
    catch (Exception exception)
    {
        var native = (exception as IOException)?.InnerException as Win32Exception;
        return "error:" + exception.GetType().Name + ":" + exception.HResult +
            (native is null ? "" : ":native" + native.NativeErrorCode);
    }
}

void RequireArgs(int count)
{
    if (args.Length < count)
    {
        throw new ArgumentException("Insufficient arguments.");
    }
}


bool TryReadFrame(Stream stream, out byte type, out uint streamId, out byte[] payload)
{
    type = 0;
    streamId = 0;
    payload = [];
    var lengthBytes = new byte[4];
    var first = stream.Read(lengthBytes, 0, 1);
    if (first == 0)
    {
        return false;
    }

    ReadExact(stream, lengthBytes, 1, 3);
    var frameBytes = BinaryPrimitives.ReadUInt32LittleEndian(lengthBytes);
    if (frameBytes < 5 || frameBytes > 1024 * 1024)
    {
        throw new InvalidDataException("Invalid frame length.");
    }

    var body = new byte[frameBytes];
    ReadExact(stream, body, 0, body.Length);
    type = body[0];
    streamId = BinaryPrimitives.ReadUInt32LittleEndian(body.AsSpan(1, 4));
    payload = body[5..];
    return true;
}

void WriteFrame(Stream stream, byte type, uint streamId, byte[] payload)
{
    var frameBytes = checked(5 + payload.Length);
    var header = new byte[9];
    BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(0, 4), (uint)frameBytes);
    header[4] = type;
    BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(5, 4), streamId);
    stream.Write(header, 0, header.Length);
    stream.Write(payload, 0, payload.Length);
    stream.Flush();
}

void ReadExact(Stream stream, byte[] buffer, int offset, int count)
{
    while (count > 0)
    {
        var read = stream.Read(buffer, offset, count);
        if (read == 0)
        {
            throw new EndOfStreamException();
        }

        offset += read;
        count -= read;
    }
}

[StructLayout(LayoutKind.Sequential)]
struct ByHandleFileInformation
{
    public uint FileAttributes;
    public uint CreationTimeLow;
    public uint CreationTimeHigh;
    public uint LastAccessTimeLow;
    public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow;
    public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
}
