const { app } = require('electron');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

let getMainWindow = () => null;

// The manifest from the last successful check. Installs only ever use the
// download URL from here — never a URL supplied by the renderer.
let lastManifest = null;

function init(mainWindowGetter) {
  getMainWindow = mainWindowGetter;
}

function getManifestUrl() {
  try {
    const configPath = path.join(__dirname, '../../update-config.json');
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      return config.manifestUrl || null;
    }
  } catch (_) {}
  return null;
}

// Releases are hosted on Google Drive; downloads (including every redirect
// hop) must stay on https and on Google's hosts.
function isAllowedUrl(url) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return host === 'google.com' || host.endsWith('.google.com') || host.endsWith('.googleusercontent.com');
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

/** GET an https URL on an allowed host, following allowed redirects. */
function httpsGet(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
    if (!isAllowedUrl(url)) return reject(new Error('Refusing to download from ' + url));
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(httpsGet(next, maxRedirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      resolve(res);
    }).on('error', reject);
  });
}

async function fetchText(url) {
  const res = await httpsGet(url);
  return new Promise((resolve, reject) => {
    let data = '';
    res.setEncoding('utf-8');
    res.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) { res.destroy(); reject(new Error('Manifest too large')); }
    });
    res.on('end', () => resolve(data));
    res.on('error', reject);
  });
}

function validateManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('Invalid update manifest');
  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(m.version)) throw new Error('Invalid version in update manifest');
  if (typeof m.downloadUrl !== 'string' || !isAllowedUrl(m.downloadUrl)) throw new Error('Invalid download URL in update manifest');
  if (m.sha256 !== undefined && !(typeof m.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(m.sha256))) {
    throw new Error('Invalid checksum in update manifest');
  }
  return m;
}

async function checkForUpdate() {
  const manifestUrl = getManifestUrl();
  if (!manifestUrl) return { available: false, reason: 'not-configured' };

  const manifest = validateManifest(JSON.parse(await fetchText(manifestUrl)));
  const currentVersion = app.getVersion();

  if (compareVersions(manifest.version, currentVersion) > 0) {
    lastManifest = manifest;
    return {
      available: true,
      currentVersion,
      version: manifest.version,
      downloadUrl: manifest.downloadUrl, // informational only
    };
  }
  lastManifest = null;
  return { available: false, currentVersion, latestVersion: manifest.version };
}

/** Download to destPath, returning the file's SHA-256 (hex). */
async function downloadFile(url, destPath, onProgress) {
  const res = await httpsGet(url);
  const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
  let receivedBytes = 0;
  const hash = crypto.createHash('sha256');
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    const fail = (e) => { res.destroy(); file.destroy(); try { fs.unlinkSync(destPath); } catch (_) {} reject(e); };
    res.on('data', (chunk) => {
      hash.update(chunk);
      receivedBytes += chunk.length;
      if (totalBytes && onProgress) onProgress(Math.round((receivedBytes / totalBytes) * 100));
    });
    res.on('error', fail);
    file.on('error', fail);
    file.on('finish', () => {
      if (totalBytes && receivedBytes !== totalBytes) return fail(new Error('Download incomplete'));
      resolve(hash.digest('hex'));
    });
    res.pipe(file);
  });
}

/** A UDIF disk image ends with a 512-byte trailer that starts with "koly". */
function looksLikeDmg(filePath) {
  try {
    const { size } = fs.statSync(filePath);
    if (size < 1024) return false;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, size - 512);
    fs.closeSync(fd);
    return buf.toString('latin1') === 'koly';
  } catch (_) { return false; }
}

async function readBundleId(appPath) {
  try {
    const { stdout } = await execFileAsync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(appPath, 'Contents', 'Info.plist')], { timeout: 10000 });
    return stdout.trim();
  } catch (_) { return null; }
}

async function downloadAndInstall() {
  if (process.platform !== 'darwin') throw new Error('Auto-update is only supported on macOS');
  // Use the manifest this process fetched itself; re-check if we don't have one.
  if (!lastManifest) {
    const check = await checkForUpdate();
    if (!check.available || !lastManifest) throw new Error('No update available');
  }
  const manifest = lastManifest;

  const win = getMainWindow();
  const send = (data) => { if (win && !win.isDestroyed()) win.webContents.send('update-progress', data); };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldm-update-'));
  const dmgPath = path.join(tmpDir, 'Local-Dev-Manager-update.dmg');

  // Download + verify
  send({ stage: 'downloading', percent: 0 });
  let digest;
  try {
    digest = await downloadFile(manifest.downloadUrl, dmgPath, (percent) => send({ stage: 'downloading', percent }));
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
  if (manifest.sha256 && digest.toLowerCase() !== manifest.sha256.toLowerCase()) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Downloaded update failed checksum verification');
  }
  if (!looksLikeDmg(dmgPath)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Downloaded file is not a disk image (Google Drive may have returned a web page)');
  }

  // Mount DMG (async: these steps used to block the whole app for up to 2 min)
  send({ stage: 'installing', percent: 0 });
  let mountPoint = '';
  try {
    const { stdout } = await execFileAsync('hdiutil', ['attach', dmgPath, '-nobrowse', '-readonly', '-noautoopen'], { timeout: 120000 });
    for (const line of stdout.trim().split('\n')) {
      const match = line.match(/\t(\/Volumes\/.+)$/);
      if (match) { mountPoint = match[1].trim(); break; }
    }
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Failed to mount update: ' + ((e.stderr || e.message) + '').trim());
  }
  if (!mountPoint || !fs.existsSync(mountPoint)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Failed to mount DMG: could not determine mount point from hdiutil output');
  }

  const stamp = Date.now();
  let stagedApp = null;
  let backupApp = null;
  let destApp = null;
  try {
    const apps = fs.readdirSync(mountPoint).filter((f) => f.endsWith('.app'));
    if (apps.length === 0) throw new Error('No .app found in DMG');
    const appName = apps[0];
    const srcApp = path.join(mountPoint, appName);
    destApp = path.join('/Applications', appName);

    // Only ever replace this same app.
    const newId = await readBundleId(srcApp);
    const expectedId = app.isPackaged ? await readBundleId(path.resolve(path.dirname(app.getPath('exe')), '..', '..')) : null;
    if (!newId || (expectedId && newId !== expectedId)) {
      throw new Error(`Update contains a different app (${newId || 'unknown'})`);
    }

    // 1) Copy the new app next to the old one. Nothing is removed yet, so a
    //    failure here (disk full, permissions, timeout) leaves the current
    //    install untouched.
    send({ stage: 'installing', percent: 30 });
    stagedApp = path.join('/Applications', `.${appName}.new-${stamp}`);
    await execFileAsync('ditto', [srcApp, stagedApp], { timeout: 300000 });
    // Unsigned builds: clear the quarantine flag so macOS will open the app.
    await execFileAsync('xattr', ['-cr', stagedApp], { timeout: 30000 });

    // 2) Swap: move the old app aside, move the new one in, then delete the old.
    send({ stage: 'installing', percent: 70 });
    if (fs.existsSync(destApp)) {
      backupApp = path.join('/Applications', `.${appName}.old-${stamp}`);
      fs.renameSync(destApp, backupApp);
    }
    try {
      fs.renameSync(stagedApp, destApp);
      stagedApp = null;
    } catch (e) {
      if (backupApp) { try { fs.renameSync(backupApp, destApp); backupApp = null; } catch (_) {} }
      throw e;
    }
    if (backupApp) {
      fs.rmSync(backupApp, { recursive: true, force: true });
      backupApp = null;
    }

    send({ stage: 'done', percent: 100 });
  } finally {
    if (stagedApp) { try { fs.rmSync(stagedApp, { recursive: true, force: true }); } catch (_) {} }
    try { await execFileAsync('hdiutil', ['detach', mountPoint, '-quiet'], { timeout: 30000 }); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }

  return { success: true };
}

function relaunchApp() {
  app.relaunch();
  app.exit(0);
}

module.exports = { init, checkForUpdate, downloadAndInstall, relaunchApp, isAllowedUrl, validateManifest, looksLikeDmg };
