// SPDX-License-Identifier: MPL-2.0
// The Browser feed has its own build sequence. Only the installed AI release
// supplies the verification key. The signed URLs identify both upstream inputs.
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const feed = "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/browser/latest.json";
const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => JSON.parse(readFileSync(file, "utf8"));
const positive = n => Number.isSafeInteger(n) && n > 0;
function check(ok, message = "Invalid signed Browser runtime.") {
  if (!ok) throw new Error(message);
}

export function validate({ payload, signature }, { key, build }) {
  const bytes = Buffer.from(payload, "base64");
  const signed = Buffer.from(signature, "base64");
  check(bytes.toString("base64") === payload && signed.toString("base64") === signature &&
    createPublicKey(key).asymmetricKeyType === "ed25519" && verify(null, bytes, key, signed));
  const data = JSON.parse(bytes);
  const { ai, worker, firefox } = data;
  check(data.component === "browser" && positive(data.build) && data.platform === "linux-x64" &&
    data.abi === "glibc-2.35" && data.wire === 1 && data.renderer === "1");
  check(positive(build) && positive(ai.min) && positive(ai.max) && ai.min <= build && build <= ai.max,
    "Browser runtime is incompatible with this AI release.");
  for (const artifact of [worker, firefox]) {
    check(positive(artifact.size) && artifact.size <= 2 ** 30 && /^[a-f0-9]{64}$/.test(artifact.sha256));
    const url = new URL(artifact.url);
    check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash);
  }
  check(/^https:\/\/github\.com\/nostreka\/remote-tabs\/releases\/download\/[\w.-]+\/[\w.-]+\.tar\.gz$/.test(worker.url) &&
    /^\d+(?:\.\d+){1,3}(?:esr)?$/.test(firefox.version) &&
    firefox.url === "https://archive.mozilla.org/pub/firefox/releases/" + firefox.version +
      "/linux-x86_64/en-US/firefox-" + firefox.version + ".tar.xz");
  return data;
}

async function response(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(600000), headers: { "Accept-Encoding": "identity" } });
  check(res.ok && res.url.startsWith("https://"), "Browser download failed.");
  return res;
}

export async function download(artifact, file, request = response) {
  const res = await request(artifact.url);
  const hash = createHash("sha256");
  let size = 0;
  async function* checked() {
    for await (const chunk of res.body) {
      size += chunk.length;
      check(size <= artifact.size);
      hash.update(chunk);
      yield chunk;
    }
  }
  // Open before consuming the first chunk and close before cleanup, even
  // if the very first chunk is already larger than the signed size.
  await writeFile(file, checked(), { flag: "wx", mode: 0o600 });
  check(size === artifact.size && hash.digest("hex") === artifact.sha256);
}

// Extract each input separately. libarchive's secure path and symlink checks
// remain enabled. Reject links escaping a tree, special files and extra roots.
export function extract(archive, directory, name) {
  const tar = (op, ...args) => execFileSync("/usr/bin/bsdtar", [op, resolve(archive), ...args],
    { cwd: directory, encoding: "utf8", maxBuffer: 8 << 20, timeout: 120000 });
  const entries = tar("-tf").trimEnd().split("\n");
  check(entries.every(entry => entry.startsWith(name + "/") && !entry.split("/").includes("..")));
  tar("-xf", "--no-same-owner", "--no-same-permissions");
  const base = join(realpathSync(directory), name);
  check(lstatSync(base).isDirectory());
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    check(entry.isDirectory() || entry.isFile() || (entry.isSymbolicLink() && realpathSync(file).startsWith(base + sep)));
  }
}

export async function stage(dest, release, minimum, request = response, pin) {
  check(Number.isSafeInteger(minimum) && minimum >= 0);
  const manifest = pin === undefined ? await (await request(feed)).json() : pin;
  const data = validate(manifest, release);
  if (data.build <= minimum) return 0;
  mkdirSync(dest, { mode: 0o700 });
  try {
    for (const name of ["worker", "firefox"]) {
      const file = join(dest, name + ".archive");
      await download(data[name], file, request);
      extract(file, dest, name);
      rmSync(file);
    }
    writeFileSync(join(dest, "browser.json"), JSON.stringify(manifest), { mode: 0o600, flag: "wx", flush: true });
    return data.build;
  } catch (error) {
    // Managed images also use stage-pinned directly, without the host's
    // temporary directory. Remove only the new tree created by this call.
    rmSync(dest, { recursive: true, force: true });
    throw error;
  }
}

// Mount the dedicated state, never its parent, which holds Connect credentials.
// The worker must share the network for public HTTPS, but has its own PID and
// mount namespaces. No host environment, session bus, or personal home.
export function sandbox(runtime, state) {
  const args = ["--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid",
    "--unshare-ipc", "--unshare-uts", "--clearenv", "--proc", "/proc", "--dev", "/dev",
    "--tmpfs", "/tmp", "--tmpfs", "/dev/shm"];
  for (const dir of ["/usr/lib", "/usr/lib64", "/lib", "/lib64", "/usr/share/fonts",
    "/usr/share/fontconfig", "/usr/share/glib-2.0", "/usr/share/mime", "/etc/fonts",
    "/etc/ssl/certs", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache"]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  return [...args, "--ro-bind", runtime, "/runtime", "--bind", state, "/state",
    "--setenv", "LANG", "C.UTF-8", "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
    "--setenv", "LD_LIBRARY_PATH", "/runtime/worker/lib", "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
    "--chdir", "/runtime/worker", "--", "/runtime/worker/bin/python3"];
}

// Use the worker's offline sample, including the real codec and input paths.
const fixture = String.raw`
import pathlib, sys, struct, zlib
from remote_tabs.browser import firefox
from remote_tabs.pixels import Encoder
from remote_tabs.tab import Tab
from remote_tabs.protocol import command
import remote_tabs.home
try:
    pathlib.Path(sys.argv[1]).read_bytes()
except (FileNotFoundError, PermissionError):
    pass
else:
    raise RuntimeError("Browser isolation failed")
encoder = Encoder(256, 256)
raw = bytes(v for x in range(256) for v in (0, x, 253, 255)) * 256
if encoder.unpack(encoder.pack(raw), 0, len(raw)) != raw:
    raise RuntimeError("LZ4 cache round trip failed")
encoder.jxl = True
if not encoder.patches(raw)[1].startswith(b"\xff\x0a"):
    raise RuntimeError("JPEG XL encoder fell back to PNG")
maps = pathlib.Path("/proc/self/maps").read_text()
for library in ("libjxl", "libdeflate", "liblz4"):
    if "/runtime/worker/lib/" + library + ".so." not in maps:
        raise RuntimeError("Expected bundled " + library)
with firefox("/runtime/firefox/firefox", state=pathlib.Path("/state")) as browser:
    tab = Tab(browser)
    def request(op, private=False, **fields):
        args = command(dict(op=op, rev=tab.rev, frame=tab.frame, **fields))
        reply, data = tab.request(dict(args, privateInput=private))
        if reply.get("refused"):
            raise RuntimeError("Browser fixture refused")
        return reply, data
    scene, frame = request("sample")
    if not scene["frame"] or not scene["patches"] or scene["version"] != sys.argv[2].removesuffix("esr"):
        raise RuntimeError("Unexpected Firefox build or metadata")
    for _, _, size, width, height in scene["patches"]:
        png, frame = frame[:size], frame[size:]
        if not png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError("Expected PNG")
        pos, payload = 8, bytearray()
        while pos < len(png):
            length, tag = struct.unpack_from(">I4s", png, pos)
            if tag == b"IDAT":
                payload.extend(png[pos+8:pos+8+length])
            pos += 12 + length
        if len(zlib.decompress(payload)) != height * (width * 3 + 1):
            raise RuntimeError("Invalid frame")
    x, v = browser.content("const r=document.getElementById('toggle').getBoundingClientRect();return [Math.floor(r.x+r.width/2),Math.floor(r.y+r.height/2)]")
    target = request("hover", x=x, v=v, y=0)[0]["hit"]["id"]
    browser.content("document.getElementById('toggle').addEventListener('click',()=>document.body.dataset.clicked='yes')")
    request("point", x=x, v=v, y=0, id=target)
    if browser.content("return document.body.dataset.clicked") != "yes":
        raise RuntimeError("Browser input failed")
    # Check the privileged paste API against this Firefox build without
    # touching the machine's clipboard or connecting to a sign-in service.
    browser.content("""
        const field = document.createElement('input')
        field.type = 'password'
        field.style.cssText = 'position:fixed;left:0;top:0;width:180px;height:40px'
        // Split OTP forms cancel the default insertion and read the payload
        // from the event. Older Gecko builds can insert text but omit it here.
        field.onpaste = event => {
            if (event.isTrusted && event.clipboardData?.getData('text/plain') === 'sample')
                field.dataset.pasted = 'yes'
        }
        document.body.replaceChildren(field)
    """)
    at = dict(x=30, v=20, y=0)
    if not request("hover", **at)[0]["hit"].get("blocked"):
        raise RuntimeError("Password field available outside private input")
    field = request("hover", private=True, **at)[0]["hit"]["id"]
    focus = request("point", id=field, private=True, **at)[0]["focus"]
    if focus.get("login") != "password" or "value" in focus:
        raise RuntimeError("Expected masked password input")
    request("insert", id=field, private=True, paste=True, length=0, start=0, end=0, text="sample")
    if not browser.content("const f = document.activeElement; return f.value === 'sample' && f.dataset.pasted === 'yes'"):
        raise RuntimeError("Firefox must insert the supplied text and deliver it to the paste handler")
    level = browser.chrome("return Components.classes['@mozilla.org/sandbox/sandbox-settings;1'].getService(Components.interfaces.mozISandboxSettings).effectiveContentSandboxLevel")
    if not level or level < 1:
        raise RuntimeError("Firefox content sandbox disabled")
    print("Firefox content sandbox level", level)
`;

export function qualify(runtime, parent, version) {
  const temp = mkdtempSync(join(parent, ".fixture-"));
  try {
    const state = join(temp, "state");
    const denied = join(temp, "denied");
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(denied, "isolation check");
    execFileSync("/usr/bin/bwrap", ["--unshare-net", ...sandbox(runtime, state), "-c", fixture, denied, version],
      { stdio: ["ignore", "inherit", "inherit"], timeout: 90000, killSignal: "SIGKILL" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [command, dest, build, minimum = "0"] = process.argv.slice(2);
    const release = read(join(root, "release.json"));
    check(release && release.build === Number(build));
    if (command === "stage") {
      console.log(await stage(dest, release, Number(minimum)));
    } else if (command === "stage-pinned") {
      console.log(await stage(dest, release, 0, response, read(minimum)));
    } else {
      const data = validate(read(join(dest, "browser.json")), release);
      if (command === "qualify") qualify(dest, minimum, data.firefox.version);
      else if (command === "worker") {
        const args = [...sandbox(dest, minimum), "-m", "remote_tabs.home", "--state", "/state",
          "--firefox", "/runtime/firefox/firefox", "--service"];
        process.execve("/usr/bin/bwrap", ["bwrap", ...args], {});
      } else {
        check(command === "verify");
        console.log(JSON.stringify(data));
      }
    }
  } catch (error) {
    console.error("Could not verify or stage the Browser runtime.", error.message);
    process.exitCode = 1;
  }
}
