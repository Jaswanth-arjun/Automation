import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const automationRoot = process.cwd();
const landingPageDir = path.join(automationRoot, 'landing-page');

const isWindows = process.platform === 'win32';
const npmCommand = isWindows ? 'npm.cmd' : 'npm';

// A second dev server cannot bind the same ports, so it dies while the first
// (possibly older, with stale .env values) keeps answering. Detect that here
// instead of silently serving old AI keys/models.
function isPortBusy(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(1200);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function pidsOnPort(port) {
  if (isWindows) {
    const res = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' });
    const pids = new Set();
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
      if (m && Number(m[1]) === port && Number(m[2]) > 0) pids.add(m[2]);
    }
    return [...pids];
  }
  const res = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  return String(res.stdout || '').split(/\s+/).filter(Boolean);
}

async function freePort(port, label) {
  if (!(await isPortBusy(port))) return true;
  const pids = pidsOnPort(port);
  if (pids.length) {
    console.log(`Stopping stale ${label} process on port ${port} (PID ${pids.join(', ')})...`);
    for (const pid of pids) {
      if (isWindows) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else spawnSync('kill', ['-9', String(pid)], { stdio: 'ignore' });
    }
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (!(await isPortBusy(port))) return true;
    }
  }
  return !(await isPortBusy(port));
}

const busy = [];
for (const [port, label] of [[3000, 'backend'], [5173, 'frontend']]) {
  if (!(await freePort(port, label))) busy.push(`${label} port ${port}`);
}
if (busy.length) {
  console.error(`Cannot start HAMZOOH: ${busy.join(' and ')} already in use.`);
  console.error('Stop the existing dev server first — it may be running with old .env values.');
  process.exit(1);
}

console.log('Starting HAMZOOH backend (port 3000) and frontend (port 5173)...');

const children = [
  spawn(process.execPath, ['server.js'], {
    cwd: automationRoot,
    stdio: 'inherit',
    env: process.env,
  }),
  spawn(npmCommand, ['run', 'dev'], {
    cwd: landingPageDir,
    stdio: 'inherit',
    env: process.env,
    shell: isWindows,
  }),
];

let shuttingDown = false;

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (isWindows) {
    // npm.cmd runs through cmd.exe on Windows, so kill the whole tree.
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child);
  setTimeout(() => process.exit(code), 250);
}

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (!shuttingDown && (code ?? 0) !== 0) {
      console.error(`A service stopped (${code ?? signal}).`);
      shutdown(code || 1);
    }
  });
  child.on('error', (err) => {
    console.error('Could not start a service:', err.message);
    shutdown(1);
  });
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
