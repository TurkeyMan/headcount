using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using TimeoutException = System.TimeoutException;

internal sealed class HeadcountForge : ServiceBase
{
    private const string Name = "HeadcountForge";
    private const string Pipe = @"\\.\pipe\HeadcountForge.v1";
    private const string PipeName = "HeadcountForge.v1";
    private const int RequestLimit = 8192;
    private const int ResponseLimit = 256 * 1024;
    private static readonly TimeSpan IoTimeout = TimeSpan.FromSeconds(9);
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private readonly string directory = AppDomain.CurrentDomain.BaseDirectory;
    private readonly string stateDir;
    private readonly SecurityIdentifier clientSid;
    private readonly object sync = new object();
    private Process provider;
    private NamedPipeServerStream listening;
    private bool stopping;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int size;
        public IntPtr descriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public uint type, state, accepted, error, serviceError, checkpoint, waitHint, pid, flags;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode, uint instances,
        uint outputSize, uint inputSize, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CancelIoEx(SafePipeHandle pipe, IntPtr operation);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManager(string machine, string database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenService(IntPtr manager, string service, uint access);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool QueryServiceStatusEx(IntPtr service, int infoLevel, out ServiceStatus status, int length, out int needed);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr handle);

    private HeadcountForge(string sid)
    {
        ServiceName = Name;
        CanStop = true;
        AutoLog = false;
        clientSid = new SecurityIdentifier(sid);
        stateDir = Path.Combine(directory, "private");
    }

    private static async Task<string> ReadFrame(Stream stream, int max)
    {
        using (var bytes = new MemoryStream())
        {
            var buffer = new byte[4096];
            while (true)
            {
                var count = await stream.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                if (count == 0) throw new IOException("Incomplete forge frame.");
                var newline = Array.IndexOf(buffer, (byte)10, 0, count);
                var payload = newline < 0 ? count : newline;
                if (bytes.Length + payload > max || (newline >= 0 && newline != count - 1)
                    || Array.IndexOf(buffer, (byte)13, 0, payload) >= 0)
                    throw new IOException("Invalid forge frame.");
                bytes.Write(buffer, 0, payload);
                if (newline >= 0)
                {
                    try { return Utf8.GetString(bytes.ToArray()); }
                    catch (DecoderFallbackException error) { throw new IOException("Invalid forge frame.", error); }
                }
            }
        }
    }

    private static async Task WriteFrame(Stream target, string frame, int max)
    {
        var bytes = Utf8.GetBytes(frame + "\n");
        if (bytes.Length > max + 1 || (frame.Contains("\n") || frame.Contains("\r"))) throw new IOException("Invalid forge frame.");
        await target.WriteAsync(bytes, 0, bytes.Length).ConfigureAwait(false);
        await target.FlushAsync().ConfigureAwait(false);
    }

    private static async Task<T> Bounded<T>(Task<T> task, TimeSpan timeout)
    {
        if (await Task.WhenAny(task, Task.Delay(timeout)).ConfigureAwait(false) != task)
            throw new TimeoutException("Forge request expired.");
        return await task.ConfigureAwait(false);
    }

    private static async Task Bounded(Task task)
    {
        if (await Task.WhenAny(task, Task.Delay(IoTimeout)).ConfigureAwait(false) != task)
            throw new TimeoutException("Forge request expired.");
        await task.ConfigureAwait(false);
    }

    private static async Task CompletePipeIo(PipeStream pipe, Task operation, TimeSpan timeout)
    {
        if (await Task.WhenAny(operation, Task.Delay(timeout)).ConfigureAwait(false) == operation)
        {
            await operation.ConfigureAwait(false);
            return;
        }
        // Complete outstanding overlapped I/O before returning this connection to the listen loop.
        CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero);
        if (await Task.WhenAny(operation, Task.Delay(TimeSpan.FromSeconds(1))).ConfigureAwait(false) != operation)
            throw new InvalidOperationException("Forge pipe cancellation did not finish.");
        try { await operation.ConfigureAwait(false); }
        catch (IOException) { }
        catch (OperationCanceledException) { }
        throw new TimeoutException("Forge pipe request expired.");
    }

    private static async Task<string> ReadPipe(PipeStream pipe, int max, TimeSpan timeout)
    {
        var operation = ReadFrame(pipe, max);
        await CompletePipeIo(pipe, operation, timeout).ConfigureAwait(false);
        return await operation.ConfigureAwait(false);
    }

    private NamedPipeServerStream CreateListener()
    {
        // Never admit remote clients. The consumer can use the pipe without creating instances.
        var ownSid = WindowsIdentity.GetCurrent().User;
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(ownSid, PipeAccessRights.FullControl, AccessControlType.Allow));
        acl.AddAccessRule(new PipeAccessRule(clientSid, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize, AccessControlType.Allow));
        var descriptor = acl.GetSecurityDescriptorBinaryForm();
        var pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
        try
        {
            var attributes = new SecurityAttributes { size = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = pinned.AddrOfPinnedObject() };
            const uint duplexOverlappedFirst = 0x40080003;
            const uint rejectRemoteClients = 0x8;
            var handle = CreateNamedPipe(Pipe, duplexOverlappedFirst, rejectRemoteClients, 1,
                ResponseLimit, RequestLimit, 0, ref attributes);
            if (handle.IsInvalid)
            {
                handle.Dispose();
                throw new IOException("Could not create the local forge pipe.");
            }
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        }
        finally { pinned.Free(); }
    }

    private Process StartProvider()
    {
        var binary = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        var start = new ProcessStartInfo(binary,
            "\"" + Path.Combine(directory, "provider.mjs") + "\" \"" + stateDir + "\"");
        start.WorkingDirectory = directory;
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.EnvironmentVariables.Clear();
        start.EnvironmentVariables["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot");
        start.EnvironmentVariables["Path"] = Path.GetDirectoryName(binary);
        var child = new Process { StartInfo = start };
        // The service never puts provider stderr, URLs, auth codes or provider output in Windows events.
        child.ErrorDataReceived += delegate { };
        child.Start();
        child.BeginErrorReadLine();
        return child;
    }

    protected override void OnStart(string[] args)
    {
        provider = StartProvider();
        try
        {
            if (Bounded(ReadFrame(provider.StandardOutput.BaseStream, 32), TimeSpan.FromSeconds(8)).GetAwaiter().GetResult() != "READY")
                throw new IOException("Forge provider startup failed.");
            listening = CreateListener();
            Task.Run((Func<Task>)Listen);
        }
        catch { StopProvider(); throw; }
    }

    private async Task Listen()
    {
        try
        {
            while (true)
            {
                NamedPipeServerStream pipe;
                lock (sync) { if (stopping) return; pipe = listening; }
                try
                {
                    await pipe.WaitForConnectionAsync().ConfigureAwait(false);
                    string request;
                    try { request = await ReadPipe(pipe, RequestLimit, TimeSpan.FromSeconds(3)).ConfigureAwait(false); }
                    catch (IOException) { continue; }
                    catch (TimeoutException) { continue; }
                    string reply;
                    try
                    {
                        await Bounded(WriteFrame(provider.StandardInput.BaseStream, request, RequestLimit)).ConfigureAwait(false);
                        reply = await Bounded(ReadFrame(provider.StandardOutput.BaseStream, ResponseLimit), IoTimeout).ConfigureAwait(false);
                    }
                    // An incomplete provider exchange cannot be reused: its next frame might belong to this client.
                    catch (IOException) { break; }
                    catch (TimeoutException) { break; }
                    try
                    {
                        await CompletePipeIo(pipe, WriteFrame(pipe, reply, ResponseLimit), TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                        // Wait briefly for acknowledgement so Disconnect does not discard unread response bytes.
                        await ReadPipe(pipe, 1, TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                    }
                    catch (IOException) { }
                    catch (TimeoutException) { }
                }
                catch (ObjectDisposedException) { return; }
                catch (InvalidOperationException) { break; }
                catch (TimeoutException)
                {
                    // A timed-out request could leave an unread provider reply. Stop instead of ever reusing that stream.
                    break;
                }
                catch (IOException) { if (provider.HasExited) break; }
                finally
                {
                    lock (sync)
                    {
                        if (!stopping)
                        {
                            // After EOF, PipeStream can report Broken (not connected). Disconnect also resets that state.
                            try { pipe.Disconnect(); }
                            catch (InvalidOperationException) { if (pipe.IsConnected) throw; }
                        }
                    }
                }
            }
        }
        finally { StopAfterFailure(); }
    }

    private void StopAfterFailure()
    {
        lock (sync)
        {
            if (stopping) return;
            ExitCode = 1;
            Task.Run((Action)Stop);
        }
    }

    private void StopProvider()
    {
        if (provider == null) return;
        if (!provider.HasExited)
        {
            provider.StandardInput.Close();
            if (!provider.WaitForExit(3000)) { provider.Kill(); provider.WaitForExit(3000); }
        }
        provider.Dispose();
    }

    protected override void OnStop()
    {
        lock (sync) { stopping = true; if (listening != null) listening.Dispose(); }
        StopProvider();
    }

    private static uint RegisteredPid()
    {
        var scm = OpenSCManager(null, null, 1);
        if (scm == IntPtr.Zero) throw new IOException("Cannot query the forge service manager.");
        try
        {
            var service = OpenService(scm, Name, 4);
            if (service == IntPtr.Zero) throw new IOException("Cannot query the forge service.");
            try
            {
                ServiceStatus status;
                int needed;
                if (!QueryServiceStatusEx(service, 0, out status, Marshal.SizeOf(typeof(ServiceStatus)), out needed)
                    || status.state != 4 || status.pid == 0) throw new IOException("The forge service is not running.");
                return status.pid;
            }
            finally { CloseServiceHandle(service); }
        }
        finally { CloseServiceHandle(scm); }
    }

    private static async Task Client()
    {
        var request = await Bounded(ReadFrame(Console.OpenStandardInput(), RequestLimit), TimeSpan.FromSeconds(3)).ConfigureAwait(false);
        using (var pipe = new NamedPipeClientStream(".", PipeName, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize,
            PipeOptions.Asynchronous, TokenImpersonationLevel.Identification, HandleInheritability.None))
        {
            pipe.Connect(3000);
            uint server;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out server) || server != RegisteredPid())
                throw new IOException("The forge endpoint is not the installed service.");
            await Bounded(WriteFrame(pipe, request, RequestLimit)).ConfigureAwait(false);
            var reply = await ReadPipe(pipe, ResponseLimit, IoTimeout).ConfigureAwait(false);
            await Bounded(WriteFrame(pipe, ".", 1)).ConfigureAwait(false);
            await Bounded(WriteFrame(Console.OpenStandardOutput(), reply, ResponseLimit)).ConfigureAwait(false);
        }
    }

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "client") Client().GetAwaiter().GetResult();
            else if (args.Length == 2 && args[0] == "service") Run(new HeadcountForge(args[1]));
            else return 2;
            return 0;
        }
        catch
        {
            Console.Error.WriteLine("HeadcountForge unavailable.");
            return 1;
        }
    }
}
