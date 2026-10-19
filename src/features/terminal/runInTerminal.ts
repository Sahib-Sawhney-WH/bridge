import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { discardCapture, startCapture } from "../results/capture";
import { terminalBus } from "./terminalBus";

const afterExit = new Map<string, () => void>();
const DIM = "\x1b[2m";
// ANSI palette slots, so the terminal theme (built from tokens) decides the colour.
const ACCENT = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/** Runs an argv (never a string) in the terminal pane. `display` is what the user saw in the preview. */
export async function runInTerminal(
  argv: string[],
  display: string,
  opts: { commandId?: string | null; afterExit?: () => void; confirmation?: string | null } = {},
): Promise<void> {
  const state = useBridge.getState();
  if (state.run?.status === "running") return;
  const runId = crypto.randomUUID();
  if (opts.afterExit) afterExit.set(runId, opts.afterExit);
  state.startRun({ runId, display, commandId: opts.commandId ?? null, startedAt: Date.now(), status: "running" });
  terminalBus.write(`\r\n${ACCENT}›${RESET} ${display}\r\n`);
  const { cols, rows } = terminalBus.size();
  // Before the IPC call: output events can arrive before runCommand resolves.
  startCapture(runId, argv, cols, opts.commandId != null);
  try {
    await ipc.runCommand(runId, opts.commandId ?? null, argv, cols, rows, opts.confirmation ?? null);
  } catch (err) {
    afterExit.delete(runId);
    discardCapture(runId);
    const message = String(err);
    useBridge.getState().failRun(runId, message);
    terminalBus.write(`${RED}${message}${RESET}\r\n`);
  }
}

export function handleRunExit(runId: string, code: number | null, durationMs: number): void {
  useBridge.getState().finishRun(runId, code, durationMs);
  // Local echo only. Never write to the shell here: sending Enter could execute a half-typed line.
  terminalBus.write(`${DIM}exit ${code ?? "?"}${RESET}\r\n\r\n`);
  afterExit.get(runId)?.();
  afterExit.delete(runId);
}
