// SSH helpers: run a command on the Pi and keep port tunnels open.
// Password auth goes through `sshpass -e` (SSHPASS in the child's env only).
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import { cfg } from './config.mjs';

function sshBase() {
  const opts = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR',
    '-o', 'ServerAliveInterval=15', '-o', 'ConnectTimeout=10'];
  if (cfg.ssh.extraOpts) opts.push(...cfg.ssh.extraOpts.split(/\s+/).filter(Boolean));
  if (!cfg.ssh.password) opts.push('-o', 'BatchMode=yes');
  const target = `${cfg.ssh.user}@${cfg.host}`;
  const env = { ...process.env };
  if (cfg.ssh.password) {
    env.SSHPASS = cfg.ssh.password;
    return { cmd: 'sshpass', pre: ['-e', 'ssh'], opts, target, env };
  }
  return { cmd: 'ssh', pre: [], opts, target, env };
}

/** Run a shell command on the Pi. Resolves { code, stdout, stderr }. */
export function sshRun(command, { timeoutMs = 60000, input } = {}) {
  const b = sshBase();
  return new Promise((resolve) => {
    const child = execFile(b.cmd, [...b.pre, ...b.opts, b.target, command], { env: b.env, timeout: timeoutMs, maxBuffer: 8 << 20 },
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout),
        stderr: String(stderr) || (err?.killed ? `ssh command killed after ${timeoutMs} ms (timeout)` : err ? String(err.message) : ''),
      }));
    if (input) { child.stdin.write(input); child.stdin.end(); }
  });
}

/** Run a command with sudo on the Pi (password via stdin, never on the command line). */
export function sshSudo(command, opts = {}) {
  return sshRun(`sudo -S -p '' sh -c ${JSON.stringify(command)}`, { ...opts, input: `${cfg.sudoPassword}\n` });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

/**
 * Open `ssh -N -L` tunnels. forwards = [[localPort, remotePort], …] (remote side
 * is the Pi's 127.0.0.1). Returns the child process; kill it to close.
 */
export async function openTunnel(forwards) {
  const b = sshBase();
  const fw = forwards.flatMap(([l, r]) => ['-L', `127.0.0.1:${l}:127.0.0.1:${r}`]);
  const child = spawn(b.cmd, [...b.pre, ...b.opts, '-N', '-o', 'ExitOnForwardFailure=yes', ...fw, b.target],
    { env: b.env, stdio: ['ignore', 'ignore', 'pipe'], detached: false });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`SSH tunnel exited (${child.exitCode}): ${stderr.trim() || 'no output'}`);
    const ok = await Promise.all(forwards.map(([l]) => portOpen(l)));
    if (ok.every(Boolean)) return child;
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`SSH tunnel did not come up within 15 s: ${stderr.trim()}`);
}
