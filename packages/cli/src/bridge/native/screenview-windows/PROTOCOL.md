# The whole screen of a Windows computer: who may open it, and how it is sealed

The Hook runs in WSL and carries bytes. The phone and the Windows helper trust each other, not the Hook.
Nothing listens on a port and nothing runs while nobody looks: the Hook starts the helper, one process per
opening, and passes its standard input and output to the phone.

This protects against mistakes. It is not a lock. A hostile program of the same Windows user, and that includes
programs in WSL since they can start Windows programs, can take pictures of the screen by itself, and it can play
the helper: show the phone a false picture and read what is typed on the phone.

## Forms

- Numbers are big-endian. `lp(x)` is a 2 byte length and then x. Names of domains are ASCII with one zero byte after them.
- `H`: the helper's lasting key, ECDSA P-256. `Eh`, `Ep`: fresh ECDH P-256 keys of helper and phone. Public keys are
  65 bytes, `04 | x | y`, and refused when they are not on the curve.
- `P`: the phone's paired Ed25519 key, 32 bytes.
- `sigH`: ECDSA P-256 with SHA-256, `r | s`, 64 bytes. `sigP`: Ed25519, 64 bytes.
- `rights` and `mode`: one byte, 1 view, 2 control. Control includes view.
- On the helper's input and output each message has its length before it, in 4 bytes. Between Hook and phone it is one
  binary message of the WebSocket, without them.
- A message with another length than its form allows, or with bytes left over, is refused.

## Switching on

At the computer, behind Windows' administrator window and Windows Hello or PIN (see The administrator step). One try: a wrong or broken one starts again from that window.

| | | |
| --- | --- | --- |
| S1 | helper to phone | `01`, rights, `C` = SHA-256(`phren-screen-pair-commit-v1`, H, nH); nH is 32 fresh random bytes |
| S2 | phone to helper | `02`, P, nP (32 fresh random bytes), lp(name), sigP over (`phren-screen-pair-phone-v1`, C, P, nP, lp(name)) |
| S3 | helper to phone | `03`, H, nH. The phone checks C |

Both show six digits: the first 8 bytes of SHA-256(`phren-screen-pair-digits-v1`, H, P, nH, nP, rights) as a number,
modulo 1 000 000, with leading zeros. The person compares them and says yes on both. Each side stores the other's key
only after its own yes. The yes at the computer is a button of the program that runs as administrator. The helper takes
S2 once and sends S3 only after it.

S1 to S3 pass between the administrator's program and the Hook's side through a named pipe with a random name, open to
this Windows user only, for one connection. What comes through it is as little trusted as anything from the Hook.

## What the phone remembers

H, by the computer's pinned SSH key, never by a name or number the Hook sends. From then on, for that computer:

- the phone never uses the open form of the Mac and Linux, whatever the Hook says the system is;
- another H is refused, without a button to accept it. Only a new switching on with the digits replaces it.

## Opening

Face ID first, each time. One opening per helper process, right or wrong. It ends after 30 seconds without a valid M2.

| | | |
| --- | --- | --- |
| M1 | helper to phone | `11`, version `01`, n (32 fresh random bytes), Eh, H. No signature |
| M2 | phone to helper | `12`, mode, lp(monitor), Ep, P, sigP over (`phren-screen-open-v1`, version, mode, lp(monitor), n, Eh, Ep, H, P) |
| M3 | helper to phone | the helper's first sealed frame, see below |

The phone goes on after M1 only when H is the one it remembers. The helper takes M2 only when P stands in the protected
entry with this right, the entry has not been ended, and nobody else watches. Until then it shows nothing and says nothing
about the computer; its only other answer is `1f` and one byte with the reason, which the phone treats as a hint:
1 not taken, whatever was wrong with it. The others come only after a right M2: 2 stopped at the computer, 3 somebody
else is looking, 4 locked, 5 no such monitor.

An empty `monitor` is the main one. Which ones there are, the phone learns only inside; another one is a new opening.

`T` = SHA-256(`phren-screen-transcript-v1`, M1, M2). `Z` is the x coordinate of ECDH(Eh, Ep), 32 bytes.
Two keys of 32 bytes by HKDF-SHA-256 with secret Z and salt T:

- helper to phone: info = (`phren-screen-key-helper-v1`, mode)
- phone to helper: info = (`phren-screen-key-phone-v1`, mode)

Each frame is AES-256-GCM of one type byte and its content, with the 16 byte tag at the end, no further data, and as
nonce 4 zero bytes and an 8 byte count. Each direction counts from 0. The count is not sent: a frame that is missing,
repeated, swapped or changed does not open, and the session ends. The fresh private keys are wiped once both keys exist.

M3 is frame 0 of the helper: sigH over (`phren-screen-helper-v1`, T), the helper's clock, since when view and control are
on (8 bytes each, milliseconds since 1970, 0 for off) and for how many phones (1 byte). Before sigH is checked the phone
shows no picture and sends nothing. Its own frame 0, `ready`, comes after that, and the helper sends no picture before
`ready`. When the dates or the number differ from last time, the phone says so.

## Inside

| helper to phone | |
| --- | --- |
| 1 `hello` | M3 |
| 2 `picture` | clock (8 bytes), then the picture as on the other systems |
| 3 `still` | clock: the screen was looked at now and is the same as the last picture sent |
| 4 `text` | JSON, the same words as on the other systems |
| 5 `alive` | nothing: a picture is still on its way, so nothing can be said about the screen |

| phone to helper | |
| --- | --- |
| 1 `ready` | |
| 2 `text` | JSON, the same words as on the other systems, without input |
| 3 `input` | the newest clock (8 bytes), then the act as JSON |
| 4 `alive` | nothing |

`text` from the helper has the words of the other systems (`start`, `stats`, `did`, `idle`) and three more:

- `{"type":"displays","displays":[{"id","name","width","height","main"}]}`, once, before anything else;
- `{"type":"paused","paused":true}`: a game or a film fills that monitor, or Windows asks for an administrator. There are
  no pictures, no `still`, and no input is done; the sign does not push itself in front either. `false` ends it;
- `{"type":"end","why"}`, the last frame, with the same words the Hook closes the other systems' views with, and `silent`.
  The phone believes an end only when it comes this way; a line that just ends is a lost connection.

The phone answers each picture with `ack` or `keyframe`, and no second one is sent before that. `set` and `use` are as on
the other systems. Ten minutes without an act or `use` end the session, and `idle` comes 30 seconds before.

The clock counts the milliseconds since this helper started, by a counter that nobody can set back.

- **Late input.** The newest clock is that of the last picture the phone has shown, or of a `still` that came after it.
  (Without `still`, a click on a screen where nothing moves would always count as late.) When it is more than 2 seconds
  behind the helper's own clock at arrival, the act is not done, a held button and held keys are let go, and the answer is
  `did` with `ok: false`. A clock the helper never sent, or one older than the phone's last one, ends the session. (Of a
  clock that is late anyway the helper need not remember whether it sent it.)
- **Silence.** The helper sends something at least every 500 ms, the phone at least every 2 seconds. Nothing valid from
  the phone for 10 seconds: the helper lets go of everything and ends, also when the Hook was killed. Nothing valid from
  the helper for 2 seconds: the phone covers the picture and sends no input until a `picture` or `still` comes.
- **View never becomes control.** That is a new opening with Face ID. An input in a view session ends it.
- The phone's name on the sign, the line in the log and "one viewer" come from the helper and its protected entry. Stop
  also blocks the helper processes that come after it, for five minutes.

## Where things lie

- **The entry**: `HKEY_LOCAL_MACHINE\SOFTWARE\Phren\Screen\<SID of the Windows user>`, written only by the administrator
  step: an id, H and the name of its key, and for each phone its key, name, right, and since when. The helper refuses it unless the owner of each
  key from `Phren` down is Administrators or SYSTEM and nobody else may write there.
- **The program**: `Program Files\Phren`. In use it never runs as administrator.
- **The helper's private key**: in Windows' key store, for this user, not exportable, in the TPM where there is one. Its
  public half must be the H of the entry. It can be misused on this computer, not carried away.
- **Ending it** needs no administrator and works at once, also in a running session: a note that names the entry's id,
  looked at before every picture and every input. A program of the same user could delete the note, so the next
  administrator step takes what was ended out of the entry too. Each switching on makes a new id. H stays as long as the
  entry is not ended as a whole, so that the other phones know the computer again. The helper's window lists the
  phones, each with Remove.

## The administrator step

1. Look first that Windows asks on its protected desktop: `EnableLUA` 1, `PromptOnSecureDesktop` 1 and
   `ConsentPromptBehaviorAdmin` not 0 (5 is what Windows comes with). Otherwise do not switch on, and say why.
2. Raise `cmd.exe` of Windows itself, by its full path, with `/d` (no start commands of the user). Its command holds the
   SHA-256 of the program's source, all files joined to one, as this version of Phren ships it.
3. A raised program still gets the user's own environment, and .NET loads what some of its variables name. So the command
   stops when a variable begins with `COR_` or `COMPLUS_`; it does not clear them, because a list of names would be
   guessed, and going through them in `cmd` starts a second one without `/d`. It sets `PATH`, `TEMP` and `TMP` to folders only
   administrators can write.
4. It copies the source to a new folder in Program Files, checks the copy there, and compiles it there with
   Windows' own compiler. Each computer compiles its own program, whose checksum is never the same twice; the source's
   is, and anybody can compare it with the published one.
5. Only then it starts the program from there. Windows' yes alone is not enough: this program now asks once who is there,
   for view as for control. It asks Windows Hello (face, finger or PIN) through Windows' own check
   (`UserConsentVerifier`, for its own window), and learns only yes or no. Where neither Hello nor a PIN is set up, nothing
   is switched on, and the person is told how to set up a PIN: Windows' password window hands what was typed to the
   program that opened it, and Phren must never see a password. Refused or cancelled: nothing is switched on either.
6. Then follows the switching on above, with the digits. A try that failed asks again from step 1.

The entry belongs to the Windows user who asked. When the administrator window was answered with another account, nothing
is switched on, and the person is told why.

## Shared test values

One file holds keys, every message, T, both keys, sealed frames and the digits, made from fixed inputs, with changed
copies that must be refused. Windows, iPhone, Android and the tests here all read that file. The helper's own Ed25519
check refuses every key and point of a small or mixed order, and must also judge the whole Wycheproof set and the RFC 8032 examples right.
