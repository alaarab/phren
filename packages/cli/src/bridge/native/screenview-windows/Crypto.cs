using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

/// AES-256-GCM by Windows; .NET Framework has none of its own.
sealed class Cipher : IDisposable
{
    IntPtr algorithm, key;

    public Cipher(byte[] secret)
    {
        if (secret.Length != 32) throw new ArgumentException("key");
        Must(BCryptOpenAlgorithmProvider(out algorithm, "AES", null, 0));
        try
        {
            var mode = System.Text.Encoding.Unicode.GetBytes("ChainingModeGCM\0");
            Must(BCryptSetProperty(algorithm, "ChainingMode", mode, mode.Length, 0));
            Must(BCryptGenerateSymmetricKey(algorithm, out key, IntPtr.Zero, 0, secret, secret.Length, 0));
        }
        catch { Dispose(); throw; }
    }

    /// The sealed bytes with the 16 byte tag at the end.
    public byte[] Close(byte[] nonce, byte[] plain)
    {
        var sealedBytes = new byte[plain.Length + Way.Tag];
        int done;
        using (var with = new Info(nonce, new byte[Way.Tag]))
        {
            Must(BCryptEncrypt(key, plain, plain.Length, ref with.Value, IntPtr.Zero, 0, sealedBytes, plain.Length, out done, 0));
            if (done != plain.Length) throw new CryptographicException();
            Marshal.Copy(with.Value.tag, sealedBytes, plain.Length, Way.Tag);
        }
        return sealedBytes;
    }

    /// Null when the tag is not right.
    public byte[] Open(byte[] nonce, byte[] sealedBytes)
    {
        int size = sealedBytes.Length - Way.Tag, done;
        var plain = new byte[size];
        var tag = new byte[Way.Tag];
        Buffer.BlockCopy(sealedBytes, size, tag, 0, Way.Tag);
        using (var with = new Info(nonce, tag))
        {
            int status = BCryptDecrypt(key, sealedBytes, size, ref with.Value, IntPtr.Zero, 0, plain, size, out done, 0);
            if (status == unchecked((int)0xC000A002)) return null;
            Must(status);
        }
        if (done != size) throw new CryptographicException();
        return plain;
    }

    public void Dispose()
    {
        if (key != IntPtr.Zero) { BCryptDestroyKey(key); key = IntPtr.Zero; }
        if (algorithm != IntPtr.Zero) { BCryptCloseAlgorithmProvider(algorithm, 0); algorithm = IntPtr.Zero; }
    }

    static void Must(int status) { if (status != 0) throw new CryptographicException(status); }

    /// BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO with its nonce and tag in memory that stays where it is.
    sealed class Info : IDisposable
    {
        public Mode Value;
        public Info(byte[] nonce, byte[] tag)
        {
            Value = new Mode { size = Marshal.SizeOf(typeof(Mode)), version = 1, nonceSize = nonce.Length, tagSize = tag.Length };
            Value.nonce = Marshal.AllocHGlobal(nonce.Length); Value.tag = Marshal.AllocHGlobal(tag.Length);
            Marshal.Copy(nonce, 0, Value.nonce, nonce.Length); Marshal.Copy(tag, 0, Value.tag, tag.Length);
        }
        public void Dispose() { Marshal.FreeHGlobal(Value.nonce); Marshal.FreeHGlobal(Value.tag); }
    }
    [StructLayout(LayoutKind.Sequential)] struct Mode
    {
        public int size, version;
        public IntPtr nonce; public int nonceSize;
        public IntPtr more; public int moreSize;
        public IntPtr tag; public int tagSize;
        public IntPtr running; public int runningSize, moreDone; public long done; public int flags;
    }

    [DllImport("bcrypt.dll", CharSet = CharSet.Unicode)] static extern int BCryptOpenAlgorithmProvider(out IntPtr algorithm, string name, string maker, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptCloseAlgorithmProvider(IntPtr algorithm, int flags);
    [DllImport("bcrypt.dll", CharSet = CharSet.Unicode)] static extern int BCryptSetProperty(IntPtr thing, string name, byte[] value, int size, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptGenerateSymmetricKey(IntPtr algorithm, out IntPtr key, IntPtr room, int roomSize, byte[] secret, int size, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptDestroyKey(IntPtr key);
    [DllImport("bcrypt.dll")] static extern int BCryptEncrypt(IntPtr key, byte[] from, int size, ref Mode mode, IntPtr iv, int ivSize, byte[] into, int room, out int done, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptDecrypt(IntPtr key, byte[] from, int size, ref Mode mode, IntPtr iv, int ivSize, byte[] into, int room, out int done, int flags);
}

/// A fresh key of this one opening. It never leaves this process and is gone with it.
sealed class Fresh : IDisposable
{
    readonly CngKey key;
    public readonly byte[] Public;

    public Fresh() : this(CngKey.Create(CngAlgorithm.ECDiffieHellmanP256)) { }
    Fresh(CngKey key) { this.key = key; Public = Curve.Point(key.Export(CngKeyBlobFormat.EccPublicBlob)); }

    /// Only for the shared test values: a key that is no secret.
    public static Fresh Known(byte[] point, byte[] number) { return new Fresh(CngKey.Import(Curve.Blob(0x324B4345, point, number), CngKeyBlobFormat.EccPrivateBlob)); }

    /// The x coordinate both sides reach, as it is. Windows refuses a point that is not on the curve when it reads it.
    public byte[] Shared(byte[] other)
    {
        CngKey theirs;
        try { theirs = CngKey.Import(Curve.Blob(0x314B4345, other, null), CngKeyBlobFormat.EccPublicBlob); }
        catch (CryptographicException) { throw new Broken("point"); }
        using (theirs)
        using (var mine = new ECDiffieHellmanCng(key))
        using (var secret = mine.DeriveSecretAgreementHandle(theirs))
        {
            var bytes = new byte[32];
            int size, status = NCryptDeriveKey(secret, "TRUNCATE", IntPtr.Zero, bytes, bytes.Length, out size, 0);
            if (status != 0 || size != 32) throw new CryptographicException(status);
            // Windows gives this one number with its lowest byte first.
            Array.Reverse(bytes);
            return bytes;
        }
    }
    public void Dispose() { key.Dispose(); }

    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode)]
    static extern int NCryptDeriveKey(Microsoft.Win32.SafeHandles.SafeNCryptSecretHandle secret, string how, IntPtr parameters, byte[] into, int room, out int size, int flags);
}

/// The helper's lasting key in Windows' key store: for this user, in the TPM where there is one, and never to be carried away.
sealed class Lasting : IDisposable
{
    static readonly CngProvider[] Stores = { new CngProvider("Microsoft Platform Crypto Provider"), CngProvider.MicrosoftSoftwareKeyStorageProvider };
    readonly CngKey key;
    public readonly byte[] Public;

    Lasting(CngKey key) { this.key = key; Public = Curve.Point(key.Export(CngKeyBlobFormat.EccPublicBlob)); }
    static string Name(Guid entry) { return "Phren.Screen." + entry.ToString("D"); }

    /// The key that belongs to this entry and is the one written there, or null.
    public static Lasting Find(Guid entry, byte[] expected)
    {
        foreach (var store in Stores)
        {
            CngKey key;
            try { if (!CngKey.Exists(Name(entry), store)) continue; key = CngKey.Open(Name(entry), store); }
            catch (CryptographicException) { continue; }
            if (key.Algorithm == CngAlgorithm.ECDsaP256)
            {
                var found = new Lasting(key);
                if (Seal.Same(found.Public, expected)) return found;
            }
            key.Dispose();
        }
        return null;
    }
    public static Lasting Make(Guid entry)
    {
        CryptographicException last = null;
        foreach (var store in Stores)
            try
            {
                return new Lasting(CngKey.Create(CngAlgorithm.ECDsaP256, Name(entry), new CngKeyCreationParameters { Provider = store, ExportPolicy = CngExportPolicies.None, KeyUsage = CngKeyUsages.Signing }));
            }
            catch (CryptographicException error) { last = error; }
        throw last;
    }

    public byte[] Sign(byte[] said)
    {
        using (var signer = new ECDsaCng(key))
        {
            var signature = signer.SignHash(Seal.Hash(said));
            if (signature.Length != 64) throw new CryptographicException();
            return signature;
        }
    }
    /// Takes it out of the key store for good.
    public void Delete() { key.Delete(); }
    public void Dispose() { key.Dispose(); }

    /// For the shared test values: whether `point` signed this.
    public static bool Verify(byte[] point, byte[] said, byte[] signature)
    {
        using (var theirs = CngKey.Import(Curve.Blob(0x31534345, point, null), CngKeyBlobFormat.EccPublicBlob))
        using (var verifier = new ECDsaCng(theirs)) return verifier.VerifyHash(Seal.Hash(said), signature);
    }
}

/// Between `04 | x | y` and Windows' own form, which has a mark and the size before the numbers.
static class Curve
{
    public static byte[] Blob(int mark, byte[] point, byte[] number)
    {
        if (point.Length != 65 || point[0] != 4) throw new Broken("point");
        var blob = new byte[8 + 64 + (number == null ? 0 : 32)];
        BitConverter.GetBytes(mark).CopyTo(blob, 0);
        blob[4] = 32;
        Buffer.BlockCopy(point, 1, blob, 8, 64);
        if (number != null) Buffer.BlockCopy(number, 0, blob, 72, 32);
        return blob;
    }
    public static byte[] Point(byte[] blob)
    {
        if (blob.Length != 72 || blob[4] != 32) throw new CryptographicException();
        var point = new byte[65];
        point[0] = 4;
        Buffer.BlockCopy(blob, 8, point, 1, 64);
        return point;
    }
}
