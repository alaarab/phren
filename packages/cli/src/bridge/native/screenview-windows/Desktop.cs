using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

/// What Windows says about its monitors, its lock and what runs in front.
static class Desktop
{
    public enum State { Open, Locked, Prompt }

    public sealed class Monitor
    {
        public string Id, Name;
        public Rectangle Area;
        public bool Main;
    }

    /// Sizes and places in real pixels, whatever the person's text size is.
    public static void UsePixels()
    {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
    }

    public static List<Monitor> Monitors()
    {
        return Screen.AllScreens.Where(s => s.Bounds.Width > 1 && s.Bounds.Height > 1).Select(s =>
        {
            // \\.\DISPLAY1: the phone's path takes letters, numbers, - and _.
            var id = new string(s.DeviceName.Where(c => c < 128 && char.IsLetterOrDigit(c)).ToArray());
            var info = new DisplayDevice { size = Marshal.SizeOf(typeof(DisplayDevice)) };
            var named = EnumDisplayDevices(s.DeviceName, 0, ref info, 0) && !string.IsNullOrWhiteSpace(info.text);
            return new Monitor { Id = id, Name = named ? info.text.Trim() : id, Area = s.Bounds, Main = s.Primary };
        }).Where(m => m.Id.Length > 0 && m.Id.Length <= 32).ToList();
    }

    /// The desktop that takes input has a name: on a lock screen and at the administrator's question it is not the person's own.
    /// Whatever cannot be read counts as locked.
    public static State Now()
    {
        if (SessionLocked()) return State.Locked;
        var desk = OpenInputDesktop(0, false, 1);
        if (desk == IntPtr.Zero) return State.Prompt;
        try
        {
            var name = new StringBuilder(64);
            int need;
            if (!GetUserObjectInformation(desk, 2, name, name.Capacity * 2, out need)) return State.Locked;
            if (name.ToString() == "Screen-saver") return State.Locked;
            return name.ToString() == "Default" ? State.Open : State.Prompt;
        }
        finally { CloseDesktop(desk); }
    }

    static bool SessionLocked()
    {
        IntPtr data;
        int size;
        // WTSSessionInfoEx: level, then session, state and flags. Flag 0 is locked and 1 is not, since Windows 8.
        if (!WTSQuerySessionInformation(IntPtr.Zero, -1, 25, out data, out size)) return true;
        try { return size < 16 || Marshal.ReadInt32(data) != 1 || Marshal.ReadInt32(data, 12 + 4) != 1; }
        finally { WTSFreeMemory(data); }
    }

    /// Whether a game or a film fills this monitor: Windows says so itself, or the window in front covers all of it.
    public static bool FullScreen(Rectangle area)
    {
        int state;
        if (SHQueryUserNotificationState(out state) == 0 && state == 3) return true;
        var front = GetForegroundWindow();
        if (front == IntPtr.Zero || front == GetShellWindow() || front == GetDesktopWindow()) return false;
        var kind = new StringBuilder(64);
        GetClassName(front, kind, kind.Capacity);
        if (kind.ToString() == "WorkerW" || kind.ToString() == "Progman") return false;
        Edges r;
        if (!GetWindowRect(front, out r)) return false;
        // A maximised window keeps its title bar; one without it that covers the monitor is full screen.
        return (GetWindowLong(front, -16) & 0x00C00000) != 0x00C00000 && r.left <= area.Left && r.top <= area.Top && r.right >= area.Right && r.bottom >= area.Bottom;
    }

    /// Whether programs like this one may press something there. Windows itself does not say when it drops it.
    public static bool Reaches(IntPtr window)
    {
        if (window == IntPtr.Zero) return true;
        uint id;
        GetWindowThreadProcessId(window, out id);
        var process = OpenProcess(0x1000, false, id);
        if (process == IntPtr.Zero) return false;
        try { var level = Level(process); return level >= 0 && level <= Own; }
        finally { CloseHandle(process); }
    }
    static readonly int Own = Level(GetCurrentProcess());

    static int Level(IntPtr process)
    {
        IntPtr token;
        if (!OpenProcessToken(process, 8, out token)) return -1;
        var room = Marshal.AllocHGlobal(256);
        try
        {
            int size;
            if (!GetTokenInformation(token, 25, room, 256, out size)) return -1;
            var sid = Marshal.ReadIntPtr(room);
            return Marshal.ReadInt32(GetSidSubAuthority(sid, Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1));
        }
        finally { Marshal.FreeHGlobal(room); CloseHandle(token); }
    }

    public static IntPtr Front() { return GetForegroundWindow(); }
    public static IntPtr At(Point p) { return GetAncestor(WindowFromPoint(p), 2); }

    [StructLayout(LayoutKind.Sequential)] struct Edges { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DisplayDevice
    {
        public int size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string text;
        public int flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string key;
    }
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, int number, ref DisplayDevice info, int flags);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desk);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr desk, int what, StringBuilder into, int size, out int need);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int what, out IntPtr data, out int size);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
    [DllImport("shell32.dll")] static extern int SHQueryUserNotificationState(out int state);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder into, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Edges edges);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int what);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int what);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, uint id);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int what, IntPtr into, int size, out int need);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, int number);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
}
