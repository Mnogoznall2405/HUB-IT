using System.IO.Pipes;
using System.Text;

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
    private const int MaxErrorCharacters = 64 * 1024;
    private readonly object _errorSync = new();
    private readonly StringBuilder _errorOutput = new();
    private readonly Task _errorDrain;
    private readonly object _lifecycleSync = new();
    private bool _clientHandlesConsumed;
    private bool _clientHandlesReleased;
    private bool _launchInProgress;
    private bool _disposeRequested;
    private bool _disposed;
    private bool _errorOutputTruncated;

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
        _errorDrain = DrainErrorAsync();
    }

    public Stream InputWriter { get; }
    public Stream OutputReader { get; }
    public Task ErrorDrainCompleted => _errorDrain;

    public string GetErrorOutput()
    {
        lock (_errorSync)
        {
            return _errorOutput.ToString();
        }
    }

    public bool IsErrorOutputTruncated()
    {
        lock (_errorSync)
        {
            return _errorOutputTruncated;
        }
    }

    internal PipeInheritanceHandles BeginOneShotInheritance()
    {
        lock (_lifecycleSync)
        {
            if (_disposed || _disposeRequested)
            {
                throw new ObjectDisposedException(nameof(IsolatedProcessPipeSet));
            }

            if (_clientHandlesConsumed)
            {
                throw new InvalidOperationException("An isolated-process pipe set can be used for exactly one process launch.");
            }

            _clientHandlesConsumed = true;
            _launchInProgress = true;
            return new PipeInheritanceHandles(
                _inputWriter.ClientSafePipeHandle.DangerousGetHandle(),
                _outputReader.ClientSafePipeHandle.DangerousGetHandle(),
                _errorReader.ClientSafePipeHandle.DangerousGetHandle());
        }
    }

    internal void MarkClientHandlesInherited()
    {
        var disposeStreams = false;
        lock (_lifecycleSync)
        {
            CloseClientHandleCopies();
            _launchInProgress = false;
            if (_disposeRequested && !_disposed)
            {
                _disposed = true;
                disposeStreams = true;
            }
        }

        if (disposeStreams)
        {
            DisposePipeStreams();
        }
    }

    private void CloseClientHandleCopies()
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

    private void DisposePipeStreams()
    {
        CloseClientHandleCopies();
        _inputWriter.Dispose();
        _outputReader.Dispose();
        _errorReader.Dispose();
    }

    private async Task DrainErrorAsync()
    {
        var buffer = new char[8192];
        try
        {
            using var reader = new StreamReader(_errorReader, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 8192, leaveOpen: false);
            for (;;)
            {
                var read = await reader.ReadAsync(buffer.AsMemory(0, buffer.Length)).ConfigureAwait(false);
                if (read == 0)
                {
                    return;
                }

                AppendErrorOutput(buffer, read);
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (OperationCanceledException)
        {
        }
    }

    private void AppendErrorOutput(char[] buffer, int count)
    {
        lock (_errorSync)
        {
            _errorOutput.Append(buffer, 0, count);
            var excess = _errorOutput.Length - MaxErrorCharacters;
            if (excess <= 0)
            {
                return;
            }

            _errorOutput.Remove(0, excess);
            _errorOutputTruncated = true;
        }
    }

    public void Dispose()
    {
        var disposeStreams = false;
        lock (_lifecycleSync)
        {
            if (_disposed)
            {
                return;
            }

            _disposeRequested = true;
            if (!_launchInProgress)
            {
                _disposed = true;
                disposeStreams = true;
            }
        }

        if (disposeStreams)
        {
            DisposePipeStreams();
        }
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
