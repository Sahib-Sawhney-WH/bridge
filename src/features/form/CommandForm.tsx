import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { create } from "zustand";
import { CaretRight, ListPlus, Play, X } from "@phosphor-icons/react";
import { buildCommand, canShowTable, exampleToValues, formatForDisplay, tableArgs } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import type { ParamSchema } from "../../lib/schema";
import { modLabel } from "../../lib/platform";
import { useBridge } from "../../lib/store";
import { firstError, validate } from "../../lib/validate";
import { whatIfArgv, whatIfFor } from "../../lib/whatif";
import { gateAndRun } from "../guardrails/gateAndRun";
import { RiskTag } from "../guardrails/RiskTag";
import { canCapture, captureFromForm } from "../runbooks/capture";
import { useRunbook } from "../runbooks/store";
import { runInTerminal } from "../terminal/runInTerminal";
import { Field } from "./Field";
import { Preview } from "./Preview";
import { AUTOFOCUS_FLAG } from "./ResolverInput";

/** What the footer shows in red: a failed gate check, or which failed run the user has already moved past. */
const useFormStatus = create<{ gateError: string | null; dismissedRunId: string | null }>(() => ({
  gateError: null,
  dismissedRunId: null,
}));

/** Clears the inline error: the user edited a value or is running again. */
function dismissErrors() {
  const run = useBridge.getState().run;
  useFormStatus.setState({ gateError: null, dismissedRunId: run?.status === "failed" ? run.runId : null });
}

/** Only called from an explicit Run press or Ctrl+Enter. Never from selection or history. */
export async function runCurrentCommand(): Promise<void> {
  const { command, values, asTable, run, paletteOpen, modalOpen, confirm } = useBridge.getState();
  // While the palette or a context menu or dialog is open, the form's preview is behind it; never run unseen.
  if (!command || paletteOpen || modalOpen || run?.status === "running") return;
  // An open runbook covers the form, so its command is out of sight.
  if (useRunbook.getState().open) return;
  // A PROD or loop dialog is open: only its own Run button may start a run.
  if (confirm?.kind === "typeName" || confirm?.kind === "loop") return;
  if (Object.keys(validate(command, values)).length) return;
  dismissErrors();
  const built = buildCommand(command, values, { asTable });
  const outcome = await gateAndRun({
    built,
    commandId: command.id,
    isCurrent: () => {
      if (useRunbook.getState().open) return false;
      const now = useBridge.getState();
      if (now.command?.id !== command.id) return false;
      const argv = buildCommand(now.command, now.values, { asTable: now.asTable }).argv;
      return argv.length === built.argv.length && argv.every((x, i) => x === built.argv[i]);
    },
  });
  if (typeof outcome === "object") useFormStatus.setState({ gateError: outcome.error });
}

function groupOptional(params: ParamSchema[]): [string, ParamSchema[]][] {
  const groups = new Map<string, ParamSchema[]>();
  for (const p of params) {
    const g = p.group ?? "General";
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  // "General" first, "Deprecated" last.
  return [...groups.entries()].sort(([a], [b]) =>
    a === "General" ? -1 : b === "General" ? 1 : a === "Deprecated" ? 1 : b === "Deprecated" ? -1 : a.localeCompare(b),
  );
}

export function CommandForm() {
  const command = useBridge((s) => s.command);
  const values = useBridge((s) => s.values);
  const setValue = useBridge((s) => s.setValue);
  const selectCommand = useBridge((s) => s.selectCommand);
  const clearCommand = useBridge((s) => s.clearCommand);
  const running = useBridge((s) => s.run?.status === "running");
  const repeatConfirm = useBridge((s) => (s.confirm?.kind === "repeat" ? s.confirm : null));
  const repeatUntil = repeatConfirm?.until ?? null;
  const failedRun = useBridge((s) => (s.run?.status === "failed" ? s.run : null));
  const gateError = useFormStatus((s) => s.gateError);
  const dismissedRunId = useFormStatus((s) => s.dismissedRunId);
  const asTable = useBridge((s) => s.asTable);
  const setAsTable = useBridge((s) => s.setAsTable);
  const tableSwitchId = useId();
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);
  const [policyBlocked, setPolicyBlocked] = useState<string | null>(null);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const commandId = command?.id;
  const commandCli = command?.cli;
  const commandPathKey = command?.path.join("\0") ?? "";

  useEffect(() => {
    if (!commandId || !commandCli) {
      setPolicyBlocked(null);
      return;
    }
    let cancelled = false;
    const argv = commandPathKey ? [commandCli, ...commandPathKey.split("\0")] : [commandCli];
    Promise.resolve(ipc.commandBlock?.(commandId, argv) ?? null)
      .then((reason) => {
        if (!cancelled) setPolicyBlocked(reason ?? null);
      })
      .catch(() => {
        if (!cancelled) setPolicyBlocked(null);
      });
    return () => {
      cancelled = true;
    };
  }, [commandId, commandCli, commandPathKey]);

  // Keyboard flow (Ctrl+K, pick, type, Ctrl+Enter): a newly selected command focuses its first field.
  useEffect(() => {
    if (!commandId) return;
    setTouched({});
    // Deferred one tick so it lands after the palette dialog hands focus back on close.
    const t = window.setTimeout(() => {
      const el = fieldsRef.current?.querySelector<HTMLElement>("input, select, textarea, [role=switch]");
      if (el) {
        // This focus comes from picking the command, which must never run a resolver.
        el.dataset[AUTOFOCUS_FLAG] = "1";
        el.focus();
      }
    }, 0);
    return () => window.clearTimeout(t);
  }, [commandId]);

  // Changing any value cancels a pending "Run again to confirm" and clears an inline error.
  useEffect(() => {
    const { confirm, setConfirm } = useBridge.getState();
    if (confirm?.kind === "repeat") setConfirm(null);
    dismissErrors();
  }, [values, asTable]);

  // The repeat window closes on its own after 5 seconds.
  useEffect(() => {
    if (repeatUntil === null) return;
    const t = window.setTimeout(() => {
      const { confirm, setConfirm } = useBridge.getState();
      if (confirm?.kind === "repeat" && confirm.until === repeatUntil) setConfirm(null);
    }, Math.max(0, repeatUntil - Date.now()));
    return () => window.clearTimeout(t);
  }, [repeatUntil]);

  const built = useMemo(() => (command ? buildCommand(command, values, { asTable }) : null), [command, values, asTable]);
  // What-if never gets `-o json`: its useful output is the formatted diff.
  const plain = useMemo(() => (command ? buildCommand(command, values) : null), [command, values]);
  const errors = useMemo(() => (command ? validate(command, values) : {}), [command, values]);
  if (!command || !built || !plain) return null;

  const arming =
    repeatConfirm !== null &&
    repeatConfirm.argv.length === built.argv.length &&
    repeatConfirm.argv.every((x, i) => x === built.argv[i]);
  const required = command.params.filter((p) => p.required);
  const optional = command.params.filter((p) => !p.required);
  const optionalSet = optional.filter((p) => values[p.name] !== undefined && values[p.name] !== "" && values[p.name] !== false).length;
  const blocked = firstError(command, errors);
  const whatIfId = whatIfFor(command.id);
  // A run of this command (or its what-if) that never started, e.g. refused by the PROD check.
  const runError =
    failedRun && failedRun.runId !== dismissedRunId && (failedRun.commandId === command.id || failedRun.commandId === whatIfId)
      ? (failedRun.error ?? null)
      : null;
  const error = policyBlocked ?? gateError ?? runError;
  const field = (p: ParamSchema) => (
    <Field
      key={p.name}
      param={p}
      value={values[p.name]}
      commandId={command.id}
      error={touched[p.name] ? errors[p.name] : undefined}
      onChange={(v) => {
        setValue(p.name, v);
        setTouched((t) => ({ ...t, [p.name]: true }));
      }}
    />
  );

  return (
    <section aria-label="Command form" className="flex h-full flex-col">
      <div ref={fieldsRef} className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base leading-snug font-semibold text-fg">{command.summary}</h2>
            <p className="mt-1 font-mono text-[12px] text-faint">
              {command.id}
              {command.status === "preview" && <span className="ml-2 font-sans text-warn">Preview</span>}
              {command.status === "experimental" && <span className="ml-2 font-sans text-warn">Experimental</span>}
              {command.status === "deprecated" && <span className="ml-2 font-sans text-warn">Deprecated</span>}
              <span className="ml-2">
                <RiskTag risk={command.risk} />
              </span>
              {policyBlocked && (
                <span className="ml-2 rounded-ctl bg-danger px-1.5 py-0.5 font-sans text-[11px] font-semibold tracking-wide text-on-danger">
                  Blocked by policy
                </span>
              )}
            </p>
          </div>
          <button type="button" onClick={clearCommand} aria-label="Close command" className="rounded-ctl p-1 text-faint hover:bg-raised hover:text-muted">
            <X size={16} weight="regular" />
          </button>
        </div>

        {command.description && (
          <div className="mt-3">
            <p className={`max-w-[65ch] whitespace-pre-line text-muted ${showAll ? "" : "line-clamp-3"}`}>{command.description}</p>
            {command.description.length > 220 && (
              <button type="button" onClick={() => setShowAll((s) => !s)} className="mt-1 text-[12px] text-accent-fg hover:underline">
                {showAll ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        )}

        {command.examples.length > 0 && (
          <Collapsible.Root className="mt-4">
            <Collapsible.Trigger className="group flex items-center gap-1.5 text-[12px] text-muted hover:text-fg">
              <CaretRight size={12} weight="regular" className="transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
              Examples
              <span className="text-faint">({command.examples.length})</span>
            </Collapsible.Trigger>
            <Collapsible.Content className="mt-2 grid gap-2">
              {command.examples.map((ex) => {
                const filled = exampleToValues(command, ex.command);
                return (
                  <div key={ex.command} className="rounded-ctl border border-line bg-sunken p-2.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-[12px] text-muted">{ex.title}</span>
                      {filled && (
                        <button type="button" onClick={() => selectCommand(command, filled)} className="shrink-0 text-[12px] text-accent-fg hover:underline">
                          Use this example
                        </button>
                      )}
                    </div>
                    <code className="mt-1 block font-mono text-[12px] break-words text-fg">{ex.command}</code>
                  </div>
                );
              })}
            </Collapsible.Content>
          </Collapsible.Root>
        )}

        {required.length > 0 && <div className="mt-6 grid gap-5">{required.map(field)}</div>}

        {optional.length > 0 && (
          <Collapsible.Root className="mt-6" defaultOpen={required.length === 0}>
            <Collapsible.Trigger className="group flex w-full items-center gap-1.5 border-t border-line pt-4 text-muted hover:text-fg">
              <CaretRight size={12} weight="regular" className="transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
              More options
              <span className="text-faint">({optional.length}{optionalSet ? `, ${optionalSet} set` : ""})</span>
            </Collapsible.Trigger>
            <Collapsible.Content className="mt-4 grid gap-6">
              {groupOptional(optional).map(([group, params]) => (
                <fieldset key={group} className="grid gap-5">
                  <legend className="mb-3 text-[12px] text-faint">{group}</legend>
                  {params.map(field)}
                </fieldset>
              ))}
            </Collapsible.Content>
          </Collapsible.Root>
        )}
      </div>

      <footer className="grid gap-3 border-t border-line bg-bg px-6 py-4">
        {canShowTable(command) && (
          <div className="flex items-center gap-2.5">
            <button
              id={tableSwitchId}
              type="button"
              role="switch"
              aria-checked={asTable}
              aria-labelledby={`${tableSwitchId}-label`}
              onClick={() => setAsTable(!asTable)}
              className={`relative h-5 w-9 shrink-0 rounded-full border ${asTable ? "border-accent bg-accent" : "border-line-strong bg-raised"}`}
            >
              <span className={`absolute top-0.5 left-0 h-3.5 w-3.5 rounded-full transition-transform motion-reduce:transition-none ${asTable ? "translate-x-[18px] bg-on-accent" : "translate-x-0.5 bg-faint"}`} />
            </button>
            <label id={`${tableSwitchId}-label`} htmlFor={tableSwitchId} className="text-fg">
              Show results as a table
            </label>
            <code className="font-mono text-[12px] text-faint">{tableArgs(command)?.join(" ")}</code>
          </div>
        )}
        <Preview built={built} />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void runCurrentCommand()}
            disabled={!!blocked || !!policyBlocked || running}
            className={`flex items-center gap-2 rounded-ctl px-3.5 py-1.5 font-medium disabled:cursor-not-allowed disabled:opacity-45 ${
              arming ? "bg-danger text-on-danger" : "bg-accent text-on-accent"
            }`}
          >
            <Play size={14} weight="regular" />
            {arming ? "Run again to confirm" : "Run"}
            <kbd className={`rounded-ctl px-1 font-mono text-[12px] ${arming ? "bg-on-danger/15" : "bg-on-accent/15"}`}>{modLabel()} ↵</kbd>
          </button>
          {whatIfId && (
            <button
              type="button"
              disabled={!!blocked || !!policyBlocked || running}
              onClick={() => {
                dismissErrors();
                if (useBridge.getState().confirm?.kind === "repeat") useBridge.getState().setConfirm(null);
                const argv = whatIfArgv(plain.argv);
                // Same kinds as `plain`, so secret values stay masked in the echoed command.
                void runInTerminal(argv, formatForDisplay({ ...plain, argv }), { commandId: whatIfId });
              }}
              className="rounded-ctl border border-line-strong px-3 py-1.5 text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
            >
              Preview changes <code className="ml-1 font-mono text-[12px] text-faint">what-if</code>
            </button>
          )}
          <button
            type="button"
            disabled={running || !canCapture(command, values)}
            onClick={() => useRunbook.getState().startCapture(captureFromForm(command, values, asTable))}
            className="flex items-center gap-1.5 rounded-ctl border border-line-strong px-3 py-1.5 text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ListPlus size={14} weight="regular" aria-hidden />
            Add to runbook
          </button>
          {!running && error ? (
            <span role="alert" className="min-w-0 truncate text-[12px] text-danger" title={error}>
              {error}
            </span>
          ) : (
            <span className="min-w-0 truncate text-[12px] text-muted">
              {running
                ? "A command is running. Stop it in the terminal to run another."
                : arming
                  ? `This is a ${command.risk}-risk command. Press Run again within 5 seconds to run it.`
                  : blocked}
            </span>
          )}
        </div>
      </footer>
    </section>
  );
}
