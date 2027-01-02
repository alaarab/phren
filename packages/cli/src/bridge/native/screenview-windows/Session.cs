using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

/// One opening, as PROTOCOL.md says: the Hook starts this program, passes its input and output to the phone, and can
/// read and change nothing. Each message on the pipes has its length before it, in 4 bytes. There is no second try.
sealed class Session
{
    // The same numbers as the helpers of the other systems end with.
    const int Done = 0, Failed = 1, Bad = 2, Gone = 5, Off = 6, SignClosed = 9, Stopped = 10, Locked = 11;
    /// What `1f` says before anybody is known to be there. The phone takes it as a hint only.
    public const byte Refusal = 1, RefusalStopped = 2, RefusalBusy = 3, RefusalLocked = 4, RefusalMonitor = 5;

    const int OpeningMs = 30000, LateMs = 2000, SilentMs = 10000, SpeakMs = 400, AckMs = 15000, IdleMs = 600000, IdleWarningMs = 30000, SignMs = 8000;
    const int LongestFirst = 2 + 2 + 32 + 65 + 32 + 64, LongestWords = 256, LongestInput = 8 + 4096;
    static readonly int[] Sizes = { 640, 960, 1280, 1920 }, Rates = { 4, 8, 10, 12 }, Bits = { 200000, 500000, 1000000, 2000000 };

    static readonly Stopwatch Started = Stopwatch.StartNew();
    static long Clock { get { return Started.ElapsedMilliseconds; } }

    readonly Stream input = Console.OpenStandardInput(), output = Console.OpenStandardOutput();
    readonly BlockingCollection<byte[]> arrived = new BlockingCollection<byte[]>(64);
    readonly object sending = new object(), state = new object();
    readonly AutoResetEvent turn = new AutoResetEvent(false);
    readonly ManualResetEvent ready = new ManualResetEvent(false);

    Entry entry;
    Entry.Phone phone;
    Way toPhone, fromPhone;
    bool control, logged;
    string monitor;
    Sign sign;
    volatile Hands hands;
    Mutex only;
    int ended, longest = LongestFirst;
    long heard, spoken, used;
    bool warned;

    // What is on its way to the phone; all of it under `state`.
    readonly List<long> clocks = new List<long>();
    long newest = -1, outstandingAt;
    uint sequence, outstanding;
    int tier = 1, wanted = 1, most = 3;
    bool wantsKey = true;

    [STAThread]
    static void Main(string[] words)
    {
        // What a crash leaves behind must not hold a picture of the screen or a typed letter.
        SetErrorMode(0x8003);
        try { WerSetFlags(1); } catch (EntryPointNotFoundException) { }
        if (words.Length != 1 || words[0] != "open") Environment.Exit(Bad);
        Desktop.UsePixels();
        var session = new Session();
        try { session.Run(); }
        catch (Exception) { session.End("capture-failed", Failed); }
    }

    void Run()
    {
        entry = Entry.Read();
        var lasting = entry == null ? null : Lasting.Find(entry.Id, entry.Helper);
        if (lasting == null) { Refuse(Refusal, Off); return; }
        Seal.M2 asked;
        byte[] transcript;
        using (lasting)
        using (var fresh = new Fresh())
        {
            var n = Seal.Random(32);
            var first = Seal.M1(n, fresh.Public, lasting.Public);
            Write(first);
            Spawn(Listen);
            byte[] second;
            if (!arrived.TryTake(out second, OpeningMs) || second == null) { Refuse(Refusal, Bad); return; }
            try
            {
                asked = Seal.ReadM2(second, n, fresh.Public, lasting.Public);
                phone = entry.Phones.FirstOrDefault(p => Seal.Same(p.Key, asked.Phone));
                control = asked.Mode == Seal.Control;
                if (phone == null || control && !phone.Control || entry.Over(phone.Key)) { Refuse(Refusal, Off); return; }
                transcript = Seal.Transcript(first, second);
                var secret = fresh.Shared(asked.PhoneFresh);
                toPhone = new Way(Seal.HelperKey(secret, transcript, asked.Mode));
                fromPhone = new Way(Seal.PhoneKey(secret, transcript, asked.Mode));
                Array.Clear(secret, 0, secret.Length);
            }
            catch (Broken) { Refuse(Refusal, Bad); return; }
            // From here on it is the owner's phone that asks.
            if (Entry.Stopped()) { Refuse(RefusalStopped, Stopped); return; }
            if (!Alone()) { Refuse(RefusalBusy, Failed); return; }
            if (Desktop.Now() == Desktop.State.Locked) { Refuse(RefusalLocked, Locked); return; }
            var screens = Desktop.Monitors();
            var found = screens.FirstOrDefault(m => asked.Monitor == "" ? m.Main : m.Id == asked.Monitor);
            if (found == null) { Refuse(RefusalMonitor, Gone); return; }
            monitor = found.Id;
            // Nobody looks without a line in the log.
            Log("start");
            logged = true;
            if (control) hands = new Hands(found.Area);
            heard = used = Clock;
            longest = Way.Tag + 1 + (control ? LongestInput : LongestWords);
            Send(1, Seal.Hello(lasting.Sign(Seal.HelperSays(transcript)), Clock, entry.ViewSince, entry.ControlSince, entry.Phones.Count));
            Say("type", "displays", "displays", screens.Select(m => new Dictionary<string, object> { { "id", m.Id }, { "name", m.Name }, { "width", m.Area.Width }, { "height", m.Area.Height }, { "main", m.Main } }).ToArray());
        }
        Spawn(Hear);
        Spawn(Watch);
        // The phone has checked who this is; `Watch` ends it when that never comes.
        ready.WaitOne();
        sign = new Sign(phone.Name, control, Rest, () => { try { Entry.Stop(); } finally { End("stopped", Stopped); } }, () => End("sign-closed", SignClosed));
        Spawn(Show);
        Application.Run(sign);
        End("sign-closed", SignClosed);
    }

    bool Alone()
    {
        only = new Mutex(false, @"Local\Phren.Screen.Viewer");
        // Changing the monitor: the last one may still be on its way out.
        try { return only.WaitOne(2500); } catch (AbandonedMutexException) { return true; }
    }

    void Spawn(Action work)
    {
        new Thread(() =>
        {
            try { work(); }
            catch (Broken) { End("bad-control", Bad); }
            catch (Exception) { End("capture-failed", Failed); }
        }) { IsBackground = true }.Start();
    }

    // The pipes

    void Write(byte[] message)
    {
        var all = new byte[4 + message.Length];
        for (int i = 0; i < 4; i++) all[i] = (byte)(message.Length >> (3 - i) * 8);
        Buffer.BlockCopy(message, 0, all, 4, message.Length);
        output.Write(all, 0, all.Length);
        output.Flush();
    }
    void Refuse(byte reason, int code) { ended = 1; try { Write(Seal.Refused(reason)); } catch (IOException) { } Environment.Exit(code); }

    byte[] Exactly(int size)
    {
        var bytes = new byte[size];
        for (int at = 0; at < size; )
        {
            int got = input.Read(bytes, at, size - at);
            if (got <= 0) return null;
            at += got;
        }
        return bytes;
    }
    /// The Hook holds the pipe open for the session: its end means that the phone or the Hook is gone.
    void Listen()
    {
        while (true)
        {
            var head = Exactly(4);
            byte[] message = null;
            if (head != null)
            {
                long size = (long)head[0] << 24 | (long)head[1] << 16 | (long)head[2] << 8 | head[3];
                if (size < 1 || size > Volatile.Read(ref longest)) throw new Broken("size");
                message = Exactly((int)size);
            }
            arrived.Add(message);
            if (message == null) return;
        }
    }

    void Send(byte kind, byte[] content)
    {
        // The count and the order on the pipe belong together.
        lock (sending)
        {
            if (Volatile.Read(ref ended) != 0) return;
            Write(toPhone.Close(kind, content));
            Interlocked.Exchange(ref spoken, Clock);
        }
    }
    void Say(params object[] pairs) { Send(4, Words.Write(pairs)); }

    /// Every way out. Nothing stays pressed, and the phone is told why when the line still takes it.
    void End(string why, int code)
    {
        if (Interlocked.Exchange(ref ended, 1) != 0) { Thread.Sleep(Timeout.Infinite); return; }
        try { if (hands != null) hands.LetGo(); } catch (Exception) { }
        var last = new Thread(() =>
        {
            try { lock (sending) if (toPhone != null) Write(toPhone.Close(4, Words.Write("type", "end", "why", why))); } catch (Exception) { }
        }) { IsBackground = true };
        last.Start();
        last.Join(300);
        try { if (logged) Log("end"); } catch (Exception) { }
        Environment.Exit(code);
    }

    /// When, which phone, view or control: nothing else is ever written.
    void Log(string what)
    {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Phren");
        Directory.CreateDirectory(folder);
        var mark = string.Concat(Seal.Hash(phone.Key).Take(4).Select(b => b.ToString("x2")));
        var line = Words.Write("at", DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture), "event", what, "mode", control ? "control" : "view", "phone", phone.Name, "key", mark);
        File.AppendAllText(Path.Combine(folder, "screen-log.jsonl"), Encoding.UTF8.GetString(line) + "\n");
    }

    // What must hold

    /// Looked at before every picture and every act. Ends the session, or says whether it may go on now.
    bool Allowed()
    {
        if (entry.Over(phone.Key)) End("off", Off);
        var now = Desktop.Now();
        if (now == Desktop.State.Locked) End("locked", Locked);
        return now == Desktop.State.Open && !sign.Resting && sign.Fresh && !Filled();
    }
    bool Filled()
    {
        var at = Desktop.Monitors().FirstOrDefault(m => m.Id == monitor);
        return at != null && Desktop.FullScreen(at.Area);
    }
    /// Whether the sign and the picture rest: a game or a film fills the screen, or Windows asks for an administrator.
    bool Rest() { return Desktop.Now() != Desktop.State.Open || Filled(); }

    void Watch()
    {
        for (int round = 0; ; round++)
        {
            Thread.Sleep(50);
            var now = Clock;
            if (hands != null) hands.Watch();
            if (now - Interlocked.Read(ref heard) > SilentMs) End("silent", Done);
            long idle = now - Interlocked.Read(ref used);
            if (idle > IdleMs) End("idle", Done);
            lock (state) if (outstanding != 0 && now - outstandingAt > AckMs) outstanding = uint.MaxValue;
            if (Volatile.Read(ref outstanding) == uint.MaxValue) End("slow-link", Done);
            // A line that is full is no reason to wait here: then something is on its way anyway.
            if (now - Interlocked.Read(ref spoken) > SpeakMs && Monitor.TryEnter(sending))
                try { Send(5, new byte[0]); } finally { Monitor.Exit(sending); }
            if (idle < IdleMs - IdleWarningMs) warned = false;
            else if (!warned && Monitor.TryEnter(sending))
                try { warned = true; Say("type", "idle", "closesInMs", IdleWarningMs); } finally { Monitor.Exit(sending); }
            if (round % 5 == 0)
            {
                if (entry.Over(phone.Key)) End("off", Off);
                if (Desktop.Now() == Desktop.State.Locked) End("locked", Locked);
            }
            if (round % 20 == 0)
            {
                // The administrator may have taken it away or written another one.
                var written = Entry.Read();
                var still = written == null || written.Id != entry.Id ? null : written.Phones.FirstOrDefault(p => Seal.Same(p.Key, phone.Key));
                if (still == null || control && !still.Control) End("off", Off);
            }
        }
    }

    // What the phone says

    void Hear()
    {
        bool first = true;
        while (true)
        {
            var frame = arrived.Take();
            if (frame == null) End("gone", Done);
            byte kind;
            var said = fromPhone.Open(frame, out kind);
            Interlocked.Exchange(ref heard, Clock);
            if (first != (kind == 1)) throw new Broken("order");
            first = false;
            if (kind == 1 || kind == 4)
            {
                if (said.Length != 0) throw new Broken("left over");
                if (kind == 1) ready.Set();
            }
            else if (kind == 2) Told(Words.Read(said, 0, LongestWords));
            else if (kind == 3 && control) Act(said);
            else throw new Broken("kind");
        }
    }

    void Told(Dictionary<string, object> said)
    {
        var type = Words.Text(said, "type");
        if (type == "use") { Words.Only(said, "type"); Interlocked.Exchange(ref used, Clock); return; }
        if (type == "set")
        {
            Words.Only(said, "type", "tier");
            var asked = (int)Words.Number(said, "tier", 0, Sizes.Length - 1);
            lock (state) wanted = Math.Min(asked, most);
            return;
        }
        if (type != "ack" && type != "keyframe") throw new Broken("words");
        Words.Only(said, "type", "seq");
        var number = (uint)Words.Number(said, "seq", 1, uint.MaxValue - 1);
        long took;
        int shown;
        lock (state)
        {
            if (number > sequence) throw new Broken("seq");
            if (number != outstanding) return;
            outstanding = 0;
            took = Clock - outstandingAt;
            shown = tier;
            if (type == "keyframe") wantsKey = true;
        }
        if (type == "ack") Say("type", "stats", "seq", number, "ackMs", took, "tier", shown);
        turn.Set();
    }

    void Act(byte[] said)
    {
        var now = Clock;
        if (said.Length < 8) throw new Broken("short");
        var clock = Seal.Number(said, 0);
        var words = Words.Read(said, 8, LongestInput - 8);
        Words.Only(words, "type", "id", "do");
        if (Words.Text(words, "type") != "input") throw new Broken("words");
        var id = Words.Number(words, "id", 1, uint.MaxValue);
        var what = words["do"] as Dictionary<string, object>;
        if (what == null) throw new Broken("words");
        var act = Words.Act(what);
        bool late;
        lock (state)
        {
            if (clock < newest) throw new Broken("clock");
            newest = clock;
            late = now - clock > LateMs;
            // Clocks that are long over are forgotten; an act that names one of those is late in any case.
            if (!late && clocks.BinarySearch(clock) < 0) throw new Broken("clock");
        }
        Interlocked.Exchange(ref used, now);
        var with = hands;
        bool done = false;
        if (late || sign == null || !Allowed()) with.LetGo();
        else done = act(with);
        Say("type", "did", "id", id, "ok", done);
    }

    // What the phone sees

    void Show()
    {
        Camera camera = null;
        Encoder encoder = null;
        Packer packer = null;
        byte[] plane = null;
        var size = Size.Empty;
        bool paused = false;
        int epoch = 0, tooLarge = 0;
        long next = 0, micros = 0, signAt = Clock, stamped = 0;
        try
        {
            while (true)
            {
                if (!Allowed())
                {
                    bool resting = Rest();
                    if (resting != paused) { paused = resting; Say("type", "paused", "paused", paused); }
                    if (resting) signAt = Clock; else if (Clock - signAt > SignMs) End("sign-closed", SignClosed);
                    lock (state) wantsKey = true;
                    Thread.Sleep(50);
                    continue;
                }
                signAt = Clock;
                if (paused) { paused = false; Say("type", "paused", "paused", false); }
                long wait;
                bool key, announce;
                int now;
                lock (state)
                {
                    wait = outstanding != 0 ? 50 : next - Clock;
                    // The first picture always comes in the first quality; what the phone chose meanwhile follows it.
                    if (sequence > 0 && wait <= 0 && tier != wanted) { tier = wanted; wantsKey = true; }
                    now = tier; key = wantsKey;
                }
                if (wait > 0) { turn.WaitOne((int)Math.Min(wait, 50)); continue; }
                next = Clock + 1000 / Rates[now];

                var at = Desktop.Monitors().FirstOrDefault(m => m.Id == monitor);
                if (at == null) End("display-gone", Gone);
                if (camera == null || camera.Area != at.Area)
                {
                    if (camera != null) camera.Dispose();
                    camera = new Camera(at.Area);
                    if (hands != null) { hands.LetGo(); hands = new Hands(at.Area); }
                    key = true;
                }
                var clock = Clock;
                bool changed;
                // Between the look at the desktop and the picture Windows may have asked for an administrator.
                try { changed = camera.Take(); } catch (System.ComponentModel.Win32Exception) { if (Allowed()) throw; continue; }
                if (!changed && !key)
                {
                    if (clock - stamped >= SpeakMs && Allowed()) { stamped = clock; Stamped(3, clock, new byte[0]); }
                    continue;
                }
                var fit = camera.Fit(Sizes[now]);
                if (encoder == null || fit != size || key)
                {
                    if (encoder != null) encoder.Dispose();
                    encoder = new Encoder(fit.Width, fit.Height, Rates[now], Bits[now]);
                    packer = new Packer();
                    plane = new byte[fit.Width * fit.Height * 3 / 2];
                    size = fit;
                    key = true;
                }
                announce = key;
                camera.Nv12(plane, size);
                micros = Math.Max(micros + 1, Started.ElapsedTicks * 1000000 / Stopwatch.Frequency);
                bool whole;
                var body = packer.Pack(encoder.Encode(plane, micros), size, micros, out whole);
                if (body == null)
                {
                    if (now == 0 && ++tooLarge >= 3) End("slow-link", Done);
                    lock (state) { most = Math.Max(0, Math.Min(most, now - 1)); wanted = Math.Min(wanted, most); if (sequence == 0) tier = wanted; wantsKey = true; }
                    continue;
                }
                if (announce && !whole) throw new InvalidDataException("encoder");
                tooLarge = 0;
                if (!Allowed()) { lock (state) wantsKey = true; continue; }
                uint number;
                int top;
                lock (state)
                {
                    number = ++sequence; top = most;
                    outstanding = number; outstandingAt = Clock;
                    if (announce) wantsKey = false;
                }
                for (int i = 0; i < 4; i++) body[12 + i] = (byte)(number >> (3 - i) * 8);
                if (announce) Say("type", "start", "version", 1, "mode", control ? "control" : "view", "display", monitor, "codec", "h264", "epoch", ++epoch, "width", size.Width, "height", size.Height, "tier", now, "maxTier", top);
                stamped = clock;
                Stamped(2, clock, body);
            }
        }
        finally
        {
            if (encoder != null) encoder.Dispose();
            if (camera != null) camera.Dispose();
        }
    }

    /// A picture or a `still`, and its clock among those that an act may name.
    void Stamped(byte kind, long clock, byte[] body)
    {
        lock (state)
        {
            clocks.RemoveAll(c => clock - c > 2 * LateMs);
            if (clocks.Count == 0 || clocks[clocks.Count - 1] < clock) clocks.Add(clock);
        }
        Send(kind, Seal.Join(Seal.Number(clock), body));
    }

    [DllImport("kernel32.dll")] static extern int SetErrorMode(int mode);
    [DllImport("kernel32.dll")] static extern int WerSetFlags(int flags);
}
