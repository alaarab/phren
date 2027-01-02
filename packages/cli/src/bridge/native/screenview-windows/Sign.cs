using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;

/// A red sign with Stop on every monitor, above everything. Without it there is no picture and no input.
sealed class Sign : ApplicationContext
{
    readonly string words;
    readonly Action stopped, lost;
    readonly Timer timer = new Timer { Interval = 250 };
    List<Plate> plates = new List<Plate>();
    readonly Func<bool> rest;
    int missing, seen;
    long last;
    volatile bool resting;

    /// While a game fills the screen or Windows asks for an administrator nobody is shown anything,
    /// so the sign does not push itself in front of it either.
    public bool Resting { get { return resting; } }

    /// `stopped`: the person pressed Stop. `lost`: the sign cannot be seen any more.
    public Sign(string phone, bool control, Func<bool> rest, Action stopped, Action lost)
    {
        words = "● " + phone + " is " + (control ? "using" : "viewing") + " this screen";
        this.rest = rest; this.stopped = stopped; this.lost = lost;
        timer.Tick += (_, e) => Check();
        Build();
        timer.Start();
    }

    /// Seen on every monitor within the last two seconds. A sign whose program hangs could no longer react to Stop.
    public bool Fresh { get { var at = System.Threading.Interlocked.Read(ref last); return at != 0 && Now() - at < 2000; } }
    static long Now() { return System.Diagnostics.Stopwatch.GetTimestamp() * 1000 / System.Diagnostics.Stopwatch.Frequency; }

    void Build()
    {
        var old = plates;
        plates = Screen.AllScreens.Select(s => new Plate(words, s.Bounds, stopped, lost)).ToList();
        foreach (var plate in plates) plate.Show();
        foreach (var plate in old) plate.Retire();
    }

    void Check()
    {
        resting = rest();
        if (resting) { seen = missing = 0; System.Threading.Interlocked.Exchange(ref last, 0); return; }
        var areas = Screen.AllScreens.Select(s => s.Bounds).ToList();
        if (areas.Count != plates.Count || areas.Where((a, i) => a != plates[i].Monitor).Any()) { Build(); return; }
        if (plates.All(p => p.Seen()))
        {
            missing = 0;
            // Twice in a row: the first time it may be there and not painted yet.
            if (++seen > 1) System.Threading.Interlocked.Exchange(ref last, Now());
            return;
        }
        seen = 0;
        foreach (var plate in plates) plate.Raise();
        // A menu or a short message may cover it for a moment.
        if (++missing > 8) lost();
    }

    sealed class Plate : Form
    {
        public readonly Rectangle Monitor;
        readonly Action lost;
        bool retired;

        public Plate(string words, Rectangle monitor, Action stopped, Action lost)
        {
            Monitor = monitor;
            this.lost = lost;
            float scale = Math.Max(1f, Math.Min(monitor.Width / 1920f, monitor.Height / 1080f));
            Func<float, int> px = n => (int)(n * scale);
            Text = "Phren screen view";
            FormBorderStyle = FormBorderStyle.None; StartPosition = FormStartPosition.Manual; AutoScaleMode = AutoScaleMode.None;
            ShowInTaskbar = false; TopMost = true;
            BackColor = Color.FromArgb(224, 50, 43);
            var stop = new Button { Text = "Stop", FlatStyle = FlatStyle.Flat, BackColor = Color.White, ForeColor = Color.FromArgb(143, 26, 21), Font = new Font("Segoe UI", px(13), FontStyle.Bold, GraphicsUnit.Pixel), Width = px(64), Height = px(24), TabStop = false };
            stop.FlatAppearance.BorderSize = 0;
            stop.Click += (_, e) => stopped();
            var font = new Font("Segoe UI", px(13), FontStyle.Bold, GraphicsUnit.Pixel);
            // A long name gives way, never Stop.
            int wide = Math.Min(TextRenderer.MeasureText(words, font).Width + px(6), Math.Min(px(560), monitor.Width - px(120)));
            var label = new Label { Text = words, Font = font, ForeColor = Color.White, AutoEllipsis = true, AutoSize = false, TextAlign = ContentAlignment.MiddleLeft, Left = px(12), Top = 0, Width = wide, Height = px(32) };
            stop.Left = label.Right + px(6); stop.Top = px(4);
            ClientSize = new Size(stop.Right + px(6), px(32));
            Location = new Point(monitor.X + (monitor.Width - Width) / 2, monitor.Y + px(6));
            Controls.Add(label); Controls.Add(stop);
        }

        /// Never takes the keyboard from what the person is doing, and has no place in the list of windows.
        protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x80 | 8; return p; } }
        protected override bool ShowWithoutActivation { get { return true; } }
        public void Retire() { retired = true; Close(); Dispose(); }
        protected override void OnFormClosed(FormClosedEventArgs e) { base.OnFormClosed(e); if (!retired) lost(); }

        /// Whether Windows itself finds the sign at its left end, its middle and on Stop.
        public bool Seen()
        {
            if (!Visible || WindowState == FormWindowState.Minimized || Bounds.Width < 40 || !Monitor.Contains(Bounds)) return false;
            int hidden;
            if (DwmGetWindowAttribute(Handle, 14, out hidden, 4) == 0 && hidden != 0) return false;
            int y = Top + Height / 2;
            return new[] { Left + 4, Left + Width / 2, Right - Height }.All(x => Desktop.At(new Point(x, y)) == Handle);
        }
        public void Raise() { SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0040); }

        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, int flags);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int what, out int value, int size);
    }
}
