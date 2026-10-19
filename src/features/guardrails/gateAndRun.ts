import { type BuiltCommand, formatForDisplay } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import type { Gate, RunbookTag } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import type { RunSource } from "../results/table";
import { runInTerminal } from "../terminal/runInTerminal";

const REPEAT_MS = 5000;

export type GateOutcome = "started" | "notStarted" | "repeat" | "typeName" | "stale" | { error: string };

export type GateRequest = {
  built: BuiltCommand;
  commandId: string | null;
  runbook?: RunbookTag;
  /** Re-checked after the async gate: false means what the user saw has changed. */
  isCurrent: () => boolean;
  afterExit?: (code: number | null, runId: string) => void;
  /** Set for a runbook step: carried into the results capture. */
  source?: RunSource;
  /** Called only when the process is about to start (now, or later from the PROD confirm). */
  onStart?: () => void;
  /** Default true. False returns `repeat`/`typeName` to the caller without opening a confirm. */
  armConfirm?: boolean;
};

/** The shared run gate: ask the backend what confirmation this argv needs, then run it or arm the confirm. */
export async function gateAndRun(req: GateRequest): Promise<GateOutcome> {
  const { built, commandId, runbook, isCurrent, afterExit, source, onStart, armConfirm = true } = req;
  const display = formatForDisplay(built);
  const same = (a: string[]) => a.length === built.argv.length && a.every((x, i) => x === built.argv[i]);
  const live = useBridge.getState().confirm;
  // Run-all (armConfirm false) always asks the gate and never touches confirm.
  if (armConfirm && live?.kind === "repeat" && same(live.argv) && Date.now() < live.until) {
    useBridge.getState().setConfirm(null);
    return start(built.argv, display, commandId, afterExit, runbook, source, onStart);
  }
  let gate: Gate;
  try {
    gate = await ipc.runGate(commandId, built.argv);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  // The check is async: never run something the preview no longer shows.
  const now = useBridge.getState();
  if (now.paletteOpen || now.modalOpen || !isCurrent()) return "stale";
  if (gate.kind === "repeat") {
    if (armConfirm) now.setConfirm({ kind: "repeat", argv: built.argv, until: Date.now() + REPEAT_MS, runbook });
    return "repeat";
  }
  if (gate.kind === "typeName") {
    if (armConfirm) {
      now.setConfirm({ kind: "typeName", argv: built.argv, display, built, commandId, expected: gate.expected, hint: gate.hint, runbook, afterExit, source, onStart });
    }
    return "typeName";
  }
  return start(built.argv, display, commandId, afterExit, runbook, source, onStart);
}

async function start(
  argv: string[],
  display: string,
  commandId: string | null,
  afterExit: GateRequest["afterExit"],
  runbook: RunbookTag | undefined,
  source: RunSource | undefined,
  onStart: (() => void) | undefined,
): Promise<GateOutcome> {
  const ok = await runInTerminal(argv, display, { commandId, afterExit, runbook, source, onStart });
  return ok ? "started" : "notStarted";
}
