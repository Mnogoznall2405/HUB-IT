using System.IO.Pipes;

namespace Hub.Assistant.Preflight.Isolation;

// Attribution: reduced diagnostic adaptation of the anonymous-pipe inheritance pattern in
// desktop/Hub.AgentIsolation/IsolatedProcessPipeSet.cs. It is one-shot and intentionally
// does not implement the production pipe framing/bounded diagnostics pipeline.
internal sealed class CanaryPipeSet : IDisposable
{
    private readonly AnonymousPipeServerStream _inputWriter;
    private readonly AnonymousPipeServerStream _outputReader;
    private readonly AnonymousPipeServerStream _errorReader;
    private bool _clientHandlesClosed;
    private bool _handlesConsumed;

    internal CanaryPipeSet()
    {
        _inputWriter = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        try
        {
            _outputReader = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
            _errorReader = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        }
        catch
        {
            _inputWriter.Dispose();
            _outputReader?.Dispose();
            throw;
        }
    }

    internal Stream InputWriter => _inputWriter;

    internal Stream OutputReader => _outputReader;

    internal Stream ErrorReader => _errorReader;

    internal CanaryPipeHandles BeginOneShotInheritance()
    {
        if (_handlesConsumed)
        {
            throw new InvalidOperationException("A canary pipe set can be used for exactly one process launch.");
        }

        _handlesConsumed = true;
        return new CanaryPipeHandles(
            _inputWriter.ClientSafePipeHandle.DangerousGetHandle(),
            _outputReader.ClientSafePipeHandle.DangerousGetHandle(),
            _errorReader.ClientSafePipeHandle.DangerousGetHandle());
    }

    internal void CloseLocalClientHandleCopies()
    {
        if (_clientHandlesClosed)
        {
            return;
        }

        _inputWriter.DisposeLocalCopyOfClientHandle();
        _outputReader.DisposeLocalCopyOfClientHandle();
        _errorReader.DisposeLocalCopyOfClientHandle();
        _clientHandlesClosed = true;
    }

    public void Dispose()
    {
        CloseLocalClientHandleCopies();
        _inputWriter.Dispose();
        _outputReader.Dispose();
        _errorReader.Dispose();
    }
}

internal readonly struct CanaryPipeHandles
{
    internal CanaryPipeHandles(IntPtr input, IntPtr output, IntPtr error)
    {
        Input = input;
        Output = output;
        Error = error;
    }

    internal IntPtr Input { get; }

    internal IntPtr Output { get; }

    internal IntPtr Error { get; }
}
