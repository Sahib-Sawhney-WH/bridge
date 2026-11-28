import { type BuiltCommand, formatForDisplay } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import type { Gate, LoadedRunbook, RunbookFile, RunbookStep } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { type Covered, type GateOutcome, gateAndRun, strongerGate } from "../guardrails/gateAndRun";
import { hadJson, parsedFor } from "../results/capture";
import type { RunSource } from "../results/table";
import { extractList, extractOne, listItems, secretKeptFields } from "./keep";
import { ownVariable, stepBuilt, substitute } from "./placeholders";
import { type RunAllState, useRunbook } from "./store";

type Prepared = { built: BuiltCommand; commandId: string | null; isCurrent: () => boolean; source: RunSource };

/**
 * The step's real argv with the kinds of its masked preview, so the terminal echo masks secrets
 * while `run_command` gets the values (history redacts them). `overrides` (a loop's item) win over
 * the stored values, for the argv and for the "still current" check alike.
 */
const sameRunbook = (a: LoadedRunbook | null, b: { slug: string; libraryId?: string }): boolean =>
  a !== null && a.slug === b.slug && (a.libraryId ?? "") === (b.libraryId ?? "");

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
    if (!now || !sameRunbook(now, open) || now.modified !== open.modified) return false;
    const nowStep = now.runbook.steps[i];
    if (!nowStep) return false;
    const again = substitute(nowStep, now.runbook, valuesNow());
    return "argv" in again && again.argv.length === sub.argv.length && again.argv.every((x, k) => x === sub.argv[k]);
  };
  const source: RunSource = {
    slug: open.slug,
    libraryId: open.libraryId,
    step: i,
    secretFields: secretKeptFields(open.runbook, i),
    keepable: !step.forEach,
    argv: [...step.argv],
  };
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
 * The step's old kept values and its note go, so no later step uses a stale value. Returns the undo
 * for a run the backend then refuses: it puts back only what is still as this left it.
 */
function clearKept(open: LoadedRunbook, i: number, keep: Record<string, string>): (() => void) | undefined {
  const s = useRunbook.getState();
  if (!sameRunbook(s.open, open)) return undefined;
  const oldValues = Object.keys(keep).map((name) => [name, s.values[name]] as const);
  const oldNote = s.stepNote[i];
  for (const name of Object.keys(keep)) s.setValue(name, "");
  s.setStepNote(i, null);
  return () => {
    const now = useRunbook.getState();
    if (!sameRunbook(now.open, open)) return;
    for (const [name, old] of oldValues) if (old !== undefined && now.values[name] === "") now.setValue(name, old);
    if (oldNote !== undefined && now.stepNote[i] === undefined) now.setStepNote(i, oldNote);
  };
}

export const CHANGED_DURING_RUN = "The runbook changed while this step ran. Run it again to keep its values.";
export const CONTEXT_CHANGED_DURING_RUN = "The context changed while this step ran. Run it again to keep its values.";

/** Records a step's exit and fills in its kept values, only for the same runbook session (or reporting a file change). */
function onExit(
  target: { slug: string; libraryId?: string },
  startedSession: number,
  startedModified: number,
  i: number,
  code: number | null,
  kept: KeepResult | null,
) {
  const s = useRunbook.getState();
  if (!sameRunbook(s.open, target)) return;
  if (s.session !== startedSession) {
    // If the same file was modified and reloaded while a keeping step ran, still report that its kept values weren't applied.
    if (s.open && s.open.modified !== startedModified && kept && "error" in kept) {
      s.setStepNote(i, kept.error);
      s.setStepStatus(i, "attention");
    }
    return;
  }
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
  // A result from the old context or an earlier open session must never become a value for a new one (final I5).
  const epoch = useRunbook.getState().contextEpoch;
  const startedSession = useRunbook.getState().session;
  const outcome = await gateAndRun({
    built: p.built,
    commandId: p.commandId,
    runbook: { name: open.runbook.name, step: i + 1 },
    isCurrent: () => useRunbook.getState().session === startedSession && p.isCurrent() && (extraCheck?.() ?? true),
    armConfirm,
    source: p.source,
    onStart: () => clearKept(open, i, keep),
    afterExit: (code, runId) => {
      exited = true;
      // First, before any await: the parsed rows last only until the next run starts.
      let kept = keeps && code === 0 ? keepValues(open.runbook, keep, runId) : null;
      // Kept values go only to the exact session and version of the file the step ran from.
      const now = useRunbook.getState();
      if (kept && (now.session !== startedSession || !sameRunbook(now.open, open) || now.open?.modified !== open.modified)) {
        kept = { error: CHANGED_DURING_RUN };
      } else if (kept && now.contextEpoch !== epoch) {
        kept = { error: CONTEXT_CHANGED_DURING_RUN };
      }
      onExit(open, startedSession, open.modified, i, code, kept);
      resolveExit({ code, stop: kept && "error" in kept ? noteInSentence(kept.error, kept.field) : null });
    },
  });
  // The exit event can arrive before run_command resolves; never overwrite its status.
  if (outcome === "started" && sameRunbook(useRunbook.getState().open, open) && useRunbook.getState().session === startedSession) {
    // Something ran: the context-switch message has done its job. A refused run keeps it.
    useRunbook.getState().setNotice(null);
    if (!exited) useRunbook.getState().setStepStatus(i, "running");
  }
  return { outcome, exit };
}

/** A step's Run button. Never runs a step with an empty variable. A high-risk loop arms its confirm ("confirmLoop"). */
export async function runStep(i: number): Promise<GateOutcome | "confirmLoop" | { error: string }> {
  const open = useRunbook.getState().open;
  if (!open) return { error: "This runbook is closed." };
  // A single run makes an old run-all message out of date.
  // Between two items no command is running, so the terminal's own check can't hold this back.
  if (loopActive || loopGating) return { error: LOOP_RUNNING };
  if (!isRunAllActive()) useRunbook.getState().setRunAllState(null);
  const forEach = open.runbook.steps[i]?.forEach;
  if (forEach) return runLoopStep(open, i, forEach);
  const p = prepare(open, i);
  if ("error" in p) return p;
  const { outcome } = await start(open, i, p, true);
  // A confirm is pending: no old Done or Failed may show for this step meanwhile.
  if ((outcome === "repeat" || outcome === "typeName") && sameRunbook(useRunbook.getState().open, open)) {
    useRunbook.getState().setStepStatus(i, null);
  }
  return outcome;
}

/** True from a loop's first item to its end. One loop at a time, and no other step runs in between its items. */
let loopActive = false;
/** True while a loop step's Run button is checking its items' gates, before runLoop takes over (no double run). */
let loopGating = false;
const syncLoopBusy = () => useRunbook.getState().setLoopBusy(loopActive || loopGating);
export const LOOP_RUNNING = "A loop is running. Wait for it to finish, or stop it.";

const items = (k: number) => `${k} ${k === 1 ? "item" : "items"}`;
/** A reason as the end of a sentence. Never doubles the final full stop. */
const sentence = (reason: string) => `${reason.replace(/\.$/, "")}.`;

/** The first reason a run of `open` can't go on, or null. Run all asks before each step, a loop before each item. */
function blockedReason(open: LoadedRunbook, contextId: string | null): string | null {
  const bridge = useBridge.getState();
  const dialog = bridge.confirm?.kind === "typeName" || bridge.confirm?.kind === "loop";
  if (bridge.paletteOpen || bridge.modalOpen || dialog) return "a dialog was open";
  if ((bridge.activeContext?.id ?? null) !== contextId) return "the context changed";
  const now = useRunbook.getState().open;
  if (!now || !sameRunbook(now, open) || now.modified !== open.modified) return "the runbook changed";
  return null;
}

/** A loop ready to go: its items, each item's prepared run, each item's masked command, and the loop gate. */
type LoopReady = { items: string[]; prepared: Prepared[]; displays: string[]; gate: Gate };

/** Each item's command as the step's view, Run all and the confirm show it: the item in place, secrets masked. */
export function loopDisplays(step: RunbookStep, rb: RunbookFile, forEach: string, items: string[], values: Record<string, string>): string[] {
  return items.map((item) => formatForDisplay(stepBuilt(step, rb, { ...values, [forEach]: item })));
}

/** The exports' reason for an item that would read as a flag (bash and PowerShell check every item first). */
export const flagItem = (forEach: string) => `A value for ${forEach} starts with '-' and would read as a flag.`;

/**
 * Everything a loop needs before its first item. The loop gate is the strongest of every item's gate
 * (ruling F1), so a riskier later item can't hide behind the first.
 */
async function loopReady(open: LoadedRunbook, i: number, forEach: string): Promise<LoopReady | { error: string }> {
  const step = open.runbook.steps[i];
  if (!step) return { error: "This step no longer exists." };
  const values = useRunbook.getState().values;
  const list = listItems(Object.hasOwn(values, forEach) ? (values[forEach] ?? "") : "");
  if (list.length === 0) return { error: `Fill in ${ownVariable(open.runbook, forEach)?.label || forEach}.` };
  // The other variables are checked once, for the whole loop. Each item's own value is checked at its turn.
  const others = substitute(step, open.runbook, { ...values, [forEach]: "item" });
  if ("error" in others) return others;
  const tried = list.map((item) => prepare(open, i, { [forEach]: item }));
  // Like the scripts, a loop with an item it can't use runs no item at all (final I3).
  const bad = tried.findIndex((p) => "error" in p);
  if (bad >= 0) {
    const p = tried[bad] as { error: string };
    return { error: list[bad]!.startsWith("-") ? flagItem(forEach) : p.error };
  }
  const prepared = tried as Prepared[];
  let gate: Gate = { kind: "none" };
  for (const p of prepared) {
    try {
      gate = strongerGate(gate, await ipc.runGate(p.commandId, p.built.argv));
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    if (gate.kind === "typeName") break; // nothing is stronger
  }
  return { items: list, prepared, displays: loopDisplays(step, open.runbook, forEach, list, values), gate };
}

/** A "for each" step's Run button: one gate for the whole loop, and one confirmation when it is high risk. */
async function runLoopStep(open: LoadedRunbook, i: number, forEach: string): Promise<GateOutcome | "confirmLoop" | { error: string }> {
  loopGating = true;
  syncLoopBusy();
  try {
    return await gateLoopStep(open, i, forEach);
  } finally {
    loopGating = false;
    syncLoopBusy();
  }
}

async function gateLoopStep(open: LoadedRunbook, i: number, forEach: string): Promise<GateOutcome | "confirmLoop" | { error: string }> {
  // The context the user is looking at now: the loop's confirmation covers this one only.
  const contextId = useBridge.getState().activeContext?.id ?? null;
  const ready = await loopReady(open, i, forEach);
  if ("error" in ready) return ready;
  // The gates are async: never confirm or run something the previews no longer show.
  const bridge = useBridge.getState();
  const current = ready.prepared.every((p) => p.isCurrent());
  if (bridge.paletteOpen || bridge.modalOpen || !current) return "stale";
  if (ready.gate.kind === "blocked") return { error: ready.gate.reason };
  const covered: Covered = { level: ready.gate.kind, contextId };
  if (ready.gate.kind === "none") {
    void runLoop(open, i, ready, { covered });
    return "started";
  }
  bridge.setConfirm({
    kind: "loop",
    production: ready.gate.kind === "typeName",
    title: `Run step ${i + 1} once for each of ${items(ready.items.length)}`,
    count: ready.items.length,
    // Built from the template with the item in place, so other secret variables stay masked.
    displays: ready.displays,
    onConfirm: () => void runLoop(open, i, ready, { covered }),
  });
  // A confirm is pending: no old Done or Failed may show for this step meanwhile.
  if (useRunbook.getState().open?.slug === open.slug) useRunbook.getState().setStepStatus(i, null);
  return "confirmLoop";
}

/** What a loop did. `failed` holds the failed items, in order. Item numbers are 1-based. */
export type LoopSummary = { total: number; failed: string[]; stoppedAfter: number | null; interrupted: { before: number; reason: string } | null };

/** Why an item that didn't start stopped the loop. */
function notRunReason(outcome: Exclude<GateOutcome, "started">, open: LoadedRunbook, contextId: string | null): string {
  // Nothing in the file or the context changed, so a value did.
  if (outcome === "stale") return blockedReason(open, contextId) ?? "a value changed";
  if (outcome === "uncovered" || outcome === "repeat" || outcome === "typeName") return "the risk changed";
  if (outcome === "notStarted") return "it didn't start";
  return outcome.error;
}

/**
 * Runs step `i` once per item, one after another, each through the per-argv gate within what the loop's
 * confirmation covers (ruling F2). A failed item doesn't stop the loop; a failed check before an item does.
 * Items record their own results and history rows ("· item k"); the step's status is set once, at the end.
 */
async function runLoop(open: LoadedRunbook, i: number, ready: LoopReady, opts: { covered: Covered; extraCheck?: () => boolean }): Promise<LoopSummary> {
  const total = ready.items.length;
  // A second Run pressed during the gate or the confirm, once this one is already going.
  if (loopActive) return { total, failed: [], stoppedAfter: null, interrupted: { before: 1, reason: LOOP_RUNNING } };
  loopActive = true;
  syncLoopBusy();
  try {
    return await loopItems(open, i, ready, opts);
  } finally {
    loopActive = false;
    syncLoopBusy();
  }
}

async function loopItems(open: LoadedRunbook, i: number, ready: LoopReady, opts: { covered: Covered; extraCheck?: () => boolean }): Promise<LoopSummary> {
  const { items: list, prepared } = ready;
  const total = list.length;
  const contextId = opts.covered.contextId;
  const startedSession = useRunbook.getState().session;
  const mine = () => useRunbook.getState().open?.slug === open.slug && useRunbook.getState().session === startedSession;
  // Check before mutating store state so a context switch or close while the confirm dialog was open
  // doesn't wipe notices or previous loop results when no item can run.
  const preBlocked = blockedReason(open, contextId);
  if (!mine() || preBlocked) {
    const reason = preBlocked ?? "the runbook changed";
    if (mine()) {
      const s = useRunbook.getState();
      const note = `Stopped before item 1: ${sentence(reason)}`;
      s.setStepNote(i, note);
      s.setStepStatus(i, "attention");
    }
    return { total, failed: [], stoppedAfter: null, interrupted: { before: 1, reason } };
  }
  const rb = useRunbook.getState();
  rb.setLoop(i, { items: list, displays: ready.displays, results: list.map(() => "waiting"), note: null });
  useRunbook.setState({ loopStop: false });
  rb.setStepNote(i, null);
  rb.setStepStatus(i, "running");
  rb.setNotice(null);

  const failed: string[] = [];
  let stoppedAfter: number | null = null;
  let interrupted: LoopSummary["interrupted"] = null;
  const stopRequested = () => {
    const s = useRunbook.getState();
    return s.loopStop || (isRunAllActive() && s.runAllState?.stopping === true);
  };

  for (let k = 0; k < total; k++) {
    const item = list[k]!;
    const reason = blockedReason(open, contextId);
    if (reason) {
      interrupted = { before: k + 1, reason };
      break;
    }
    const p = prepared[k]!;
    let exited = false;
    let resolveExit: (code: number | null) => void = () => {};
    const exit = new Promise<number | null>((r) => (resolveExit = r));
    const outcome = await gateAndRun({
      built: p.built,
      commandId: p.commandId,
      runbook: { name: open.runbook.name, step: i + 1, item: k + 1 },
      isCurrent: () => p.isCurrent() && (opts.extraCheck?.() ?? true),
      armConfirm: false,
      covered: opts.covered,
      source: p.source,
      afterExit: (code) => {
        exited = true;
        if (mine()) useRunbook.getState().setItemResult(i, k, code === 0 ? "done" : "failed");
        resolveExit(code);
      },
    });
    if (outcome !== "started") {
      interrupted = { before: k + 1, reason: notRunReason(outcome, open, contextId) };
      break;
    }
    // The exit event can arrive before run_command resolves; never overwrite its result.
    if (!exited && mine()) useRunbook.getState().setItemResult(i, k, "running");
    if ((await exit) !== 0) failed.push(item);
    if (k < total - 1 && stopRequested()) {
      stoppedAfter = k + 1;
      break;
    }
  }

  useRunbook.setState({ loopStop: false });
  if (mine()) {
    const s = useRunbook.getState();
    const note = interrupted
      ? `Stopped before item ${interrupted.before}: ${sentence(interrupted.reason)}`
      : stoppedAfter !== null
        ? `Stopped after item ${stoppedAfter} of ${total}.`
        : null;
    const loop = s.loops[i];
    if (loop) s.setLoop(i, { ...loop, note });
    s.setStepNote(i, note);
    s.setStepStatus(i, failed.length > 0 ? "failed" : note !== null ? "attention" : "done");
  }
  return { total, failed, stoppedAfter, interrupted };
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

  if (loopActive || loopGating) return update({ message: before(1, lowerFirst(LOOP_RUNNING)) });

  /** The first reason step `n` can't start, or null when all checks pass. */
  const blocked = () => blockedReason(open, contextId);
  const sameContext = () => (useBridge.getState().activeContext?.id ?? null) === contextId;
  /** " Step 3: 1 of 3 items failed." for each loop that went on past failed items. */
  let loopFailures = "";

  for (let i = 0; i < total; i++) {
    const n = i + 1;
    if (!live()) return;
    update({ step: n });
    const reason = blocked();
    if (reason) return update({ message: before(n, reason) });
    const forEach = open.runbook.steps[i]?.forEach;
    if (forEach) {
      const ready = await loopReady(open, i, forEach);
      if (!live()) return;
      if (useRunbook.getState().runAllState?.stopping) return update({ message: `Run all stopped before step ${n}.` });
      if ("error" in ready) return update({ message: before(n, ready.error === flagItem(forEach) ? lowerFirst(ready.error) : ready.error) });
      // Run all never asks: a blocked step stops with its reason; one needing confirmation runs on its own.
      if (ready.gate.kind === "blocked") return update({ message: before(n, ready.gate.reason) });
      if (ready.gate.kind !== "none") return update({ message: before(n, "this step needs confirmation. Run it on its own.") });
      const sum = await runLoop(open, i, ready, { covered: { level: "none", contextId }, extraCheck: sameContext });
      if (!live()) return;
      const text = `${sum.failed.length} of ${items(sum.total)} failed.`;
      // A stop that also had failed items says so.
      const failures = sum.failed.length > 0 ? ` Step ${n}: ${text}` : "";
      if (sum.interrupted) {
        return update({ message: `Run all stopped in step ${n} before item ${sum.interrupted.before}: ${sentence(sum.interrupted.reason)}${failures}` });
      }
      if (sum.stoppedAfter !== null) return update({ message: `Run all stopped in step ${n} after item ${sum.stoppedAfter} of ${sum.total}.${failures}` });
      if (sum.failed.length > 0) {
        if (open.runbook.steps[i]?.stopOnFailure !== false) return update({ message: `Run all stopped after step ${n}: ${text}` });
        loopFailures += ` Step ${n}: ${text}`;
      }
      if (useRunbook.getState().runAllState?.stopping && n < total) return update({ message: `Run all stopped after step ${n}.` });
      continue;
    }
    const p = prepare(open, i);
    if ("error" in p) return update({ message: before(n, p.error) });

    const { outcome, exit } = await start(open, i, p, false, sameContext);
    if (outcome === "repeat" || outcome === "typeName") {
      return update({ message: before(n, "this step needs confirmation. Run it on its own.") });
    }
    if (outcome === "stale") return update({ message: before(n, blocked() ?? "a value changed") });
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
  update({ message: `Run all finished. All ${total} ${total === 1 ? "step" : "steps"} ran.${loopFailures}` });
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
