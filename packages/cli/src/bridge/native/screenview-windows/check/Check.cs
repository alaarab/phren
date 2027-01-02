using System;
using System.Linq;

/// Not part of the helper: runs its forms on the shared test values. One question per line, one answer per line.
static class Check
{
    static byte[] Hex(string s) { return s == "-" ? new byte[0] : Enumerable.Range(0, s.Length / 2).Select(i => Convert.ToByte(s.Substring(i * 2, 2), 16)).ToArray(); }
    static string Hex(byte[] b) { return b.Length == 0 ? "-" : string.Concat(b.Select(x => x.ToString("x2"))); }

    static string Answer(string[] w)
    {
        var b = w.Skip(1).Select(x => { try { return Hex(x); } catch (FormatException) { return null; } }).ToArray();
        switch (w[0])
        {
            case "ed": return Ed25519.Verify(b[0], b[1], b[2]) ? "yes" : "no";
            case "m1": return Hex(Seal.M1(b[0], b[1], b[2]));
            case "m2": { var m = Seal.ReadM2(b[0], b[1], b[2], b[3]); return m.Mode + " " + (m.Monitor == "" ? "-" : m.Monitor) + " " + Hex(m.PhoneFresh) + " " + Hex(m.Phone); }
            case "transcript": return Hex(Seal.Transcript(b[0], b[1]));
            case "keys": return Hex(Seal.HelperKey(b[0], b[1], b[2][0])) + " " + Hex(Seal.PhoneKey(b[0], b[1], b[2][0]));
            case "says": return Hex(Seal.HelperSays(b[0]));
            case "hello": return Hex(Seal.Hello(b[0], long.Parse(w[2]), long.Parse(w[3]), long.Parse(w[4]), int.Parse(w[5])));
            case "shared": using (var mine = Fresh.Known(b[0], b[1])) return Hex(mine.Shared(b[2]));
            case "signed": return Lasting.Verify(b[0], b[1], b[2]) ? "yes" : "no";
            case "close": using (var way = new Way(b[0])) return string.Join(" ", b.Skip(1).Select(x => Hex(way.Close(x[0], x.Skip(1).ToArray()))));
            case "open":
                using (var way = new Way(b[0]))
                    return string.Join(" ", b.Skip(1).Select(x =>
                    {
                        byte kind;
                        try { var inside = way.Open(x, out kind); return Hex(new[] { kind }.Concat(inside).ToArray()); } catch (Broken) { return "no"; }
                    }));
            case "s1": return Hex(Seal.S1(b[0][0], b[1], b[2]));
            case "s2": { var s = Seal.ReadS2(b[0], b[1]); return Hex(s.Phone) + " " + Hex(s.Nonce) + " " + Hex(System.Text.Encoding.UTF8.GetBytes(s.Name)); }
            case "s3": return Hex(Seal.S3(b[0], b[1]));
            case "digits": return Seal.Digits(b[0], b[1], b[2], b[3], b[4][0]);
            // Two fresh sides reach the same number, and a key of Windows' key store comes back, signs, and is gone after.
            // Only whether the helper would take the words or the rights; nothing is pressed or opened.
            case "units": { var t = (string)Words.Read(b[0], 0, 4096)["text"]; return t.Length + ":" + string.Join(",", t.Select(c => ((int)c).ToString("x4") + (char.IsControl(c) ? "c" : "") + (char.IsSurrogate(c) ? "s" : ""))); }
            case "act": return Words.Act(Words.Read(b[0], 0, 4096)) != null ? "yes" : "no";
#if !ELSEWHERE
            case "rights":
                {
                    var who = new System.Security.AccessControl.RegistrySecurity();
                    who.SetSecurityDescriptorSddlForm(w[1]);
                    return Entry.OnlyAdministrators(who) ? "yes" : "no";
                }
#endif
            case "fresh": using (Fresh one = new Fresh(), two = new Fresh()) return Seal.Same(one.Shared(two.Public), two.Shared(one.Public)) ? "yes" : "no";
            case "lasting":
                {
                    var entry = Guid.NewGuid();
                    byte[] said = { 1, 2, 3 }, signature, point;
                    using (var made = Lasting.Make(entry)) point = made.Public;
                    using (var found = Lasting.Find(entry, point))
                    {
                        if (found == null) return "no";
                        try { if (Lasting.Find(entry, new byte[65]) != null) return "no"; signature = found.Sign(said); } finally { found.Delete(); }
                    }
                    return Lasting.Verify(point, said, signature) && Lasting.Find(entry, point) == null ? "yes" : "no";
                }
        }
        return "what?";
    }

    static void Main()
    {
        for (string line; (line = Console.In.ReadLine()) != null; )
        {
            string answer;
            try { answer = Answer(line.Split(' ')); }
            catch (Broken) { answer = "no"; }
            catch (Exception error) { answer = "error " + error.GetType().Name; }
            Console.Out.WriteLine(answer);
        }
    }
}
