using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

/// The one program that runs as administrator, once for each phone: it asks who is there, shows the six digits and
/// writes the entry. Nothing that comes through the pipe is believed before the person has compared the digits.
static class SwitchOn
{
    const string Title = "Phren screen view";

    public static void Run(string user, string pipe, string asked)
    {
        try
        {
            var me = WindowsIdentity.GetCurrent();
            if (asked != "view" && asked != "control") return;
            if (!new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator)) { Tell("This needs Windows' administrator window. Nothing was switched on."); return; }
            if (me.User.Value != user) { Tell("The administrator window was answered with another account. Nothing was switched on. It has to be the account whose screen is to be seen."); return; }
            if (!Asks()) { Tell("Windows is set to let programs become administrator without asking you on a screen of its own. So nothing here could be relied on, and nothing was switched on. Set the user account control back to Windows' default, then try again."); return; }
            Pair(user, pipe, asked == "control");
        }
        catch (Exception) { Tell("That did not work. Nothing was switched on."); }
    }

    /// Whether Windows asks before a program becomes administrator, on the desktop no other program reaches.
    static bool Asks()
    {
        using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
        using (var rules = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"))
            return rules != null && Equals(rules.GetValue("EnableLUA"), 1) && Equals(rules.GetValue("PromptOnSecureDesktop"), 1) && !Equals(rules.GetValue("ConsentPromptBehaviorAdmin", 5), 0);
    }

    static void Pair(string user, string name, bool control)
    {
        var rights = control ? Seal.Control : Seal.View;
        using (var window = new Window(control))
        {
            window.Show();
            window.Activate();
            var who = Hello.Ask(window, "Let a phone " + (control ? "see and use" : "see") + " this screen");
            if (who != Hello.Answer.Yes)
            {
                window.Hide();
                Tell(who == Hello.Answer.NotSetUp ? "Windows has no PIN, finger or face for you here, and Phren never asks for your password. Set up a PIN in Windows: Settings, Accounts, Sign-in options. Then try again. Nothing was switched on."
                    : "Windows did not confirm that it is you. Nothing was switched on.");
                return;
            }

            var old = Entry.Read();
            if (old != null && old.Over(null)) old = null;
            Lasting lasting = old == null ? null : Lasting.Find(old.KeyId, old.Helper);
            var keyId = lasting == null ? Guid.NewGuid() : old.KeyId;
            bool made = lasting == null, kept = false;
            if (made) lasting = Lasting.Make(keyId);
            try
            {
                window.Say("Waiting for the phone.", null);
                byte[] nh = Seal.Random(32), helper = lasting.Public;
                Seal.S2 phone = null;
                using (var pipe = Open(name, user))
                {
                    Exception failed = null;
                    var talk = new Thread(() =>
                    {
                        try
                        {
                            pipe.WaitForConnection();
                            var first = Seal.S1(rights, helper, nh);
                            Write(pipe, first);
                            phone = Seal.ReadS2(Read(pipe), Seal.Commit(helper, nh));
                            Write(pipe, Seal.S3(helper, nh));
                            pipe.WaitForPipeDrain();
                        }
                        catch (Exception error) { failed = error; }
                    }) { IsBackground = true };
                    talk.Start();
                    if (!window.While(() => talk.IsAlive, 120000) || failed != null || phone == null)
                    {
                        window.Hide();
                        if (!window.Refused) Tell("The phone did not answer as it should. Nothing was switched on.");
                        return;
                    }
                    window.Say(phone.Name, Seal.Digits(helper, phone.Phone, nh, phone.Nonce, rights));
                    window.While(() => !window.Accepted, 300000);
                }
                if (!window.Accepted) return;

                var now = Entry.Now;
                var entry = new Entry { Id = Guid.NewGuid(), KeyId = keyId, Helper = helper, Program = Path.GetDirectoryName(Application.ExecutablePath) };
                // What was ended at the computer without an administrator goes now for good.
                if (!made) entry.Phones.AddRange(old.Phones.Where(p => !old.Over(p.Key) && !Seal.Same(p.Key, phone.Phone)));
                if (entry.Phones.Count >= 16) { window.Hide(); Tell("16 phones may look already. Remove one first. Nothing was switched on."); return; }
                entry.Phones.Add(new Entry.Phone { Key = phone.Phone, Name = phone.Name, Control = control, ViewSince = now, ControlSince = control ? now : 0 });
                entry.Write(user);
                kept = true;
            }
            finally
            {
                if (made && !kept) lasting.Delete();
                lasting.Dispose();
            }
            window.Hide();
            Tell(control ? "Switched on: this phone may see and use this screen. A red sign shows whenever it does." : "Switched on: this phone may see this screen. A red sign shows whenever it does.");
        }
    }

    /// For this user's programs only, for one connection, and not from another computer.
    static NamedPipeServerStream Open(string name, string user)
    {
        var who = new PipeSecurity();
        who.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
        who.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(user), PipeAccessRights.ReadWrite, AccessControlType.Allow));
        who.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
        return new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 4096, 4096, who);
    }
    static void Write(Stream to, byte[] message)
    {
        to.Write(Seal.Join(new byte[] { 0, 0, (byte)(message.Length >> 8), (byte)message.Length }, message), 0, 4 + message.Length);
        to.Flush();
    }
    static byte[] Read(Stream from)
    {
        var head = Exactly(from, 4);
        int size = head[2] << 8 | head[3];
        if (head[0] != 0 || head[1] != 0 || size < 1 || size > 512) throw new Broken("size");
        return Exactly(from, size);
    }
    static byte[] Exactly(Stream from, int size)
    {
        var bytes = new byte[size];
        for (int at = 0, got; at < size; at += got) if ((got = from.Read(bytes, at, size - at)) <= 0) throw new Broken("end");
        return bytes;
    }

    static void Tell(string what) { MessageBox.Show(what, Title, MessageBoxButtons.OK, MessageBoxIcon.Information); }

    /// Programs without administrator rights cannot press its buttons.
    sealed class Window : Form
    {
        readonly Label top, digits;
        readonly Button yes, no;
        readonly string may;
        public bool Accepted { get; private set; }
        public bool Refused { get; private set; }

        public Window(bool control)
        {
            may = control ? "may see this screen and use the mouse and keyboard" : "may see this screen";
            Text = Title; FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = MinimizeBox = false; StartPosition = FormStartPosition.CenterScreen;
            float scale;
            using (var g = CreateGraphics()) scale = g.DpiX / 96f;
            Func<int, int> px = n => (int)(n * scale);
            ClientSize = new Size(px(460), px(230));
            top = new Label { Left = px(20), Top = px(18), Width = px(420), Height = px(64), Font = new Font("Segoe UI", 10.5f), Text = "One moment.", UseMnemonic = false };
            digits = new Label { Left = px(20), Top = px(88), Width = px(420), Height = px(64), Font = new Font("Consolas", 32, FontStyle.Bold), TextAlign = ContentAlignment.MiddleCenter };
            no = new Button { Left = px(20), Top = px(176), Width = px(200), Height = px(36), Text = "No, they differ" };
            yes = new Button { Left = px(240), Top = px(176), Width = px(200), Height = px(36), Text = "Yes, the same", Enabled = false };
            no.Click += (_, e) => Close();
            yes.Click += (_, e) => { Accepted = true; };
            Controls.AddRange(new Control[] { top, digits, no, yes });
            FormClosing += (_, e) => { if (!Accepted) Refused = true; };
            no.Text = "Cancel";
        }
        /// Without digits it only says something. With them the person decides; Return alone never says yes.
        public void Say(string what, string number)
        {
            if (number == null) { top.Text = what; return; }
            top.Text = "“" + what + "” " + may + ". Does the phone show these six digits?";
            digits.Text = number.Substring(0, 3) + " " + number.Substring(3);
            no.Text = "No";
            yes.Enabled = true;
            ActiveControl = no;
        }
        /// Keeps the window alive while something goes on. False when it took too long or the person closed it.
        public bool While(Func<bool> going, int most)
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            while (going())
            {
                if (Refused || clock.ElapsedMilliseconds > most) return false;
                Application.DoEvents();
                Thread.Sleep(20);
            }
            return !Refused;
        }
    }
}

/// Windows' own check that the person is there: face, finger or PIN. This program learns yes or no and nothing else.
static class Hello
{
    public enum Answer { Yes, No, NotSetUp }

    [ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
    interface IVerifier { void Request(IntPtr window, [MarshalAs(UnmanagedType.HString)] string message, [In] ref Guid kind, [MarshalAs(UnmanagedType.Interface)] out object operation); }
    [ComImport, Guid("00000036-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
    interface IProgress { void Id(out uint id); void Status(out int status); void Error(out int error); void Cancel(); void Close(); }
    [ComImport, Guid("fd596ffd-2318-558f-9dbe-d21df43764a5"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
    interface IResult { void SetCompleted(IntPtr handler); void GetCompleted(out IntPtr handler); void Get(out int result); }

    public static Answer Ask(Form window, string why)
    {
        Guid verifier = typeof(IVerifier).GUID, kind = typeof(IResult).GUID;
        object factory, operation;
        Marshal.ThrowExceptionForHR(RoGetActivationFactory("Windows.Security.Credentials.UI.UserConsentVerifier", ref verifier, out factory));
        ((IVerifier)factory).Request(window.Handle, why, ref kind, out operation);
        int status = 0;
        for (var clock = System.Diagnostics.Stopwatch.StartNew(); status == 0; Thread.Sleep(20))
        {
            if (clock.ElapsedMilliseconds > 180000) { ((IProgress)operation).Cancel(); return Answer.No; }
            Application.DoEvents();
            ((IProgress)operation).Status(out status);
        }
        if (status != 1) return Answer.No;
        int result;
        ((IResult)operation).Get(out result);
        // 0 is the person. 1 and 2: no camera, finger reader or PIN, or none set up. The rest is a no.
        return result == 0 ? Answer.Yes : result == 1 || result == 2 ? Answer.NotSetUp : Answer.No;
    }

    [DllImport("combase.dll")]
    static extern int RoGetActivationFactory([MarshalAs(UnmanagedType.HString)] string name, [In] ref Guid kind, [MarshalAs(UnmanagedType.Interface)] out object factory);
}

/// Which phones may look, each with Remove. It needs no administrator: it can only take away.
sealed class Phones : Form
{
    public Phones()
    {
        Text = "Phren screen view"; StartPosition = FormStartPosition.CenterScreen; FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = MinimizeBox = false;
        AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink; Padding = new Padding(16); Font = new Font("Segoe UI", 10);
        Fill();
    }
    void Fill()
    {
        Controls.Clear();
        var rows = new TableLayoutPanel { AutoSize = true, ColumnCount = 2, Dock = DockStyle.Fill };
        var entry = Entry.Read();
        var phones = entry == null ? new List<Entry.Phone>() : entry.Phones.Where(p => !entry.Over(p.Key)).ToList();
        rows.Controls.Add(Words(phones.Count == 0 ? "No phone may see this screen." : "These phones may see this screen."));
        rows.SetColumnSpan(rows.Controls[0], 2);
        foreach (var phone in phones)
        {
            var key = phone.Key;
            rows.Controls.Add(Words(phone.Name + (phone.Control ? ", also mouse and keyboard" : "") + ", since " + new DateTime(621355968000000000 + phone.ViewSince * 10000, DateTimeKind.Utc).ToLocalTime().ToString("d")));
            rows.Controls.Add(Does("Remove", () => entry.End(key)));
        }
        if (phones.Count > 1) { rows.Controls.Add(Words("")); rows.Controls.Add(Does("Remove all", () => entry.End(null))); }
        Controls.Add(rows);
    }
    static Label Words(string what) { return new Label { Text = what, AutoSize = true, UseMnemonic = false, Margin = new Padding(4, 9, 24, 6) }; }
    Button Does(string what, Action work) { var button = new Button { Text = what, AutoSize = true }; button.Click += (_, e) => { work(); BeginInvoke(new Action(Fill)); }; return button; }
}
