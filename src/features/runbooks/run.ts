import type { BuiltCommand } from "../../lib/argv";
import type { LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { type GateOutcome, gateAndRun } from "../guardrails/gateAndRun";
import { hadJson, parsedFor } from "../results/capture";
import type { RunSource } from "../results/table";
import { extractList, extractOne, secretKeptFields } from "./keep";
import { ownVariable, stepBuilt, substitute } from "./placeholders";
import { type RunAllState, useRunbook } from "./store";

type Prepared = { built: BuiltCommand; commandId: string | null; isCurrent: () => boolean; source: RunSource };

/**
 * The step's real argv with the kinds of its masked preview, so the terminal echo masks secrets
 * while `run_command` gets the values (history redacts them). `overrides` (a loop's item) win over
 * the stored values, for the argv and for the "still current" check alike.
 */
function prepare(open: LoadedRunbook, i: number, overrides?: Record<string, string>): Prepared | { error: string } {
  const step = open.runbook.steps[i];
  if (!step) return { error: "This step no longer exists." };
  const valuesNow = () => ({ ...useRunbook.getState().values, ...overrides });
  const values = valuesNow();
  const sub = substitute(step, open.runbook, values);
  if ("error" in sub) return sub;
  const built: BuiltCommand = { argv: sub.argv, kinds: stepBuilt(step, open.runbook, values).kinds };
  const isCurrent = () => {
    const now = useRunbook.getState().open;
    if (!now || now.slug !== open.slug || now.modified !== open.modified) return false;
    const nowStep = now.runbook.steps[i];
    if (!nowStep) return false;
    const again = substitute(nowStep, now.runbook, valuesNow());
    return "argv" in again && again.argv.length === sub.argv.length && again.argv.every((x, k) => x === sub.argv[k]);
  };
  const source: RunSource = { slug: open.slug, step: i, secretFields: secretKeptFields(open.runbook, i), keepable: !step.forEach };
  return { built, commandId: open.steps[i]?.commandId ?? null, isCurrent, source };
}

/** "Expected one name, found 3." becomes "expected one name, found 3." for the run-all message. */
export function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** A note as the end of a run-all message: lowercased, unless it begins with the field path (whose case matters). */
export function noteInSentence(note: string, field: string | undefined): string {
  return field !== undefined && note.startsWith(`${field} `) ? note : lowerFirst(note);
}

/** On failure, `field` is the field path the message is about (absent when the message names none first). */
type KeepResult = { values: Record<string, string> } | { error: string; field?: string };

/**
 * Every value a finished step keeps, or the first failure (decision 6: all or nothing).
 * Reads the run's parsed rows synchronously: the next run's start drops them.
 */
function keepValues(rb: RunbookFile, keep: Record<string, string>, runId: string): KeepResult {
  const rows = parsedFor(runId);
  // JSON with no objects in it says so; otherwise the default (no JSON at all).
  const why = rows === null && hadJson(runId) ? "notList" : undefined;
  const values: Record<string, string> = {};
  for (const [name, field] of Object.entries(keep)) {
    if (ownVariable(rb, name)?.list === true) {
      const r = extractList(rows, field, why);
      if ("error" in r) return { error: r.error, field };
      values[name] = r.items.join("\n");
    } else {
      const r = extractOne(rows, field, why);
      if ("error" in r) return { error: r.error, field };
      values[name] = r.value;
    }
  }
  return { values };
}

/**
 * The process is starting (never earlier: a cancelled confirm or a refused run keeps the old values).
 * The step's old kept values and its note go, so no later step uses a stale value.
 */
function clearKept(open: LoadedRunbook, i: number, keep: Record<string, string>) {
  const s = useRunbook.getState();
  if (s.open?.slug !== open.slug) return;
  for (const name of Object.keys(keep)) s.setValue(name, "");
  s.setStepNote(i, null);
}

export const CHANGED_DURING_RUN = "The runbook changed while this step ran. Run it again to keep its values.";

/** Records a step's exit and fills in its kept values, but only on the runbook it ran from. */
function onExit(slug: string, i: number, code: number | null, kept: KeepResult | null) {
  const s = useRunbook.getState();
  if (s.open?.slug !== slug) return;
  if (code !== 0) return s.setStepStatus(i, "failed");
  if (kept && "error" in kept) {
    s.setStepNote(i, kept.error);
    return s.setStepStatus(i, "attention");
  }
  for (const [name, value] of Object.entries(kept?.values ?? {})) s.setValue(name, value);
  s.setStepStatus(i, "done");
}

/** How a started run ended. `stop` (the run-all reason) is set when the step exited 0 but its keep needs attention. */
type Exit = { code: number | null; stop: string | null };
type Started = { outcome: GateOutcome; exit: Promise<Exit> };

/** Gates and runs step `i`. `exit` resolves once a started run ends. */
async function start(open: LoadedRunbook, i: number, p: Prepared, armConfirm: boolean, extraCheck?: () => boolean): Promise<Started> {
  let exited = false;
  let resolveExit: (e: Exit) => void = () => {};
  const exit = new Promise<Exit>((r) => (resolveExit = r));
  const keep = open.runbook.steps[i]?.keep ?? {};
  const keeps = Object.keys(keep).length > 0;
  const outcome = await gateAndRun({
    built: p.built,
    commandId: p.commandId,
    runbook: { name: open.runbook.name, step: i + 1 },
    isCurrent: () => p.isCurrent() && (extraCheck?.() ?? true),
    armConfirm,
    source: p.source,
    onStart: () => clearKept(open, i, keep),
    afterExit: (code, runId) => {
      exited = true;
      // First, before any await: the parsed rows last only until the next run starts.
      let kept = keeps && code === 0 ? keepValues(open.runbook, keep, runId) : null;
      // Kept values go only to the version of the file the step ran from: an edit, or a close and reopen, may change the keep map.
      if (kept && useRunbook.getState().open?.modified !== open.modified) kept = { error: CHANGED_DURING_RUN };
      onExit(open.slug, i, code, kept);
      resolveExit({ code, stop: kept && "error" in kept ? noteInSentence(kept.error, kept.field) : null });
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

    const { code, stop } = await exit;
    if (!live()) return;
    // Later steps would lack the value, so this stops run all whatever stopOnFailure says.
    if (stop !== null) return update({ message: `Run all stopped after step ${n}: ${stop}` });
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
