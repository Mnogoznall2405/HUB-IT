using System.IO.Pipes;

namespace Hub.AgentIsolation;

/// <summary>
/// Owns the parent ends of three anonymous pipes used as the isolated process standard input/output/error.
/// Only the child ends are exposed to the isolated process through the proc-thread handle list.
/// </summary>
public sealed class IsolatedProcessPipeSet : IDisposable
{
    private readonly AnonymousPipeServerStream _inputWriter;
    private readonly AnonymousPipeServerStream _outputReader;
    private readonly AnonymousPipeServerStream _errorReader;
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
        ChildInputHandle = _inputWriter.ClientSafePipeHandle.DangerousGetHandle();
        ChildOutputHandle = _outputReader.ClientSafePipeHandle.DangerousGetHandle();
        ChildErrorHandle = _errorReader.ClientSafePipeHandle.DangerousGetHandle();
    }

    public Stream InputWriter { get; }
    public Stream OutputReader { get; }
    public Stream ErrorReader { get; }
    internal IntPtr ChildInputHandle { get; }
    internal IntPtr ChildOutputHandle { get; }
    internal IntPtr ChildErrorHandle { get; }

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
        _inputWriter.Dispose();
        _outputReader.Dispose();
        _errorReader.Dispose();
    }

}
