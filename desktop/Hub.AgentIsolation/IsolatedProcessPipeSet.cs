using System.IO.Pipes;

namespace Hub.AgentIsolation;

/// <summary>
/// Owns the parent ends of three anonymous pipes used as the isolated process standard input/output/error.
/// Only the child ends are exposed to the isolated process through the proc-thread handle list.
/// A pipe set is one-shot: once its child handles have been exposed for process creation, they are closed
/// and can never be reused for another child.
/// </summary>
public sealed class IsolatedProcessPipeSet : IDisposable
{
    private readonly AnonymousPipeServerStream _inputWriter;
    private readonly AnonymousPipeServerStream _outputReader;
    private readonly AnonymousPipeServerStream _errorReader;
    private int _clientHandlesConsumed;
    private bool _clientHandlesReleased;

    public IsolatedProcessPipeSet()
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

        InputWriter = _inputWriter;
        OutputReader = _outputReader;
        ErrorReader = _errorReader;
    }

    public Stream InputWriter { get; }
    public Stream OutputReader { get; }
    public Stream ErrorReader { get; }

    internal PipeInheritanceHandles BeginOneShotInheritance()
    {
        if (System.Threading.Interlocked.Exchange(ref _clientHandlesConsumed, 1) != 0)
        {
            throw new InvalidOperationException("An isolated-process pipe set can be used for exactly one process launch.");
        }

        return new PipeInheritanceHandles(
            _inputWriter.ClientSafePipeHandle.DangerousGetHandle(),
            _outputReader.ClientSafePipeHandle.DangerousGetHandle(),
            _errorReader.ClientSafePipeHandle.DangerousGetHandle());
    }

    internal void MarkClientHandlesInherited()
    {
        if (_clientHandlesReleased)
        {
            return;
        }

        _inputWriter.DisposeLocalCopyOfClientHandle();
        _outputReader.DisposeLocalCopyOfClientHandle();
        _errorReader.DisposeLocalCopyOfClientHandle();
        _clientHandlesReleased = true;
    }

    public void Dispose()
    {
        MarkClientHandlesInherited();
        _inputWriter.Dispose();
        _outputReader.Dispose();
        _errorReader.Dispose();
    }

    internal readonly struct PipeInheritanceHandles
    {
        internal PipeInheritanceHandles(IntPtr input, IntPtr output, IntPtr error)
        {
            Input = input;
            Output = output;
            Error = error;
        }

        internal IntPtr Input { get; }
        internal IntPtr Output { get; }
        internal IntPtr Error { get; }
    }
}
