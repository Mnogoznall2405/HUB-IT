using System.Globalization;
using System.IO.Pipes;

namespace Hub.AgentIsolation;

/// <summary>
/// Owns the parent ends of two anonymous pipes used as the isolated process standard input/output.
/// Only the child ends are exposed to the isolated process through the proc-thread handle list.
/// </summary>
public sealed class IsolatedProcessPipeSet : IDisposable
{
    private readonly AnonymousPipeServerStream _inputWriter;
    private readonly AnonymousPipeServerStream _outputReader;
    private bool _clientHandlesReleased;

    public IsolatedProcessPipeSet()
    {
        _inputWriter = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        try
        {
            _outputReader = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        }
        catch
        {
            _inputWriter.Dispose();
            throw;
        }

        InputWriter = _inputWriter;
        OutputReader = _outputReader;
        ChildInputHandle = ParseHandle(_inputWriter.GetClientHandleAsString());
        ChildOutputHandle = ParseHandle(_outputReader.GetClientHandleAsString());
    }

    public Stream InputWriter { get; }
    public Stream OutputReader { get; }
    internal IntPtr ChildInputHandle { get; }
    internal IntPtr ChildOutputHandle { get; }

    internal void MarkClientHandlesInherited()
    {
        if (_clientHandlesReleased)
        {
            return;
        }

        _inputWriter.DisposeLocalCopyOfClientHandle();
        _outputReader.DisposeLocalCopyOfClientHandle();
        _clientHandlesReleased = true;
    }

    public void Dispose()
    {
        _inputWriter.Dispose();
        _outputReader.Dispose();
    }

    private static IntPtr ParseHandle(string value)
    {
        var handle = long.Parse(value, NumberStyles.Integer, CultureInfo.InvariantCulture);
        if (handle == 0)
        {
            throw new InvalidOperationException("Anonymous pipe creation returned a zero child handle.");
        }

        return new IntPtr(handle);
    }
}
