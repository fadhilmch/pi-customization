'use strict';
// Runs inside a Herdr terminal, started by hc.js: `node hc-runner.js <socket>`. Receives the child's command line and
// environment over the socket (hc does not pass the caller's environment on), forwards the child's output back,
// and prints a readable transcript. The child never outlives the terminal or the parent Pi.
const { spawn } = require('node:child_process');
const net = require('node:net');
const { CLOSED, readFrames, sendFrame } = require('./hc.js');
const { argSummary, textOf } = require('./run.js');

const ESCALATE_MS = 400; // `hc kill` itself kills about a second after its hangup
const EXIT_GRACE_MS = 250; // a surviving grandchild can hold the pipes open; do not wait for it

// Model and tool text must not control the terminal.
const clean = (s) => String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const print = (s) => process.stdout.write(`${clean(s)}\n`);
// Program status (OSC 7501), which is what makes the app show it as a working agent.
const report = (state) => process.stdout.write(`\u001b]7501;state=${state}:app=pi\u001b\\`);

// One line per tool call and the text of each assistant message.
function describe(line) {
  let event;
  try { event = JSON.parse(line); } catch { return ''; }
  if (event?.type === 'tool_execution_start') return `⏺ ${event.toolName}(${argSummary(event.toolName, event.args)})`;
  if (event?.type === 'message_end' && event.message?.role === 'assistant') return textOf(event.message) || event.message.errorMessage || '';
  return '';
}

function main(sock) {
  let child;
  let stopping = false; // the group was told to end
  let escalating = false; // and will be killed from here, not by the parent
  // hc makes this process a group leader and the child stays in its group.
  const killGroup = (signal) => { try { process.kill(-process.pid, signal); } catch { /* already gone */ } };
  const stop = () => {
    if (!child) process.exit(1);
    if (escalating) return;
    stopping = escalating = true;
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), ESCALATE_MS);
  };

  const socket = net.connect(sock);
  socket.on('error', () => {}); // 'close' follows
  socket.on('close', stop); // the parent Pi is gone
  process.on('SIGHUP', () => { // the terminal was closed
    sendFrame(socket, { err: CLOSED });
    stop();
  });
  process.on('SIGTERM', () => { if (!stopping) stop(); }); // our own group signal arrives here too
  process.on('SIGINT', () => {}); // ctrl+c reaches the child directly

  const run = ({ command, args, cwd, env, title }) => {
    const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('HC_')));
    report('working');
    print(`${title}: ${args.at(-1)}\n`);
    child = spawn(command, args, { cwd, env: { ...env, ...own }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let buffer = '';
    child.stdout.on('data', (d) => {
      sendFrame(socket, { out: d });
      const lines = (buffer + d).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const text = describe(line);
        if (text) print(text);
      }
    });
    child.stderr.on('data', (d) => { sendFrame(socket, { err: d }); print(d); });

    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      report(code === 0 ? 'done' : 'error');
      sendFrame(socket, { exit: [code, signal] }, () => {
        if (stopping) killGroup('SIGKILL'); // grandchildren that ignored SIGTERM
        process.exit(0);
      });
    };
    child.on('error', (err) => { sendFrame(socket, { err: `could not start pi: ${err.message}` }); finish(1, null); });
    child.on('exit', (code, signal) => setTimeout(finish, EXIT_GRACE_MS, code, signal));
    child.on('close', finish);
  };

  readFrames(socket, (m) => {
    if (m.command) run(m);
    else if (m.kill) { stopping = true; killGroup(m.kill); } // the parent escalates by itself
  });
}

if (require.main === module) main(process.argv[2]);

module.exports = { describe, clean };
