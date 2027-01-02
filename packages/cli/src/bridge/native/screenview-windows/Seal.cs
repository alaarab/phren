using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

/// Something from the other side that is not as PROTOCOL.md says. The session ends; the text never leaves this program.
sealed class Broken : Exception { public Broken(string what) : base(what) { } }

/// The forms of PROTOCOL.md, byte for byte. What only Windows can do is in Crypto.cs.
static class Seal
{
    public const byte View = 1, Control = 2, Version = 1;

    /// A domain's name with its zero byte, then the parts one after the other.
    public static byte[] Say(string domain, params byte[][] parts)
    {
        var all = new MemoryStream();
        var name = Encoding.ASCII.GetBytes(domain);
        all.Write(name, 0, name.Length); all.WriteByte(0);
        foreach (var part in parts) all.Write(part, 0, part.Length);
        return all.ToArray();
    }
    public static byte[] Join(params byte[][] parts)
    {
        var all = new MemoryStream();
        foreach (var part in parts) all.Write(part, 0, part.Length);
        return all.ToArray();
    }
    public static byte[] Long(byte[] part)
    {
        if (part.Length > 65535) throw new ArgumentException("part");
        return Join(new[] { (byte)(part.Length >> 8), (byte)part.Length }, part);
    }
    public static byte[] Number(long value)
    {
        var bytes = new byte[8];
        for (int i = 0; i < 8; i++) bytes[i] = (byte)(value >> (7 - i) * 8);
        return bytes;
    }
    public static long Number(byte[] from, int at)
    {
        ulong value = 0;
        for (int i = 0; i < 8; i++) value = value << 8 | from[at + i];
        if (value > long.MaxValue) throw new Broken("number");
        return (long)value;
    }
    public static byte[] Hash(byte[] what) { using (var sha = SHA256.Create()) return sha.ComputeHash(what); }
    public static bool Same(byte[] a, byte[] b)
    {
        if (a == null || b == null || a.Length != b.Length) return false;
        int other = 0;
        for (int i = 0; i < a.Length; i++) other |= a[i] ^ b[i];
        return other == 0;
    }
    public static byte[] Random(int size) { var bytes = new byte[size]; using (var source = RandomNumberGenerator.Create()) source.GetBytes(bytes); return bytes; }

    /// Takes a message apart and refuses it when it is too short, and in Done when something is left over.
    public sealed class Reader
    {
        readonly byte[] from;
        int at;
        public Reader(byte[] from) { this.from = from; }
        public byte[] Take(int size)
        {
            if (size > from.Length - at) throw new Broken("short");
            var part = new byte[size];
            Buffer.BlockCopy(from, at, part, 0, size);
            at += size;
            return part;
        }
        public byte Byte() { return Take(1)[0]; }
        public byte[] Long(int most)
        {
            var size = Take(2);
            int length = size[0] << 8 | size[1];
            if (length > most) throw new Broken("long");
            return Take(length);
        }
        public void Done() { if (at != from.Length) throw new Broken("left over"); }
    }

    static string Text(byte[] bytes)
    {
        try { return new UTF8Encoding(false, true).GetString(bytes); } catch (DecoderFallbackException) { throw new Broken("text"); }
    }

    // Opening

    public static byte[] M1(byte[] n, byte[] helperFresh, byte[] helper) { return Join(new byte[] { 0x11, Version }, n, helperFresh, helper); }

    public sealed class M2
    {
        public byte Mode;
        public string Monitor;
        public byte[] PhoneFresh, Phone;
    }

    /// The phone's answer, once its signature was right for this very opening.
    public static M2 ReadM2(byte[] bytes, byte[] n, byte[] helperFresh, byte[] helper)
    {
        var read = new Reader(bytes);
        if (read.Byte() != 0x12) throw new Broken("kind");
        var mode = read.Byte();
        if (mode != View && mode != Control) throw new Broken("mode");
        var monitor = read.Long(32);
        foreach (var b in monitor)
            if (!(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-' || b == '_')) throw new Broken("monitor");
        byte[] fresh = read.Take(65), phone = read.Take(32), signature = read.Take(64);
        read.Done();
        var said = Say("phren-screen-open-v1", new[] { Version, mode }, Long(monitor), n, helperFresh, fresh, helper, phone);
        if (!Ed25519.Verify(phone, said, signature)) throw new Broken("signature");
        return new M2 { Mode = mode, Monitor = Encoding.ASCII.GetString(monitor), PhoneFresh = fresh, Phone = phone };
    }

    public static byte[] Refused(byte reason) { return new byte[] { 0x1f, reason }; }

    public static byte[] Transcript(byte[] m1, byte[] m2) { return Hash(Say("phren-screen-transcript-v1", m1, m2)); }

    /// HKDF-SHA-256 (RFC 5869) for one key of 32 bytes.
    public static byte[] Key(byte[] secret, byte[] salt, string direction, byte mode)
    {
        byte[] middle;
        using (var mac = new HMACSHA256(salt)) middle = mac.ComputeHash(secret);
        try { using (var mac = new HMACSHA256(middle)) return mac.ComputeHash(Join(Say(direction, new[] { mode }), new byte[] { 1 })); }
        finally { Array.Clear(middle, 0, middle.Length); }
    }
    public static byte[] HelperKey(byte[] secret, byte[] transcript, byte mode) { return Key(secret, transcript, "phren-screen-key-helper-v1", mode); }
    public static byte[] PhoneKey(byte[] secret, byte[] transcript, byte mode) { return Key(secret, transcript, "phren-screen-key-phone-v1", mode); }

    /// What the helper's lasting key signs in its first sealed frame.
    public static byte[] HelperSays(byte[] transcript) { return Say("phren-screen-helper-v1", transcript); }
    public static byte[] Hello(byte[] signature, long clock, long viewSince, long controlSince, int phones)
    {
        return Join(signature, Number(clock), Number(viewSince), Number(controlSince), new[] { (byte)phones });
    }

    // Switching on

    public static byte[] Commit(byte[] helper, byte[] nh) { return Hash(Say("phren-screen-pair-commit-v1", helper, nh)); }
    public static byte[] S1(byte rights, byte[] helper, byte[] nh) { return Join(new byte[] { 0x01, rights }, Commit(helper, nh)); }

    public sealed class S2 { public byte[] Phone, Nonce; public string Name; }
    public static S2 ReadS2(byte[] bytes, byte[] commit)
    {
        var read = new Reader(bytes);
        if (read.Byte() != 0x02) throw new Broken("kind");
        byte[] phone = read.Take(32), nonce = read.Take(32), name = read.Long(160), signature = read.Take(64);
        read.Done();
        if (!Ed25519.Verify(phone, Say("phren-screen-pair-phone-v1", commit, phone, nonce, Long(name)), signature)) throw new Broken("signature");
        var words = Text(name);
        if (!IsName(words)) throw new Broken("name");
        return new S2 { Phone = phone, Nonce = nonce, Name = words };
    }
    public static byte[] S3(byte[] helper, byte[] nh) { return Join(new byte[] { 0x03 }, helper, nh); }

    /// 1 to 40 characters without anything that hides, turns or breaks the line on the sign.
    public static bool IsName(string name)
    {
        if (name.Length == 0 || name.Length > 40 || name.Trim() != name) return false;
        for (int i = 0; i < name.Length; i++)
        {
            var kind = char.GetUnicodeCategory(name, i);
            if (kind == System.Globalization.UnicodeCategory.Control || kind == System.Globalization.UnicodeCategory.Format
                || kind == System.Globalization.UnicodeCategory.LineSeparator || kind == System.Globalization.UnicodeCategory.ParagraphSeparator
                || kind == System.Globalization.UnicodeCategory.Surrogate) return false;
            if (char.IsHighSurrogate(name[i])) i++;
        }
        return true;
    }

    public static string Digits(byte[] helper, byte[] phone, byte[] nh, byte[] np, byte rights)
    {
        var hash = Hash(Say("phren-screen-pair-digits-v1", helper, phone, nh, np, new[] { rights }));
        ulong value = 0;
        for (int i = 0; i < 8; i++) value = value << 8 | hash[i];
        return (value % 1000000).ToString("000000", System.Globalization.CultureInfo.InvariantCulture);
    }
}

/// One direction of a session. Each frame has the next number; one that is missing, repeated or changed does not open.
sealed class Way : IDisposable
{
    public const int Tag = 16;
    readonly Cipher cipher;
    long count;
    bool broken;

    /// Takes the key over and wipes it.
    public Way(byte[] key) { try { cipher = new Cipher(key); } finally { Array.Clear(key, 0, key.Length); } }

    byte[] Next() { if (broken || count == long.MaxValue) throw new Broken("count"); return Seal.Join(new byte[4], Seal.Number(count++)); }

    public byte[] Close(byte kind, byte[] content) { return cipher.Close(Next(), Seal.Join(new[] { kind }, content)); }

    public byte[] Open(byte[] frame, out byte kind)
    {
        kind = 0;
        var inside = frame.Length > Tag ? cipher.Open(Next(), frame) : null;
        // Nothing that comes after a wrong frame is looked at.
        if (inside == null) { broken = true; throw new Broken("frame"); }
        kind = inside[0];
        var content = new byte[inside.Length - 1];
        Buffer.BlockCopy(inside, 1, content, 0, content.Length);
        return content;
    }
    public void Dispose() { cipher.Dispose(); }
}
