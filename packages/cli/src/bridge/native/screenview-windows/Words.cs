using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

/// What the phone says inside the sealed frames, as JSON: only the exact words, and nothing beside them.
static class Words
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8192, RecursionLimit = 8 };

    public static byte[] Write(params object[] pairs)
    {
        var all = new Dictionary<string, object>();
        for (int i = 0; i < pairs.Length; i += 2) all.Add((string)pairs[i], pairs[i + 1]);
        return Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(all));
    }

    public static Dictionary<string, object> Read(byte[] bytes, int from, int most)
    {
        if (bytes.Length - from > most) throw new Broken("words");
        try
        {
            var said = Json.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes, from, bytes.Length - from)) as Dictionary<string, object>;
            if (said != null) return said;
        }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        throw new Broken("words");
    }

    public static void Only(Dictionary<string, object> said, params string[] names)
    {
        if (said.Count != names.Length || !names.All(said.ContainsKey)) throw new Broken("words");
    }
    public static string Text(Dictionary<string, object> said, string name)
    {
        object value;
        var text = said.TryGetValue(name, out value) ? value as string : null;
        if (text == null) throw new Broken("words");
        return text;
    }
    public static long Number(Dictionary<string, object> said, string name, long least, long most)
    {
        object value;
        if (!said.TryGetValue(name, out value) || !(value is int || value is long)) throw new Broken("words");
        var number = Convert.ToInt64(value);
        if (number < least || number > most) throw new Broken("words");
        return number;
    }

    /// One act of mouse or keyboard. It is read whole before `hands` does any of it.
    public static Func<Hands, bool> Act(Dictionary<string, object> said)
    {
        var act = Text(said, "act");
        if (act == "text")
        {
            Only(said, "act", "text");
            var text = Text(said, "text");
            if (text.Length < 1 || text.Length > 500) throw new Broken("words");
            for (int i = 0; i < text.Length; i++)
            {
                // A line break is Return and a tab is Tab; other control characters have no key.
                if (char.IsControl(text[i]) && text[i] != '\n' && text[i] != '\t') throw new Broken("words");
                // The JSON reader of Windows leaves no half letter; this holds should another one do.
                if (char.IsHighSurrogate(text[i]) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) i++;
                else if (char.IsSurrogate(text[i])) throw new Broken("words");
            }
            return hands => hands.Write(text);
        }
        if (act == "key")
        {
            Only(said, "act", "key", "mods");
            var key = Text(said, "key");
            var mods = said["mods"] as object[];
            if (mods == null || mods.Length > 4) throw new Broken("words");
            int bits = 0;
            foreach (var mod in mods)
            {
                int bit = Array.IndexOf(new object[] { "shift", "control", "option", "cmd" }, mod);
                if (bit < 0) throw new Broken("words");
                bits |= 1 << bit;
            }
            try { Hands.Code(key); } catch (ArgumentException) { throw new Broken("words"); }
            return hands => hands.Key(key, bits);
        }
        int x = (int)Number(said, "x", 0, 65535), y = (int)Number(said, "y", 0, 65535);
        switch (act)
        {
            case "move":
                Only(said, "act", "x", "y");
                return hands => hands.Move(x, y);
            case "click":
                {
                    Only(said, "act", "x", "y", "button", "count");
                    int button = Array.IndexOf(new[] { "left", "right", "middle" }, Text(said, "button")), count = (int)Number(said, "count", 1, 3);
                    if (button < 0) throw new Broken("words");
                    return hands => hands.Click(x, y, (Hands.Button)button, count);
                }
            case "drag":
                {
                    Only(said, "act", "x", "y", "phase");
                    var phase = Text(said, "phase");
                    if (phase != "down" && phase != "move" && phase != "up") throw new Broken("words");
                    return hands => hands.Drag(x, y, phase);
                }
            case "scroll":
                {
                    Only(said, "act", "x", "y", "dx", "dy");
                    int dx = (int)Number(said, "dx", -2000, 2000), dy = (int)Number(said, "dy", -2000, 2000);
                    return hands => hands.Scroll(x, y, dx, dy);
                }
        }
        throw new Broken("words");
    }
}
