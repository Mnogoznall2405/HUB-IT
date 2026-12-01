using Hub.Assistant.Preflight.Isolation;

namespace Hub.Assistant.Preflight;

internal static class CanaryChild
{
    internal const int SuccessExitCode = 42;
    internal const int InputMissingExitCode = 43;

    internal static int Run()
    {
        var integrity = AppContainerTokenVerifier.TryGetCurrentProcessIntegritySid() ?? "unknown";
        Console.Out.WriteLine($"HUBIT-CANARY-READY pid={Environment.ProcessId} integrity={integrity}");
        Console.Out.Flush();
        var line = Console.In.ReadLine();
        if (line is null)
        {
            return InputMissingExitCode;
        }

        Console.Out.WriteLine("HUBIT-CANARY-ECHO " + line);
        Console.Out.Flush();
        return SuccessExitCode;
    }
}
