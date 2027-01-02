using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [STAThread]
    static void Main(string[] words)
    {
        // What a crash leaves behind must not hold a picture of the screen or a typed letter.
        SetErrorMode(0x8003);
        try { WerSetFlags(1); } catch (EntryPointNotFoundException) { }
        Desktop.UsePixels();
        if (words.Length == 1 && words[0] == "open") Session.Open();
        else if (words.Length == 2 && words[0] == "relay") Relay(words[1]);
        else if (words.Length == 4 && words[0] == "switch-on") { Application.EnableVisualStyles(); SwitchOn.Run(words[1], words[2], words[3]); }
        else if (words.Length == 1 && words[0] == "phones") { Application.EnableVisualStyles(); Application.Run(new Phones()); }
        else Environment.Exit(2);
    }

    /// Carries bytes between the Hook and the administrator's program, which has no input and output of the Hook's.
    static void Relay(string name)
    {
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, System.Security.Principal.TokenImpersonationLevel.Anonymous))
        {
            // The person still has the administrator window and Windows Hello before them.
            pipe.Connect(300000);
            var toPhone = Console.OpenStandardOutput();
            new Thread(() => { try { Carry(Console.OpenStandardInput(), pipe); } catch (IOException) { } Environment.Exit(0); }) { IsBackground = true }.Start();
            try { Carry(pipe, toPhone); } catch (IOException) { }
        }
        Environment.Exit(0);
    }
    static void Carry(Stream from, Stream to)
    {
        var bytes = new byte[4096];
        for (int got; (got = from.Read(bytes, 0, bytes.Length)) > 0; ) { to.Write(bytes, 0, got); to.Flush(); }
    }

    [DllImport("kernel32.dll")] static extern int SetErrorMode(int mode);
    [DllImport("kernel32.dll")] static extern int WerSetFlags(int flags);
}
