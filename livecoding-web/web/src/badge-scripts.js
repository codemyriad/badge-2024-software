// badge-scripts.js — the Python that runs ON the badge over the raw REPL.
//
// Both scripts print machine lines prefixed "!J" (JSON) so the page can parse
// progress out of a stream that also carries firmware noise —
// get_hexpansion_block_devices() and EEPROM() print ioctl/chip-count lines.
//
// The EEPROM logic mirrors the battle-tested eeprom-image/flash_logo.py:
//   - header written in ONE i2c transaction (2 addr bytes + 32 header bytes =
//     one page): the firmware's chunked write_header fails on Zetta parts
//     (badge-2024-software#59).
//   - the ZD24C64A with WP asserted ACKs writes and silently discards them
//     (datasheet 5.5) — no NACK, ack-poll returns instantly. The ONLY way to
//     detect write protection is write + read-back, hence the scan probe
//     (flip the last byte, verify, restore) and the header verify.

// The scan reads the header with a RAW readfrom_mem (repeated START), NOT the
// firmware's read_hexpansion_header. On firmware older than v1.12.0 that
// helper sets the read pointer with an address-write + STOP, which the Zetta
// ZD24C64A reads as the start of a write cycle and NACKs the whole slot bus
// until the board is power-cycled (real-hardware bring-up, 2026-07-06;
// upstream PR #267). Doing our own repeated-START read is safe on every
// firmware. We still report ota.get_version() so the UI can warn: even though
// scanning is safe, an old-firmware badge may already have wedged the slot on
// insert, and it can't MOUNT the result until updated to v1.12.0+.
export const SCAN_SCRIPT = `
import json, struct, time
from machine import I2C
from system.hexpansion.header import HexpansionHeader

try:
    import ota
    _fw = ota.get_version()   # e.g. "v1.12.3"; NOT os.uname() (that's a git hash)
except Exception:
    _fw = None
print("!J" + json.dumps({"fw": _fw}))

def _present(i2c, addr):
    try:
        i2c.readfrom_mem(addr, 0, 1, addrsize=16)  # repeated START, WP-safe
        return True
    except OSError:
        return False

def _ack(i2c, addr):
    for _ in range(500):
        try:
            i2c.writeto(addr, b"\\x00")
            return True
        except OSError:
            time.sleep_ms(1)
    return False

def _rd(i2c, addr, at):
    return i2c.readfrom_mem(addr, at, 1, addrsize=16)[0]

def _wr(i2c, addr, at, val):
    i2c.writeto(addr, struct.pack(">H", at) + bytes([val]))
    return _ack(i2c, addr)

def _probe_writable(i2c, addr, size):
    # A write-protected ZD24C64A ACKs writes and silently drops them, so the
    # only way to tell is: flip the last byte, read it back, then restore.
    last = size - 1
    orig = _rd(i2c, addr, last)
    _wr(i2c, addr, last, orig ^ 0xFF)
    changed = _rd(i2c, addr, last) == (orig ^ 0xFF)
    if changed:
        _wr(i2c, addr, last, orig)
        if _rd(i2c, addr, last) != orig:
            return False  # could not restore: treat as unusable
    return changed

for port in range(1, 7):
    try:
        i2c = I2C(port)
        if not _present(i2c, 0x50):
            continue
        hdr = None
        try:
            hdr = HexpansionHeader.from_bytes(i2c.readfrom_mem(0x50, 0, 32, addrsize=16))
        except Exception:
            pass                    # blank or foreign EEPROM: header stays None
        size = hdr.eeprom_total_size if hdr else 8192
        info = {"port": port, "addr": 0x50, "alen": 2, "size": size,
                "writable": _probe_writable(i2c, 0x50, size)}
        if hdr:
            name = hdr.friendly_name
            if isinstance(name, bytes):
                name = name.decode()
            info["name"] = name.rstrip("\\x00")
            info["vid"] = hdr.vid
            info["pid"] = hdr.pid
        print("!J" + json.dumps(info))
    except Exception as e:
        print("!J" + json.dumps({"port": port, "error": repr(e)}))
print("!J" + json.dumps({"done": True}))
`;

// Tokens __PORT__ __NAME__ __VID__ __PID__ __FILES__ are substituted by
// buildFlashScript(). Plain tokens, not str.format: the script itself
// contains every brace under the sun. __FILES__ is a JSON [[fname, b64]...] —
// multi-file apps (extra Python modules, compiled .mpy natives) all land on
// the littlefs next to the entry point.
const FLASH_TEMPLATE = `
import binascii, json, os, time, vfs
from machine import I2C
from system.hexpansion.header import HexpansionHeader
from system.hexpansion.util import detect_eeprom_addr, get_hexpansion_block_devices

PORT = __PORT__
VID = __VID__
PID = __PID__
NAME = __NAME__
FILES = [(f, binascii.a2b_base64(b)) for f, b in json.loads(__FILES__)]
MP = "/protogon_web_flash"

def J(**kw):
    print("!J" + json.dumps(kw))

class Fail(Exception):
    pass

def fail(stage, msg):
    J(stage=stage, ok=False, error=msg)
    raise Fail(msg)

def ack(i2c, addr):
    for _ in range(500):
        try:
            i2c.writeto(addr, b"\\x00")
            return True
        except OSError:
            time.sleep_ms(1)
    return False

def unmount(path):
    try:
        vfs.umount(path)
    except OSError:
        pass

try:
    i2c = I2C(PORT)
    addr, alen = detect_eeprom_addr(i2c)
    if addr is None:
        fail("detect", "no EEPROM found on port %d" % PORT)
    if alen != 2:
        fail("detect", "1-byte-addressed EEPROM; not a Protogon, refusing")
    J(stage="detect", ok=True, addr=addr)

    for fname, payload in FILES:
        if fname.endswith(".py"):
            try:
                compile(payload.decode(), fname, "exec")
            except SyntaxError as e:
                fail("compile", "%s does not compile on the badge: %r" % (fname, e))
    J(stage="compile", ok=True)

    hdr = HexpansionHeader(
        manifest_version="2024",
        fs_offset=32,
        eeprom_page_size=32,
        eeprom_total_size=8192,
        vid=VID,
        pid=PID,
        unique_id=0,
        friendly_name=NAME,
    )

    unmount("/hexpansion_%d" % PORT)  # the OS may have mounted it pre-interrupt
    unmount(MP)

    try:
        i2c.writeto(addr, bytes([0, 0]) + hdr.to_bytes())
    except OSError:
        fail("header", "EEPROM NACKed the header write - reseat the board?")
    if not ack(i2c, addr):
        fail("header", "header write never completed")
    back = i2c.readfrom_mem(addr, 0, 32, addrsize=16)
    if bytes(back[1:]) != hdr.to_bytes()[1:]:
        fail("header", "header did not stick - P1 write-protect jumper shorted?")
    J(stage="header", ok=True)

    _, part = get_hexpansion_block_devices(i2c, hdr, addr, addr_len=alen)
    vfs.VfsLfs2.mkfs(part)
    vfs.mount(part, MP)
    st = os.statvfs(MP)
    free = st[1] * st[4]
    J(stage="format", ok=True, free=free)
    total = sum(len(p) for _, p in FILES)
    if total + 512 + 128 * len(FILES) > free:
        unmount(MP)
        fail("space", "%d bytes do not fit in %d free" % (total, free))

    written = 0
    for fname, payload in FILES:
        with open(MP + "/" + fname, "wb") as f:
            f.write(payload)
        with open(MP + "/" + fname, "rb") as f:
            good = f.read() == payload
        if not good:
            unmount(MP)
            fail("readback", "%s did not read back byte-for-byte - EEPROM unreliable" % fname)
        written += len(payload)
        J(stage="file", ok=True, fname=fname, bytes=len(payload))
    unmount(MP)
    J(stage="write", ok=True, bytes=written, files=len(FILES))
    J(stage="done", ok=True)
except Fail:
    pass
`;

const pyStr = (s) => JSON.stringify(s); // ascii double-quoted: valid Python too

// --- editing apps installed on the badge (/apps/<name>/app.py) ----------------
//
// The badge keeps user apps as plain files on internal flash (littlefs): the
// launcher enumerates /apps/<name>/ and imports apps.<name>.app. So browsing
// and editing them is just os.listdir + open() over the same raw REPL the flash
// flow uses — no EEPROM, no I2C, no partitions. Every script prints "!J" JSON
// lines parsed by jsonLineParser() below, exactly like the flash script.
//
// Path safety: an app name is whitelisted to [A-Za-z0-9_-] on the JS side
// (isValidAppName) AND embedded as a JSON string literal (valid Python), so the
// generated code can only ever touch "/apps/<validated-name>/app.py".

// App-directory names the launcher accepts and we are willing to write. Keep in
// step with the Python side, which only builds paths from a name of this shape.
const APP_NAME_RE = /^[A-Za-z0-9_-]+$/;
export const isValidAppName = (name) =>
  typeof name === "string" && name.length > 0 && name.length <= 40 && APP_NAME_RE.test(name);

// Enumerate /apps: one "!J" line per app dir that holds app.py or app.mpy, then
// {done:true}. metadata.json (name/version) is read best-effort.
export const LIST_APPS_SCRIPT = `
import os, json
APP_DIR = "/apps"
def J(**kw):
    print("!J" + json.dumps(kw))
try:
    names = os.listdir(APP_DIR)
except OSError:
    names = []
for n in names:
    d = APP_DIR + "/" + n
    try:
        files = os.listdir(d)
    except OSError:
        continue  # a plain file in /apps, not an app dir
    has_py = "app.py" in files
    has_mpy = "app.mpy" in files
    if not (has_py or has_mpy):
        continue
    meta = {}
    if "metadata.json" in files:
        try:
            meta = json.loads(open(d + "/metadata.json").read())
        except Exception:
            meta = {}
    size = 0
    try:
        size = os.stat(d + "/" + ("app.py" if has_py else "app.mpy"))[6]
    except OSError:
        pass
    J(name=n, py=has_py, mpy=has_mpy, size=size, meta=meta)
J(done=True)
`;

// Read /apps/<name>/app.py, base64-encoded so whitespace/encoding can't corrupt
// the line stream. Capped: internal flash is small and the editor is not a file
// browser. Emits {stage:"read", ok, bytes, b64} or {stage:"read", ok:False, error}.
export function buildReadAppScript(name) {
  return `
import os, json, ubinascii
NAME = ${pyStr(name)}
PATH = "/apps/" + NAME + "/app.py"
def J(**kw):
    print("!J" + json.dumps(kw))
try:
    size = os.stat(PATH)[6]
    if size > 65536:
        J(stage="read", ok=False, error="app.py is %d bytes (max 65536)" % size)
    else:
        with open(PATH, "rb") as f:
            data = f.read()
        J(stage="read", ok=True, bytes=len(data),
          b64=ubinascii.b2a_base64(data).decode().strip())
except OSError:
    J(stage="read", ok=False, error="no app.py (compiled-only, or the app is gone)")
`;
}

// File names allowed inside an app dir on the badge. Flat (no subdirs), and
// only the shapes the project model produces: app.py/app.mpy, <mod>.py,
// <mod>.mpy. Everything is embedded base64 so binary .mpy payloads survive
// the trip byte-for-byte.
const APP_FILE_RE = /^[A-Za-z0-9_]+\.(py|mpy)$/;
export const isValidAppFileName = (name) =>
  typeof name === "string" && name.length <= 64 && APP_FILE_RE.test(name);

export function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Write a whole app to /apps/<name>/: compile-check each .py, space-check the
// total against live free space, write every file, then read each back and
// byte-compare before reporting ok — the same "never trust a write you didn't
// verify" discipline as the EEPROM flasher. Stale .py/.mpy files from a
// previous version of the app are deleted (a leftover module would keep
// resolving imports against old code), other files (metadata.json, assets)
// are preserved.
// files: [{path, b64}] — path validated by isValidAppFileName.
export function buildWriteAppScript({ name, files }) {
  const manifest = files.map((f) => [f.path, f.b64]);
  return `
import os, json, ubinascii
NAME = ${pyStr(name)}
FILES = json.loads(${pyStr(JSON.stringify(manifest))})
D = "/apps/" + NAME
def J(**kw):
    print("!J" + json.dumps(kw))
def run():
    payloads = []
    total = 0
    for path, b64 in FILES:
        data = ubinascii.a2b_base64(b64)
        total += len(data)
        if path.endswith(".py"):
            try:
                compile(data.decode(), path, "exec")
            except SyntaxError as e:
                return J(stage="compile", ok=False,
                         error="%s does not compile on the badge: %r" % (path, e))
        payloads.append((path, data))
    J(stage="compile", ok=True)
    try:
        st = os.statvfs("/")
        free = st[1] * st[4]
    except OSError:
        free = 0
    J(stage="space", ok=True, free=free)
    if free and total + 512 > free:
        return J(stage="space", ok=False,
                 error="%d bytes do not fit in %d free" % (total, free))
    try:
        os.mkdir("/apps")
    except OSError:
        pass
    try:
        os.mkdir(D)
    except OSError:
        pass
    keep = {path for path, _ in payloads}
    try:
        for existing in os.listdir(D):
            if existing not in keep and (
                existing.endswith(".py") or existing.endswith(".mpy")
            ):
                try:
                    os.remove(D + "/" + existing)
                except OSError:
                    pass
    except OSError:
        pass
    written = 0
    for path, data in payloads:
        try:
            with open(D + "/" + path, "wb") as f:
                f.write(data)
            rb = open(D + "/" + path, "rb").read()
        except OSError as e:
            return J(stage="write", ok=False, error="%s: write failed: %r" % (path, e))
        if rb != data:
            return J(stage="write", ok=False,
                     error="%s read back wrong - flash unreliable" % path)
        written += len(data)
        J(stage="file", ok=True, path=path, bytes=len(data))
    J(stage="write", ok=True, bytes=written, files=len(payloads))
run()
`;
}

// files: [{fname, payload: Uint8Array}] — every file the hexpansion gets.
export function buildFlashScript({ port, name, vid, pid, files }) {
  const manifest = files.map((f) => [f.fname, bytesToB64(f.payload)]);
  // Function replacements: a literal "$" in the value (a name like "a$b", or
  // base64) would otherwise be read as a replace() special pattern ($&, $$, …)
  // and corrupt the generated Python.
  return FLASH_TEMPLATE.replace("__PORT__", () => String(port))
    .replace("__VID__", () => `0x${vid.toString(16)}`)
    .replace("__PID__", () => `0x${pid.toString(16)}`)
    .replace("__NAME__", () => pyStr(name))
    .replace("__FILES__", () => pyStr(JSON.stringify(manifest)));
}

// Parse "!J{...}" lines out of a stdout stream that also carries firmware
// noise. Returns objects in order; tolerates partial trailing lines via the
// carry mechanism (feed() keeps the last unterminated line).
export function jsonLineParser(onEvent) {
  let carry = "";
  return (chunkText) => {
    carry += chunkText;
    const lines = carry.split("\n");
    carry = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("!J")) continue;
      try {
        onEvent(JSON.parse(t.slice(2)));
      } catch {
        /* mangled line: ignore */
      }
    }
  };
}
