import { ipc } from "../../lib/ipc";
import type { RunbookTag } from "../../lib/schema";
import { type OnStart, useBridge } from "../../lib/store";
import { discardCapture, startCapture } from "../results/capture";
import type { RunSource } from "../results/table";
import { terminalBus } from "./terminalBus";

const afterExit = new Map<string, (code: number | null, runId: string) => void>();
const DIM = "\x1b[2m";
// ANSI palette slots, so the terminal theme (built from tokens) decides the colour.
const ACCENT = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/** Runs an argv (never a string) in the terminal pane. `display` is what the user saw in the preview. Resolves true when the run started. */
export async function runInTerminal(
  argv: string[],
  display: string,
  opts: {
    commandId?: string | null;
    afterExit?: (code: number | null, runId: string) => void;
    confirmation?: string | null;
    runbook?: RunbookTag;
    source?: RunSource;
    /** Called once the run is going ahead, before the capture starts and before any exit can arrive. Its undo runs if the run is refused. */
    onStart?: OnStart;
  } = {},
): Promise<boolean> {
  const state = useBridge.getState();
  if (state.run?.status === "running") return false;
  const undo = opts.onStart?.();
  const runId = crypto.randomUUID();
  if (opts.afterExit) afterExit.set(runId, opts.afterExit);
  state.startRun({ runId, display, commandId: opts.commandId ?? null, startedAt: Date.now(), status: "running" });
  terminalBus.write(`\r\n${ACCENT}›${RESET} ${display}\r\n`);
  const { cols, rows } = terminalBus.size();
  // Before the IPC call: output events can arrive before runCommand resolves.
  startCapture(runId, argv, cols, opts.commandId != null || opts.runbook != null, opts.source);
  try {
    await ipc.runCommand(runId, opts.commandId ?? null, argv, cols, rows, opts.confirmation ?? null, opts.runbook ?? null);
    return true;
  } catch (err) {
    afterExit.delete(runId);
    discardCapture(runId);
    // Refused or never spawned: nothing ran, so nothing it cleared on the way in may stay cleared.
    if (typeof undo === "function") undo();
    const message = String(err);
    useBridge.getState().failRun(runId, message);
    terminalBus.write(`${RED}${message}${RESET}\r\n`);
    return false;
  }
}

export function handleRunExit(runId: string, code: number | null, durationMs: number): void {
  useBridge.getState().finishRun(runId, code, durationMs);
  // Local echo only. Never write to the shell here: sending Enter could execute a half-typed line.
  terminalBus.write(`${DIM}exit ${code ?? "?"}${RESET}\r\n\r\n`);
  afterExit.get(runId)?.(code, runId);
  afterExit.delete(runId);
}
