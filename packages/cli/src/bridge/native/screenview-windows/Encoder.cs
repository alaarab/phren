using System; using System.Collections.Generic; using System.Runtime.InteropServices;
/// Windows' own H.264 encoder: one picture in, one picture out, nothing held back.
sealed class Encoder : IDisposable {
  [ComImport, Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IAttributes { }
  [ComImport, Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMediaType {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17();
    void SetUInt32([In] ref Guid key, uint value); void SetUInt64([In] ref Guid key, ulong value); void a20(); void SetGuid([In] ref Guid key, [In] ref Guid value); }
  [ComImport, Guid("045fa593-8799-42b8-bc8d-8968c6453507"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IBuffer {
    void Lock(out IntPtr data, out int max, out int current); void Unlock(); void GetLength(out int length); void SetLength(int length); void GetMax(out int max); }
  [ComImport, Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ISample {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17(); void a18(); void a19();
    void a20(); void a21(); void a22(); void a23(); void a24(); void a25(); void a26(); void a27(); void a28(); void a29();
    void b0(); void b1(); void b2(); void SetTime(long time); void b4(); void SetDuration(long time); void b6(); void b7(); void ToBuffer(out IBuffer buffer); void AddBuffer(IBuffer buffer); }
  [StructLayout(LayoutKind.Sequential)] struct StreamInfo { public int flags, size, alignment; }
  [StructLayout(LayoutKind.Sequential)] struct Output { public int stream; public IntPtr sample; public int status; public IntPtr events; }
  [ComImport, Guid("bf94c121-5b05-4e6f-8000-ba598961414d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ITransform {
    void a0(); void a1(); void a2(); void a3(); void GetOutputStreamInfo(int id, out StreamInfo info); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11();
    void SetInputType(int id, IMediaType type, int flags); void SetOutputType(int id, IMediaType type, int flags); void a14(); void a15(); void a16(); void a17(); void a18(); void a19();
    void ProcessMessage(int message, IntPtr value); void ProcessInput(int id, ISample sample, int flags); [PreserveSig] int ProcessOutput(int flags, int count, ref Output output, out int status); }
  [ComImport, Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ICodec {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); [PreserveSig] int SetValue([In] ref Guid key, [In] ref object value); }
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFStartup(int version, int flags);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMediaType(out IMediaType type);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateSample(out ISample sample);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMemoryBuffer(int size, out IBuffer buffer);
  static Guid Code(string four) { return new Guid(BitConverter.ToInt32(System.Text.Encoding.ASCII.GetBytes(four), 0), 0, 0x10, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71); }
  const int NeedMore = unchecked((int)0xC00D6D72);
  readonly ITransform mft; readonly int room; public readonly int Width, Height; public string Settings = "";
  static Encoder() { MFStartup(0x20070, 1); }
  public Encoder(int width, int height, int fps, int bits) {
    Width = width; Height = height;
    mft = (ITransform)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("6ca50344-051a-4ded-9779-a43305165e35")));
    Set("9c27891a-ed7a-40e1-88e8-b22727a024ee", true);          // low latency
    Set("1c0608e9-370c-4710-8a58-cb6181c42423", 0u);            // constant bit rate
    Set("8d390aac-dc5c-4200-b57f-814d04babab2", 0u);            // no B pictures
    Set("95f31b26-95a4-41aa-9303-246a7fc6eef1", 3600u);         // key pictures only when asked for
    mft.SetOutputType(0, Describe("H264", fps, bits), 0); mft.SetInputType(0, Describe("NV12", fps, 0), 0);
    StreamInfo info; mft.GetOutputStreamInfo(0, out info); room = Math.Max(info.size, width * height * 2);
    mft.ProcessMessage(0x10000000, IntPtr.Zero); mft.ProcessMessage(0x10000003, IntPtr.Zero);
  }
  void Set(string key, object value) { var k = new Guid(key); int hr = ((ICodec)mft).SetValue(ref k, ref value); if (hr != 0) Settings += key.Substring(0, 8) + "=" + hr.ToString("x") + " "; }
  IMediaType Describe(string four, int fps, int bits) {
    IMediaType t; MFCreateMediaType(out t);
    Action<string, uint> u = (k, v) => { var g = new Guid(k); t.SetUInt32(ref g, v); }; Action<string, int, int> pair = (k, a, b) => { var g = new Guid(k); t.SetUInt64(ref g, ((ulong)(uint)a << 32) | (uint)b); };
    Guid major = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f"), video = Code("vids"), sub = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5"), code = Code(four);
    t.SetGuid(ref major, ref video); t.SetGuid(ref sub, ref code); pair("1652c33d-d6b2-4012-b834-72030849a37d", Width, Height); pair("c459a2e8-3d2c-4e44-b132-fee5156c7bb0", fps, 1);
    pair("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6", 1, 1); u("e2724bb8-e676-4806-b4b2-a8d6efb44ccd", 2);
    if (bits > 0) { u("20332624-fb0d-4d9e-bd0d-cbf6786c102e", (uint)bits); u("ad76a80b-2d5c-4e0b-b375-64e520137036", 77); }
    return t; }
  /// The next picture is complete in itself.
  public void Key() { Set("398c1b98-8353-475a-9ef2-8f265d260345", 1u); }
  public byte[] Encode(byte[] nv12, long micros) {
    IBuffer b; MFCreateMemoryBuffer(nv12.Length, out b); IntPtr at; int max, now; b.Lock(out at, out max, out now); Marshal.Copy(nv12, 0, at, nv12.Length); b.Unlock(); b.SetLength(nv12.Length);
    ISample s; MFCreateSample(out s); s.AddBuffer(b); s.SetTime(micros * 10); s.SetDuration(333333); mft.ProcessInput(0, s, 0); Marshal.ReleaseComObject(s); Marshal.ReleaseComObject(b);
    var all = new List<byte>();
    while (true) { IBuffer o; MFCreateMemoryBuffer(room, out o); ISample os; MFCreateSample(out os); os.AddBuffer(o); var one = new Output(); one.sample = Marshal.GetIUnknownForObject(os); int status; int hr = mft.ProcessOutput(0, 1, ref one, out status);
      try { if (hr == NeedMore) return all.ToArray(); Marshal.ThrowExceptionForHR(hr); o.Lock(out at, out max, out now); var part = new byte[now]; Marshal.Copy(at, part, 0, now); o.Unlock(); all.AddRange(part); }
      finally { Marshal.Release(one.sample); if (one.events != IntPtr.Zero) Marshal.Release(one.events); Marshal.ReleaseComObject(os); Marshal.ReleaseComObject(o); } } }
  public void Dispose() { Marshal.FinalReleaseComObject(mft); }
}
