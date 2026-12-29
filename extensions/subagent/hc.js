'use strict';
// Optional backend: run a child inside a Herdr terminal (`hc run`) so it shows under its parent in the app.
// The terminal only displays; the child's JSON stream, exit code and kill signals travel over a private unix
// socket to hc-runner.js. hcSpawner() returns a drop-in for child_process.spawn, so runChild() keeps its turn
// limit, timeout, abort and usage handling unchanged. If the terminal does not come up, the child is started directly.
const { spawn: nodeSpawn, execFile: nodeExecFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const RUNNER = path.join(__dirname, 'hc-runner.js');
const CONNECT_MS = 10000;
const CLOSED = 'the Herdr terminal of this subagent was closed';

// Calls onMessage for every JSON line on the socket.
function readFrames(socket, onMessage) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (d) => {
    const lines = (buffer + d).split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line) onMessage(JSON.parse(line));
  });
}
const sendFrame = (socket, message, done) => socket.write(`${JSON.stringify(message)}\n`, done);

// hc terminal names: 1-32 of a-z 0-9 - _, unique among live terminals.
function terminalName(agent) {
  const base = String(agent).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 24).replace(/^-+|-+$/g, '') || 'subagent';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

// Returns (agentName) => spawn, or undefined when this process is not in a Herdr terminal or cannot run the runner.
function hcSpawner({ env = process.env, platform = process.platform, execPath = process.execPath, execFile = nodeExecFile, spawn = nodeSpawn, connectMs = CONNECT_MS } = {}) {
  if (!env.HC_TERMINAL_ID || platform === 'win32' || !/^(node|bun)$/.test(path.basename(execPath))) return undefined;
  return (agent) => (command, args, options) => start({ agent, command, args, options, env, execPath, execFile, spawn, connectMs });
}

function start({ agent, command, args, options, env, execPath, execFile, spawn, connectMs }) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  let state = 'starting'; // starting | terminal | direct | ended
  let socket;
  let direct;
  let killed;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hc-')); // 0700, so only this user can connect
  const sock = path.join(dir, 's');
  const server = net.createServer();
  const closeServer = () => {
    clearTimeout(timer);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  const end = (code, signal) => {
    if (state === 'ended') return;
    if (state === 'starting') closeServer();
    state = 'ended';
    let open = 2;
    for (const s of [proc.stdout, proc.stderr]) {
      s.on('end', () => { if (--open === 0) proc.emit('close', code, signal); });
      s.end();
    }
    proc.emit('exit', code, signal);
  };

  // The terminal never came up: nothing has run yet, so start the child the usual way.
  const fallBack = () => {
    if (state !== 'starting') return;
    closeServer();
    state = 'direct';
    direct = spawn(command, args, options);
    direct.stdout.pipe(proc.stdout);
    direct.stderr.pipe(proc.stderr);
    for (const name of ['error', 'exit', 'close']) direct.on(name, (...a) => proc.emit(name, ...a));
  };
  const timer = setTimeout(fallBack, connectMs);

  server.on('error', fallBack);
  server.on('connection', (s) => {
    s.on('error', () => {}); // 'close' follows
    if (state !== 'starting') return s.destroy(); // too late: the runner exits without starting anything
    closeServer();
    state = 'terminal';
    socket = s;
    readFrames(s, (m) => {
      if (m.out) proc.stdout.write(m.out);
      else if (m.err) proc.stderr.write(m.err);
      else if (m.exit) end(m.exit[0], m.exit[1]);
    });
    s.on('close', () => {
      if (state === 'terminal' && !killed) proc.stderr.write(CLOSED);
      end(null, killed || 'SIGHUP');
    });
    sendFrame(s, { command, args, cwd: options.cwd, env: options.env, title: agent });
  });
  server.listen(sock, () => {
    if (state !== 'starting') return;
    const run = ['run', '--json', '--bg', '--rm', '--no-notify', '--name', terminalName(agent)];
    if (options.cwd) run.push('--cwd', options.cwd);
    execFile('hc', [...run, '--', execPath, RUNNER, sock], { env, timeout: connectMs }, (err) => { if (err) fallBack(); });
  });

  proc.kill = (signal = 'SIGTERM') => {
    killed = signal;
    if (state === 'starting') end(null, signal);
    else if (state === 'terminal') sendFrame(socket, { kill: signal });
    else if (state === 'direct') {
      try { process.kill(options.detached ? -direct.pid : direct.pid, signal); } catch { /* already gone */ }
    }
    return true;
  };
  return proc;
}

module.exports = { CLOSED, hcSpawner, terminalName, readFrames, sendFrame };
