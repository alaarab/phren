using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;

/// Pictures of one monitor, in memory only: the newest one and the one before.
sealed unsafe class Camera : IDisposable
{
    public readonly Rectangle Area;
    readonly IntPtr context;
    readonly IntPtr[] sheets = new IntPtr[2];
    readonly uint*[] pixels = new uint*[2];
    IntPtr before;
    int now;
    bool any;

    public Camera(Rectangle area)
    {
        Area = area;
        context = CreateCompatibleDC(IntPtr.Zero);
        var info = new Header { size = 40, width = area.Width, height = -area.Height, planes = 1, bits = 32 };
        for (int i = 0; i < 2; i++)
        {
            IntPtr at;
            sheets[i] = CreateDIBSection(context, ref info, 0, out at, IntPtr.Zero, 0);
            if (sheets[i] == IntPtr.Zero) throw new Win32Exception();
            pixels[i] = (uint*)at;
        }
    }

    /// The newest picture with the mouse pointer. True when it differs from the last one.
    public bool Take()
    {
        now = 1 - now;
        var old = SelectObject(context, sheets[now]);
        if (before == IntPtr.Zero) before = old;
        var screen = GetDC(IntPtr.Zero);
        try
        {
            // With layered windows, as the person sees them.
            if (!BitBlt(context, 0, 0, Area.Width, Area.Height, screen, Area.X, Area.Y, 0x40CC0020)) throw new Win32Exception();
        }
        finally { ReleaseDC(IntPtr.Zero, screen); }
        Pointer();
        GdiFlush();
        var same = any && memcmp(pixels[0], pixels[1], new UIntPtr((ulong)Area.Width * (ulong)Area.Height * 4)) == 0;
        any = true;
        return !same;
    }

    void Pointer()
    {
        var info = new CursorInfo { size = Marshal.SizeOf(typeof(CursorInfo)) };
        if (!GetCursorInfo(ref info) || info.flags != 1) return;
        IconInfo icon;
        if (!GetIconInfo(info.cursor, out icon)) return;
        if (icon.mask != IntPtr.Zero) DeleteObject(icon.mask);
        if (icon.color != IntPtr.Zero) DeleteObject(icon.color);
        DrawIconEx(context, info.x - Area.X - icon.x, info.y - Area.Y - icon.y, info.cursor, 0, 0, 0, IntPtr.Zero, 3);
    }

    /// Scaled to the longest side, never enlarged, both sides even.
    public Size Fit(int longest)
    {
        var factor = Math.Min(1.0, longest / (double)Math.Max(Area.Width, Area.Height));
        return new Size(Math.Max(2, (int)(Area.Width * factor) / 2 * 2), Math.Max(2, (int)(Area.Height * factor) / 2 * 2));
    }

    /// The newest picture as NV12 (BT.709, video range). Each point is the average of what it covers.
    public void Nv12(byte[] into, Size size)
    {
        int w = size.Width, h = size.Height, wide = Area.Width, high = Area.Height;
        if (into.Length != w * h * 3 / 2) throw new ArgumentException("size");
        var columns = new int[w + 1];
        for (int x = 0; x <= w; x++) columns[x] = (int)((long)x * wide / w);
        var red = new int[w * 2]; var green = new int[w * 2]; var blue = new int[w * 2];
        fixed (byte* plane = into)
            for (int y = 0; y < h; y++)
            {
                int from = (int)((long)y * high / h), to = (int)((long)(y + 1) * high / h), row = (y & 1) * w;
                for (int x = 0; x < w; x++)
                {
                    int left = columns[x], right = columns[x + 1], count = (right - left) * (to - from);
                    uint r = 0, g = 0, b = 0;
                    for (int j = from; j < to; j++)
                    {
                        uint* p = pixels[now] + (long)j * wide;
                        for (int i = left; i < right; i++) { uint c = p[i]; b += c & 255; g += c >> 8 & 255; r += c >> 16 & 255; }
                    }
                    int rr = (int)(r / count), gg = (int)(g / count), bb = (int)(b / count);
                    red[row + x] = rr; green[row + x] = gg; blue[row + x] = bb;
                    plane[y * w + x] = (byte)((11966 * rr + 40254 * gg + 4064 * bb + 32768 >> 16) + 16);
                }
                if ((y & 1) == 0) continue;
                byte* colour = plane + w * h + y / 2 * w;
                for (int x = 0; x < w; x += 2)
                {
                    int rr = red[x] + red[x + 1] + red[w + x] + red[w + x + 1], gg = green[x] + green[x + 1] + green[w + x] + green[w + x + 1], bb = blue[x] + blue[x + 1] + blue[w + x] + blue[w + x + 1];
                    colour[x] = (byte)((-6596 * rr - 22189 * gg + 28785 * bb + 131072 >> 18) + 128);
                    colour[x + 1] = (byte)((28785 * rr - 26145 * gg - 2640 * bb + 131072 >> 18) + 128);
                }
            }
    }

    public void Dispose()
    {
        if (before != IntPtr.Zero) SelectObject(context, before);
        foreach (var sheet in sheets) DeleteObject(sheet);
        DeleteDC(context);
    }

    [StructLayout(LayoutKind.Sequential)] struct Header { public int size, width, height; public short planes, bits; public int compression, bytes, perX, perY, used, important, colours; }
    [StructLayout(LayoutKind.Sequential)] struct CursorInfo { public int size, flags; public IntPtr cursor; public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct IconInfo { public bool icon; public int x, y; public IntPtr mask, color; }
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
    [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr context, int x, int y, IntPtr icon, int width, int height, int step, IntPtr brush, int flags);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr context);
    [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr CreateDIBSection(IntPtr context, ref Header info, int usage, out IntPtr bits, IntPtr section, int offset);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr context, IntPtr thing);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr thing);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr context);
    [DllImport("gdi32.dll")] static extern bool GdiFlush();
    [DllImport("gdi32.dll", SetLastError = true)] static extern bool BitBlt(IntPtr into, int x, int y, int width, int height, IntPtr from, int fromX, int fromY, int how);
    [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)] static extern int memcmp(void* a, void* b, UIntPtr size);
}

/// The phone's form of one H.264 picture: as screenview.swift sends it.
sealed class Packer
{
    public const int Limit = 262144;
    byte[] sequence, picture;

    /// Null when it is over the size limit. `key` says whether it stands by itself.
    public byte[] Pack(byte[] stream, Size size, long micros, out bool key)
    {
        var units = new List<ArraySegment<byte>>();
        key = false;
        foreach (var unit in Split(stream))
        {
            int type = unit.Array[unit.Offset] & 31;
            if (type == 7) sequence = Copy(unit);
            else if (type == 8) picture = Copy(unit);
            else if (type == 1 || type == 5) { units.Add(unit); key |= type == 5; }
        }
        if (units.Count == 0 || sequence == null || picture == null) throw new InvalidDataException("encoder");
        var all = new MemoryStream();
        all.Write(new[] { (byte)'S', (byte)'C', (byte)'V', (byte)'1', (byte)(key ? 1 : 0), (byte)(key ? 2 : 0) }, 0, 6);
        Big(all, size.Width, 2); Big(all, size.Height, 2); Big(all, 0, 2); Big(all, 0, 4); Big(all, micros, 8);
        if (key) foreach (var set in new[] { sequence, picture }) { Big(all, set.Length, 2); all.Write(set, 0, set.Length); }
        foreach (var unit in units) { Big(all, unit.Count, 4); all.Write(unit.Array, unit.Offset, unit.Count); }
        return all.Length > Limit ? null : all.ToArray();
    }

    /// The parts between the 00 00 01 marks, without the zeros before the next mark.
    public static IEnumerable<ArraySegment<byte>> Split(byte[] b)
    {
        int from = -1;
        for (int i = 0; i <= b.Length; i++)
        {
            bool mark = i + 2 < b.Length && b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1;
            if (!mark && i < b.Length) continue;
            if (from >= 0)
            {
                int end = i;
                while (end > from && b[end - 1] == 0) end--;
                if (end > from) yield return new ArraySegment<byte>(b, from, end - from);
            }
            from = i + 3;
            i += 2;
        }
    }
    static byte[] Copy(ArraySegment<byte> part) { var b = new byte[part.Count]; Buffer.BlockCopy(part.Array, part.Offset, b, 0, b.Length); return b; }
    public static void Big(Stream into, long value, int bytes) { while (bytes-- > 0) into.WriteByte((byte)(value >> bytes * 8)); }
}
