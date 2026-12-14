// Security regression tests: hostile file names, branch names, commit
// messages, repo files and config imports must never be executed as shell
// commands or rendered as markup.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

const require = createRequire(import.meta.url);

// Capture IPC handlers so we can call the real ones.
const electron = require('electron');
const handlers = {};
electron.ipcMain.handle = (channel, fn) => { handlers[channel] = fn; };
const { registerAll, sanitizeImport } = require('../../../src/ipc/handlers.js');
registerAll();
const call = (channel, ...args) => handlers[channel]({}, ...args);

const git = require('../../../src/features/git');
const env = require('../../../src/features/env');
const updater = require('../../../src/features/updater');

let tmp, repo, marker;
// Absolute marker for commands built from strings; a relative one for names
// that end up as file names (which can't contain "/"). Either existing means
// something got executed.
const REL = 'PWNED_REL';
const pwned = () => fs.existsSync(marker) || fs.existsSync(path.join(repo, REL)) || fs.existsSync(path.join(process.cwd(), REL));

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ldm-sec-'));
  repo = path.join(tmp, 'repo');
  marker = path.join(tmp, 'PWNED');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
});

afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('git handlers do not run shell syntax', () => {
  const evilNames = () => [
    `a$(touch ${REL})b.txt`,
    'a`touch ' + REL + '`b.txt',
    'x" onmouseover=alert(1) y.txt',
    "it's; touch " + REL + '.txt',
    'dir with space/and "quotes".txt',
  ];

  it('status lists hostile file names verbatim (unquoted)', () => {
    for (const n of evilNames()) { fs.mkdirSync(path.dirname(path.join(repo, n)), { recursive: true }); fs.writeFileSync(path.join(repo, n), 'x'); }
    const st = git.gitGetFullStatus(repo);
    for (const n of evilNames()) expect(st.untracked).toContain(n);
    expect(pwned()).toBe(false);
  });

  it('stage / diff / unstage / discard with hostile names', async () => {
    for (const n of evilNames()) {
      expect(await call('git-stage', repo, n)).toEqual({ success: true });
      expect(await call('git-diff', repo, n, true)).toContain('+x');
      expect(await call('git-unstage', repo, n)).toEqual({ success: true });
      expect(await call('git-discard-file', repo, n)).toEqual({ success: true });
      expect(fs.existsSync(path.join(repo, n))).toBe(false);
    }
    expect(pwned()).toBe(false);
  });

  it('rejects paths that escape the repo', async () => {
    const outside = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outside, 'keep me');
    expect(await call('git-discard-file', repo, '../outside.txt')).toEqual({ error: 'Invalid path' });
    expect(await call('git-stage', repo, '../outside.txt')).toEqual({ error: 'Invalid path' });
    expect(await call('git-diff', repo, '../outside.txt', false)).toBe('(invalid path)');
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep me');
  });

  it('commit messages are stored literally', async () => {
    const msg = 'fix `touch ' + marker + '` and $(touch ' + marker + ') in $HOME "quoted" \\';
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    await call('git-stage', repo, 'c.txt');
    expect(await call('git-commit', repo, msg)).toEqual({ success: true });
    const logged = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(logged).toBe(msg);
    expect(pwned()).toBe(false);
  });

  it('branch names: shell syntax is inert, option-like names are rejected', async () => {
    const evil = `b$(touch${'${IFS}'}${marker})`;
    expect(await call('git-create-branch', repo, evil)).toEqual({ success: true });
    expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(evil);
    expect(await call('git-checkout-branch', repo, 'main')).toEqual({ success: true });
    expect(await call('git-checkout-branch', repo, evil)).toEqual({ success: true });
    expect(await call('git-checkout-branch', repo, 'main')).toEqual({ success: true });
    expect(await call('git-create-branch', repo, '--orphan=x')).toEqual({ error: 'Invalid branch name' });
    expect(await call('git-checkout-branch', repo, '-f')).toEqual({ error: 'Invalid branch name' });
    expect(pwned()).toBe(false);
  });

  it('clone does not expand $() in the URL and blocks ext::', async () => {
    const res = await call('git-clone', `file:///nonexistent/$(touch ${marker})`, tmp);
    expect(res.error).toBeTruthy();
    expect(await call('git-clone', `ext::sh -c touch% ${marker}`, tmp)).toEqual({ error: 'Unsupported repository URL' });
    expect(await call('git-clone', '--upload-pack=touch /tmp/x', tmp)).toEqual({ error: 'Invalid repository URL' });
    expect(pwned()).toBe(false);
  });

  it('scaffold rejects unsafe project names', async () => {
    for (const name of [`x$(touch ${marker})`, '../escape', '-rf', 'a b', '.hidden']) {
      const r = await call('scaffold-project', 'go', name, tmp);
      expect(r.error).toMatch(/Project name/);
    }
    expect(pwned()).toBe(false);
  });
});

describe('env fixes', () => {
  it('ignores hostile .nvmrc / .ruby-version values', async () => {
    const proj = path.join(tmp, 'envproj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, '.nvmrc'), `18; touch ${marker}`);
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ engines: { npm: `>=9 $(touch ${marker})` } }));
    const results = await env.checkEnvVersions(proj);
    const cmds = results.flatMap(r => (r.fixes || []).map(f => f.cmd));
    for (const c of cmds) expect(c).not.toContain(marker);
  });

  it('only runs fixes the checker itself offered', async () => {
    const proj = path.join(tmp, 'envproj2');
    fs.mkdirSync(proj, { recursive: true });
    await env.checkEnvVersions(proj);
    const r = await env.runEnvFix(proj, `touch ${marker}`);
    expect(r.error).toMatch(/not available/);
    expect(pwned()).toBe(false);
  });

  it('shq round-trips through sh', () => {
    const s = `it's $(touch ${marker}) \`id\` "q" \\ $HOME`;
    expect(execFileSync('sh', ['-c', 'printf %s ' + env.shq(s)], { encoding: 'utf8' })).toBe(s);
    expect(pwned()).toBe(false);
  });
});

describe('config import sanitizer', () => {
  it('neutralises markup in icon/color/id and drops malformed entries', () => {
    const out = sanitizeImport({
      projects: [
        { id: 'ok-1', name: 'A', path: '/x', icon: '<img src=x onerror=alert(1)>', color: 'red;background:url(http://evil)', url: 'javascript:alert(1)' },
        { id: '"><script>', name: 'bad id' },
        'not an object',
        { id: 'ok-2', name: 'B', path: '/y', color: '#6c5ce7', icon: '🚀', url: 'http://localhost:3000', commands: [{ cmd: 'npm run dev' }, 5], envVars: 'A=1\nB=2' },
      ],
      profiles: [{ id: 'p', name: 'P', projectIds: ['ok-1', 7] }],
    });
    expect(out.projects.map(p => p.id)).toEqual(['ok-1', 'ok-2']);
    const [a, b] = out.projects;
    expect(a.icon).not.toMatch(/[<>"']/);
    expect(a.color).toBe('');
    expect(a.url).toBe('');
    expect(b.color).toBe('#6c5ce7');
    expect(b.icon).toBe('🚀');
    expect(b.commands).toEqual([{ label: '', cmd: 'npm run dev', cwd: '' }]);
    expect(b.envVars).toBe('A=1\nB=2');
    expect(out.profiles[0].projectIds).toEqual(['ok-1']);
  });

  it('rejects non-list projects', () => {
    expect(() => sanitizeImport({ projects: 'x' })).toThrow();
  });
});

describe('ports kill', () => {
  it('kills only the listener, not connected clients', async () => {
    const { spawn } = require('child_process');
    const server = spawn(process.execPath, ['-e', "require('net').createServer(s=>{}).listen(47311);setInterval(()=>{},1e5)"], { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 500));
    const client = spawn(process.execPath, ['-e', "const s=require('net').connect(47311);s.on('error',()=>{});setInterval(()=>{},1e5)"], { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 500));
    const alive = (p) => { try { process.kill(p.pid, 0); return true; } catch { return false; } };
    try {
      const res = await call('kill-port', null, 47311);
      expect(res.success).toBe(true);
      await new Promise(r => setTimeout(r, 2000));
      expect(alive(server)).toBe(false);
      expect(alive(client)).toBe(true);
    } finally {
      try { server.kill('SIGKILL'); } catch {}
      try { client.kill('SIGKILL'); } catch {}
    }
  }, 10000);
});

describe('updater', () => {
  it('only allows https Google hosts', () => {
    expect(updater.isAllowedUrl('https://drive.usercontent.google.com/download?id=x')).toBe(true);
    expect(updater.isAllowedUrl('https://doc-0s-docs.googleusercontent.com/x')).toBe(true);
    expect(updater.isAllowedUrl('http://drive.usercontent.google.com/download')).toBe(false);
    expect(updater.isAllowedUrl('https://evil.com/google.com')).toBe(false);
    expect(updater.isAllowedUrl('https://google.com.evil.com/x')).toBe(false);
    expect(updater.isAllowedUrl('file:///etc/passwd')).toBe(false);
  });

  it('validates the manifest', () => {
    const ok = { version: '2.0.2', downloadUrl: 'https://drive.usercontent.google.com/download?id=x' };
    expect(updater.validateManifest(ok)).toBe(ok);
    expect(updater.validateManifest({ ...ok, sha256: 'a'.repeat(64) })).toBeTruthy();
    expect(() => updater.validateManifest({ ...ok, downloadUrl: 'http://evil.com/x.dmg' })).toThrow();
    expect(() => updater.validateManifest({ ...ok, version: '1.0; rm -rf' })).toThrow();
    expect(() => updater.validateManifest({ ...ok, sha256: 'nothex' })).toThrow();
  });

  it('recognises a real DMG and rejects an HTML page', () => {
    const html = path.join(tmp, 'page.dmg');
    fs.writeFileSync(html, '<html>' + 'x'.repeat(5000) + '</html>');
    expect(updater.looksLikeDmg(html)).toBe(false);
    if (process.platform === 'darwin') {
      const src = path.join(tmp, 'dmgsrc');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'f.txt'), 'x');
      const dmg = path.join(tmp, 'real.dmg');
      execFileSync('hdiutil', ['create', '-quiet', '-srcfolder', src, '-format', 'UDZO', dmg]);
      expect(updater.looksLikeDmg(dmg)).toBe(true);
    }
  }, 30000);
});
