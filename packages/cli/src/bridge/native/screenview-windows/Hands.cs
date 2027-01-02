using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

/// The phone's mouse and keyboard, one act at a time. What is typed goes to Windows and nowhere else.
/// Each act answers whether it was done: Windows drops what is meant for a program of the administrator without a word,
/// so that is looked at first.
sealed class Hands
{
    public enum Button { Left, Right, Middle }
    /// A held button is let go when no move comes for this long.
    public const int HeldForMs = 3000;

    readonly Rectangle area;
    readonly object wire = new object();
    bool held;
    int moved;

    public Hands(Rectangle area) { this.area = area; }

    static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>
    {
        { "return", 0x0D }, { "escape", 0x1B }, { "tab", 0x09 }, { "delete", 0x08 }, { "forwarddelete", 0x2E }, { "space", 0x20 },
        { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 }, { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 },
    };
    /// Shift, control, option and command by the Hook's bits: here Shift, Ctrl, Alt and the Windows key.
    static readonly ushort[] Modifiers = { 0x10, 0x11, 0x12, 0x5B };
    /// Keys on the right of the keyboard that share a number with the number pad.
    static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2E, 0x5B };

    public static ushort Code(string name)
    {
        ushort code;
        if (Keys.TryGetValue(name, out code)) return code;
        if (name.Length == 1 && (name[0] >= 'a' && name[0] <= 'z' || name[0] >= '0' && name[0] <= '9')) return char.ToUpperInvariant(name[0]);
        int number;
        if (name.Length > 1 && name[0] == 'f' && int.TryParse(name.Substring(1), out number) && number >= 1 && number <= 12 && name == "f" + number) return (ushort)(0x6F + number);
        throw new ArgumentException("key");
    }

    public bool Move(int x, int y) { lock (wire) return Point(x, y); }

    public bool Click(int x, int y, Button button, int count)
    {
        lock (wire)
        {
            if (held || !Aim(x, y)) return false;
            int down = button == Button.Left ? 2 : button == Button.Right ? 8 : 0x20;
            var acts = new List<Input>();
            for (int i = 0; i < count; i++) { acts.Add(Mouse(down, 0)); acts.Add(Mouse(down * 2, 0)); }
            return Send(acts);
        }
    }

    public bool Drag(int x, int y, string phase)
    {
        lock (wire)
        {
            if (phase == "down")
            {
                if (held || !Aim(x, y)) return false;
                held = Send(new List<Input> { Mouse(2, 0) });
                moved = Environment.TickCount;
                return held;
            }
            if (!held) return false;
            moved = Environment.TickCount;
            var there = Point(x, y);
            if (phase == "up") LetGo();
            return there;
        }
    }

    /// Positive dy scrolls up and positive dx left, in points; Windows counts 120 for one notch and right as more.
    public bool Scroll(int x, int y, int dx, int dy)
    {
        lock (wire)
        {
            if (held || !Aim(x, y)) return false;
            var acts = new List<Input>();
            if (dy != 0) acts.Add(Mouse(0x800, dy * 3));
            if (dx != 0) acts.Add(Mouse(0x1000, -dx * 3));
            return acts.Count == 0 || Send(acts);
        }
    }

    public bool Key(string name, int modifiers)
    {
        lock (wire)
        {
            var code = Code(name);
            if (modifiers < 0 || modifiers > 15) throw new ArgumentException("modifiers");
            if (!Desktop.Reaches(Desktop.Front())) return false;
            var with = Modifiers.Where((_, i) => (modifiers >> i & 1) == 1).ToList();
            var acts = with.Select(k => Press(k, false)).ToList();
            acts.Add(Press(code, false)); acts.Add(Press(code, true));
            acts.AddRange(Enumerable.Reverse(with).Select(k => Press(k, true)));
            return Send(acts);
        }
    }

    /// Letters as letters, whatever keyboard is set; a line break is Return and a tab is Tab.
    public bool Write(string text)
    {
        lock (wire)
            for (int from = 0; from < text.Length; )
            {
                // Somebody at the computer may bring another window to the front meanwhile.
                if (!Desktop.Reaches(Desktop.Front())) return false;
                var acts = new List<Input>();
                // Never between the two halves of one letter.
                for (int n = 0; from < text.Length && (n < 40 || char.IsLowSurrogate(text[from])); n++, from++)
                    foreach (var up in new[] { false, true })
                        acts.Add(text[from] == '\n' ? Press(0x0D, up) : text[from] == '\t' ? Press(0x09, up) : Letter(text[from], up));
                if (!Send(acts)) return false;
            }
        return true;
    }

    /// Called often: a phone that went silent must not leave the button pressed.
    public void Watch() { lock (wire) if (held && Environment.TickCount - moved > HeldForMs) LetGo(); }

    public void LetGo()
    {
        // Another thread may be in the middle of an act; the end of the program does not wait for it for long.
        if (!System.Threading.Monitor.TryEnter(wire, 300)) return;
        try { if (held) { held = false; Send(new List<Input> { Mouse(4, 0) }); } }
        finally { System.Threading.Monitor.Exit(wire); }
    }

    Point Spot(int x, int y)
    {
        if (x < 0 || y < 0 || x > 65535 || y > 65535) throw new ArgumentException("place");
        return new Point(area.X + (int)((long)x * (area.Width - 1) / 65535), area.Y + (int)((long)y * (area.Height - 1) / 65535));
    }

    /// Moves there, and says whether the pointer really is there: the person at the computer may be moving it too.
    bool Point(int x, int y)
    {
        var spot = Spot(x, y);
        var all = SystemInformation.VirtualScreen;
        var move = Mouse(0x8000 | 0x4000 | 1, 0);
        move.u.mouse.x = (int)(((long)(spot.X - all.X) * 65536 + 32768) / all.Width);
        move.u.mouse.y = (int)(((long)(spot.Y - all.Y) * 65536 + 32768) / all.Height);
        if (!Send(new List<Input> { move })) return false;
        for (int i = 0; i < 20; i++)
        {
            var at = Cursor.Position;
            if (Math.Abs(at.X - spot.X) < 3 && Math.Abs(at.Y - spot.Y) < 3) return true;
            System.Threading.Thread.Sleep(2);
        }
        return false;
    }
    bool Aim(int x, int y) { return Point(x, y) && Desktop.Reaches(Desktop.At(Spot(x, y))); }

    static Input Mouse(int flags, int data) { var i = new Input(); i.u.mouse.flags = flags; i.u.mouse.data = data; return i; }
    static Input Press(ushort code, bool up)
    {
        var i = new Input { type = 1 };
        i.u.key.code = code;
        // Programs that read the place of a key instead of its name get that too.
        i.u.key.scan = (ushort)MapVirtualKey(code, 0);
        i.u.key.flags = (up ? 2 : 0) | (Extended.Contains(code) ? 1 : 0);
        return i;
    }
    static Input Letter(char c, bool up) { var i = new Input { type = 1 }; i.u.key.scan = c; i.u.key.flags = 4 | (up ? 2 : 0); return i; }
    static bool Send(List<Input> acts) { return SendInput(acts.Count, acts.ToArray(), Marshal.SizeOf(typeof(Input))) == acts.Count; }

    [StructLayout(LayoutKind.Sequential)] struct MouseAct { public int x, y, data, flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KeyAct { public ushort code, scan; public int flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct Either { [FieldOffset(0)] public MouseAct mouse; [FieldOffset(0)] public KeyAct key; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public int type; public Either u; }
    [DllImport("user32.dll", SetLastError = true)] static extern int SendInput(int count, Input[] acts, int size);
    [DllImport("user32.dll")] static extern int MapVirtualKey(int code, int how);
}
