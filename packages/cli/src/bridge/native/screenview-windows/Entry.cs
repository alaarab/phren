using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32;

/// Who may look, as the administrator step wrote it. A program of the same user can read it and change nothing.
sealed class Entry
{
    public sealed class Phone { public byte[] Key; public string Name; public bool Control; public long ViewSince, ControlSince; }

    /// Another one after each switching on. `KeyId` names the helper's lasting key, which stays, so that the other phones know it again.
    public Guid Id, KeyId;
    public byte[] Helper;
    /// The folder of the program that belongs to this entry.
    public string Program;
    public List<Phone> Phones = new List<Phone>();
    public long ViewSince { get { return Phones.Min(p => p.ViewSince); } }
    /// 0 when no phone may use mouse and keyboard.
    public long ControlSince { get { return Phones.Where(p => p.Control).Select(p => p.ControlSince).DefaultIfEmpty(0).Min(); } }

    const string Root = @"SOFTWARE\Phren", Ended = @"Software\Phren\Screen";
    static readonly SecurityIdentifier Administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
        System = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);

    /// Null when there is none, when it is not whole, or when anybody but an administrator could have written it.
    public static Entry Read()
    {
        try
        {
            var me = WindowsIdentity.GetCurrent().User.Value;
            using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (var phren = Trusted(machine, Root))
            using (var screen = Trusted(phren, "Screen"))
            using (var mine = Trusted(screen, me))
            using (var phones = Trusted(mine, "Phones"))
            {
                if (phones == null) return null;
                var entry = new Entry { Id = Guid.ParseExact((string)mine.GetValue("Id"), "D"), KeyId = Guid.ParseExact((string)mine.GetValue("KeyId"), "D"), Program = (string)mine.GetValue("Program"), Helper = (byte[])mine.GetValue("Helper") };
                if (entry.Helper.Length != 65) return null;
                var names = phones.GetSubKeyNames();
                if (names.Length < 1 || names.Length > 16) return null;
                foreach (var name in names)
                    using (var row = Trusted(phones, name))
                    {
                        if (row == null) return null;
                        var phone = new Phone { Key = (byte[])row.GetValue("Key"), Name = (string)row.GetValue("Name"), ViewSince = (long)row.GetValue("ViewSince"), ControlSince = (long)row.GetValue("ControlSince", 0L) };
                        phone.Control = phone.ControlSince > 0;
                        if (phone.Key.Length != 32 || !Seal.IsName(phone.Name) || phone.ViewSince <= 0) return null;
                        entry.Phones.Add(phone);
                    }
                return entry;
            }
        }
        // Whatever cannot be read lets nobody look.
        catch (Exception) { return null; }
    }

    /// A key that only administrators and Windows itself may change, or null.
    static RegistryKey Trusted(RegistryKey above, string name)
    {
        var key = above == null ? null : above.OpenSubKey(name, RegistryKeyPermissionCheck.ReadSubTree, RegistryRights.ReadKey);
        if (key == null) return null;
        try { if (OnlyAdministrators(key.GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access))) return key; }
        catch { key.Dispose(); throw; }
        key.Dispose();
        return null;
    }

    public static bool OnlyAdministrators(RegistrySecurity who)
    {
        const int reading = (int)RegistryRights.ReadKey | unchecked((int)0x80000000) | 0x20000000;
        var owner = who.GetOwner(typeof(SecurityIdentifier));
        if (!Administrators.Equals(owner) && !System.Equals(owner)) return false;
        var rules = who.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<RegistryAccessRule>().ToList();
        // Without any rule Windows lets everybody in or nobody; neither is what the administrator step wrote.
        return rules.Count > 0 && rules.All(rule => rule.AccessControlType == AccessControlType.Deny || Administrators.Equals(rule.IdentityReference) || System.Equals(rule.IdentityReference)
            || (rule.PropagationFlags & PropagationFlags.InheritOnly) != 0 || ((int)rule.RegistryRights & ~reading) == 0);
    }

    /// Writes this entry in place of the one before; only the administrator step can.
    public void Write(string user)
    {
        var who = new RegistrySecurity();
        who.SetAccessRuleProtection(true, false);
        who.SetOwner(Administrators);
        foreach (var full in new[] { Administrators, System }) who.AddAccessRule(new RegistryAccessRule(full, RegistryRights.FullControl, InheritanceFlags.ContainerInherit, PropagationFlags.None, AccessControlType.Allow));
        who.AddAccessRule(new RegistryAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null), RegistryRights.ReadKey, InheritanceFlags.ContainerInherit, PropagationFlags.None, AccessControlType.Allow));
        using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
        using (var phren = Own(machine, Root, who))
        using (var screen = Own(phren, "Screen", who))
        {
            screen.DeleteSubKeyTree(user, false);
            using (var mine = Own(screen, user, who))
            {
                mine.SetValue("Id", Id.ToString("D")); mine.SetValue("KeyId", KeyId.ToString("D")); mine.SetValue("Program", Program); mine.SetValue("Helper", Helper, RegistryValueKind.Binary);
                // The phones come last: an entry without them is not whole and lets nobody look.
                using (var phones = Own(mine, "Phones", who))
                    for (int i = 0; i < Phones.Count; i++)
                        using (var row = Own(phones, i.ToString(), who))
                        {
                            row.SetValue("Key", Phones[i].Key, RegistryValueKind.Binary); row.SetValue("Name", Phones[i].Name); row.SetValue("ViewSince", Phones[i].ViewSince, RegistryValueKind.QWord);
                            if (Phones[i].Control) row.SetValue("ControlSince", Phones[i].ControlSince, RegistryValueKind.QWord);
                        }
            }
        }
    }
    static RegistryKey Own(RegistryKey above, string name, RegistrySecurity who)
    {
        var key = above.CreateSubKey(name, RegistryKeyPermissionCheck.ReadWriteSubTree, who);
        // One that was there already keeps its rights unless they are set again.
        key.SetAccessControl(who);
        return key;
    }

    // What needs no administrator: ending it. It lies with the user's own settings, and can only take away.

    /// Whether the whole entry or this phone was ended at the computer since.
    public bool Over(byte[] phone)
    {
        using (var notes = Registry.CurrentUser.OpenSubKey(Ended))
        {
            var ended = notes == null ? null : notes.GetValue("Ended");
            if (ended == null) return false;
            var rows = ended as string[];
            return rows == null || rows.Contains(Id.ToString("D")) || phone != null && rows.Contains(Mark(phone));
        }
    }
    string Mark(byte[] phone) { return Id.ToString("D") + " " + string.Concat(phone.Select(b => b.ToString("x2"))); }

    /// Ends one phone, or everything when it is null.
    public void End(byte[] phone)
    {
        using (var notes = Registry.CurrentUser.CreateSubKey(Ended))
        {
            var rows = (notes.GetValue("Ended") as string[] ?? new string[0]).Where(row => row.StartsWith(Id.ToString("D"), StringComparison.Ordinal)).ToList();
            rows.Add(phone == null ? Id.ToString("D") : Mark(phone));
            notes.SetValue("Ended", rows.Distinct().ToArray(), RegistryValueKind.MultiString);
        }
    }

    public const long StopMs = 300000;
    public static long Now { get { return (DateTime.UtcNow.Ticks - 621355968000000000) / 10000; } }
    /// Stop at the computer also holds for the programs that come after this one.
    public static void Stop() { using (var notes = Registry.CurrentUser.CreateSubKey(Ended)) notes.SetValue("StoppedUntil", Now + StopMs, RegistryValueKind.QWord); }
    public static bool Stopped()
    {
        using (var notes = Registry.CurrentUser.OpenSubKey(Ended))
        {
            var value = notes == null ? null : notes.GetValue("StoppedUntil");
            if (value == null) return false;
            // A clock that was set back must not block for longer than Stop does.
            return !(value is long) || (long)value > Now && (long)value <= Now + StopMs;
        }
    }
}
