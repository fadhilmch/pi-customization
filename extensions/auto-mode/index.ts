import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const {
  createState, ensureConfig, isUnattended, gate, showLog, runTest, setMode, yoloTarget, YOLO_NOTE, nextMode, parseModeArg, showStatus, statusText,
} = require("./gate.js");

// ctrl+alt+a: not bound by any Pi default (docs/keybindings.md); shift+tab is taken by thinking-level cycling.
const SHORTCUT = "ctrl+alt+a";

export default function (pi: ExtensionAPI) {
  const state = createState();

  pi.registerFlag("yolo", {
    description: "Start in yolo mode: auto-mode never asks (catastrophic commands stay blocked)",
    type: "boolean",
    default: false,
  });

  pi.on("session_start", async (_event, ctx) => {
    state.sessionAllow.clear();
    state.logFile = null;
    state.config = null;
    const cfg = ensureConfig(state, ctx.cwd);
    if (pi.getFlag("yolo") === true) setMode(state, "off", ctx, { notify: false });
    if (!ctx.hasUI) return;
    showStatus(state, ctx);
    if (state.mode === "off") ctx.ui.notify(YOLO_NOTE, "warning");
    for (const w of cfg.warnings) ctx.ui.notify(`auto-mode: ${w}`, "warning");
  });

  pi.on("tool_call", async (event, ctx) => gate(event, ctx, state));

  pi.registerCommand("auto", {
    description: "Auto mode: /auto [auto|ask|yolo|status|log [n]|test <cmd>] (no argument switches between auto and ask)",
    getArgumentCompletions: (prefix: string) =>
      ["auto", "ask", "yolo", "status", "log", "test"]
        .filter((m) => m.startsWith(prefix.trim().toLowerCase()))
        .map((m) => ({ value: m, label: m })),
    handler: async (args, ctx) => {
      const parsed = parseModeArg(args);
      if (parsed.error) return ctx.ui.notify(parsed.error, "error");
      if (parsed.log) return showLog(state, ctx, parsed.log);
      if (parsed.test) return runTest(state, ctx, parsed.test);
      if (parsed.status) return ctx.ui.notify(`${statusText(state.mode, isUnattended(state.env))} (${state.sessionAllow.size} session allow rule(s))`, "info");
      setMode(state, parsed.cycle ? nextMode(state.mode) : parsed.mode, ctx);
    },
  });

  pi.registerCommand("yolo", {
    description: "Toggle yolo mode: nothing asks, catastrophic commands stay blocked. Args: on | off",
    handler: async (args, ctx) => {
      const mode = yoloTarget(state, args);
      if (!mode) return ctx.ui.notify("Usage: /yolo [on|off]", "error");
      setMode(state, mode, ctx);
    },
  });

  pi.registerShortcut(SHORTCUT, {
    description: "Switch between auto and ask mode",
    handler: async (ctx) => setMode(state, nextMode(state.mode), ctx),
  });
}
