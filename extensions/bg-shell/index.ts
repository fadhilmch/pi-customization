import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const { Type } = require("typebox");
const { createJobs } = require("./jobs.js");
const { loadConfig } = require("./config.js");
const { capOutput } = require("./output.js");
const { jobsPanel } = require("./panel.js");
const { reapStale } = require("./reap.js");
const { createWaker } = require("./wake.js");

const ACTIONS = ["start", "output", "wait", "stop", "list"];
const Params = Type.Object({
  action: Type.Unsafe({ type: "string", enum: ACTIONS, description: "start | output | wait | stop | list" }),
  command: Type.Optional(Type.String({ description: "start: shell command" })),
  cwd: Type.Optional(Type.String({ description: "start: working directory" })),
  name: Type.Optional(Type.String({ description: "start: short job name" })),
  waitFor: Type.Optional(Type.String({ description: "start/wait: regex to wait for in new output" })),
  waitSeconds: Type.Optional(Type.Number({ minimum: 0.01, maximum: 600, description: "Max wait (default/max: start 30/120, wait 120/600)" })),
  id: Type.Optional(Type.String({ description: "output/wait/stop: job id" })),
  filter: Type.Optional(Type.String({ description: "output: regex to keep matching lines" })),
});

function lines(produce: (width: number) => string[]) { return { render: produce, invalidate() {} }; }

function waitText(job: any) {
  let text = `${job.id} · ${job.state}${job.waitTimedOut ? " · wait timed out; job remains running" : ""}${job.waitAborted ? " · wait aborted; job remains running" : ""}\n${job.text || "No new output."}`;
  if (job.waitError) text += `\n${job.waitError}; wait skipped, job remains running`;
  if (job.waitTruncated) text += `\nOutput shortened; full log: ${job.logPath}`;
  return text;
}

export default function (pi: ExtensionAPI) {
  const jobs = createJobs({ maxJobs: loadConfig({ cwd: process.cwd() }).maxJobs, onDone: () => waker.arm() });
  const waker = createWaker({ pi, customType: "bg-shell-exit", collect: () => jobs.takeExitedNotices().join("\n") });
  let lastState = "";
  let latestCtx: any;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let deferredNotified = false;

  async function status(ctx: any) {
    if (ctx?.hasUI) latestCtx = ctx;
    const live = (await jobs.list()).filter((job: any) => job.state === "running").length;
    const value = live ? `${live} job${live === 1 ? "" : "s"} running` : undefined;
    const key = value || "";
    if (ctx?.hasUI && key !== lastState) ctx.ui.setStatus("bg-shell", value);
    lastState = key;
  }

  async function showJobs(ctx: any) {
    const all = await jobs.list();
    if (ctx.mode !== "tui") return ctx.ui.notify(jobsPanel(all, 120).join("\n"), "info");
    const { matchesKey } = await import("@earendil-works/pi-tui");
    await ctx.ui.custom((_tui: any, _theme: any, _kb: any, done: () => void) => ({
      render: (width: number) => jobsPanel(all, width), invalidate() {},
      handleInput(data: string) { if (data === "q" || matchesKey(data, "escape") || matchesKey(data, "return")) done(); },
    }), { overlay: true, overlayOptions: () => ({ width: Math.max(24, Math.min(100, (process.stdout.columns || 80) - 4)), maxHeight: "90%" }) });
  }

  pi.registerTool({
    name: "bash_bg", label: "BashBg",
    description: "Run long-lived shell commands in the background: start, then read new output, wait, stop, or list. Output is capped.",
    promptSnippet: "Run long-lived shell commands in the background and read incremental output",
    promptGuidelines: ["Use start with waitFor to launch a server and confirm readiness; use output to read new logs and stop when done.", "Never sleep to wait for a job: start says if you will be woken when it exits. Use wait only when you cannot proceed without the job."],
    parameters: Params,
    annotations: { readOnlyHint: false, openWorldHint: true },
    renderShell: "self",
    exposure: loadConfig({ cwd: process.cwd() }).exposure,

    async execute(_id: string, params: any, signal: any, _onUpdate: any, ctx: any) {
      const cfg = loadConfig({ cwd: ctx?.cwd });
      try {
        let text: string;
        let details: any = {};
        if (!ACTIONS.includes(params.action)) throw new Error(`action must be one of: ${ACTIONS.join(", ")}`);
        if (params.action === "start" && !params.command) throw new Error("start requires command");
        if (["output", "wait", "stop"].includes(params.action) && !params.id) throw new Error(`${params.action} requires id`);
        if (params.action === "start") {
          const job = await jobs.start({ ...params, signal });
          if (job.text !== undefined) {
            text = `Started ${waitText(job)}`;
            details = { id: job.id, name: job.name, state: job.state, runtimeMs: job.runtimeMs, pid: job.pid, logPath: job.logPath };
          } else {
            text = `Started ${job.id} · ${job.name} · pid ${job.pid}`;
            details = { id: job.id, name: job.name, state: job.state, runtimeMs: job.runtimeMs, pid: job.pid, logPath: job.logPath };
          }
          if (job.state === "running" && waker.active) text += "\nYou will be woken when it exits.";
        } else if (params.action === "wait") {
          const job = await jobs.wait(params.id, { ...params, signal });
          text = waitText(job);
          details = { id: job.id, name: job.name, state: job.state, runtimeMs: job.runtimeMs, logPath: job.logPath };
        } else if (params.action === "output") {
          const job = await jobs.output(params.id, params.filter);
          text = `${job.id} · ${job.state}${job.text ? `\n${job.text}` : "\nNo new output."}`;
          details = { id: job.id, name: job.name, state: job.state, runtimeMs: job.runtimeMs, logPath: job.logPath };
        } else if (params.action === "stop") {
          const job = await jobs.stop(params.id);
          text = `Stopped ${job.id} · ${job.state}`;
          details = { id: job.id, name: job.name, state: job.state, runtimeMs: job.runtimeMs };
        } else {
          const all = await jobs.list();
          text = all.length ? all.map((j: any) => `${j.id} · ${j.state} · ${Math.floor(j.runtimeMs / 1000)}s · ${j.name} · ${j.command}`).join("\n") : "No background jobs.";
          details = { jobs: all.map((j: any) => ({ id: j.id, name: j.name, state: j.state, runtimeMs: j.runtimeMs })) };
        }
        const cap = await capOutput(text, { maxChars: cfg.maxChars, logPath: details.logPath });
        text = cap.text;
        if (cap.truncated) details = { ...details, truncated: true, logPath: cap.logPath };
        await status(ctx);
        return { content: [{ type: "text", text }], details };
      } catch (error: any) {
        const cap = await capOutput(`bash_bg failed: ${String(error?.message || error)}`, { maxChars: cfg.maxChars });
        return { content: [{ type: "text", text: cap.text }], details: { error: cap.text }, isError: true };
      }
    },

    renderCall(args: any) {
      const arg = args?.action === "start" ? String(args.command || "").replace(/\s+/g, " ").slice(0, 70) : String(args?.id || "");
      return lines((width) => [`⏺ BashBg(${args?.action || "?"}${arg ? ` ${arg}` : ""})`.slice(0, width)]);
    },
    renderResult(result: any) {
      const state = result.details?.state || (result.details?.jobs ? `${result.details.jobs.length} jobs` : "done");
      const count = result.details?.text?.length;
      return lines((width) => [`  ⎿ ${state}${count ? ` · ${count} chars` : ""}`.slice(0, width)]);
    },
  });

  pi.registerCommand("jobs", { description: "Show background shell jobs", handler: async (_args: string, ctx: any) => showJobs(ctx) });
  pi.on("before_agent_start", async (_event: any, ctx: any) => {
    const notices = jobs.takeExitedNotices();
    await status(ctx);
    return notices.length ? { message: { customType: "bg-shell-exit", content: notices.join("\n"), display: false } } : undefined;
  });
  pi.on("session_start", async (_event: any, ctx: any) => {
    const cfg = loadConfig({ cwd: ctx?.cwd });
    if (cfg.exposure === "deferred") {
      const active = pi.getActiveTools();
      const registered = pi.getAllTools?.().some((tool: any) => tool.name === "tool_search");
      const fallback = registered ? "tool_search" : "bash_bg";
      if (!active.includes(fallback)) pi.setActiveTools([...active, fallback]);
      if (!deferredNotified && ctx?.hasUI) ctx.ui.notify(registered ? "bash_bg is deferred; tool_search was activated so it can still be discovered." : "tool_search is unavailable; bash_bg was activated directly.", "info");
      deferredNotified = true;
    }
    waker.start(ctx, cfg.wake);
    await status(ctx);
    try { reapStale(); } catch {}
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => { if (latestCtx) void status(latestCtx); }, 1000);
    statusTimer.unref();
  });
  pi.on("session_shutdown", async () => { waker.stop(); if (statusTimer) clearInterval(statusTimer); await jobs.cleanup(); if (latestCtx?.hasUI) latestCtx.ui.setStatus("bg-shell", undefined); });
}
