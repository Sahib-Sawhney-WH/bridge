import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Play } from "@phosphor-icons/react";
import type { LoadedRunbook, RunbookStep } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { Preview } from "../form/Preview";
import { RiskTag } from "../guardrails/RiskTag";
import { keptBy, listItems } from "./keep";
import { stepBuilt, substitute } from "./placeholders";
import { loopDisplays, runAll } from "./run";
import { useRunbook } from "./store";

export const HIGH_RISK_TEXT = "This runbook has high-risk steps. Run it step by step.";
export const POLICY_BLOCKED_TEXT = "This runbook has steps blocked by your organization's policy.";

/** A stand-in for a kept value: an earlier step fills it in during the run, and the step's own check runs then. */
const KEPT_LATER = "kept";

/**
 * Why run all can't start, or null. Policy block and high risk first, then the first empty variable in step order.
 * Kept variables don't count (earlier steps fill them in); a typed list needs at least one item.
 */
export function runAllBlocked(open: LoadedRunbook, values: Record<string, string>): string | null {
  if (open.steps.some((s) => s.blockedReason !== undefined)) return POLICY_BLOCKED_TEXT;
  if (open.steps.some((s) => s.risk === "high")) return HIGH_RISK_TEXT;
  if (open.runbook.steps.length === 0) return "This runbook has no steps yet.";
  const ready: Record<string, string> = { ...values };
  const typedLists = new Map<string, string[]>();
  for (const [name, def] of Object.entries(open.runbook.variables)) {
    if (keptBy(open.runbook, name) !== null) {
      ready[name] = KEPT_LATER;
    } else if (def.list === true) {
      const raw = Object.hasOwn(values, name) ? (values[name] ?? "") : "";
      const items = listItems(raw);
      typedLists.set(name, items);
      ready[name] = items[0] ?? "";
    }
  }
  for (const step of open.runbook.steps) {
    const sub = substitute(step, open.runbook, ready);
    if ("error" in sub) return sub.error;
    // Also validate every remaining item of a typed list (e.g. a `-`-prefixed item after index 0).
    const forEach = step.forEach;
    if (forEach !== undefined) {
      const items = typedLists.get(forEach);
      if (items) {
        for (let k = 1; k < items.length; k++) {
          const itemSub = substitute(step, open.runbook, { ...ready, [forEach]: items[k]! });
          if ("error" in itemSub) return itemSub.error;
        }
      }
    }
  }
  return null;
}

type Props = { open: boolean; onClose: (ran: boolean) => void };

/**
 * A loop step as Run all will run it (final I1): its template, then the item count and every item's
 * masked command. A kept list is filled in by its keeping step during the run, so its items aren't
 * known yet; the step says where they come from instead of showing an old list.
 */
function LoopStep({ loaded, step, n, forEach, values }: { loaded: LoadedRunbook; step: RunbookStep; n: number; forEach: string; values: Record<string, string> }) {
  const keeper = keptBy(loaded.runbook, forEach);
  const template = <Preview built={stepBuilt(step, loaded.runbook, { ...values, [forEach]: "" })} />;
  if (keeper !== null) {
    return (
      <>
        {template}
        <p className="text-[12px] text-muted">
          {`Runs once for each item that step ${keeper + 1} keeps. Each item's command shows under step ${n} once step ${keeper + 1} has run.`}
        </p>
      </>
    );
  }
  const items = listItems(Object.hasOwn(values, forEach) ? (values[forEach] ?? "") : "");
  const lines = loopDisplays(step, loaded.runbook, forEach, items, values);
  return (
    <>
      {template}
      <p className="text-[12px] text-muted">{`Runs once for each of ${items.length} ${items.length === 1 ? "item" : "items"}:`}</p>
      <ol aria-label={`Step ${n} items`} className="grid gap-1 rounded-ctl border border-line bg-sunken px-3 py-2 text-[12px]">
        {lines.map((line, k) => (
          <li key={k}>
            <code className="font-mono break-words text-muted">{line}</code>
          </li>
        ))}
      </ol>
    </>
  );
}

/** Ruling 19: the one confirmation for run all. Lists every step; Run is the only way to start it. */
export function RunAllDialog({ open, onClose }: Props) {
  const loaded = useRunbook((s) => s.open);
  const values = useRunbook((s) => s.values);
  const running = useBridge((s) => s.run?.status === "running");
  const visible = open && loaded !== null;
  const [ran, setRan] = useState(false);
  const releaseRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!visible) return;
    setRan(false);
    const release = useBridge.getState().acquireModal();
    releaseRef.current = release;
    return () => {
      release();
      releaseRef.current = null;
    };
  }, [visible]);

  if (!loaded) return null;
  const blocked = runAllBlocked(loaded, values) ?? (running ? "A command is running. Wait for it to finish." : null);

  const run = () => {
    if (blocked) return;
    setRan(true);
    // Released before step 1, so run all's "a dialog was open" check sees no dialog.
    releaseRef.current?.();
    onClose(true);
    void runAll();
  };

  return (
    <Dialog.Root open={visible} onOpenChange={(o) => !o && onClose(false)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          // After Run, the view moves focus to "Stop after this step" itself.
          onCloseAutoFocus={(e) => ran && e.preventDefault()}
          className="fixed top-[10vh] left-1/2 flex max-h-[80vh] w-[min(640px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <div className="border-b border-line px-4 py-3">
            <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
              <Play size={16} weight="regular" aria-hidden className="text-faint" />
              Run all steps of {loaded.runbook.name}
            </Dialog.Title>
            <p className="mt-1 text-[12px] text-muted">
              You're about to run these steps in order. Run all stops at the first failed step unless that step says otherwise.
            </p>
          </div>
          <ol aria-label="Steps to run" className="grid min-h-0 gap-3 overflow-y-auto p-4">
            {loaded.runbook.steps.map((step, i) => (
              <li key={i} className="grid gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-[12px] text-faint">Step {i + 1}</span>
                  <span className="min-w-0 flex-1 truncate font-medium text-fg">{step.title}</span>
                  {loaded.steps[i]?.blockedReason && (
                    <span className="shrink-0 rounded-ctl bg-danger px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-on-danger">
                      Blocked
                    </span>
                  )}
                  {loaded.steps[i] && <RiskTag risk={loaded.steps[i].risk} />}
                </div>
                {loaded.steps[i]?.blockedReason && (
                  <p className="text-[12px] text-danger">{loaded.steps[i].blockedReason}</p>
                )}
                {step.forEach !== undefined ? (
                  <LoopStep loaded={loaded} step={step} n={i + 1} forEach={step.forEach} values={values} />
                ) : (
                  <Preview built={stepBuilt(step, loaded.runbook, values)} />
                )}
              </li>
            ))}
          </ol>
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
            {blocked && <span className="mr-auto min-w-0 text-[12px] text-muted">{blocked}</span>}
            <Dialog.Close className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">Cancel</Dialog.Close>
            <button
              type="button"
              autoFocus
              disabled={blocked !== null}
              title={blocked ?? undefined}
              onClick={run}
              className="flex items-center gap-1.5 rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Play size={14} weight="regular" aria-hidden />
              Run
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
