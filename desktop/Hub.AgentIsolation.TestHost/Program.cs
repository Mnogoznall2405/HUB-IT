using System.Diagnostics;
using System.Net.Sockets;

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

        case "read-file":
            RequireArgs(3);
            File.WriteAllText(args[2], File.ReadAllText(args[1]));
            return 0;

        case "write-env":
            RequireArgs(3);
            File.WriteAllText(args[2], Environment.GetEnvironmentVariable(args[1]) ?? "<missing>");
            return 0;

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
                File.WriteAllText(args[2], "listening");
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
            var port = args[1];
            var readyFile = args[2];
            var marker = args[3];
            var startInfo = new ProcessStartInfo
            {
                FileName = Environment.ProcessPath ?? throw new InvalidOperationException("Process path is unavailable."),
                UseShellExecute = false,
            };
            startInfo.ArgumentList.Add("listen-sleep");
            startInfo.ArgumentList.Add(port);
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

            using var client = new TcpClient();
            var connectTask = client.ConnectAsync(System.Net.IPAddress.Loopback, int.Parse(port));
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

void RequireArgs(int count)
{
    if (args.Length < count)
    {
        throw new ArgumentException("Insufficient arguments.");
    }
}
