import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
const { Type } = require("typebox");
const { loadConfig } = require("./config.js");
const { runAsk } = require("./ask.js");
const { createPicker } = require("./picker.js");
const { formatCallLine, formatResult } = require("./render.js");

// Minimal Component: Pi's TUI only needs render(width) and invalidate().
function lines(produce: (width: number) => string[]) {
  return { render: produce, invalidate() {} };
}

const Option = Type.Object({
  label: Type.String({ description: "Choice text, 1-5 words. Put '(Recommended)' at the end of the recommended one." }),
  description: Type.String({ description: "One short sentence on what this choice means or implies." }),
  preview: Type.Optional(Type.String({ description: "Optional code, config or mockup text shown while this option is focused (max 2000 chars)." })),
});

const Question = Type.Object({
  question: Type.String({ description: "The complete question, ending with '?'." }),
  header: Type.String({ description: "Very short tag, max 12 characters, unique per call (e.g. 'Scope')." }),
  options: Type.Array(Option, { description: "2-4 distinct choices, recommended first. Do not add 'Other'; it is added for you." }),
  multiSelect: Type.Optional(Type.Boolean({ description: "Allow several choices (default false)." })),
});

const Params = Type.Object({
  questions: Type.Array(Question, { description: "1-4 questions asked together." }),
});

const DESCRIPTION =
  "Ask the user 1-4 multiple-choice questions at once, with 2-4 options each; an 'Other' free-text choice is added automatically. " +
  "Use it only when a decision is the user's and cannot be inferred from the code or sensible defaults. " +
  "Put the recommended option first and end its label with '(Recommended)'. Returns the user's answers. " +
  "Give an option a 'preview' only when choices are best compared as concrete text (code, config, layout mockups); skip it for plain preferences.";

export default function (pi: ExtensionAPI) {
  // Nobody watches this session's dialogs. Without the tool the model asks its supervisor in plain text.
  if (process.env.PI_UNATTENDED === "1" || process.env.FM_TASK_ID) return;
  const { exposure } = loadConfig();
  pi.registerTool({
    name: "ask_user",
    label: "AskUser",
    description: DESCRIPTION,
    promptSnippet: "Ask the user structured multiple-choice questions instead of guessing",
    promptGuidelines: [
      "Use ask_user only for decisions that are the user's to make and cannot be inferred from the code; batch all questions into one call, recommended option first.",
    ],
    parameters: Params,
    // model-only: ask_user asks the human, so scripts (codemode / ctx.executeTool) must not call it.
    // Config "direct" (the default) means declared to the model while active; "deferred" is found via tool_search.
    exposure: exposure === "deferred" ? "deferred" : "model-only",
    renderShell: "self",

    async execute(_toolCallId: string, params: any, signal: any, _onUpdate: any, ctx: any) {
      const interactive = Boolean(ctx?.hasUI) && ctx?.mode === "tui";
      const tuiKeys = interactive ? await import("@earendil-works/pi-tui") : undefined;
      return runAsk(params, {
        interactive,
        signal,
        pick: (questions: any[]) =>
          ctx.ui.custom((tui: any, _theme: any, _kb: any, done: (r: any) => void) => {
            const picker = createPicker(questions);
            let finished = false;
            const check = () => {
              const r = picker.result();
              if (r && !finished) {
                finished = true;
                done(r);
              }
            };
            signal?.addEventListener?.("abort", () => {
              if (!finished) {
                finished = true;
                done({ cancelled: true });
              }
            });
            const handleInput = (data: string) => {
              const typing = picker.state().typing;
              const matchesKey = tuiKeys!.matchesKey;
              const decodeKittyPrintable = tuiKeys!.decodeKittyPrintable;
              const key = matchesKey(data, "escape")
                ? "escape"
                : matchesKey(data, "enter") || matchesKey(data, "return")
                  ? "enter"
                  : matchesKey(data, "backspace")
                    ? "backspace"
                    : null;
              if (key) picker.press(key);
              else if (typing) {
                const ch = decodeKittyPrintable(data) ?? (/^[^\u0000-\u001f\u007f]+$/.test(data) ? data : undefined);
                if (ch) picker.type(ch);
              } else if (matchesKey(data, "up")) picker.press("up");
              else if (matchesKey(data, "down")) picker.press("down");
              else if (matchesKey(data, "left")) picker.press("left");
              else if (matchesKey(data, "right")) picker.press("right");
              else if (matchesKey(data, "shift+tab")) picker.press("shift-tab");
              else if (matchesKey(data, "tab")) picker.press("tab");
              else if (matchesKey(data, "space")) picker.press("space");
              check();
              tui.requestRender();
            };
            return { render: (width: number) => picker.render(width), invalidate() {}, handleInput };
          }),
      });
    },

    renderCall(args: any, _theme: any, context: any) {
      return lines((width) => {
        const state = context.isError ? "error" : context.isPartial || !context.executionStarted ? "pending" : "success";
        return [formatCallLine(args, { state, width, pad: context.outputPad ?? 0 })];
      });
    },

    renderResult(result: any, options: any, _theme: any, context: any) {
      const first = result.content?.find((c: any) => c.type === "text")?.text;
      return lines((width) =>
        formatResult(result.details, {
          isError: context.isError,
          isPartial: options.isPartial,
          width,
          pad: context.outputPad ?? 0,
          fallbackText: first,
        }),
      );
    },
  });
  if (exposure === "deferred") {
    let notified = false;
    pi.on("session_start", async (_event: any, ctx: any) => {
      const active = pi.getActiveTools();
      const registered = pi.getAllTools?.().some((tool: any) => tool.name === "tool_search");
      const fallback = registered ? "tool_search" : "ask_user";
      if (!active.includes(fallback)) pi.setActiveTools([...active, fallback]);
      if (!notified && ctx?.hasUI) {
        ctx.ui.notify(registered ? "ask_user is deferred; tool_search was activated so it can still be discovered." : "tool_search is unavailable; ask_user was activated directly.", "info");
        notified = true;
      }
    });
  }
}
