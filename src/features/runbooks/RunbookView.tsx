import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, BracketsCurly, Copy, DownloadSimple, Export, Play, Stop, Trash, X } from "@phosphor-icons/react";
import type { LoadedRunbook, RunbookStep } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { Preview } from "../form/Preview";
import { RiskTag } from "../guardrails/RiskTag";
import { ExportDialog } from "./ExportDialog";
import { KeepDialog } from "./KeepDialog";
import { MakeVariableDialog, type MakeTarget } from "./MakeVariableDialog";
import { stepBuilt, substitute } from "./placeholders";
import { HIGH_RISK_TEXT, POLICY_BLOCKED_TEXT, RunAllDialog } from "./RunAllDialog";
import { loopDisplays, runStep, stopRunAll } from "./run";
import { listItems } from "./keep";
import { errorText, type ItemResult, type LoopState, type StepStatus, useRunbook } from "./store";
import { itemCount, VariablePanel } from "./VariablePanel";
import { deleteStep, literalText, moveStep, removeKeep, renameStep, setStopOnFailure, variableCandidates } from "./yamlEdit";

/** Which control gets focus once the next save lands, so keyboard users stay on the step they moved. */
type FocusAfter = { step: number; control: "up" | "down" | "title" } | { heading: true };

const iconButton =
  "flex items-center gap-1 rounded-ctl px-2 py-1 text-[12px] text-muted hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45";

export function RunbookView() {
  const open = useRunbook((s) => s.open);
  const values = useRunbook((s) => s.values);
  const saveError = useRunbook((s) => s.saveError);
  const notice = useRunbook((s) => s.notice);
  const closeRunbook = useRunbook((s) => s.closeRunbook);
  const [target, setTarget] = useState<MakeTarget | null>(null);
  const [focusAfter, setFocusAfter] = useState<FocusAfter | null>(null);
  const [runAllOpen, setRunAllOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const runAllState = useRunbook((s) => s.runAllState);
  const loopBusy = useRunbook((s) => s.loopBusy);
  const running = useBridge((s) => s.run?.status === "running");
  const repeatUntil = useBridge((s) => (s.confirm?.kind === "repeat" ? s.confirm.until : null));
  const listRef = useRef<HTMLOListElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  // Structural edits use the indexes on screen. Ignore a second one until the first is saved,
  // and lock every per-step control meanwhile, so a stale index can't edit or run the wrong step.
  const pending = useRef(false);
  const [moving, setMoving] = useState(false);
  const openKey = open ? `${open.libraryId ?? ""}\0${open.slug}` : null;
  const runAllActive = runAllState !== null && runAllState.message === null;

  // The repeat window closes on its own after 5 seconds. CommandForm isn't mounted while the runbook shows.
  useEffect(() => {
    if (repeatUntil === null) return;
    const t = window.setTimeout(() => {
      const { confirm, setConfirm } = useBridge.getState();
      if (confirm?.kind === "repeat" && confirm.until === repeatUntil) setConfirm(null);
    }, Math.max(0, repeatUntil - Date.now()));
    return () => window.clearTimeout(t);
  }, [repeatUntil]);

  // Run all hands focus to its Stop button, and back to the heading once that button goes away.
  const wasActive = useRef(false);
  useEffect(() => {
    if (runAllActive) stopRef.current?.focus();
    else if (wasActive.current && (document.activeElement === document.body || document.activeElement === null)) {
      headingRef.current?.focus();
    }
    wasActive.current = runAllActive;
  }, [runAllActive]);

  // A newly opened runbook takes focus, so Esc and Tab work from the start.
  useEffect(() => {
    if (openKey) headingRef.current?.focus();
  }, [openKey]);

  useEffect(() => {
    if (!focusAfter) return;
    setFocusAfter(null);
    if ("heading" in focusAfter) {
      headingRef.current?.focus();
      return;
    }
    const li = listRef.current?.children[focusAfter.step];
    if (!li) {
      headingRef.current?.focus();
      return;
    }
    const pick = (c: string) => li.querySelector<HTMLElement>(`[data-control="${c}"]:not(:disabled)`);
    const other = focusAfter.control === "up" ? "down" : focusAfter.control === "down" ? "up" : "title";
    (pick(focusAfter.control) ?? pick(other) ?? pick("title"))?.focus();
  }, [focusAfter, open]);

  if (!open) return null;
  const rb = open.runbook;
  const readOnly = open.readOnly === true;
  const policyBlocked = open.steps.some((s) => s.blockedReason !== undefined);
  const highRisk = open.steps.some((s) => s.risk === "high");
  const runAllBlockReason = policyBlocked ? POLICY_BLOCKED_TEXT : highRisk ? HIGH_RISK_TEXT : undefined;

  const copyToPersonal = async () => {
    if (copying || !open.libraryId) return;
    setCopying(true);
    setCopyError(null);
    try {
      await useRunbook.getState().copyToPersonal();
    } catch (e) {
      setCopyError(errorText(e, "Couldn't copy that runbook to Personal."));
    } finally {
      setCopying(false);
    }
  };

  const structural = async (change: (text: string) => string, next: FocusAfter) => {
    if (pending.current) return;
    pending.current = true;
    setMoving(true);
    try {
      await useRunbook.getState().applyEdit(change, { structural: true });
    } finally {
      pending.current = false;
      setMoving(false);
    }
    setFocusAfter(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    // A dialog or a combobox popup handles its own Esc; only a bare Esc leaves the runbook.
    if (target !== null || (e.target as Element).closest?.('[role="dialog"]')) return;
    const { modalOpen, paletteOpen } = useBridge.getState();
    if (modalOpen || paletteOpen) return;
    e.preventDefault();
    closeRunbook();
  };

  return (
    <section aria-label="Runbook" onKeyDown={onKeyDown} className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 ref={headingRef} tabIndex={-1} className="text-base leading-snug font-semibold text-fg">
                {rb.name}
              </h2>
              {open.libraryName && (
                <span className="rounded-ctl border border-line-strong bg-sunken px-1.5 py-0.5 text-[11px] text-muted">
                  {open.libraryName}
                </span>
              )}
              {readOnly && (
                <span className="rounded-ctl border border-line-strong px-1.5 py-0.5 text-[11px] text-faint">
                  Read-only
                </span>
              )}
            </div>
            {rb.description && <p className="mt-1 max-w-[65ch] whitespace-pre-line text-muted">{rb.description}</p>}
          </div>
          {open.libraryId && (
            <button type="button" disabled={copying} onClick={() => void copyToPersonal()} className={iconButton}>
              <Copy size={14} weight="regular" aria-hidden />
              {copying ? "Copying…" : "Copy to Personal"}
            </button>
          )}
          <button type="button" onClick={() => setExportOpen(true)} className={iconButton}>
            <Export size={14} weight="regular" aria-hidden />
            Export…
          </button>
          <button type="button" onClick={closeRunbook} aria-label="Close runbook" title="Close runbook (Esc)" className="rounded-ctl p-1 text-faint hover:bg-raised hover:text-muted">
            <X size={16} weight="regular" aria-hidden />
          </button>
        </div>

        {open.warnings.length > 0 && (
          <ul aria-label="Warnings" className="mt-3 grid gap-1 text-[12px] text-warn">
            {open.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        {(saveError || copyError) && (
          <p role="alert" className="mt-3 text-[12px] text-danger">
            {saveError ?? copyError}
          </p>
        )}
        <p role="status" className="mt-3 text-[12px] text-warn empty:hidden">
          {notice ?? ""}
        </p>

        <div className="mt-6">
          <VariablePanel runbook={rb} />
        </div>

        <div className="mt-6 mb-3 flex flex-wrap items-center gap-3">
          <h3 className="text-[12px] text-faint">Steps</h3>
          <span className="flex-1" />
          {runAllActive ? (
            <>
              <span className="text-[12px] text-fg">
                Running step {runAllState.step} of {rb.steps.length}
              </span>
              <button
                ref={stopRef}
                type="button"
                disabled={runAllState.stopping}
                onClick={stopRunAll}
                className="flex items-center gap-1.5 rounded-ctl border border-line-strong px-3 py-1 text-[12px] text-fg hover:bg-raised disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Stop size={12} weight="regular" aria-hidden />
                {runAllState.stopping ? "Stopping after this step" : "Stop after this step"}
              </button>
            </>
          ) : (
            <>
              {runAllBlockReason && <span className="text-[12px] text-muted">{runAllBlockReason}</span>}
              <button
                type="button"
                disabled={policyBlocked || highRisk || rb.steps.length === 0 || running || moving || loopBusy}
                title={runAllBlockReason}
                onClick={() => setRunAllOpen(true)}
                className="flex items-center gap-1.5 rounded-ctl border border-line-strong px-3 py-1 text-[12px] text-fg hover:bg-raised disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Play size={12} weight="regular" aria-hidden />
                Run all…
              </button>
            </>
          )}
        </div>
        <p aria-live="polite" className="mb-3 text-[12px] text-fg empty:hidden">
          {runAllState?.message ?? ""}
        </p>
        {rb.steps.length === 0 ? (
          <p className="text-muted">No steps yet. Use Add to runbook in the form or in history.</p>
        ) : (
          <ol ref={listRef} className="grid gap-4">
            {rb.steps.map((step, i) => (
              <StepItem
                key={i}
                index={i}
                count={rb.steps.length}
                step={step}
                loaded={open}
                values={values}
                readOnly={readOnly}
                locked={readOnly || moving || running || runAllActive || loopBusy}
                runDisabled={moving || running || runAllActive || loopBusy}
                onMake={(element) => setTarget({ step: i, element })}
                onMove={(to) => void structural((t) => moveStep(t, i, to), { step: to, control: to < i ? "up" : "down" })}
                onDelete={() =>
                  void structural(
                    (t) => deleteStep(t, i),
                    rb.steps.length > 1 ? { step: Math.min(i, rb.steps.length - 2), control: "title" } : { heading: true },
                  )
                }
              />
            ))}
          </ol>
        )}
      </div>
      <ExportDialog slug={open.slug} libraryId={open.libraryId} name={rb.name} modified={open.modified} open={exportOpen} onClose={() => setExportOpen(false)} />
      <RunAllDialog open={runAllOpen} onClose={() => setRunAllOpen(false)} />
      <KeepDialog />
      <MakeVariableDialog
        target={target}
        onClose={(created) => {
          const was = target;
          setTarget(null);
          if (created && was) setFocusAfter({ step: was.step, control: "title" });
        }}
      />
    </section>
  );
}

type StepProps = {
  index: number;
  count: number;
  step: RunbookStep;
  loaded: LoadedRunbook;
  values: Record<string, string>;
  readOnly: boolean;
  /** A move or delete is saving: this row's index may be stale. */
  locked: boolean;
  runDisabled: boolean;
  onMake: (element: number) => void;
  onMove: (to: number) => void;
  onDelete: () => void;
};

const STATUS_TEXT: Record<StepStatus, string> = { running: "Running", done: "Done", failed: "Failed", attention: "Needs attention" };
const ITEM_TEXT: Record<ItemResult, string> = { waiting: "Waiting", running: "Running", done: "Done", failed: "Failed" };
const KEEP_LOCK = "A step that keeps values always stops if it fails.";

function StepItem({ index, count, step, loaded, values, readOnly, locked, runDisabled, onMake, onMove, onDelete }: StepProps) {
  const n = index + 1;
  const headingId = `runbook-step-${n}`;
  const info = loaded.steps[index];
  const candidates = variableCandidates(loaded.runbook, index);
  const stopOnFailure = step.stopOnFailure !== false;
  const [draft, setDraft] = useState(step.title);
  const [runError, setRunError] = useState<string | null>(null);
  const status = useRunbook((s) => s.stepStatus[index]);
  const note = useRunbook((s) => s.stepNote[index]);
  const loop = useRunbook((s) => s.loops[index]);
  const loopStop = useRunbook((s) => s.loopStop);
  const forEach = step.forEach;
  const keeps = Object.entries(step.keep ?? {});
  const lockId = `runbook-step-${n}-stop-lock`;
  // Every item's command, masked, as the next run would run it (final I1: shown before any run).
  const items = forEach === undefined ? [] : listItems(Object.hasOwn(values, forEach) ? (values[forEach] ?? "") : "");
  const upcoming = forEach === undefined ? [] : loopDisplays(step, loaded.runbook, forEach, items, values);
  const sameAsRan = loop !== undefined && loop.displays.length === upcoming.length && loop.displays.every((d, k) => d === upcoming[k]);
  const repeat = useBridge((s) => (s.confirm?.kind === "repeat" ? s.confirm.argv : null));
  const sub = substitute(step, loaded.runbook, values);
  // Ruling 17: matched by argv, exactly as the form does.
  const arming = repeat !== null && "argv" in sub && repeat.length === sub.argv.length && repeat.every((x, k) => x === sub.argv[k]);

  // A save (or a move) can change the title under this row.
  useEffect(() => setDraft(step.title), [step.title]);
  // A changed value or step makes an old refusal out of date.
  useEffect(() => setRunError(null), [values, step]);

  const run = async () => {
    setRunError(null);
    const outcome = await runStep(index);
    if (typeof outcome === "object") setRunError(outcome.error);
  };

  const commitTitle = () => {
    const title = draft.replace(/\s+/g, " ").trim();
    // While a move or delete saves, this index may point at another step: drop the edit.
    if (locked || !title || title === step.title) {
      setDraft(step.title);
      return;
    }
    void useRunbook.getState().applyEdit((t) => renameStep(t, index, title));
  };

  return (
    <li aria-labelledby={headingId} className="grid gap-2.5 rounded-ctl border border-line p-3">
      <div className="flex items-center gap-3">
        <span id={headingId} className="shrink-0 text-[12px] text-faint">
          Step {n}
        </span>
        <input
          data-control="title"
          aria-label={`Step ${n} title`}
          value={draft}
          maxLength={200}
          readOnly={locked}
          autoComplete="off"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitTitle();
            } else if (e.key === "Escape" && draft !== step.title) {
              // The first Esc undoes the typing; the next one leaves the runbook.
              e.preventDefault();
              setDraft(step.title);
            }
          }}
          className={`min-w-0 flex-1 rounded-ctl border border-transparent bg-transparent px-1.5 py-0.5 font-medium text-fg ${
            locked ? "cursor-default" : "hover:border-line-strong focus:border-line-strong"
          }`}
        />
        {status && <span className="shrink-0 text-[12px] text-muted">{STATUS_TEXT[status]}</span>}
        {info?.blockedReason && (
          <span className="shrink-0 rounded-ctl bg-danger px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-on-danger">
            Blocked
          </span>
        )}
        {info && <RiskTag risk={info.risk} />}
      </div>
      {info?.blockedReason && (
        <p role="alert" className="text-[12px] text-danger">
          {info.blockedReason}
        </p>
      )}

      {forEach !== undefined && (
        <p className="text-[12px] text-muted">
          {`Runs once for each item in \${${forEach}} (${itemCount(items.length)})`}
        </p>
      )}
      {/* A loop's template is built without the list, so ${name} shows; each item has its own line below. */}
      <Preview built={stepBuilt(step, loaded.runbook, forEach === undefined ? values : { ...values, [forEach]: "" })} />

      {keeps.length > 0 && (
        <ul aria-label="Kept values" className="flex flex-wrap items-center gap-1.5">
          {keeps.map(([name, field]) => (
            <li key={name} className="flex items-center gap-1 rounded-ctl border border-line bg-sunken py-0.5 pr-1.5 pl-2 font-mono text-[12px] text-fg">
              <span>{`\${${name}} ← ${field}`}</span>
              {!readOnly && (
                <button
                  type="button"
                  disabled={locked}
                  aria-label={`Stop keeping \${${name}}`}
                  title={`Stop keeping \${${name}}`}
                  onClick={() => void useRunbook.getState().applyEdit((t) => removeKeep(t, index, name))}
                  className="rounded-ctl p-0.5 text-faint hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <X size={12} weight="regular" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {!readOnly && candidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12px] text-muted">Make a variable:</span>
          {candidates.map((j) => {
            const value = literalText(step.argv[j] ?? "");
            return (
              <button
                key={j}
                type="button"
                disabled={locked}
                onClick={() => onMake(j)}
                aria-label={`Make ${value} a variable`}
                title={`Make ${value} a variable`}
                className="flex max-w-[24ch] items-center gap-1 rounded-ctl border border-line-strong px-1.5 py-0.5 font-mono text-[12px] text-fg hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <BracketsCurly size={12} weight="regular" aria-hidden className="shrink-0 text-faint" />
                <span className="truncate">{value}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1">
        {!readOnly && (
          <>
            <button type="button" data-control="up" disabled={locked || index === 0} onClick={() => onMove(index - 1)} className={iconButton}>
              <ArrowUp size={14} weight="regular" aria-hidden />
              Move up
            </button>
            <button type="button" data-control="down" disabled={locked || index === count - 1} onClick={() => onMove(index + 1)} className={iconButton}>
              <ArrowDown size={14} weight="regular" aria-hidden />
              Move down
            </button>
          </>
        )}
        <label className="ml-2 flex items-center gap-1.5 text-[12px] text-fg" title={keeps.length > 0 ? KEEP_LOCK : undefined}>
          <input
            type="checkbox"
            checked={stopOnFailure || keeps.length > 0}
            disabled={locked || keeps.length > 0}
            aria-describedby={keeps.length > 0 ? lockId : undefined}
            onChange={(e) => {
              // Read now: the edit runs later, after React has reset this controlled box.
              const on = e.target.checked;
              if (locked) return;
              void useRunbook.getState().applyEdit((t) => setStopOnFailure(t, index, on));
            }}
            className="accent-accent"
          />
          Stop if this step fails
        </label>
        {keeps.length > 0 && (
          <span id={lockId} className="text-[12px] text-muted">
            {KEEP_LOCK}
          </span>
        )}
        {!readOnly && forEach === undefined && (
          <button type="button" disabled={locked} onClick={() => useRunbook.getState().requestKeep({ step: index })} className={iconButton}>
            <DownloadSimple size={14} weight="regular" aria-hidden />
            Keep from the result…
          </button>
        )}
        <span className="flex-1" />
        {forEach !== undefined && status === "running" && (
          <button type="button" disabled={loopStop} onClick={() => useRunbook.getState().stopLoop()} className={iconButton}>
            <Stop size={12} weight="regular" aria-hidden />
            {loopStop ? "Stopping after this item" : "Stop after this item"}
          </button>
        )}
        {!readOnly && (
          <button type="button" disabled={locked} onClick={onDelete} className={`${iconButton} hover:text-danger`}>
            <Trash size={14} weight="regular" aria-hidden />
            Delete step
          </button>
        )}
        <button
          type="button"
          disabled={runDisabled || info?.blockedReason !== undefined}
          title={info?.blockedReason}
          onClick={() => void run()}
          className={`flex items-center gap-1.5 rounded-ctl px-3 py-1 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-45 ${
            arming ? "bg-danger text-on-danger" : "bg-accent text-on-accent"
          }`}
        >
          <Play size={12} weight="regular" aria-hidden />
          {arming ? "Run again to confirm" : "Run"}
        </button>
      </div>
      <p aria-live="polite" className="text-[12px] text-warn empty:hidden">
        {note ?? ""}
      </p>
      {forEach !== undefined && loop && <LoopResult loop={loop} running={status === "running"} />}
      {forEach !== undefined && upcoming.length > 0 && status !== "running" && !sameAsRan && (
        <details open className="rounded-ctl border border-line bg-sunken px-3 py-2 text-[12px]">
          <summary className="cursor-pointer text-fg">{loop ? "Commands the next run will run" : "Commands this step will run"}</summary>
          <ol aria-label="Commands to run" className="mt-2 grid gap-1">
            {upcoming.map((line, k) => (
              <li key={k}>
                <code className="font-mono break-words text-muted">{line}</code>
              </li>
            ))}
          </ol>
        </details>
      )}
      {runError ? (
        <p role="alert" className="text-[12px] text-danger">
          {runError}
        </p>
      ) : (
        arming &&
        info && <p className="text-[12px] text-muted">This is a {info.risk}-risk command. Press Run again within 5 seconds to run it.</p>
      )}
    </li>
  );
}

/** A loop's last run: the counts, the failed items to copy, and (expanded) each item's command as it ran. */
function LoopResult({ loop, running }: { loop: LoopState; running: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const total = loop.items.length;
  const failed = loop.items.filter((_, k) => loop.results[k] === "failed");
  const done = loop.results.filter((r) => r === "done").length;
  const summary = running
    ? `${done} of ${total} done so far`
    : failed.length > 0
      ? `${failed.length} of ${total} failed`
      : done === total
        ? `All ${total} done`
        : `${done} of ${total} done`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(failed.join("\n"));
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // The clipboard can be blocked; the items stay on screen to select.
    }
  };
  return (
    <div className="grid gap-2 text-[12px]">
      <details className="rounded-ctl border border-line bg-sunken px-3 py-2">
        <summary className="cursor-pointer text-fg">{summary}</summary>
        <ol aria-label="Items" className="mt-2 grid gap-1">
          {loop.items.map((item, k) => {
            const result = loop.results[k] ?? "waiting";
            return (
              <li key={k} className="flex items-start gap-3">
                <code className="min-w-0 flex-1 font-mono break-words text-muted">{loop.displays[k] ?? item}</code>
                <span className={`shrink-0 ${result === "failed" ? "text-danger" : "text-muted"}`}>{ITEM_TEXT[result]}</span>
              </li>
            );
          })}
        </ol>
      </details>
      {failed.length > 0 && (
        <div className="flex items-start gap-3">
          <ul aria-label="Failed items" className="min-w-0 flex-1 font-mono text-danger">
            {failed.map((item, k) => (
              <li key={k} className="break-words">{item}</li>
            ))}
          </ul>
          <button type="button" onClick={() => void copy()} className={iconButton}>
            <Copy size={14} weight="regular" aria-hidden />
            {copied ? "Copied" : "Copy failed items"}
          </button>
        </div>
      )}
    </div>
  );
}
