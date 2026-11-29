using System.Diagnostics;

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
            using var child = Process.Start(startInfo);
            child?.WaitForExit(5000);
            return File.Exists(marker) ? 0 : 3;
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
