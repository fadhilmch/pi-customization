'use strict';
// Starts a turn when background work finishes while the agent is idle. No Pi imports.
// The same file is in bg-shell and subagent, because each folder installs on its own; tests/wake.test.js keeps them equal.

const WINDOW_MS = 1500; // work finishing within this time shares one message
const MAX_TURNS = 10; // automatic turns in a row without user input

// collect() returns the message text for work the model has not seen yet and marks it seen, or undefined.
// It runs only when the agent is idle, so a result the model read in the meantime is not sent again.
function createWaker({ pi, customType, collect, windowMs = WINDOW_MS, maxTurns = MAX_TURNS }) {
  let ctx; // set only while a session that can be woken is running
  let timer;
  let turns = 0;

  function arm() {
    if (!ctx || timer) return;
    timer = setTimeout(flush, windowMs);
    timer.unref();
  }
  function flush() {
    timer = undefined;
    try {
      // Also false during compaction, when Pi would start a run in the middle of it.
      if (!ctx.isIdle()) return arm();
      const content = collect();
      if (!content) return;
      const triggerTurn = turns < maxTurns;
      pi.sendMessage({ customType, content, display: true }, { triggerTurn, deliverAs: 'followUp' });
      if (!triggerTurn) ctx.ui.notify('Background work finished. The agent continues when you send a message.', 'info');
    } catch { /* the session was replaced */ }
  }
  function stop() {
    clearTimeout(timer);
    timer = ctx = undefined;
  }

  pi.on('input', async (event) => {
    if (event.source === 'extension') return;
    turns = 0;
    // Pi is preparing the user's prompt but does not count as busy yet: let it start first.
    if (timer) { clearTimeout(timer); timer = undefined; arm(); }
  });
  // Runs started by any extension's message count, so two wakers share one limit.
  pi.on('before_agent_start', async (event) => { if (event.messageType === 'custom') turns++; });
  // The user interrupted the agent: do not restart it before they say something.
  pi.on('agent_settled', async (event) => { if (event.aborted) turns = maxTurns; });

  return {
    // Print and JSON mode exit after the last answer, so there is nothing to wake.
    start(newCtx, enabled) { stop(); turns = 0; if (enabled && newCtx?.hasUI) ctx = newCtx; },
    stop,
    arm,
    get active() { return Boolean(ctx) && turns < maxTurns; },
  };
}

module.exports = { createWaker, WINDOW_MS, MAX_TURNS };
