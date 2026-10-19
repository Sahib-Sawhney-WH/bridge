import type { BuiltCommand } from "../../lib/argv";
import type { LoadedRunbook } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { type GateOutcome, gateAndRun } from "../guardrails/gateAndRun";
import { stepBuilt, substitute } from "./placeholders";
import { type RunAllState, useRunbook } from "./store";

type Prepared = { built: BuiltCommand; commandId: string | null; isCurrent: () => boolean };

/**
 * The step's real argv with the kinds of its masked preview, so the terminal echo masks secrets
 * while `run_command` gets the values (history redacts them).
 */
function prepare(open: LoadedRunbook, i: number): Prepared | { error: string } {
  const step = open.runbook.steps[i];
  if (!step) return { error: "This step no longer exists." };
  const values = useRunbook.getState().values;
  const sub = substitute(step, open.runbook, values);
  if ("error" in sub) return sub;
  const built: BuiltCommand = { argv: sub.argv, kinds: stepBuilt(step, open.runbook, values).kinds };
  const isCurrent = () => {
    const now = useRunbook.getState().open;
    if (!now || now.slug !== open.slug || now.modified !== open.modified) return false;
    const nowStep = now.runbook.steps[i];
    if (!nowStep) return false;
    const again = substitute(nowStep, now.runbook, useRunbook.getState().values);
    return "argv" in again && again.argv.length === sub.argv.length && again.argv.every((x, k) => x === sub.argv[k]);
  };
  return { built, commandId: open.steps[i]?.commandId ?? null, isCurrent };
}

/** Records a step's exit, but only on the runbook it ran from. */
function statusOnExit(slug: string, i: number, code: number | null) {
  const s = useRunbook.getState();
  if (s.open?.slug === slug) s.setStepStatus(i, code === 0 ? "done" : "failed");
}

type Started = { outcome: GateOutcome; exit: Promise<number | null> };

/** Gates and runs step `i`. `exit` resolves with the exit code once a started run ends. */
async function start(open: LoadedRunbook, i: number, p: Prepared, armConfirm: boolean, extraCheck?: () => boolean): Promise<Started> {
  let exited = false;
  let resolveExit: (code: number | null) => void = () => {};
  const exit = new Promise<number | null>((r) => (resolveExit = r));
  const outcome = await gateAndRun({
    built: p.built,
    commandId: p.commandId,
    runbook: { name: open.runbook.name, step: i + 1 },
    isCurrent: () => p.isCurrent() && (extraCheck?.() ?? true),
    armConfirm,
    afterExit: (code) => {
      exited = true;
      statusOnExit(open.slug, i, code);
      resolveExit(code);
    },
  });
  // The exit event can arrive before run_command resolves; never overwrite its status.
  if (outcome === "started" && !exited && useRunbook.getState().open?.slug === open.slug) {
    useRunbook.getState().setStepStatus(i, "running");
  }
  return { outcome, exit };
}

/** A step's Run button. Never runs a step with an empty variable. */
export async function runStep(i: number): Promise<GateOutcome | { error: string }> {
  const open = useRunbook.getState().open;
  if (!open) return { error: "This runbook is closed." };
  // A single run makes an old run-all message out of date.
  if (!isRunAllActive()) useRunbook.getState().setRunAllState(null);
  const p = prepare(open, i);
  if ("error" in p) return p;
  const { outcome } = await start(open, i, p, true);
  // A confirm is pending: no old Done or Failed may show for this step meanwhile.
  if ((outcome === "repeat" || outcome === "typeName") && useRunbook.getState().open?.slug === open.slug) {
    useRunbook.getState().setStepStatus(i, null);
  }
  return outcome;
}

/** The run that may write `runAllState`. */
let runAllToken: symbol | null = null;

/** "Run all stopped before step 2: a dialog was open." Never doubles the final full stop. */
const before = (n: number, reason: string) => `Run all stopped before step ${n}: ${reason.replace(/\.$/, "")}.`;

/** Run all (ruling 19): one step at a time, each through the gate, stopping on the first failed check. */
export async function runAll(): Promise<void> {
  const rb = useRunbook.getState();
  const open = rb.open;
  if (!open || isRunAllActive()) return;
  const contextId = useBridge.getState().activeContext?.id ?? null;
  const total = open.runbook.steps.length;

  // A close, a reopen or a newer run all replace this token or clear the state, and this loop then stops writing.
  const token = Symbol("run all");
  runAllToken = token;
  rb.setRunAllState({ step: 1, stopping: false, message: null });
  const live = () => runAllToken === token && isRunAllActive();
  const update = (patch: Partial<RunAllState>) => {
    const s = useRunbook.getState();
    if (live() && s.runAllState) s.setRunAllState({ ...s.runAllState, ...patch });
  };

  /** The first reason step `n` can't start, or null when all checks pass. */
  const blocked = (): string | null => {
    const bridge = useBridge.getState();
    if (bridge.paletteOpen || bridge.modalOpen || bridge.confirm?.kind === "typeName") return "a dialog was open";
    if ((bridge.activeContext?.id ?? null) !== contextId) return "the context changed";
    const now = useRunbook.getState().open;
    if (!now || now.slug !== open.slug || now.modified !== open.modified) return "the runbook changed";
    return null;
  };
  const sameContext = () => (useBridge.getState().activeContext?.id ?? null) === contextId;

  for (let i = 0; i < total; i++) {
    const n = i + 1;
    if (!live()) return;
    update({ step: n });
    const reason = blocked();
    if (reason) return update({ message: before(n, reason) });
    const p = prepare(open, i);
    if ("error" in p) return update({ message: before(n, p.error) });

    const { outcome, exit } = await start(open, i, p, false, sameContext);
    if (outcome === "repeat" || outcome === "typeName") {
      return update({ message: before(n, "this step needs confirmation. Run it on its own.") });
    }
    if (outcome === "stale") return update({ message: before(n, blocked() ?? "the runbook changed") });
    if (outcome === "notStarted") return update({ message: before(n, "it didn't start") });
    if (typeof outcome === "object") return update({ message: before(n, outcome.error) });

    const code = await exit;
    if (!live()) return;
    if (code !== 0 && open.runbook.steps[i]?.stopOnFailure !== false) {
      return update({ message: `Run all stopped after step ${n}: it failed.` });
    }
    if (useRunbook.getState().runAllState?.stopping && n < total) return update({ message: `Run all stopped after step ${n}.` });
  }
  update({ message: `Run all finished. All ${total} ${total === 1 ? "step" : "steps"} ran.` });
}

/** "Stop after this step": the loop checks the flag once the running step exits. */
export function stopRunAll(): void {
  const s = useRunbook.getState();
  if (s.runAllState && s.runAllState.message === null) s.setRunAllState({ ...s.runAllState, stopping: true });
}

export function isRunAllActive(): boolean {
  const s = useRunbook.getState().runAllState;
  return s !== null && s.message === null;
}
