// The whole screen for the phone's screen view, and its mouse and keyboard
// where the owner switched that on too (screen-view.ts).
// One process holds the red sign, the capture and the input: without the sign
// there is neither, and when this process ends all are gone. `view` refuses
// every input. Typed text goes to macOS and nowhere else. It never asks macOS
// for a permission: every use of ScreenCaptureKit comes after
// CGPreflightScreenCaptureAccess and every input after
// CGPreflightPostEventAccess, which only read the grants. Pictures live in memory and leave on stdout only.
//
//   screenview status          one JSON line: grant, locked, displays
//   screenview view <display>     the sign, then PULL <tier> <reset> / STOP on stdin
//   screenview control <display>  the same, and INPUT <id> <act> ... (see Hands)
//
// stdout records of `view`: 4 bytes length, 1 byte tag, body. Tags: 0 nothing
// new, 1 picture, 2 picture over the size limit, 3 the sign is visible, 4 the
// first picture of a new encoder (its size may be the same as before), 5 an input's number and 1 when it was done.
// Exit codes: 0 ended, 2 usage, 3 no Screen Recording grant, 4 failure,
// 5 display gone, 6 not switched on for this user, 9 no sign, 10 Stop was pressed, 11 locked,
// 12 no Accessibility grant.
//
// A helper of its own rather than a change to wincap: a rebuilt binary loses
// its grant, and Macs that already allowed wincap would be asked again.
import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
import VideoToolbox

enum Code { static let usage: Int32 = 2, permission: Int32 = 3, failure: Int32 = 4, displayGone: Int32 = 5, off: Int32 = 6, sign: Int32 = 9, stop: Int32 = 10, locked: Int32 = 11, noInput: Int32 = 12 }

/// `_exit` ends at once from any thread, also while a write to stdout waits.
func finish(_ code: Int32, _ message: String = "") -> Never {
    heldButton.release()
    if !message.isEmpty { _ = (message + "\n").withCString { write(STDERR_FILENO, $0, strlen($0)) } }
    _exit(code)
}

/// Whether this login session shows a lock screen, or is not the one on the
/// monitors. Whatever cannot be read counts as locked.
func sessionLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
    guard (session["kCGSSessionOnConsoleKey"] as? Bool) == true else { return true }
    return (session["CGSSessionScreenIsLocked"] as? Bool) == true
}

/// Whether a screen saver covers a monitor: like a lock screen, nobody sits there.
func screenSaverRunning() -> Bool {
    var ids = [CGDirectDisplayID](repeating: 0, count: 32)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(UInt32(ids.count), &ids, &count) == .success,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return true }
    let monitors = ids.prefix(Int(count)).map { CGDisplayBounds($0) }
    return windows.contains { window in
        guard let owner = window[kCGWindowOwnerPID as String] as? Int32, let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary), monitors.contains(where: { frame.contains($0) }) else { return false }
        return NSRunningApplication(processIdentifier: owner)?.bundleIdentifier?.lowercased().hasPrefix("com.apple.screensaver") == true
    }
}

@MainActor func displayID(of screen: NSScreen) -> CGDirectDisplayID? {
    (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
}

// MARK: - the switch

/// Where `phren screen on` keeps its setting: screen-policy.ts, whose checks these are.
let policyFolder = "/Library/Application Support/Phren"

func rootOnly(_ info: stat) -> Bool { info.st_uid == 0 && info.st_mode & 0o022 == 0 }

/// 1 to 40 characters, none of them a control or format character, no blank ends.
func isName(_ name: String) -> Bool { !name.isEmpty && name == shownName(name) }
func shownName(_ name: String) -> String {
    let visible = name.unicodeScalars.filter { ![.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory) }
    var shown = String(String.UnicodeScalarView(visible)).trimmingCharacters(in: .whitespacesAndNewlines)
    while shown.utf16.count > 40 { shown.removeLast() }
    return shown
}

struct Policy {
    let id: String
    let names: [String]
    let control: Bool
}

func storedPolicy() -> Policy? {
    for folder in ["/", "/Library", "/Library/Application Support", policyFolder] {
        var info = stat()
        guard lstat(folder, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, rootOnly(info) else { return nil }
    }
    let uid = getuid()
    let file = open("\(policyFolder)/screen-\(uid).json", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard file >= 0 else { return nil }
    let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
    var info = stat()
    guard fstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG, rootOnly(info), info.st_size <= 65_536,
          let data = try? handle.readToEnd(),
          let policy = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          Set(policy.keys).subtracting(["control"]) == ["version", "id", "since", "uid", "phones"],
          policy["control"] == nil || policy["control"] as? Bool == true,
          policy["version"] as? Int == 1, policy["uid"] as? Int == Int(uid), policy["since"] is String,
          let id = policy["id"] as? String, UUID(uuidString: id) != nil,
          let phones = policy["phones"] as? [[String: Any]], (1...16).contains(phones.count) else { return nil }
    var names: [String] = []
    for phone in phones {
        guard Set(phone.keys) == ["key", "name"], let key = phone["key"] as? String, Data(base64Encoded: key)?.count == 32,
              let name = phone["name"] as? String, isName(name) else { return nil }
        names.append(name)
    }
    return Policy(id: id, names: names, control: policy["control"] != nil)
}

/// The Hook asks the same before it starts this program. It is asked here too,
/// so that starting the program by hand shows nothing while viewing is off.
func activePolicy() -> Policy? {
    guard let policy = storedPolicy() else { return nil }
    // The note `phren screen off` leaves in the Hook's folder, beside the one this
    // program really lies in. The environment could name another one.
    var own = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(getpid(), &own, UInt32(own.count)) > 0 else { return nil }
    let bridge = URL(fileURLWithPath: String(cString: own)).deletingLastPathComponent().deletingLastPathComponent()
    let file = open(bridge.appendingPathComponent("screen/off.json").path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
    if file < 0 { return errno == ENOENT ? policy : nil }
    let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
    guard let data = try? handle.read(upToCount: 4_096), let note = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let ends = note["ends"] as? String, ends != policy.id else { return nil }
    return policy
}

// MARK: - status

struct DisplayRow: Encodable {
    let id: String
    let name: String
    let width: Int
    let height: Int
    let main: Bool
}
struct Status: Encodable {
    let screenRecording: Bool
    let input: Bool
    let locked: Bool
    let displays: [DisplayRow]
}

@MainActor func printStatus() {
    let locked = sessionLocked() || screenSaverRunning()
    var rows: [DisplayRow] = []
    if !locked {
        for screen in NSScreen.screens {
            guard let id = displayID(of: screen) else { continue }
            rows.append(DisplayRow(id: String(id), name: screen.localizedName,
                                   width: Int((screen.frame.width * screen.backingScaleFactor).rounded()),
                                   height: Int((screen.frame.height * screen.backingScaleFactor).rounded()),
                                   main: CGDisplayIsMain(id) != 0))
        }
    }
    guard var line = try? JSONEncoder().encode(Status(screenRecording: CGPreflightScreenCaptureAccess(), input: CGPreflightPostEventAccess(), locked: locked, displays: rows))
    else { finish(Code.failure, "status") }
    line.append(0x0a)
    FileHandle.standardOutput.write(line)
}

// MARK: - pictures

struct Tier {
    let size: Int
    let fps: Int
    let bitrate: Int
}
let tiers = [
    Tier(size: 640, fps: 4, bitrate: 200_000),
    Tier(size: 960, fps: 8, bitrate: 500_000),
    Tier(size: 1280, fps: 10, bitrate: 1_000_000),
    Tier(size: 1920, fps: 12, bitrate: 2_000_000),
]
let messageLimit = 262_144

struct Size: Equatable {
    let width: Int
    let height: Int
}

/// Scaled to the tier's longest side, never enlarged, both sides even.
func codedSize(native: CGSize, tier: Int) -> Size? {
    let width = Double(native.width), height = Double(native.height)
    guard width.isFinite, height.isFinite, width >= 2, height >= 2 else { return nil }
    let factor = min(1, Double(tiers[tier].size) / max(width, height))
    func even(_ value: Double) -> Int { max(2, Int(value.rounded(.down)) / 2 * 2) }
    return Size(width: even(width * factor), height: even(height * factor))
}

func appendBE<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
    withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
}

/// When the main thread last saw the sign on every monitor. A main thread that
/// hangs could no longer react to Stop, so an old value ends the picture too.
final class SignState: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: UInt64 = 0
    func mark() {
        lock.lock()
        seen = DispatchTime.now().uptimeNanoseconds
        lock.unlock()
    }
    var fresh: Bool {
        lock.lock()
        defer { lock.unlock() }
        return seen > 0 && DispatchTime.now().uptimeNanoseconds - seen < 2_000_000_000
    }
}
let signState = SignState()

/// Pictures and the answers to inputs come from two queues.
let writing = NSLock()

func writeRecord(tag: UInt8, body: Data = Data()) {
    var record = Data()
    appendBE(&record, UInt32(1 + body.count))
    record.append(tag)
    record.append(body)
    writing.lock()
    defer { writing.unlock() }
    record.withUnsafeBytes { bytes in
        var offset = 0
        while offset < bytes.count {
            let written = write(STDOUT_FILENO, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
            if written > 0 { offset += written } else if errno != EINTR { finish(Code.failure, "stdout") }
        }
    }
}

enum PictureError: Error { case invalid, tooLarge }

/// One encoded picture in the wire layout; the Hook fills in the sequence.
func pictureBody(_ sample: CMSampleBuffer, size: Size, micros: UInt64) throws -> (body: Data, sync: Bool) {
    guard CMSampleBufferDataIsReady(sample), let format = CMSampleBufferGetFormatDescription(sample),
          let block = CMSampleBufferGetDataBuffer(sample) else { throw PictureError.invalid }
    let coded = CMVideoFormatDescriptionGetDimensions(format)
    guard Int(coded.width) == size.width, Int(coded.height) == size.height else { throw PictureError.invalid }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]]
    let sync = (attachments?.first?[kCMSampleAttachmentKey_NotSync as String] as? Bool) != true

    var body = Data("SCV1".utf8)
    body.append(sync ? 1 : 0)
    body.append(sync ? 2 : 0)
    appendBE(&body, UInt16(size.width))
    appendBE(&body, UInt16(size.height))
    appendBE(&body, UInt16(0))
    appendBE(&body, UInt32(0))
    appendBE(&body, micros)

    var lengthBytes: Int32 = 0
    var count = 0
    for index in 0..<2 {
        var bytes: UnsafePointer<UInt8>?
        var length = 0
        guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: index, parameterSetPointerOut: &bytes, parameterSetSizeOut: &length,
            parameterSetCountOut: &count, nalUnitHeaderLengthOut: &lengthBytes) == noErr,
            let bytes, length > 0, length <= 0xffff else { throw PictureError.invalid }
        if sync {
            appendBE(&body, UInt16(length))
            body.append(bytes, count: length)
        }
    }
    // The wire has four length bytes, which is what VideoToolbox writes.
    guard count == 2, lengthBytes == 4 else { throw PictureError.invalid }
    let total = CMBlockBufferGetDataLength(block)
    guard total > 4 else { throw PictureError.invalid }
    guard body.count + total <= messageLimit else { throw PictureError.tooLarge }
    var units = Data(count: total)
    let copied = units.withUnsafeMutableBytes {
        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: $0.baseAddress!)
    }
    guard copied == noErr else { throw PictureError.invalid }
    body.append(units)
    return (body, sync)
}

/// One capture, the newest picture, and one PULL at a time. Everything here
/// runs on `queue`.
final class ScreenStreamer: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let display: CGDirectDisplayID
    let queue = DispatchQueue(label: "phren.screenview")

    private var tier = 1
    private var stream: SCStream?
    private var size: Size?
    /// Rises with every restart, so an answer for an earlier one is dropped.
    private var generation = 0
    private var starting = false
    private var restartWanted = false

    private var picture: CVPixelBuffer?
    private var serial: UInt64 = 0
    private var sentSerial: UInt64 = 0

    private var pull = 0
    private var pulling = false
    private var wantsSync = true
    private var encoding = false
    private var encoder: VTCompressionSession?
    /// No picture of this encoder has left yet.
    private var encoderIsNew = false
    /// This encoder may hold pictures back; each one is asked for explicitly.
    private var encoderHolds = false
    private var lastMicros: UInt64 = 0

    init(display: CGDirectDisplayID) { self.display = display }

    /// Everything that must still hold right before a picture is taken or sent.
    private func requireAllowed() {
        if sessionLocked() { finish(Code.locked) }
        guard signState.fresh else { finish(Code.sign, "sign") }
    }

    private func fail(_ message: String) -> Never {
        if sessionLocked() { finish(Code.locked) }
        if !CGPreflightScreenCaptureAccess() { finish(Code.permission, "screen-recording") }
        if CGDisplayIsActive(display) == 0 { finish(Code.displayGone, "display") }
        finish(Code.failure, message)
    }

    // MARK: capture

    /// Starts or restarts the capture for the current tier and resolution.
    func restart() {
        if starting { restartWanted = true; return }
        starting = true
        restartWanted = false
        generation += 1
        let mine = generation
        picture = nil
        encoding = false
        wantsSync = true
        if let encoder { VTCompressionSessionInvalidate(encoder) }
        encoder = nil
        queue.asyncAfter(deadline: .now() + .seconds(8)) {
            if self.starting, self.generation == mine { self.fail("capture did not start") }
        }
        let previous = stream
        stream = nil
        guard let previous else { begin(mine); return }
        previous.stopCapture { _ in
            self.queue.async {
                withExtendedLifetime(previous) {}
                self.begin(mine)
            }
        }
    }

    private func begin(_ mine: Int) {
        requireAllowed()
        // Asking ScreenCaptureKit without the grant would bring up macOS's own question.
        guard CGPreflightScreenCaptureAccess() else { finish(Code.permission, "screen-recording") }
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, _ in
            self.queue.async {
                guard self.generation == mine else { return }
                guard let content else { self.fail("no content") }
                guard let found = content.displays.first(where: { $0.displayID == self.display }) else { finish(Code.displayGone, "display") }
                self.start(found, mine)
            }
        }
    }

    private func start(_ found: SCDisplay, _ mine: Int) {
        let filter = SCContentFilter(display: found, excludingWindows: [])
        let scale = CGFloat(filter.pointPixelScale)
        let native = CGSize(width: filter.contentRect.width * scale, height: filter.contentRect.height * scale)
        guard let size = codedSize(native: native, tier: tier) else { fail("display size") }
        let config = SCStreamConfiguration()
        config.width = size.width
        config.height = size.height
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(tiers[tier].fps))
        config.queueDepth = 4
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = true
        config.capturesAudio = false
        config.colorSpaceName = CGColorSpace.sRGB
        let created = SCStream(filter: filter, configuration: config, delegate: self)
        do { try created.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue) } catch { fail("stream output") }
        self.size = size
        stream = created
        created.startCapture { error in
            self.queue.async {
                guard self.generation == mine else { return }
                if error != nil { self.fail("start capture") }
                self.starting = false
                if self.restartWanted { self.restart() } else { self.encode() }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, stream === self.stream, let size,
              let attachments = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = attachments[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let image = CMSampleBufferGetImageBuffer(sample),
              CVPixelBufferGetWidth(image) == size.width, CVPixelBufferGetHeight(image) == size.height else { return }
        picture = image
        serial += 1
        encode()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async {
            guard stream === self.stream else { return }
            self.fail("capture stopped")
        }
    }

    // MARK: one PULL

    func answer(tier next: Int, reset: Bool) {
        guard !pulling else { finish(Code.usage, "second pull") }
        pulling = true
        pull += 1
        let mine = pull
        if reset { wantsSync = true }
        if next != tier {
            tier = next
            restart()
        }
        encode()
        queue.asyncAfter(deadline: .now() + .milliseconds(500)) {
            if self.pulling, self.pull == mine, !self.encoding { self.reply(tag: 0) }
        }
    }

    private func reply(tag: UInt8, body: Data = Data()) {
        pulling = false
        requireAllowed()
        writeRecord(tag: tag, body: body)
    }

    private func encode() {
        guard pulling, !encoding, !starting, let picture, let size, wantsSync || serial > sentSerial else { return }
        requireAllowed()
        if encoder == nil {
            encoder = makeEncoder(size)
            encoderIsNew = true
        }
        guard let encoder else { fail("encoder") }
        encoding = true
        sentSerial = serial
        let mine = generation, sync = wantsSync
        let micros = max(DispatchTime.now().uptimeNanoseconds / 1000, lastMicros + 1)
        lastMicros = micros
        let properties = sync ? [kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary : nil
        let status = VTCompressionSessionEncodeFrame(
            encoder, imageBuffer: picture, presentationTimeStamp: CMTime(value: Int64(micros), timescale: 1_000_000),
            duration: CMTime(value: 1, timescale: CMTimeScale(tiers[tier].fps)), frameProperties: properties, infoFlagsOut: nil
        ) { status, flags, sample in
            self.queue.async {
                guard self.generation == mine, self.encoding else { return }
                self.encoding = false
                self.encoded(status: status, dropped: flags.contains(.frameDropped), sample: sample, size: size, micros: micros, sync: sync)
            }
        }
        if status != noErr { fail("encode") }
        // The next picture waits for this one, so an encoder that keeps it would wait for ever.
        // Its answer comes through `queue`, which only goes on after this returns.
        if encoderHolds, VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: CMTime(value: Int64(micros), timescale: 1_000_000)) != noErr {
            fail("complete frame")
        }
    }

    private func encoded(status: OSStatus, dropped: Bool, sample: CMSampleBuffer?, size: Size, micros: UInt64, sync: Bool) {
        guard status == noErr else { fail("encoded") }
        guard !dropped, let sample else {
            // The next picture must not refer to one that never arrived.
            wantsSync = true
            if pulling { reply(tag: 0) }
            return
        }
        do {
            let result = try pictureBody(sample, size: size, micros: micros)
            guard result.sync || !sync else { fail("no key picture") }
            wantsSync = false
            let isNew = encoderIsNew
            encoderIsNew = false
            guard result.sync || !isNew else { fail("no key picture") }
            reply(tag: isNew ? 4 : 1, body: result.body)
        } catch PictureError.tooLarge {
            wantsSync = true
            reply(tag: 2)
        } catch {
            fail("picture")
        }
    }

    private func makeEncoder(_ size: Size) -> VTCompressionSession? {
        var made: VTCompressionSession?
        guard VTCompressionSessionCreate(
            allocator: nil, width: Int32(size.width), height: Int32(size.height), codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil,
            refcon: nil, compressionSessionOut: &made) == noErr, let made else { return nil }
        let spec = tiers[tier]
        let properties: [(CFString, CFTypeRef)] = [
            (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel),
            (kVTCompressionPropertyKey_RealTime, kCFBooleanTrue),
            (kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse),
            (kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: spec.fps)),
            (kVTCompressionPropertyKey_AverageBitRate, NSNumber(value: spec.bitrate)),
            (kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: spec.fps * 30)),
        ]
        for (key, value) in properties where VTSessionSetProperty(made, key: key, value: value) != noErr { return nil }
        // Out at once, none held back. An encoder that does not know this one is flushed after each picture instead.
        encoderHolds = VTSessionSetProperty(made, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: NSNumber(value: 0)) != noErr
        // Some encoders do not know this one either; it only smooths the bit rate.
        _ = VTSessionSetProperty(made, key: kVTCompressionPropertyKey_DataRateLimits,
                                 value: [NSNumber(value: spec.bitrate / 4), NSNumber(value: 1)] as CFArray)
        return VTCompressionSessionPrepareToEncodeFrames(made) == noErr ? made : nil
    }
}

// MARK: - mouse and keyboard

/// The left button while the phone holds it down. It outlives this process, so
/// every way out lets go of it first.
final class HeldButton: @unchecked Sendable {
    private let lock = NSLock()
    private var point: CGPoint?
    private var turn = 0
    var isDown: Bool { lock.lock(); defer { lock.unlock() }; return point != nil }
    /// Presses at `start`, or drags on when it is down already; the button goes up by itself after 3 s without another call.
    func drag(to next: CGPoint, press: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard press == (point == nil), let event = CGEvent(mouseEventSource: nil, mouseType: press ? .leftMouseDown : .leftMouseDragged,
                                                         mouseCursorPosition: next, mouseButton: .left) else { return false }
        point = next
        turn += 1
        let mine = turn
        event.post(tap: .cghidEventTap)
        DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(3)) { self.release(ifStill: mine) }
        return true
    }
    func release(ifStill expected: Int? = nil) {
        lock.lock()
        defer { lock.unlock() }
        guard let last = point, expected == nil || expected == turn else { return }
        point = nil
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: last, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
}
let heldButton = HeldButton()

/// The phone's mouse and keyboard, one act at a time. The lock, the sign and
/// the grant are asked before each one.
final class Hands: @unchecked Sendable {
    private let display: CGDirectDisplayID
    private let queue = DispatchQueue(label: "phren.screenview.hands")
    init(display: CGDirectDisplayID) { self.display = display }

    /// A US keyboard's places; text does not come through here.
    private static let keys: [String: CGKeyCode] = [
        "return": 36, "escape": 53, "tab": 48, "delete": 51, "forwarddelete": 117, "space": 49, "up": 126, "down": 125, "left": 123, "right": 124,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34, "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35,
        "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
        "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
    ]

    /// Takes one line; false when it is none.
    func take(_ line: String) -> Bool {
        let words = line.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        guard words.count >= 4, words[0] == "INPUT", let number = UInt32(words[1]) else { return false }
        queue.async {
            self.ready()
            guard let done = self.act(words[2], Array(words[3...])) else { finish(Code.usage, "command") }
            var body = Data()
            appendBE(&body, number)
            body.append(done ? 1 : 0)
            writeRecord(tag: 5, body: body)
        }
        return true
    }

    private func ready() {
        if sessionLocked() { finish(Code.locked) }
        guard signState.fresh else { finish(Code.sign, "sign") }
        guard CGPreflightPostEventAccess() else { finish(Code.noInput, "accessibility") }
        guard CGDisplayIsActive(display) != 0 else { finish(Code.displayGone, "display") }
    }

    private func point(_ x: String, _ y: String) -> CGPoint? {
        guard let x = Int(x), let y = Int(y), (0...65_535).contains(x), (0...65_535).contains(y) else { return nil }
        let area = CGDisplayBounds(display)
        return CGPoint(x: area.minX + CGFloat(x) / 65_535 * (area.width - 1), y: area.minY + CGFloat(y) / 65_535 * (area.height - 1))
    }

    private func post(_ event: CGEvent?) -> Bool {
        event?.post(tap: .cghidEventTap)
        return event != nil
    }

    private func move(to point: CGPoint) -> Bool {
        post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
    }

    /// Whether it was done; nil when it is no act.
    private func act(_ kind: String, _ rest: [String]) -> Bool? {
        switch kind {
        case "text":
            guard rest.count == 1, let data = Data(base64Encoded: rest[0]), let text = String(data: data, encoding: .utf8) else { return nil }
            return type(text)
        case "key":
            guard rest.count == 2, let code = Self.keys[rest[0]], let bits = Int(rest[1]), (0...15).contains(bits) else { return nil }
            var flags: CGEventFlags = []
            for (bit, flag) in [(1, CGEventFlags.maskShift), (2, .maskControl), (4, .maskAlternate), (8, .maskCommand)] where bits & bit != 0 { flags.insert(flag) }
            return press(code, flags: flags)
        default:
            guard rest.count >= 2, let point = point(rest[0], rest[1]) else { return nil }
            return mouse(kind, point, Array(rest[2...]))
        }
    }

    private func mouse(_ kind: String, _ point: CGPoint, _ rest: [String]) -> Bool? {
        switch kind {
        case "move" where rest.isEmpty:
            return !heldButton.isDown && move(to: point)
        case "drag" where rest == ["down"]:
            return !heldButton.isDown && move(to: point) && heldButton.drag(to: point, press: true)
        case "drag" where rest == ["move"]:
            return heldButton.drag(to: point, press: false)
        case "drag" where rest == ["up"]:
            let held = heldButton.drag(to: point, press: false)
            heldButton.release()
            return held
        case "click":
            guard rest.count == 2, let count = Int(rest[1]), (1...3).contains(count) else { return nil }
            let kinds: [String: (CGMouseButton, CGEventType, CGEventType)] = [
                "left": (.left, .leftMouseDown, .leftMouseUp), "right": (.right, .rightMouseDown, .rightMouseUp), "middle": (.center, .otherMouseDown, .otherMouseUp),
            ]
            guard let (button, down, up) = kinds[rest[0]] else { return nil }
            guard !heldButton.isDown, move(to: point) else { return false }
            usleep(20_000)
            for turn in 1...count {
                // Both exist before anything is pressed, so a press always gets its release.
                guard let pressed = CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: point, mouseButton: button),
                      let released = CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: point, mouseButton: button) else { return false }
                for event in [pressed, released] { event.setIntegerValueField(.mouseEventClickState, value: Int64(turn)); event.post(tap: .cghidEventTap) }
                usleep(20_000)
            }
            return true
        case "scroll":
            guard rest.count == 2, let dx = Int32(rest[0]), let dy = Int32(rest[1]), (-2_000...2_000).contains(dx), (-2_000...2_000).contains(dy) else { return nil }
            guard !heldButton.isDown, move(to: point),
                  let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { return false }
            wheel.location = point
            return post(wheel)
        default: return nil
        }
    }

    private func press(_ code: CGKeyCode, flags: CGEventFlags = []) -> Bool {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return false }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        usleep(8_000)
        return true
    }

    /// As Unicode, at most 20 UTF-16 units at a time and no character split; a line break is Return, a tab Tab.
    private func type(_ text: String) -> Bool {
        var chunk: [UniChar] = []
        func flush() -> Bool {
            guard !chunk.isEmpty else { return true }
            ready()
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { return false }
            for event in [down, up] {
                event.flags = []
                event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                event.post(tap: .cghidEventTap)
            }
            usleep(8_000)
            chunk.removeAll()
            return true
        }
        for scalar in text.unicodeScalars {
            if scalar == "\n" || scalar == "\t" {
                guard flush() else { return false }
                ready()
                guard press(scalar == "\n" ? 36 : 48) else { return false }
                continue
            }
            let units = Array(String(scalar).utf16)
            if chunk.count + units.count > 20, !flush() { return false }
            chunk.append(contentsOf: units)
        }
        return flush()
    }
}

// MARK: - the sign

final class SignView: NSView {
    override var isOpaque: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemRed.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
    }
}
/// Reacts to the first click although this program is never the active one.
final class StopButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The sign on one monitor.
struct Sign {
    let panel: NSPanel
    let display: CGDirectDisplayID
}

@MainActor final class SignController: NSObject, NSApplicationDelegate {
    private let display: CGDirectDisplayID
    private let phone: String
    private let control: Bool
    private let streamer: ScreenStreamer
    private var signs: [Sign] = []
    private var checks = 0
    private var statusItem: NSStatusItem?
    private var timer: Timer?
    private var activity: NSObjectProtocol?

    init(display: CGDirectDisplayID, phone: String, control: Bool, streamer: ScreenStreamer) {
        self.display = display
        self.phone = phone
        self.control = control
        self.streamer = streamer
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Before the sign: nobody at a locked computer needs to see one flash.
        if sessionLocked() { finish(Code.locked) }
        guard CGPreflightScreenCaptureAccess() else { finish(Code.permission, "screen-recording") }
        if control, !CGPreflightPostEventAccess() { finish(Code.noInput, "accessibility") }
        guard CGDisplayIsActive(display) != 0 else { finish(Code.displayGone, "display") }
        activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Showing the screen on the phone")

        let locked = #selector(screenLocked)
        DistributedNotificationCenter.default().addObserver(self, selector: locked, name: Notification.Name("com.apple.screenIsLocked"),
                                                            object: nil, suspensionBehavior: .deliverImmediately)
        DistributedNotificationCenter.default().addObserver(self, selector: locked, name: Notification.Name("com.apple.screensaver.didstart"),
                                                            object: nil, suspensionBehavior: .deliverImmediately)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: locked, name: NSWorkspace.sessionDidResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)

        // After the observers: one that starts from here on is announced.
        if screenSaverRunning() { finish(Code.locked) }

        statusItem = makeStatusItem()
        rebuild()
        check()
        let timer = Timer(timeInterval: 0.25, target: self, selector: #selector(check), userInfo: nil, repeats: true)
        // Also while the Stop menu is open.
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer

        let streamer = self.streamer
        streamer.queue.async {
            writeRecord(tag: 3)
            streamer.restart()
        }
    }

    @objc private func stop() { finish(Code.stop) }
    @objc private func screenLocked() { finish(Code.locked) }
    @objc private func screensChanged() {
        guard CGDisplayIsActive(display) != 0 else { finish(Code.displayGone, "display") }
        rebuild()
        check()
        let streamer = self.streamer
        streamer.queue.async { streamer.restart() }
    }

    /// The sign must be up and whole on every monitor, or the picture ends.
    @objc private func check() {
        if sessionLocked() { finish(Code.locked) }
        // Once a second: switched off meanwhile, or a screen saver nobody announced.
        checks += 1
        if checks % 4 == 0 {
            guard let policy = activePolicy(), !control || policy.control else { finish(Code.off, "off") }
            if screenSaverRunning() { finish(Code.locked) }
        }
        let screens = NSScreen.screens
        guard !signs.isEmpty, signs.count == screens.count, signs.allSatisfy({ $0.panel.isVisible }) else { finish(Code.sign, "sign") }
        for sign in signs {
            guard let screen = screens.first(where: { displayID(of: $0) == sign.display }) else { finish(Code.sign, "sign") }
            let area = screen.visibleFrame, frame = sign.panel.frame
            if !area.contains(frame) {
                // Dragged over the edge or behind the camera housing: Stop must stay in reach.
                sign.panel.setFrameOrigin(NSPoint(x: max(area.minX, min(frame.minX, area.maxX - frame.width)),
                                                  y: max(area.minY, min(frame.minY, area.maxY - frame.height))))
                guard screen.frame.contains(sign.panel.frame) else { finish(Code.sign, "sign") }
            }
            sign.panel.orderFrontRegardless()
        }
        signState.mark()
    }

    private func makeStatusItem() -> NSStatusItem {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.attributedTitle = NSAttributedString(string: "●", attributes: [
            .foregroundColor: NSColor.systemRed, .font: NSFont.systemFont(ofSize: 14),
        ])
        let menu = NSMenu()
        let who = NSMenuItem(title: "\(phone) is \(control ? "using" : "viewing") this screen", action: nil, keyEquivalent: "")
        who.isEnabled = false
        menu.addItem(who)
        let entry = NSMenuItem(title: "Stop", action: #selector(stop), keyEquivalent: "")
        entry.target = self
        menu.addItem(entry)
        item.menu = menu
        return item
    }

    private func rebuild() {
        let old = signs
        signs = NSScreen.screens.compactMap { screen in displayID(of: screen).map { Sign(panel: makePanel(for: screen), display: $0) } }
        for sign in old { sign.panel.orderOut(nil) }
    }

    private func makePanel(for screen: NSScreen) -> NSPanel {
        let area = screen.visibleFrame
        let height: CGFloat = 30, padding: CGFloat = 14, gap: CGFloat = 10
        let label = NSTextField(labelWithString: "● \(phone) is \(control ? "using" : "viewing") this screen")
        label.font = NSFont.boldSystemFont(ofSize: 13)
        label.textColor = .white
        label.sizeToFit()
        let button = StopButton(title: "Stop", target: self, action: #selector(stop))
        button.bezelStyle = .rounded
        button.controlSize = .small
        button.sizeToFit()
        // A long name gives way, never Stop.
        label.lineBreakMode = .byTruncatingTail
        let room = area.width - 16 - 2 * padding - gap - button.frame.width
        label.setFrameSize(NSSize(width: max(0, min(label.frame.width, room)), height: label.frame.height))
        let size = NSSize(width: padding + label.frame.width + gap + button.frame.width + padding, height: height)
        label.setFrameOrigin(NSPoint(x: padding, y: (height - label.frame.height) / 2))
        button.setFrameOrigin(NSPoint(x: padding + label.frame.width + gap, y: (height - button.frame.height) / 2))

        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.title = "Phren screen view"
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .screenSaver
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isExcludedFromWindowsMenu = true
        // It may cover something the person needs; it can be moved, not closed.
        panel.isMovableByWindowBackground = true
        let sign = SignView(frame: NSRect(origin: .zero, size: size))
        sign.addSubview(label)
        sign.addSubview(button)
        panel.contentView = sign
        panel.setFrameOrigin(NSPoint(x: area.midX - size.width / 2, y: area.maxY - size.height - 4))
        panel.orderFrontRegardless()
        return panel
    }
}

/// The Hook holds stdin open for the session: its end means the Hook is gone.
func readCommands(_ streamer: ScreenStreamer, _ hands: Hands?) {
    let longest = hands == nil ? 8 : 4_096
    var line: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 256)
    while true {
        let count = read(STDIN_FILENO, &buffer, buffer.count)
        if count < 0, errno == EINTR { continue }
        if count <= 0 { finish(0) }
        for byte in buffer.prefix(count) {
            if byte != 10 {
                guard line.count < longest else { finish(Code.usage, "command") }
                line.append(byte)
                continue
            }
            if line == Array("STOP".utf8) { finish(0) }
            if let hands, line.starts(with: Array("INPUT ".utf8)) {
                guard hands.take(String(decoding: line, as: UTF8.self)) else { finish(Code.usage, "command") }
                line.removeAll()
                continue
            }
            guard line.count == 8, line.starts(with: Array("PULL ".utf8)), (48...51).contains(line[5]), line[6] == 32,
                  line[7] == 48 || line[7] == 49 else { finish(Code.usage, "command") }
            let tier = Int(line[5] - 48), reset = line[7] == 49
            line.removeAll()
            streamer.queue.async { streamer.answer(tier: tier, reset: reset) }
        }
    }
}

/// Lets go of a held button, then ends as the signal says, which the Hook has to see.
func releaseOn(_ number: Int32) -> DispatchSourceSignal {
    _ = signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
    source.setEventHandler {
        heldButton.release()
        _ = signal(number, SIG_DFL)
        kill(getpid(), number)
    }
    source.resume()
    return source
}

/// The program lives as long as the application runs; the delegate is not retained by it.
@MainActor func runView(display: CGDirectDisplayID, control: Bool) {
    _ = signal(SIGPIPE, SIG_IGN)
    guard let policy = activePolicy(), !control || policy.control else { finish(Code.off, "off") }
    // Only a phone that may view is named; anything else could make the sign say what it likes.
    let given = shownName(ProcessInfo.processInfo.environment["PHREN_SCREEN_PHONE"] ?? "")
    let streamer = ScreenStreamer(display: display)
    let controller = SignController(display: display, phone: policy.names.contains(given) ? given : "A phone", control: control, streamer: streamer)
    let hands = control ? Hands(display: display) : nil
    let endings = control ? [SIGTERM, SIGINT, SIGHUP, SIGQUIT].map(releaseOn) : []
    Thread.detachNewThread { readCommands(streamer, hands) }
    let application = NSApplication.shared
    _ = application.setActivationPolicy(.accessory)
    application.delegate = controller
    withExtendedLifetime((controller, endings)) { application.run() }
}

// A program starts on the main thread; the compiler has to be told.
let arguments = CommandLine.arguments
if arguments.count == 2, arguments[1] == "status" {
    MainActor.assumeIsolated { printStatus() }
} else if arguments.count == 3, ["view", "control"].contains(arguments[1]), let display = UInt32(arguments[2]) {
    MainActor.assumeIsolated { runView(display: display, control: arguments[1] == "control") }
} else {
    finish(Code.usage, "usage: screenview status | view <display> | control <display>")
}
