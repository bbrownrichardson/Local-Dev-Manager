const { spawn, execSync, execFileSync } = require('child_process');
const { Notification } = require('electron');
const { loadProjects, saveProjects, appendLog, loadSettings } = require('./config');

function notifySilent() {
  try { return loadSettings().notificationSound === false; } catch (_) { return false; }
}

// ── Module state ─────────────────────────────────────────────────────
const runningProcesses = new Map(); // projectId -> { procs, logs, pids, project }
const autoRestartTimers = new Map();

// Tunnel stopper function stored to avoid circular dependency
let tunnelStopper = null;

// ── Helper functions ────────────────────────────────────────────────
function getCommands(project) {
  if (project.commands && project.commands.length > 0) return project.commands;
  if (project.command) return [{ label: 'main', cmd: project.command, cwd: project.path }];
  return [];
}

function getProjectPort(project) {
  const url = project.url || '';
  const m = url.match(/:(\d+)(?:\/|$)/);
  return m ? parseInt(m[1], 10) : null;
}

function describePid(pid) {
  try {
    const psOut = execFileSync('ps', ['-p', String(pid), '-o', 'ppid=,command='], {
      encoding: 'utf-8', timeout: 2000, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    const m = psOut.match(/^\s*(\d+)\s+(.*)$/);
    if (m) return { pid, ppid: parseInt(m[1], 10), command: m[2] };
  } catch (_) {}
  return { pid, ppid: null, command: '' };
}

// All processes LISTENING on a TCP port (a server and its workers can share one).
function findPortHolders(port) {
  if (process.platform === 'win32') return [];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf-8', timeout: 2000, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!out) return [];
    const pids = [...new Set(out.split('\n').map(l => parseInt(l, 10)).filter(Number.isInteger))];
    return pids.map(describePid);
  } catch (_) {
    return []; // lsof exits 1 when nothing matches
  }
}

function findPortHolder(port) {
  return findPortHolders(port)[0] || null;
}

function sleepSync(seconds) {
  try { execFileSync('sleep', [String(seconds)], { stdio: 'ignore', timeout: (seconds + 1) * 1000 }); } catch (_) {}
}

// If the project's declared port is held by an orphan from a prior run
// (PPID=1 and command line contains the project path), kill it so the
// new spawn can bind. Other holders are left alone — we only log a warning.
function reclaimOrphanPort(project, send) {
  if (process.platform === 'win32') return;
  const port = getProjectPort(project);
  if (!port) return;
  const holder = findPortHolder(port);
  if (!holder) return;

  const isOurOrphan = holder.ppid === 1 && holder.command && holder.command.includes(project.path);
  if (!isOurOrphan) {
    send('project-log', { id: project.id, line: `[ldm] Port ${port} is in use by PID ${holder.pid} (${holder.command || 'unknown'}). Server may fail to bind.\n` });
    return;
  }

  send('project-log', { id: project.id, line: `[ldm] Port ${port} held by orphan PID ${holder.pid} from a prior run — cleaning up.\n` });
  try { process.kill(holder.pid, 'SIGTERM'); } catch (_) {}
  sleepSync(0.5);
  if (!findPortHolder(port)) return;
  try { process.kill(holder.pid, 'SIGKILL'); } catch (_) {}
  sleepSync(0.3);
}

// ── Public API ──────────────────────────────────────────────────────

/**
 * Set the tunnel stopper function to avoid circular dependency
 * @param {Function} fn - Function to call stopTunnel(projectId)
 */
function setTunnelStopper(fn) {
  tunnelStopper = fn;
}

/**
 * Start a project (spawn its processes)
 * @param {Object} project - Project object with id, name, path, commands, etc.
 * @param {Object} win - Electron window for sending updates
 */
function startProject(project, win) {
  if (runningProcesses.has(project.id)) return;

  const isWin = process.platform === 'win32';
  const commands = getCommands(project);
  if (commands.length === 0) return;

  // Save last started timestamp
  try {
    const allProjects = loadProjects();
    const idx = allProjects.findIndex(p => p.id === project.id);
    if (idx !== -1) {
      allProjects[idx].lastStarted = new Date().toISOString();
      saveProjects(allProjects);
    }
  } catch (_) {}

  // Parse env vars
  const extraEnv = {};
  if (project.envVars) {
    for (const line of project.envVars.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) extraEnv[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }

  const entry = { procs: [], logs: [], pids: [], project };
  runningProcesses.set(project.id, entry);

  const send = (channel, data) => {
    if (!win.isDestroyed()) win.webContents.send(channel, data);
  };

  send('project-status', { id: project.id, status: 'running' });

  reclaimOrphanPort(project, send);

  const readyPatterns = [/listening on/i, /server running/i, /started on/i, /ready on/i, /http:\/\/localhost/i, /compiled successfully/i, /VITE.*ready/i];

  for (const command of commands) {
    const cwd = command.cwd || project.path;
    const opts = {
      cwd,
      shell: isWin ? true : '/bin/bash',
      env: { ...process.env, FORCE_COLOR: '1', PYTHONUNBUFFERED: '1', ...extraEnv },
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
    };

    const proc = spawn(command.cmd, [], opts);
    if (!isWin) proc.unref();
    entry.procs.push(proc);
    entry.pids.push(proc.pid);

    const prefix = commands.length > 1 ? `[${command.label}] ` : '';

    const handleOutput = (data) => {
      const line = prefix + data.toString();
      entry.logs.push(line);
      if (entry.logs.length > 1000) entry.logs.shift();
      appendLog(project.id, line);
      send('project-log', { id: project.id, line });

      // Check for ready notification
      if (readyPatterns.some(p => p.test(line))) {
        if (Notification.isSupported()) {
          new Notification({ title: project.name, body: 'Server is ready!', silent: notifySilent() }).show();
        }
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('close', (code) => {
      entry.procs = entry.procs.filter(p => p !== proc);
      if (entry.procs.length === 0) {
        runningProcesses.delete(project.id);
        send('project-status', { id: project.id, status: 'stopped', code });

        // Crash notification
        if (code !== 0 && code !== null) {
          if (Notification.isSupported()) {
            new Notification({ title: project.name, body: `Process exited with code ${code}`, silent: notifySilent() }).show();
          }
          // Auto-restart
          if (project.autoRestart) {
            send('project-log', { id: project.id, line: `\n--- Auto-restarting in 3s ---\n` });
            const timer = setTimeout(() => {
              autoRestartTimers.delete(project.id);
              startProject(project, win);
            }, 3000);
            autoRestartTimers.set(project.id, timer);
          }
        }
      }
    });

    proc.on('error', (err) => {
      send('project-log', { id: project.id, line: `${prefix}Error: ${err.message}\n` });
      entry.procs = entry.procs.filter(p => p !== proc);
      if (entry.procs.length === 0) {
        runningProcesses.delete(project.id);
        send('project-status', { id: project.id, status: 'error' });
      }
    });
  }
}

/**
 * Stop a project (kill its processes)
 * @param {string} projectId - Project ID to stop
 */
function stopProject(projectId) {
  // Cancel any pending auto-restart
  const timer = autoRestartTimers.get(projectId);
  if (timer) { clearTimeout(timer); autoRestartTimers.delete(projectId); }

  const entry = runningProcesses.get(projectId);
  if (!entry) return;
  const project = entry.project;

  if (process.platform === 'win32') {
    for (const proc of entry.procs) {
      try { execSync(`taskkill /pid ${proc.pid} /f /t`, { stdio: 'ignore' }); } catch (_) {}
    }
  } else {
    // Graceful first: SIGTERM the whole process group so children get a chance to clean up.
    for (const proc of entry.procs) {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch (_) {}
    }
    // Brief synchronous wait — done synchronously (not setTimeout) so we still
    // escalate cleanly when the app is quitting and async timers won't fire.
    sleepSync(0.4);
    // Force-kill anything still alive in the group(s).
    for (const proc of entry.procs) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) {}
    }
    // Belt-and-suspenders: if the project's port is still held by a process
    // whose command line includes the project path, kill it directly. Catches
    // grandchildren that escaped the process group via setsid/daemonization
    // (Flask reloader, uvicorn workers, etc.).
    const port = getProjectPort(project);
    if (port) {
      const holder = findPortHolder(port);
      if (holder && holder.command && holder.command.includes(project.path)) {
        try { process.kill(holder.pid, 'SIGKILL'); } catch (_) {}
      }
    }
  }

  // Kill tunnel if running for this project
  if (tunnelStopper) {
    tunnelStopper(projectId);
  }
}

/**
 * Report who is listening on a project's declared port, if anyone other than
 * the project's own managed process.
 * @returns {null | { port, holders: [{pid, ppid, command}], leftover: boolean }}
 */
function checkProjectPort(project) {
  const port = getProjectPort(project);
  if (!port) return null;
  const holders = findPortHolders(port);
  if (!holders.length) return null;
  if (runningProcesses.has(project.id)) return null; // it's us
  const leftover = holders.some(h => h.command && project.path && h.command.includes(project.path));
  return { port, holders, leftover };
}

/**
 * Kill everything listening on a project's declared port (SIGTERM, then
 * SIGKILL for survivors). Only called on explicit user action.
 */
function freeProjectPort(project) {
  const port = getProjectPort(project);
  if (!port) return { error: 'Project has no port in its URL' };
  const holders = findPortHolders(port);
  if (!holders.length) return { success: true, killed: 0, port };
  for (const h of holders) { try { process.kill(h.pid, 'SIGTERM'); } catch (_) {} }
  sleepSync(0.5);
  let remaining = findPortHolders(port);
  for (const h of remaining) { try { process.kill(h.pid, 'SIGKILL'); } catch (_) {} }
  if (remaining.length) { sleepSync(0.3); remaining = findPortHolders(port); }
  if (remaining.length) {
    return { error: `Port ${port} is still held by PID ${remaining.map(h => h.pid).join(', ')} (may need elevated permissions)`, port };
  }
  return { success: true, killed: holders.length, port };
}

/**
 * Stop all running projects synchronously. Used during app shutdown to
 * guarantee no orphans are left behind.
 */
function stopAllProjects() {
  for (const id of Array.from(runningProcesses.keys())) {
    stopProject(id);
  }
}

/**
 * Get the running processes map
 * @returns {Map} runningProcesses map
 */
function getRunningProcesses() {
  return runningProcesses;
}

// ── Exports ─────────────────────────────────────────────────────────
module.exports = {
  startProject,
  stopProject,
  stopAllProjects,
  checkProjectPort,
  freeProjectPort,
  findPortHolders,
  getRunningProcesses,
  setTunnelStopper,
};
