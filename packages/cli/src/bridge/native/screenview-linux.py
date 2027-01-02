#!/usr/bin/python3 -I
# The whole screen of a Hyprland desktop, view only, for the phone's screen
# view (screen-view.ts): the same program as screenview.swift is on a Mac,
# with the same commands, records and exit codes.
#
# One process holds both the red sign and the capture: without the sign there
# is no picture, and when this process ends both are gone. It knows no input
# at all. Pictures live in memory (this process, the compositor, ffmpeg) and
# leave on stdout only. Hyprland says whether the desktop is locked; on a
# desktop that cannot say so there is no picture.
#
#   screenview check           whether everything it needs is installed
#   screenview status          one JSON line: grant, locked, displays
#   screenview view <display>  the sign, then PULL <tier> <reset> / STOP on stdin
#
# stdout records of `view`: 4 bytes length, 1 byte tag, body. Tags: 0 nothing
# new, 1 picture, 2 picture over the size limit, 3 the sign is visible, 4 the
# first picture of a new encoder.
# Exit codes: 0 ended, 2 usage, 3 the desktop gives no pictures, 4 failure,
# 5 display gone, 6 not switched on for this user, 9 no sign, 10 Stop was
# pressed, 11 locked.
import array
import json
import mmap
import os
import queue
import re
import select
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
import unicodedata
import uuid

USAGE, PERMISSION, FAILURE, DISPLAY_GONE, OFF, SIGN, STOP, LOCKED = 2, 3, 4, 5, 6, 9, 10, 11
POLICY_FOLDER = "/etc/phren"
NAMESPACE = "phren-screen-view"
FFMPEG = "/usr/bin/ffmpeg"
LIMIT = 262_144
# Longest side, pictures per second, bits per second.
TIERS = [(640, 4, 200_000), (960, 8, 500_000), (1280, 10, 1_000_000), (1920, 12, 2_000_000)]


def finish(code, message=""):
    """Ends at once from any thread, also while a write to stdout waits."""
    if message:
        try:
            os.write(2, (message + "\n").encode())
        except OSError:
            pass
    os._exit(code)


# The desktop


def runtime():
    return os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"


def find_desktop():
    """The folder of the one running Hyprland and its Wayland socket, or None.
    The Hook may run as a service that knows neither."""
    found = {}
    base = os.path.join(runtime(), "hypr")
    try:
        names = os.listdir(base)
    except OSError:
        return None
    for name in names:
        folder = os.path.join(base, name)
        try:
            with open(os.path.join(folder, "hyprland.lock"), encoding="utf8") as file:
                lines = file.read(256).split("\n")
            os.kill(int(lines[0]), 0)
            if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", lines[1]):
                found[name] = (folder, os.path.join(runtime(), lines[1]))
        except (OSError, ValueError, IndexError):
            continue
    own = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if own in found:
        return found[own]
    return next(iter(found.values())) if len(found) == 1 else None


def hyprland(desktop, question):
    """One of Hyprland's own answers as JSON. Raises when there is none."""
    with socket.socket(socket.AF_UNIX) as line:
        line.settimeout(1)
        line.connect(os.path.join(desktop[0], ".socket.sock"))
        line.sendall(f"j/{question}".encode())
        said = b""
        while len(said) < 4_194_304:
            part = line.recv(65_536)
            if not part:
                break
            said += part
    return json.loads(said)


def is_locked(desktop):
    """Whatever cannot be read counts as locked."""
    try:
        return hyprland(desktop, "locked")["locked"] is not False
    except (OSError, ValueError, KeyError, TypeError):
        return True


def screen_saver(desktop):
    """Whether a screen saver covers the desktop: like a lock screen, nobody sits there."""
    try:
        return any("screensaver" in str(row.get("class", "")).lower() for row in hyprland(desktop, "clients") if row.get("mapped"))
    except (OSError, ValueError, AttributeError, TypeError):
        return True


# The switch: screen-policy.ts, whose checks these are


def root_only(info):
    return info.st_uid == 0 and info.st_mode & 0o022 == 0


def shown_name(name):
    visible = "".join(c for c in name if unicodedata.category(c) not in ("Cc", "Cf", "Zl", "Zp")).strip()
    while len(visible.encode("utf-16-le")) > 80:
        visible = visible[:-1]
    return visible


def read_file(path, limit, check=None):
    file = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(file)
        if check and not (stat.S_ISREG(info.st_mode) and check(info)) or info.st_size > limit:
            raise ValueError(path)
        return os.read(file, limit + 1)
    finally:
        os.close(file)


def stored_policy():
    """(id, names), or None when there is none or this user could have written it."""
    try:
        for folder in ("/", "/etc", POLICY_FOLDER):
            info = os.lstat(folder)
            if not stat.S_ISDIR(info.st_mode) or not root_only(info):
                return None
        policy = json.loads(read_file(f"{POLICY_FOLDER}/screen-{os.getuid()}.json", 65_536, root_only))
        if set(policy) != {"version", "id", "since", "uid", "phones"} or policy["version"] != 1 or policy["uid"] != os.getuid():
            return None
        uuid.UUID(policy["id"])
        names = []
        for phone in policy["phones"]:
            if set(phone) != {"key", "name"} or not phone["name"] or phone["name"] != shown_name(phone["name"]):
                return None
            names.append(phone["name"])
        return (policy["id"], names) if 1 <= len(names) <= 16 else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def active_policy():
    """The Hook asks the same before it starts this program. It is asked here
    too, so that starting the program by hand shows nothing while viewing is off."""
    policy = stored_policy()
    if not policy:
        return None
    # The note `phren screen off` leaves in the Hook's folder, beside the one this program really lies in.
    bridge = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    try:
        ends = json.loads(read_file(os.path.join(bridge, "screen", "off.json"), 4_096)).get("ends")
    except FileNotFoundError:
        return policy
    except (OSError, ValueError, AttributeError):
        return None
    return policy if isinstance(ends, str) and ends != policy[0] else None


# Wayland: the few messages a picture takes


class Wayland:
    """One connection, used by one thread. An object's events go to its handler."""

    def __init__(self, path):
        self.line = socket.socket(socket.AF_UNIX)
        self.line.settimeout(5)
        self.line.connect(path)
        self.line.setblocking(False)
        self.data = b""
        self.last = 1
        self.handlers = {1: self.display}
        self.globals = {}

    def display(self, opcode, body):
        if opcode == 0:
            raise OSError("The desktop ended the connection.")
        self.handlers.pop(struct.unpack_from("=I", body)[0], None)

    def new(self, handler):
        self.last += 1
        self.handlers[self.last] = handler
        return self.last

    def send(self, target, opcode, body=b"", fds=()):
        message = struct.pack("=IHH", target, opcode, 8 + len(body)) + body
        extra = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
        while True:
            try:
                sent = self.line.sendmsg([message], extra)
            except BlockingIOError:
                if not select.select([], [self.line], [], 5)[1]:
                    raise OSError("The desktop does not listen.") from None
                continue
            message, extra = message[sent:], []
            if not message:
                return

    def read(self, until):
        """Handles what has come, or waits for it until then. False when nothing came."""
        if not select.select([self.line], [], [], max(0, until - time.monotonic()))[0]:
            return False
        part = self.line.recv(65_536)
        if not part:
            raise OSError("The desktop is gone.")
        self.data += part
        while len(self.data) >= 8:
            target, opcode, size = struct.unpack_from("=IHH", self.data)
            if size < 8:
                raise OSError("bad message")
            if len(self.data) < size:
                break
            body, self.data = self.data[8:size], self.data[size:]
            handler = self.handlers.get(target)
            if handler:
                handler(opcode, body)
        return True

    def round_trip(self):
        done = []
        self.send(1, 0, struct.pack("=I", self.new(lambda opcode, body: done.append(1))))
        until = time.monotonic() + 5
        while not done:
            if not self.read(until):
                raise OSError("The desktop does not answer.")

    def bind(self, registry, number, version, handler):
        name = self.globals[number][0].encode() + b"\0"
        made = self.new(handler)
        padded = name + b"\0" * (-len(name) % 4)
        self.send(registry, 0, struct.pack("=II", number, len(name)) + padded + struct.pack("=II", version, made))
        return made


def text(body, at):
    size = struct.unpack_from("=I", body, at)[0]
    return body[at + 4:at + 4 + max(0, size - 1)].decode("utf8", "replace"), at + 4 + size + (-size % 4)


class Output:
    def __init__(self, number):
        self.number, self.id = number, 0
        self.name, self.label = "", ""
        self.x = self.y = self.width = self.height = self.transform = 0

    def event(self, opcode, body):
        if opcode == 0:
            self.x, self.y = struct.unpack_from("=ii", body)
            self.transform = struct.unpack_from("=i", body, len(body) - 4)[0]
        elif opcode == 1:
            flags, width, height, _ = struct.unpack("=Iiii", body)
            if flags & 1:
                self.width, self.height = width, height
        elif opcode == 4:
            self.name = text(body, 0)[0]
        elif opcode == 5:
            self.label = text(body, 0)[0]

    def shown(self):
        return (self.height, self.width) if self.transform % 2 else (self.width, self.height)


class Desktop:
    """The monitors, and pictures of one of them."""

    def __init__(self, path):
        self.way = way = Wayland(path)
        self.outputs, self.gone = {}, set()
        registry = way.new(self.registry)
        way.send(1, 1, struct.pack("=I", registry))
        way.round_trip()
        numbers = {name: number for number, (name, _) in way.globals.items()}
        self.manager = self.shm = 0
        if "zwlr_screencopy_manager_v1" in numbers and way.globals[numbers["zwlr_screencopy_manager_v1"]][1] >= 3:
            self.manager = way.bind(registry, numbers["zwlr_screencopy_manager_v1"], 3, lambda *_: None)
        if "wl_shm" in numbers:
            self.shm = way.bind(registry, numbers["wl_shm"], 1, lambda *_: None)
        for number, (name, version) in list(way.globals.items()):
            if name == "wl_output" and version >= 4:
                output = Output(number)
                output.id = way.bind(registry, number, 4, output.event)
                self.outputs[number] = output
        way.round_trip()

    def registry(self, opcode, body):
        number = struct.unpack_from("=I", body)[0]
        if opcode == 0:
            name, at = text(body, 4)
            self.way.globals[number] = (name, struct.unpack_from("=I", body, at)[0])
        else:
            self.gone.add(number)

    def listed(self):
        """The first one is where the desktop begins; Wayland knows no main monitor."""
        rows = [row for row in self.outputs.values() if row.width > 0 and row.height > 0 and re.fullmatch(r"[A-Za-z0-9_-]{1,32}", row.name)]
        return sorted(rows, key=lambda row: (row.x, row.y, row.name))


# wl_shm formats, ffmpeg's name for each and its bytes per pixel.
FORMATS = {0: ("bgr0", 4), 1: ("bgr0", 4)}
for code, name, size in ((b"XB24", "rgb0", 4), (b"AB24", "rgb0", 4), (b"XR30", "x2rgb10le", 4), (b"AR30", "x2rgb10le", 4),
                         (b"XB30", "x2bgr10le", 4), (b"AB30", "x2bgr10le", 4), (b"BG24", "rgb24", 3), (b"RG24", "bgr24", 3)):
    FORMATS[struct.unpack("=I", code)[0]] = (name, size)


class Shot:
    """One picture on its way: offered by the desktop, then copied into memory both share."""

    def __init__(self, camera, damage):
        self.camera, self.damage = camera, damage
        self.offer, self.flipped, self.state = None, False, "asked"
        way = camera.desktop.way
        self.id = way.new(self.event)
        # With the mouse pointer in the picture.
        way.send(camera.desktop.manager, 0, struct.pack("=IiI", self.id, 1, camera.output.id))

    def event(self, opcode, body):
        if opcode == 0:
            offer = struct.unpack("=IIII", body)
            if offer[0] in FORMATS and not self.offer:
                self.offer = offer
        elif opcode == 1:
            self.flipped = bool(struct.unpack("=I", body)[0] & 1)
        elif opcode == 2:
            self.state = "ready"
        elif opcode == 3:
            self.state = "failed"
        elif opcode == 6 and self.state == "asked":
            if not self.offer:
                self.state = "failed"
                return
            self.state = "copying"
            buffer = self.camera.buffer(self.offer)
            self.camera.desktop.way.send(self.id, 2 if self.damage else 0, struct.pack("=I", buffer))

    def close(self):
        self.camera.desktop.way.send(self.id, 1)


class Camera:
    """Pictures of one monitor, the newest one kept."""

    def __init__(self, desktop, output):
        self.desktop, self.output = desktop, output
        self.offer, self.memory, self.buffer_id = None, None, 0
        self.pixels, self.look = None, None
        self.waiting = None

    def buffer(self, offer):
        if offer == self.offer:
            return self.buffer_id
        way, (code, width, height, stride) = self.desktop.way, offer
        size = stride * height
        if not (2 <= width <= 16_384 and 2 <= height <= 16_384 and width * FORMATS[code][1] <= stride and size <= 1 << 30):
            raise OSError("bad picture size")
        if self.buffer_id:
            way.send(self.buffer_id, 0)
        file = os.memfd_create("phren-screen", os.MFD_CLOEXEC)
        try:
            os.ftruncate(file, size)
            self.memory = mmap.mmap(file, size)
            pool = way.new(lambda *_: None)
            way.send(self.desktop.shm, 0, struct.pack("=Ii", pool, size), [file])
        finally:
            os.close(file)
        self.buffer_id = way.new(lambda *_: None)
        way.send(pool, 0, struct.pack("=IiiiiI", self.buffer_id, 0, width, height, stride, code))
        way.send(pool, 1)
        self.offer = offer
        return self.buffer_id

    def take(self, until, must):
        """True when there is a picture that differs from the last one, or any when `must`."""
        refused = 0
        while True:
            shot = self.waiting or Shot(self, False)
            self.waiting = shot
            while shot.state in ("asked", "copying"):
                if self.output.number in self.desktop.gone:
                    finish(DISPLAY_GONE, "display")
                if not self.desktop.way.read(until) and time.monotonic() >= until:
                    return False
            self.waiting = None
            shot.close()
            if shot.state == "failed":
                # One that was waiting while the monitor changed its size fails; a new one fits.
                refused += 1
                if refused > 5:
                    raise OSError("no picture")
                time.sleep(0.05)
                until = max(until, time.monotonic() + 1)
                continue
            pixels, look = self.memory[:], (self.offer, shot.flipped, self.output.transform)
            if must or pixels != self.pixels or look != self.look:
                self.pixels, self.look = pixels, look
                return True
            # Nothing has changed: the next one comes when something does.
            self.waiting = Shot(self, True)


# Pictures


def coded_size(width, height, tier):
    """Scaled to the tier's longest side, never enlarged, both sides even."""
    factor = min(1, TIERS[tier][0] / max(width, height))
    return tuple(max(2, int(side * factor) // 2 * 2) for side in (width, height))


# What turns a monitor's own picture upright again, by wl_output's transform.
UPRIGHT = ["", "transpose=clock,", "hflip,vflip,", "transpose=cclock,", "hflip,", "transpose=cclock_flip,", "vflip,", "transpose=clock_flip,"]


class TooLarge(Exception):
    pass


class Encoder:
    """One ffmpeg: a raw picture in, its H.264 picture out at once. A new one begins with a key picture."""

    def __init__(self, look, tier):
        (code, width, height, stride), flipped, transform = look
        pixel, size = FORMATS[code]
        _, rate, bits = TIERS[tier]
        self.look, self.tier, self.fresh = look, tier, True
        self.size = coded_size(*((height, width) if transform % 2 else (width, height)), tier)
        # A row can be longer than the picture is wide.
        filters = (f"crop={width}:{height}:0:0," if stride != width * size else "") + ("vflip," if flipped else "") + UPRIGHT[transform % 8] \
            + f"scale={self.size[0]}:{self.size[1]}:flags=area:out_color_matrix=bt709:out_range=tv,format=yuv420p"
        self.ffmpeg = subprocess.Popen([
            FFMPEG, "-hide_banner", "-loglevel", "quiet", "-nostdin", "-nofind_stream_info", "-fflags", "nobuffer",
            "-f", "rawvideo", "-pixel_format", pixel, "-video_size", f"{stride // size}x{height}", "-framerate", str(rate), "-i", "pipe:0",
            "-vf", filters, "-fps_mode", "passthrough", "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "high",
            "-x264-params", f"threads=1:sliced-threads=0:keyint={rate * 30}:scenecut=0", "-b:v", str(bits), "-maxrate", str(bits), "-bufsize", str(bits // 2),
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-flush_packets", "1", "-flvflags", "no_duration_filesize+no_metadata", "-f", "flv", "pipe:1",
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0, cwd="/", env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
        os.set_blocking(self.ffmpeg.stdin.fileno(), False)
        os.set_blocking(self.ffmpeg.stdout.fileno(), False)
        self.data, self.header, self.sets = b"", False, None

    def close(self):
        self.ffmpeg.kill()
        self.ffmpeg.stdin.close()
        self.ffmpeg.stdout.close()
        self.ffmpeg.wait()

    def tags(self):
        """The body of every whole video tag that has come (FLV says how long each one is)."""
        if not self.header:
            if len(self.data) < 13:
                return
            if self.data[:3] != b"FLV":
                raise OSError("encoder")
            self.data, self.header = self.data[13:], True
        while len(self.data) >= 11:
            size = int.from_bytes(self.data[1:4], "big")
            if len(self.data) < 11 + size + 4:
                return
            kind, body = self.data[0], self.data[11:11 + size]
            self.data = self.data[11 + size + 4:]
            if kind == 9 and len(body) > 5:
                yield body

    def parameter_sets(self, config):
        """The one sequence and the one picture parameter set of an avcC record."""
        if config[4] & 3 != 3 or config[5] & 31 != 1:
            raise OSError("encoder")
        size = int.from_bytes(config[6:8], "big")
        first, at = config[8:8 + size], 8 + size
        if config[at] != 1:
            raise OSError("encoder")
        size = int.from_bytes(config[at + 1:at + 3], "big")
        self.sets = (first, config[at + 3:at + 3 + size])

    def encode(self, pixels, micros):
        """(whether it is a key picture, the wire's body); the Hook fills in the sequence."""
        left, found, until = memoryview(pixels), None, time.monotonic() + 6
        into, out = self.ffmpeg.stdin.fileno(), self.ffmpeg.stdout.fileno()
        while found is None:
            ready = select.select([out], [into] if left else [], [], max(0, until - time.monotonic()))
            if not ready[0] and not ready[1]:
                raise OSError("encoder does not answer")
            if ready[1]:
                left = left[os.write(into, left[:1 << 20]):]
            if ready[0]:
                part = os.read(out, 1 << 20)
                if not part:
                    raise OSError("encoder ended")
                self.data += part
                for body in self.tags():
                    if body[0] & 15 != 7:
                        raise OSError("encoder")
                    if body[1] == 0:
                        self.parameter_sets(body[5:])
                    elif body[1] == 1:
                        found = (body[0] >> 4 == 1, body[5:])
        sync, units = found
        if self.fresh and not sync or not self.sets:
            raise OSError("no key picture")
        parts = [b"SCV1", struct.pack(">BBHHHIQ", sync, 2 if sync else 0, *self.size, 0, 0, micros)]
        if sync:
            parts += [struct.pack(">H", len(item)) + item for item in self.sets]
        body = b"".join(parts) + units
        if len(body) > LIMIT:
            raise TooLarge
        return sync, body


def write_record(tag, body=b""):
    data = memoryview(struct.pack(">IB", 1 + len(body), tag) + body)
    while data:
        try:
            data = data[os.write(1, data):]
        except InterruptedError:
            continue
        except OSError:
            finish(FAILURE, "stdout")


class SignState:
    """When the main thread last saw the sign on every monitor. One that hangs
    could no longer react to Stop, so an old value ends the picture too."""
    seen = 0.0

    def mark(self):
        self.seen = time.monotonic()

    def fresh(self):
        return self.seen > 0 and time.monotonic() - self.seen < 2


class Streamer(threading.Thread):
    """Answers one PULL at a time with the newest picture."""

    def __init__(self, found, desktop, output, sign):
        super().__init__(daemon=True)
        self.found, self.sign = found, sign
        self.camera = Camera(desktop, output)
        self.pulls = queue.Queue()
        self.encoder, self.wants, self.micros = None, True, 0

    def allowed(self):
        """Everything that must still hold right before a picture is taken or sent."""
        if is_locked(self.found):
            finish(LOCKED)
        if not self.sign.fresh():
            finish(SIGN, "sign")

    def run(self):
        try:
            while True:
                self.answer(*self.pulls.get())
        except BaseException as error:  # noqa: BLE001 - whatever it is, nothing may stay half alive
            if is_locked(self.found):
                finish(LOCKED)
            if self.camera.output.number in self.camera.desktop.gone:
                finish(DISPLAY_GONE, "display")
            finish(FAILURE, type(error).__name__)

    def drop_encoder(self):
        if self.encoder:
            self.encoder.close()
        self.encoder, self.wants = None, True

    def answer(self, tier, reset):
        self.allowed()
        if reset or self.encoder and self.encoder.tier != tier:
            self.drop_encoder()
        camera, first = self.camera, self.camera.pixels is None
        # A key picture is wanted at once, also of a desktop where nothing moves.
        new = camera.take(time.monotonic() + (8 if first else 0.05 if self.wants else 0.5), first)
        if first and not new:
            raise OSError("no first picture")
        if not new and not self.wants:
            self.allowed()
            write_record(0)
            return
        if self.encoder and self.encoder.look != camera.look:
            self.drop_encoder()
        if not self.encoder:
            self.encoder = Encoder(camera.look, tier)
        self.micros = max(time.monotonic_ns() // 1000, self.micros + 1)
        try:
            _, body = self.encoder.encode(camera.pixels, self.micros)
        except TooLarge:
            self.drop_encoder()
            self.allowed()
            write_record(2)
            return
        tag, self.encoder.fresh, self.wants = 4 if self.encoder.fresh else 1, False, False
        self.allowed()
        write_record(tag, body)


def read_commands(streamer):
    """The Hook holds stdin open for the session: its end means the Hook is gone."""
    line = b""
    while True:
        part = os.read(0, 256)
        if not part:
            finish(0)
        line += part
        while b"\n" in line:
            said, line = line.split(b"\n", 1)
            if said == b"STOP":
                finish(0)
            if not re.fullmatch(rb"PULL [0-3] [01]", said):
                finish(USAGE, "command")
            streamer.pulls.put((int(said[5:6]), said[7:8] == b"1"))
        if len(line) > 8:
            finish(USAGE, "command")


# The sign


def toolkit(path=None):
    """GTK and its layer shell, which has to be loaded first."""
    import ctypes
    os.environ.update(GDK_BACKEND="wayland", GSK_RENDERER="cairo", GTK_A11Y="none")
    if path:
        os.environ["WAYLAND_DISPLAY"] = path
    ctypes.CDLL("libgtk4-layer-shell.so.0")
    import gi
    gi.require_version("Gdk", "4.0")
    gi.require_version("Gtk", "4.0")
    gi.require_version("Gtk4LayerShell", "1.0")
    from gi.repository import Gdk, GLib, Gtk, Gtk4LayerShell
    return Gdk, GLib, Gtk, Gtk4LayerShell


STYLE = """
window.phren-sign { background: transparent; }
.phren-sign box { background: #e0322b; color: white; border-radius: 16px; padding: 3px 4px 3px 14px; }
.phren-sign label { color: white; font-weight: bold; font-size: 13px; }
.phren-sign button label { color: #8f1a15; }
.phren-sign button { background: white; border: none; box-shadow: none; border-radius: 13px; padding: 2px 14px; min-height: 22px; font-weight: bold; }
"""


class Sign:
    """A red sign with Stop on every monitor, above everything but a lock screen."""

    def __init__(self, found, display, phone, state):
        self.found, self.name, self.phone, self.state = found, display, phone, state
        self.gdk, self.glib, self.gtk, self.shell = toolkit(found[1])
        if not self.gtk.init_check():
            finish(SIGN, "sign")
        self.streamer, self.checks, self.seen, self.missing, self.windows = None, 0, 0, 0, []
        style = self.gtk.CssProvider()
        style.load_from_string(STYLE)
        self.screen = self.gdk.Display.get_default()
        self.gtk.StyleContext.add_provider_for_display(self.screen, style, self.gtk.STYLE_PROVIDER_PRIORITY_USER)
        self.monitors = self.screen.get_monitors()
        self.monitors.connect("items-changed", lambda *_: self.rebuild())
        self.rebuild()

    def rebuild(self):
        old = self.windows
        self.windows = [self.window(self.monitors.get_item(i)) for i in range(self.monitors.get_n_items())]
        for window in old:
            window.destroy()

    def window(self, monitor):
        gtk, shell = self.gtk, self.shell
        window = gtk.Window()
        window.add_css_class("phren-sign")
        shell.init_for_window(window)
        shell.set_namespace(window, NAMESPACE)
        shell.set_monitor(window, monitor)
        shell.set_layer(window, shell.Layer.OVERLAY)
        shell.set_anchor(window, shell.Edge.TOP, True)
        shell.set_margin(window, shell.Edge.TOP, 6)
        shell.set_keyboard_mode(window, shell.KeyboardMode.NONE)
        label = gtk.Label(label=f"● {self.phone} is viewing this screen")
        # A long name gives way, never Stop.
        label.set_ellipsize(3)
        label.set_max_width_chars(70)
        button = gtk.Button(label="Stop")
        button.connect("clicked", lambda *_: finish(STOP))
        box = gtk.Box(spacing=10)
        box.append(label)
        box.append(button)
        window.set_child(box)
        # GTK may be told to close it; then there is no picture either.
        window.connect("close-request", lambda *_: finish(SIGN, "sign"))
        window.present()
        return window

    def shown(self):
        """Whether Hyprland itself lists the sign on every monitor."""
        try:
            layers = hyprland(self.found, "layers")
            return bool(layers) and all(any(row.get("namespace") == NAMESPACE for row in monitor["levels"].get("3", [])) for monitor in layers.values())
        except (OSError, ValueError, KeyError, AttributeError, TypeError):
            return False

    def check(self):
        """The sign must be up on every monitor, or the picture ends."""
        if is_locked(self.found):
            finish(LOCKED)
        self.checks += 1
        if not any(self.monitors.get_item(i).get_connector() == self.name for i in range(self.monitors.get_n_items())):
            finish(DISPLAY_GONE, "display")
        mapped = bool(self.windows) and len(self.windows) == self.monitors.get_n_items() and all(window.get_mapped() for window in self.windows)
        if self.streamer is None:
            # Twice in a row: the first time it may be there and not painted yet.
            self.seen = self.seen + 1 if mapped and self.shown() else 0
            if self.seen > 1:
                self.begin()
            elif self.checks > 20:
                finish(SIGN, "sign")
            return True
        if self.checks % 4 == 0:
            if not active_policy():
                finish(OFF, "off")
            if screen_saver(self.found):
                finish(LOCKED)
            # A monitor that just came gets a moment for its sign.
            self.missing = 0 if self.shown() else self.missing + 1
            if self.missing > 1:
                finish(SIGN, "sign")
        if not mapped:
            finish(SIGN, "sign")
        self.state.mark()
        return True

    def begin(self):
        self.state.mark()
        desktop = Desktop(self.found[1])
        output = next((row for row in desktop.listed() if row.name == self.name), None)
        if not output:
            finish(DISPLAY_GONE, "display")
        if not desktop.manager or not desktop.shm:
            finish(PERMISSION, "screencopy")
        self.streamer = Streamer(self.found, desktop, output, self.state)
        write_record(3)
        self.streamer.start()
        threading.Thread(target=read_commands, args=(self.streamer,), daemon=True).start()

    def checked(self):
        try:
            return self.check()
        except BaseException as error:  # noqa: BLE001 - a sign that cannot be checked is no sign
            finish(SIGN, type(error).__name__)

    def run(self):
        self.checked()
        self.glib.timeout_add(250, self.checked)
        self.glib.MainLoop().run()
        finish(SIGN, "sign")


def check():
    """What the Hook asks once before it offers this at all."""
    toolkit()
    if not os.access(FFMPEG, os.X_OK):
        finish(FAILURE, "ffmpeg")
    known = subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "quiet", "-encoders"], stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=False)
    finish(0 if b" libx264 " in known.stdout else FAILURE, "")


def status():
    found = find_desktop()
    locked = not found or is_locked(found) or screen_saver(found)
    rows, grant = [], True
    if not locked:
        desktop = Desktop(found[1])
        grant = bool(desktop.manager and desktop.shm)
        for index, row in enumerate(desktop.listed()):
            width, height = row.shown()
            rows.append({"id": row.name, "name": row.label or row.name, "width": width, "height": height, "main": index == 0})
    print(json.dumps({"screenRecording": grant, "locked": locked, "displays": rows}))


def view(display):
    policy = active_policy()
    if not policy:
        finish(OFF, "off")
    found = find_desktop()
    # Before the sign: nobody at a locked computer needs to see one flash.
    if not found or is_locked(found) or screen_saver(found):
        finish(LOCKED)
    # Only a phone that may view is named; anything else could make the sign say what it likes.
    given = shown_name(os.environ.get("PHREN_SCREEN_PHONE", ""))
    Sign(found, display, given if given in policy[1] else "A phone", SignState()).run()


if __name__ == "__main__":
    words = sys.argv[1:]
    try:
        if words == ["check"]:
            check()
        elif words == ["status"]:
            status()
        elif len(words) == 2 and words[0] == "view" and re.fullmatch(r"[A-Za-z0-9_-]{1,32}", words[1]):
            view(words[1])
        else:
            finish(USAGE, "usage: screenview check | status | view <display>")
    except Exception as error:  # noqa: BLE001
        finish(FAILURE, type(error).__name__)
