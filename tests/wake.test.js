'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const files = ['bg-shell', 'subagent'].map((name) => path.join(__dirname, '..', 'extensions', name, 'wake.js'));
const { createWaker, WINDOW_MS, MAX_TURNS } = require(files[0]);

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = { idle: true, pending: [], sent: [], notified: 0, handlers: {} };
  const pi = {
    on: (name, fn) => { s.handlers[name] = fn; },
    sendMessage: (message, options) => {
      s.sent.push({ content: message.content, ...options });
      if (options.triggerTurn) s.handlers.before_agent_start({ messageType: 'custom' });
    },
  };
  s.ctx = { hasUI: true, isIdle: () => s.idle, ui: { notify: () => { s.notified++; } } };
  s.waker = createWaker({ pi, customType: 'x', collect: () => s.pending.splice(0).join('\n') });
  s.finish = (text) => { s.pending.push(text); s.waker.arm(); };
  s.tick = (ms = WINDOW_MS) => t.mock.timers.tick(ms);
  return s;
}

test('both copies of wake.js are identical', () => {
  assert.equal(fs.readFileSync(files[0], 'utf8'), fs.readFileSync(files[1], 'utf8'));
});

test('jobs finishing close together share one turn', (t) => {
  const s = setup(t);
  s.waker.start(s.ctx, true);
  s.finish('a');
  s.tick(WINDOW_MS / 2);
  s.finish('b');
  s.tick();
  assert.deepEqual(s.sent, [{ content: 'a\nb', triggerTurn: true, deliverAs: 'followUp' }]);
});

test('a busy agent is told once it is idle, and not at all when it read the result meanwhile', (t) => {
  const s = setup(t);
  s.waker.start(s.ctx, true);
  s.idle = false;
  s.finish('late');
  s.tick(); s.tick();
  assert.equal(s.sent.length, 0);
  s.idle = true;
  s.tick();
  assert.equal(s.sent.length, 1);
  s.idle = false;
  s.finish('read by the model');
  s.tick();
  s.pending.length = 0;
  s.idle = true;
  s.tick();
  assert.equal(s.sent.length, 1);
});

test('automatic turns stop at the limit or after an interrupt, until the user writes', (t) => {
  const s = setup(t);
  s.waker.start(s.ctx, true);
  const next = () => { s.finish('crashed'); s.tick(); return s.sent.at(-1).triggerTurn; };
  for (let i = 0; i < MAX_TURNS; i++) assert.equal(next(), true);
  assert.equal(next(), false);
  assert.equal(s.waker.active, false);
  assert.equal(s.notified, 1);
  s.handlers.input({ source: 'extension' });
  assert.equal(next(), false);
  s.handlers.input({ source: 'interactive' });
  assert.equal(next(), true);
  s.handlers.agent_settled({ aborted: true });
  assert.equal(next(), false);
});

test('nothing is sent when off, without a UI, or after the session ended', (t) => {
  const s = setup(t);
  for (const begin of [() => {}, () => s.waker.start(s.ctx, false), () => s.waker.start({ ...s.ctx, hasUI: false }, true)]) {
    begin();
    s.finish('x');
    s.tick();
  }
  s.waker.start(s.ctx, true);
  s.finish('x');
  s.waker.stop();
  s.tick();
  assert.equal(s.sent.length, 0);
});
