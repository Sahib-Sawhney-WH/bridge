import { type BuiltCommand, formatForDisplay } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import type { Gate, RunbookTag } from "../../lib/schema";
import { type OnStart, useBridge } from "../../lib/store";
import type { RunSource } from "../results/table";
import { runInTerminal } from "../terminal/runInTerminal";

const REPEAT_MS = 5000;

/** "uncovered": a covered run whose gate is above the level the user confirmed. Nothing ran. */
export type GateOutcome = "started" | "notStarted" | "repeat" | "typeName" | "stale" | "uncovered" | { error: string };

export type GateLevel = Gate["kind"];

/** blocked > typeName > repeat > none. */
const RANK: Record<GateLevel, number> = { none: 0, repeat: 1, typeName: 2, blocked: 3 };

/** The stronger of two gates (the first on a tie). */
export function strongerGate(a: Gate, b: Gate): Gate {
  return RANK[b.kind] > RANK[a.kind] ? b : a;
}

/**
 * What one confirmation (a loop's) already covers: gates up to `level`, in the context it was given in.
 * `none` covers nothing that asks, so an unconfirmed loop never runs an item that needs confirmation.
 */
export type Covered = { level: GateLevel; contextId: string | null };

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
  onStart?: OnStart;
  /** Default true. False returns `repeat`/`typeName` to the caller without opening a confirm. */
  armConfirm?: boolean;
  /**
   * Set by a loop. A gate at or below `level` runs at once (a `typeName` gate passes its own expected
   * name, which the loop's confirmation covered); a higher one returns "uncovered", another context "stale".
   */
  covered?: Covered;
};

/** The shared run gate: ask the backend what confirmation this argv needs, then run it or arm the confirm. */
export async function gateAndRun(req: GateRequest): Promise<GateOutcome> {
  const { built, commandId, runbook, isCurrent, afterExit, source, onStart, armConfirm = true, covered } = req;
  const display = formatForDisplay(built);
  const same = (a: string[]) => a.length === built.argv.length && a.every((x, i) => x === built.argv[i]);
  const live = useBridge.getState().confirm;
  const activeContextId = useBridge.getState().activeContext?.id ?? null;
  const go = (confirmation?: string) => start(built.argv, display, commandId, afterExit, runbook, source, onStart, confirmation);
  // Run-all (armConfirm false) always asks the gate and never touches confirm.
  // A repeat confirm is only valid in the exact context where it was armed.
  if (
    armConfirm &&
    !covered &&
    live?.kind === "repeat" &&
    live.contextId === activeContextId &&
    same(live.argv) &&
    Date.now() < live.until
  ) {
    useBridge.getState().setConfirm(null);
    return go();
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
  if (gate.kind === "blocked") return { error: gate.reason };
  if (covered) {
    // The confirmation covered one context: a switch during the gate (to PROD, say) is never carried over.
    if ((now.activeContext?.id ?? null) !== covered.contextId) return "stale";
    if (RANK[gate.kind] > RANK[covered.level]) return "uncovered";
    return go(gate.kind === "typeName" ? gate.expected : undefined);
  }
  if (gate.kind === "repeat") {
    if (armConfirm) {
      now.setConfirm({
        kind: "repeat",
        argv: built.argv,
        until: Date.now() + REPEAT_MS,
        contextId: now.activeContext?.id ?? null,
        runbook,
      });
    }
    return "repeat";
  }
  if (gate.kind === "typeName") {
    if (armConfirm) {
      now.setConfirm({
        kind: "typeName",
        argv: built.argv,
        display,
        built,
        commandId,
        expected: gate.expected,
        hint: gate.hint,
        policyTriggered: gate.policyTriggered,
        policyReason: gate.policyReason,
        runbook,
        afterExit,
        source,
        onStart,
      });
    }
    return "typeName";
  }
  return go();
}

async function start(
  argv: string[],
  display: string,
  commandId: string | null,
  afterExit: GateRequest["afterExit"],
  runbook: RunbookTag | undefined,
  source: RunSource | undefined,
  onStart: OnStart | undefined,
  confirmation: string | undefined,
): Promise<GateOutcome> {
  const ok = await runInTerminal(argv, display, { commandId, afterExit, runbook, source, onStart, confirmation });
  return ok ? "started" : "notStarted";
}
