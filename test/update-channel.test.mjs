// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

function makeDerCert(dir) {
  const key = join(dir, "key.pem");
  const der = join(dir, "cert.der");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:4096", "-nodes",
    "-keyout", key, "-out", der, "-outform", "DER",
    "-days", "1", "-subj", "/CN=Nostreka Test MAR",
  ], { stdio: "ignore" });
  return der;
}

function makeOmniJa(dest) {
  execFileSync("python3", [
    "-c",
    `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("res/multilocale.txt", "en-US,pl\\n")`,
    dest,
  ]);
}

function makeBrowserOmniJa(dest, interval) {
  execFileSync("python3", [
    "-c",
    `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("defaults/preferences/firefox-branding.js", f'pref("app.update.interval", {sys.argv[2]});\\n')`,
    dest,
    String(interval),
  ]);
}

function writeAppIni(dir, baseUrl, buildId = "20261225101500") {
  writeFileSync(join(dir, "application.ini"), `[App]
Version=0.1a45
BuildID=${buildId}
SourceStamp=${"a".repeat(40)}

[Gecko]
MaxVersion=162.0.1

[AppUpdate]
URL=${baseUrl}/updates/browser/%BUILD_TARGET%/%CHANNEL%/update.xml
`);
}

test("updates.mjs validates custom channels, writes branding prefs and mozconfig overrides", t => {
  const work = mkdtempSync(join(tmpdir(), "nostreka-updates-mjs-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, "engine/toolkit/mozapps/update/updater"), { recursive: true });
  mkdirSync(join(work, "engine/browser/branding/nostreka/pref"), { recursive: true });
  mkdirSync(join(work, "nostreka"), { recursive: true });
  const brandingSrc = readFileSync(join(ROOT, "overlay/nostreka/firefox-branding.js"), "utf8");
  writeFileSync(join(work, "nostreka/firefox-branding.js"), brandingSrc);
  writeFileSync(join(work, "engine/browser/branding/nostreka/pref/firefox-branding.js"), brandingSrc);
  writeFileSync(join(work, "engine/mozconfig"), "# base\n");
  const der = makeDerCert(work);

  // Reject invalid or reserved channel names.
  for (const bad of ["default", "Dev", "../bad", "bad/name"]) {
    const res = spawnSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs")], {
      cwd: work,
      env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: "https://updates.example.com", NOSTREKA_UPDATE_CERT: der, NOSTREKA_UPDATE_CHANNEL: bad },
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0, `expected failure for channel=${bad}`);
  }

  // Reject custom channel without URL/cert.
  const noUrl = spawnSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs")], {
    cwd: work,
    env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: "", NOSTREKA_UPDATE_CERT: "", NOSTREKA_UPDATE_CHANNEL: "dev" },
    encoding: "utf8",
  });
  assert.notEqual(noUrl.status, 0);

  // Default channel leaves mozconfig untouched and keeps 1-hour update interval.
  const defaultEnv = {
    ...process.env,
    NOSTREKA_UPDATE_BASE_URL: "https://updates.example.com",
    NOSTREKA_UPDATE_CERT: der,
    NOSTREKA_UPDATE_CHANNEL: "nostreka",
  };
  execFileSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs")], { cwd: work, env: defaultEnv });
  const defaultBranding = readFileSync(join(work, "engine/browser/branding/nostreka/pref/firefox-branding.js"), "utf8");
  assert.match(defaultBranding, /pref\("app\.update\.interval", 3600\);/);
  assert.doesNotMatch(defaultBranding, /app\.update\.badgeWaitTime/);
  execFileSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs"), "--mozconfig"], { cwd: work, env: defaultEnv });
  assert.equal(readFileSync(join(work, "engine/mozconfig"), "utf8"), "# base\n");

  // Custom channel installs DER cert, sets fast update prefs, and appends mozconfig channel overrides + stable remoting name.
  const env = {
    ...process.env,
    NOSTREKA_UPDATE_BASE_URL: "https://updates.example.com",
    NOSTREKA_UPDATE_CERT: der,
    NOSTREKA_UPDATE_CHANNEL: "dev",
  };
  execFileSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs")], { cwd: work, env });
  assert.deepEqual(
    readFileSync(join(work, "engine/toolkit/mozapps/update/updater/nostreka.der")),
    readFileSync(der),
  );
  const devBranding = readFileSync(join(work, "engine/browser/branding/nostreka/pref/firefox-branding.js"), "utf8");
  assert.match(devBranding, /pref\("app\.update\.interval", 300\);/);
  assert.doesNotMatch(devBranding, /pref\("app\.update\.interval", 3600\);/);
  assert.match(devBranding, /pref\("app\.update\.badgeWaitTime", 0\);/);
  assert.match(devBranding, /pref\("app\.update\.backgroundMaxErrors", 20\);/);

  // Re-running for the default channel restores the base branding prefs.
  execFileSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs")], { cwd: work, env: defaultEnv });
  const restoredBranding = readFileSync(join(work, "engine/browser/branding/nostreka/pref/firefox-branding.js"), "utf8");
  assert.equal(restoredBranding, brandingSrc);

  execFileSync(process.execPath, [join(ROOT, "overlay/nostreka/updates.mjs"), "--mozconfig"], { cwd: work, env });
  const mozconfig = readFileSync(join(work, "engine/mozconfig"), "utf8");
  assert.match(mozconfig, /--enable-update-channel=dev/);
  assert.match(mozconfig, /export ACCEPTED_MAR_CHANNEL_IDS=dev/);
  assert.match(mozconfig, /export MAR_CHANNEL_ID=dev/);
  assert.match(mozconfig, /export MOZ_APP_REMOTINGNAME=nostreka-nostreka/);
});

test("check-build.py validates custom update channel on Linux and macOS layouts", t => {
  const work = mkdtempSync(join(tmpdir(), "nostreka-check-build-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const der = makeDerCert(work);
  const derBytes = readFileSync(der);
  const baseUrl = "https://updates.example.com";

  // Linux layout
  const linux = join(work, "linux");
  mkdirSync(join(linux, "defaults/pref"), { recursive: true });
  mkdirSync(join(linux, "browser"), { recursive: true });
  writeAppIni(linux, baseUrl);
  makeOmniJa(join(linux, "omni.ja"));
  makeBrowserOmniJa(join(linux, "browser/omni.ja"), 300);
  writeFileSync(join(linux, "updater"), Buffer.concat([Buffer.from("hdr"), derBytes, Buffer.from("trl")]));
  writeFileSync(join(linux, "update-settings.ini"), "[Settings]\nACCEPTED_MAR_CHANNEL_IDS=dev\n");
  writeFileSync(join(linux, "defaults/pref/channel-prefs.js"), 'pref("app.update.channel", "dev");\n');

  execFileSync("python3", [join(ROOT, "updates/check-build.py"), linux, der], {
    env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: baseUrl, NOSTREKA_UPDATE_CERT: der, NOSTREKA_UPDATE_CHANNEL: "dev" },
  });
  const wrongChan = spawnSync("python3", [join(ROOT, "updates/check-build.py"), linux, der], {
    env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: baseUrl, NOSTREKA_UPDATE_CERT: der, NOSTREKA_UPDATE_CHANNEL: "nostreka" },
    encoding: "utf8",
  });
  assert.notEqual(wrongChan.status, 0);

  // Reject mismatched update interval for a custom channel.
  makeBrowserOmniJa(join(linux, "browser/omni.ja"), 3600);
  const wrongInterval = spawnSync("python3", [join(ROOT, "updates/check-build.py"), linux, der], {
    env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: baseUrl, NOSTREKA_UPDATE_CERT: der, NOSTREKA_UPDATE_CHANNEL: "dev" },
    encoding: "utf8",
  });
  assert.notEqual(wrongInterval.status, 0);
  makeBrowserOmniJa(join(linux, "browser/omni.ja"), 300);

  // macOS layout
  const mac = join(work, "Nostreka.app");
  mkdirSync(join(mac, "Contents/Resources/browser"), { recursive: true });
  mkdirSync(join(mac, "Contents/MacOS/updater.app/Contents/MacOS"), { recursive: true });
  mkdirSync(join(mac, "Contents/MacOS/updater.app/Contents/Frameworks/UpdateSettings.framework"), { recursive: true });
  mkdirSync(join(mac, "Contents/Frameworks/ChannelPrefs.framework"), { recursive: true });
  writeAppIni(join(mac, "Contents/Resources"), baseUrl);
  makeOmniJa(join(mac, "Contents/Resources/omni.ja"));
  makeBrowserOmniJa(join(mac, "Contents/Resources/browser/omni.ja"), 300);
  writeFileSync(join(mac, "Contents/MacOS/updater.app/Contents/MacOS/org.mozilla.updater"), derBytes);
  writeFileSync(join(mac, "Contents/MacOS/updater.app/Contents/Frameworks/UpdateSettings.framework/UpdateSettings"), Buffer.from("dev\0"));
  writeFileSync(join(mac, "Contents/Frameworks/ChannelPrefs.framework/ChannelPrefs"), Buffer.from("dev\0"));

  execFileSync("python3", [join(ROOT, "updates/check-build.py"), mac, der], {
    env: { ...process.env, NOSTREKA_UPDATE_BASE_URL: baseUrl, NOSTREKA_UPDATE_CERT: der, NOSTREKA_UPDATE_CHANNEL: "dev" },
  });
});

test("publish-feed.py publishes atomically, rejects regressions, and prunes old MARs", t => {
  const work = mkdtempSync(join(tmpdir(), "nostreka-publish-feed-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dest = join(work, "dest");

  const publishOne = (buildId, mtimeSec) => {
    const src = join(work, `src-${buildId}`);
    mkdirSync(src, { recursive: true });
    const mar = `nostreka-0.1a45-${buildId}-darwin-arm64-deadbeef0000.mar`;
    writeFileSync(join(src, mar), `mar-${buildId}`);
    writeFileSync(join(src, `${mar}.sha256`), `abc  ${mar}\n`);
    writeFileSync(join(src, "update.xml"),
      `<updates><update type="minor" appVersion="0.1a45" buildID="${buildId}"><patch type="complete" URL="https://updates.example.com/updates/browser/Darwin_aarch64-gcc3/dev/${mar}" hashFunction="sha512" hashValue="00" size="10"/></update></updates>`);
    execFileSync("python3", [join(ROOT, "updates/publish-feed.py"), src, dest, "--keep", "2"]);
    utimesSync(join(dest, mar), mtimeSec, mtimeSec);
    return mar;
  };

  const m1 = publishOne("20261225100000", 1700000001);
  const m2 = publishOne("20261225100500", 1700000002);
  const m3 = publishOne("20261225101000", 1700000003);

  // Published directory and files are world-readable for static web servers even under a 077 umask.
  assert.equal(statSync(dest).mode & 0o777, 0o755);
  assert.equal(statSync(join(dest, "update.xml")).mode & 0o777, 0o644);

  // Oldest MAR and its checksum are pruned; latest two stay.
  assert.throws(() => readFileSync(join(dest, m1)));
  assert.throws(() => readFileSync(join(dest, `${m1}.sha256`)));
  assert.equal(readFileSync(join(dest, m2), "utf8"), "mar-20261225100500");
  assert.equal(readFileSync(join(dest, m3), "utf8"), "mar-20261225101000");
  assert.match(readFileSync(join(dest, "update.xml"), "utf8"), /20261225101000/);

  // Regression is rejected without replacing update.xml.
  const stale = join(work, "src-stale");
  mkdirSync(stale, { recursive: true });
  const staleMar = "nostreka-0.1a45-20261225100900-darwin-arm64-deadbeef0000.mar";
  writeFileSync(join(stale, staleMar), "stale");
  writeFileSync(join(stale, "update.xml"),
    `<updates><update type="minor" appVersion="0.1a45" buildID="20261225100900"><patch type="complete" URL="https://updates.example.com/updates/browser/Darwin_aarch64-gcc3/dev/${staleMar}" hashFunction="sha512" hashValue="00" size="5"/></update></updates>`);
  const res = spawnSync("python3", [join(ROOT, "updates/publish-feed.py"), stale, dest], { encoding: "utf8" });
  assert.notEqual(res.status, 0);
  assert.match(readFileSync(join(dest, "update.xml"), "utf8"), /20261225101000/);
});
