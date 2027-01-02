using System; using System.Linq; using System.Numerics; using System.Security.Cryptography;
/// Checks an Ed25519 signature (RFC 8032). Windows has none for .NET Framework. Only public values go through it, so its time may differ.
static class Ed25519 {
  static readonly BigInteger P = BigInteger.Pow(2, 255) - 19, L = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
  static readonly BigInteger D = M(-121665 * Inv(121666)), I = BigInteger.ModPow(2, (P - 1) / 4, P);
  static BigInteger M(BigInteger a) { a %= P; return a.Sign < 0 ? a + P : a; }
  static BigInteger Inv(BigInteger a) { return BigInteger.ModPow(a, P - 2, P); }
  static BigInteger Read(byte[] b, int from) { return new BigInteger(b.Skip(from).Take(32).Concat(new byte[] { 0 }).ToArray()); }
  static BigInteger[] Point(BigInteger x, BigInteger y) { return new[] { x, y, BigInteger.One, M(x * y) }; }
  static BigInteger[] Add(BigInteger[] p, BigInteger[] q) {
    BigInteger a = M((p[1] - p[0]) * (q[1] - q[0])), b = M((p[1] + p[0]) * (q[1] + q[0])), c = M(2 * p[3] * q[3] % P * D), d = M(2 * p[2] * q[2]), e = b - a, f = d - c, g = d + c, h = b + a;
    return new[] { M(e * f), M(g * h), M(f * g), M(e * h) }; }
  static BigInteger[] Times(BigInteger n, BigInteger[] p) { var r = Point(0, 1); for (; n > 0; n >>= 1) { if (!n.IsEven) r = Add(r, p); p = Add(p, p); } return r; }
  static BigInteger[] Open(byte[] b, int from) {
    BigInteger y = Read(b, from), sign = y >> 255; y &= (BigInteger.One << 255) - 1; if (y >= P) return null;
    BigInteger u = M(y * y - 1), v = M(D * y * y + 1), xx = M(u * Inv(v)), x = BigInteger.ModPow(xx, (P + 3) / 8, P);
    if (M(x * x - xx) != 0) x = M(x * I); if (M(x * x - xx) != 0 || x.IsZero && sign == 1) return null;
    return Point((x & 1) != sign ? P - x : x, y); }
  static readonly BigInteger[] B = Open(new byte[] { 0x58 }.Concat(Enumerable.Repeat((byte)0x66, 31)).ToArray(), 0);
  public static bool Verify(byte[] key, byte[] message, byte[] signature) {
    if (key.Length != 32 || signature.Length != 64) return false;
    BigInteger[] a = Open(key, 0), r = Open(signature, 0); var s = Read(signature, 32); if (a == null || r == null || s >= L) return false;
    // A key or point of small order would let one signature stand for many messages. An honest key has the order L.
    if (Same(Times(8, a), Point(0, 1)) || Same(Times(8, r), Point(0, 1)) || !Same(Times(L, a), Point(0, 1))) return false;
    byte[] h; using (var sha = SHA512.Create()) h = sha.ComputeHash(signature.Take(32).Concat(key).Concat(message).ToArray());
    var k = new BigInteger(h.Concat(new byte[] { 0 }).ToArray()) % L; return Same(Times(s, B), Add(r, Times(k, a))); }
  static bool Same(BigInteger[] p, BigInteger[] q) { return M(p[0] * q[2] - q[0] * p[2]).IsZero && M(p[1] * q[2] - q[1] * p[2]).IsZero; }
}
