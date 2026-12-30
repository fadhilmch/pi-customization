'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createLog } = require('./buffer.js');
const { createMatcher } = require('./regex.js');

const WAIT_TAIL = 20000;
const CLOSE_GRACE_MS = 1000; // a surviving grandchild can hold the pipes open; do not wait for it

function createJobs({ root, spawnProcess = spawn, fsApi = fs, now = Date.now, maxJobs = 5, pollMs = 40, onDone = () => {} } = {}) {
  let dirPromise;
  let nextId = 1;
  let reservations = 0;
  const jobs = new Map();
  const rootDir = root || os.tmpdir();
  const ensureDir = () => dirPromise ||= fsApi.mkdtemp(path.join(rootDir, 'pi-bg-shell-'));

  function state(job) {
    if (job.failed) return `failed: ${job.failed}`;
    if (job.exitCode !== null) return `exited ${job.exitCode}${job.runtimeMs ? ` after ${Math.round(job.runtimeMs / 1000)}s` : ''}`;
    if (job.signal) return `exited ${job.signal}`;
    return 'running';
  }

  function info(job) {
    return { id: job.id, name: job.name, closed: Boolean(job.closed), state: state(job), runtimeMs: job.runtimeMs || (now() - job.startedAt), command: job.command, pid: job.child.pid, logPath: job.log.file };
  }

  async function start({ command, cwd, name, waitFor, waitSeconds = 30, signal } = {}) {
    if (typeof command !== 'string' || !command.trim()) throw new Error('command is required');
    const running = [...jobs.values()].filter((job) => !job.closed);
    if (running.length + reservations >= maxJobs) throw new Error(`maxJobs (${maxJobs}) reached. Running: ${running.map((j) => `${j.id} ${j.name}`).join(', ')}`);
    const matcher = waitFor ? createMatcher(waitFor, 'waitFor') : undefined;
    if (cwd) {
      const stat = await fsApi.stat(cwd).catch(() => null);
      if (!stat?.isDirectory()) throw new Error(`cwd does not exist or is not a directory: ${cwd}`);
    }
    reservations++;
    let dir;
    const id = `bg${nextId++}`;
    let log;
    let child;
    try {
      dir = await ensureDir();
      log = await createLog(dir, id);
      child = process.platform === 'win32'
        ? spawnProcess(command, { cwd: cwd || process.cwd(), shell: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        : spawnProcess('bash', ['-c', command], {
        cwd: cwd || process.cwd(), detached: true,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) { reservations--; throw error; }
    const job = { id, name: String(name || command).slice(0, 100), command, child, log, startedAt: now(), exitCode: null, signal: null, runtimeMs: 0, exitedSinceLook: false, done: false, stopPromise: null };
    jobs.set(id, job);
    reservations--;
    let outputChain = Promise.resolve();
    job.outputChain = outputChain;
    const append = (chunk) => { outputChain = outputChain.then(() => log.write(chunk)).catch((error) => { job.logError = error; }); job.outputChain = outputChain; };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    // Done: exited with all output logged. stop() reports its own result, so it leaves no notice.
    let resolveFinished;
    job.finished = new Promise((resolve) => { resolveFinished = resolve; });
    const finish = () => {
      if (job.done) return;
      job.done = true;
      resolveFinished();
      if (job.stopPromise) return;
      job.exitedSinceLook = true;
      onDone();
    };
    child.once('error', (error) => {
      job.failed = String(error?.message || error);
      if (child.pid === undefined) job.closed = true;
      finish();
    });
    child.once('exit', (code, sig) => {
      job.exitCode = code;
      job.signal = sig;
      job.runtimeMs = now() - job.startedAt;
      setTimeout(finish, CLOSE_GRACE_MS).unref();
    });
    child.once('close', () => {
      outputChain.finally(() => { job.closed = true; finish(); });
    });
    // Listeners are attached before any await: a fast job can exit (and close) before the next tick.
    // Lets a later Pi process reap this job if Pi is killed without a clean shutdown.
    if (child.pid && process.platform !== 'win32') {
      await fsApi.writeFile(path.join(dir, `${id}.pid`), JSON.stringify({ pid: child.pid, ownerPid: process.pid, command }), { mode: 0o600 }).catch(() => {});
    }
    if (child.pid === undefined) {
      // spawn() reports ENOENT and similar failures asynchronously.
      await new Promise((resolve) => setImmediate(resolve));
      job.exitedSinceLook = false;
      throw new Error(`failed to start: ${job.failed || 'process did not start'}`);
    }
    if (!matcher) return info(job);
    return watch(job, { matcher, seconds: Math.max(0.01, Math.min(120, Number(waitSeconds) || 30)), signal });
  }

  // Blocks until the job is done, new output matches, the time is up or the signal aborts; returns the new output.
  async function wait(id, { waitFor, waitSeconds, signal } = {}) {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown background job: ${id}`);
    const matcher = waitFor ? createMatcher(waitFor, 'waitFor') : undefined;
    return watch(job, { matcher, seconds: Math.max(0.01, Math.min(600, Number(waitSeconds) || 120)), signal });
  }

  async function watch(job, { matcher, seconds, signal }) {
    let accumulated = '';
    let matched = false;
    let waitTruncated = false;
    let aborted = Boolean(signal?.aborted);
    const deadline = now() + seconds * 1000;
    const abort = () => { aborted = true; };
    signal?.addEventListener?.('abort', abort, { once: true });
    // A match may span reads, so test the accumulated tail rather than each new chunk.
    const check = async () => {
      await job.outputChain;
      accumulated += await job.log.read();
      if (accumulated.length > WAIT_TAIL) { accumulated = accumulated.slice(-WAIT_TAIL); waitTruncated = true; }
      if (matcher && !matched) matched = matcher.test(accumulated);
    };
    try {
      while (!job.done && !aborted && now() < deadline) {
        if (matcher) await check();
        if (matched) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
      if (state(job) !== 'running') await job.finished;
      // Taken before the last read, as in output().
      const { done } = job;
      const seen = info(job);
      await check();
      if (done) job.exitedSinceLook = false;
      return { ...seen, text: accumulated, waitTimedOut: !matched && !done && !aborted, waitAborted: aborted, waitTruncated };
    } catch (error) {
      if (!/regex/.test(String(error?.message))) throw error;
      return { ...info(job), text: accumulated, waitTimedOut: false, waitAborted: false, waitTruncated, waitError: error.message };
    } finally { signal?.removeEventListener?.('abort', abort); }
  }

  async function output(id, filter) {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown background job: ${id}`);
    const matcher = filter ? createMatcher(filter, 'filter') : undefined;
    if (state(job) !== 'running') await job.finished; // so an exit status always comes with the last output
    await job.outputChain;
    // Taken before reading: a job that ends during the read may have written more than this read returns.
    const { done, closed } = job;
    const seen = info(job);
    // With a filter, hold back a trailing partial line until it completes or the job closes.
    let text = await job.log.read({ wholeLines: Boolean(matcher) });
    if (closed) text += job.log.flush();
    if (matcher) text = matcher.filterLines(text);
    // The model has now seen everything the job wrote, so the exit notice would repeat it.
    if (done) job.exitedSinceLook = false;
    return { ...seen, text, logPath: job.log.file };
  }

  async function stop(id, { graceMs = 5000 } = {}) {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown background job: ${id}`);
    if (job.stopPromise) return job.stopPromise;
    job.stopPromise = (async () => {
      try { return await terminate(job, graceMs); } finally { job.exitedSinceLook = false; }
    })();
    return job.stopPromise;
  }

  // ESRCH: no such group. EPERM: macOS reports it for a group whose members are all zombies.
  const gone = (e) => e.code === 'ESRCH' || e.code === 'EPERM';

  async function terminate(job, graceMs) {
    const pid = job.child.pid;
    if (pid) {
      const exited = new Promise((resolve) => {
        if (job.closed) resolve();
        else job.child.once('close', resolve);
      });
      if (process.platform === 'win32') {
        try { spawnProcess('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
        let timer;
        await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 1000); })]);
        clearTimeout(timer);
      } else {
        let groupExists = true;
        try { process.kill(-pid, 0); } catch (e) { if (gone(e)) groupExists = false; else throw e; }
        if (!groupExists) return info(job);
        try { process.kill(-pid, 'SIGTERM'); } catch (e) { if (!gone(e)) throw e; }
        let timer;
        await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
        clearTimeout(timer);
        // Kill the entire group even when its leader exited; grandchildren may still hold pipes open.
        try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (!gone(e)) throw e; }
        let killTimer;
        await Promise.race([exited, new Promise((resolve) => { killTimer = setTimeout(resolve, 1000); })]);
        clearTimeout(killTimer);
      }
    }
    return info(job);
  }

  async function list() { return [...jobs.values()].map(info); }
  async function stopAll() { await Promise.all([...jobs.values()].map((j) => stop(j.id))); }
  async function cleanup() {
    await stopAll();
    const dir = await dirPromise;
    if (dir) { await fsApi.rm(dir, { recursive: true, force: true }); dirPromise = undefined; }
  }
  function takeExitedNotices() {
    const notices = [];
    for (const job of jobs.values()) if (job.exitedSinceLook) {
      job.exitedSinceLook = false;
      const what = job.failed ? `failed: ${job.failed}` : job.exitCode !== null ? `exited with code ${job.exitCode}` : `was stopped by ${job.signal}`;
      const after = job.failed ? '' : ` after ${Math.round(job.runtimeMs / 1000)}s`;
      notices.push(`Background job ${job.id} (${job.name.replace(/\s+/g, ' ')}) ${what}${after}. Read it with bash_bg output.`);
    }
    return notices;
  }
  return { start, wait, output, stop, list, stopAll, cleanup, takeExitedNotices, get tempDir() { return dirPromise; } };
}

module.exports = { createJobs };
