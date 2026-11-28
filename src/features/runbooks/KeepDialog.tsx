import { type FormEvent, useEffect, useId, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { parse } from "yaml";
import { BookmarkSimple } from "@phosphor-icons/react";
import { requestsJson, tableArgs } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import type { LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { hadJson, parsedFor, ranInOtherContext } from "../results/capture";
import { isPlainObject, type JsonObject } from "../results/parse";
import { useResults } from "../results/store";
import { argvEqual, extractList, extractOne, isSecretField, suggestKeepName } from "./keep";
import { isValidName, ownVariable, RESERVED } from "./placeholders";
import { errorText, type KeepTarget, useRunbook } from "./store";
import { addJsonOutput, addKeep, NAME_RESERVED, NAME_RULE } from "./yamlEdit";

export const NO_FIELDS = "Bridge doesn't know what this command returns. Run it once, or type the field name.";
export const NEEDS_JSON = "This step must ask for JSON output first.";
export const DOT_KEY = "Bridge can't keep a field whose name contains a dot.";
const OTHER = "\u0000other";

export const CHANGED = "The value wasn't saved, because the runbook changed. Close this and try again.";
export const NEWER_RUN = "The table now shows a newer run. Use the button on that run.";
export const OTHER_CONTEXT = "That run was in a different context. Run the step again.";
export const SECRET_NOT_LIST = "A secret can't be a list.";
export const NO_JSON_RUN = "That run didn't return JSON. Run the step again, then keep the value from the new run.";

/** True when walking `path` through `node` passes a raw key that contains a dot, at any depth. */
function walksDotKey(node: unknown, path: string): boolean {
  if (!isPlainObject(node)) return false;
  for (const [key, child] of Object.entries(node as JsonObject)) {
    if (key === path) return key.includes(".");
    if (path.startsWith(`${key}.`)) {
      if (key.includes(".") || walksDotKey(child, path.slice(key.length + 1))) return true;
    }
  }
  return false;
}

/** Why a CLI can't give JSON for a command. Said plainly, never guessed around. */
const noJson = (cli: string) => `This version of ${cli} can't return JSON for this command. Update ${cli} to keep values from it.`;

/** The "Use this in later steps" dialog, opened by `keepRequest` (the Table's button, or a step). */
export function KeepDialog() {
  const runbook = useRunbook((s) => s.open);
  const target = useRunbook((s) => s.keepRequest);
  const requestKeep = useRunbook((s) => s.requestKeep);
  const open = target !== null && runbook !== null && !runbook.readOnly && runbook.runbook.steps[target.step] !== undefined;

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && requestKeep(null)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[10vh] left-1/2 max-h-[80vh] w-[min(480px,calc(100vw-48px))] -translate-x-1/2 overflow-auto rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          {open && (
            <Body
              key={`${runbook.slug}:${target.step}:${target.field ?? ""}:${target.runId ?? ""}`}
              loaded={runbook}
              target={target}
              onClose={() => requestKeep(null)}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type BodyProps = { loaded: LoadedRunbook; target: KeepTarget; onClose: () => void };

function Body({ loaded, target, onClose }: BodyProps) {
  const rb = loaded.runbook;
  const step = rb.steps[target.step];
  // The argv this dialog was opened against, captured once. `loaded` is the live runbook, so it can't serve.
  // Only the dialog's own "Show results as a table" moves it on, to the argv that edit wrote.
  const [openedArgv, setOpenedArgv] = useState(() => (step ? [...step.argv] : null));
  // The context this dialog opened in: a switch while it is open makes its run belong elsewhere.
  const [openedEpoch] = useState(() => useRunbook.getState().contextEpoch);
  const commandId = loaded.steps[target.step]?.commandId;
  const ids = useId();

  const command = useQuery({
    queryKey: ["command", commandId],
    queryFn: () => ipc.getCommand(commandId ?? ""),
    staleTime: Infinity,
    enabled: commandId !== undefined,
  });
  const schema = command.data;
  // Curated fields only when the command can be asked for JSON; an older CLI gets a plain sentence instead.
  const canAsk = commandId !== undefined && (!schema || tableArgs(schema) !== null);
  const curated = schema && canAsk ? (schema.resultFields ?? []) : [];

  const usePicker = target.field === undefined && curated.length > 0;
  const [pick, setPick] = useState<string | null>(null);
  const [typed, setTyped] = useState(target.field ?? "");
  const field = (usePicker && pick !== OTHER ? (pick ?? curated[0]!.name) : typed).trim();

  const [nameText, setNameText] = useState<string | null>(null);
  const name = nameText ?? (field ? suggestKeepName(field, rb) : "");
  const existing = name ? ownVariable(rb, name) : undefined;
  const [labelText, setLabelText] = useState<string | null>(null);
  const label = labelText ?? curated.find((f) => f.name === field)?.label ?? field;
  const [listChoice, setListChoice] = useState((target.rows ?? 0) > 1);
  const [secretChoice, setSecretChoice] = useState(false);
  const autoSecret = field !== "" && isSecretField(field);
  // A secret-looking field can't go into a new list, so the radios don't offer it.
  const list = existing ? existing.list === true : !autoSecret && listChoice;
  // An existing variable's secrecy is fixed, so the checkbox only appears for a new one.
  const secret = existing ? existing.secret === true : !list && (autoSecret || secretChoice);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsJson = step ? !requestsJson(step.argv) : false;
  // A raw key like "@odata.context" would be split into a path that doesn't exist.
  const rawDotKey =
    target.runId !== undefined && field.includes(".") && (parsedFor(target.runId) ?? []).some((row) => walksDotKey(row, field));
  // The same checks, in the same order, as checkName in yamlEdit.
  const nameProblem = name === "" ? null : !isValidName(name) ? NAME_RULE : RESERVED.includes(name) ? NAME_RESERVED : null;
  const noFieldsText = target.field === undefined && curated.length === 0 && schema ? (!canAsk && needsJson ? noJson(schema.cli) : NO_FIELDS) : null;
  const fieldDescribedBy = [noFieldsText ? `${ids}-field-note` : null, rawDotKey ? `${ids}-field-dot` : null, `${ids}-field-help`].filter(Boolean).join(" ");
  const listLocked = !existing && autoSecret;
  const disabled = busy || needsJson || field === "" || name === "" || nameProblem !== null || rawDotKey;

  /** True when the step in `text` still has `expected` as its argv. */
  const stepMatches = (text: string, expected: string[]) => {
    try {
      return argvEqual((parse(text) as RunbookFile).steps?.[target.step]?.argv, expected);
    } catch {
      return false;
    }
  };

  const turnOnJson = async () => {
    // The same step-identity check as Keep: the edit must land on the step this dialog was opened against.
    const current = useRunbook.getState().open;
    if (openedArgv === null || current?.slug !== loaded.slug || !argvEqual(current.runbook.steps[target.step]?.argv, openedArgv)) {
      setError(CHANGED);
      return;
    }
    try {
      addJsonOutput(current.text, target.step);
    } catch (err) {
      setError(errorText(err, "Couldn't turn on JSON output."));
      return;
    }
    setBusy(true);
    setError(null);
    const { applyEdit, clearSaveError } = useRunbook.getState();
    clearSaveError();
    const out: { written?: string[] } = {};
    await applyEdit((text) => {
      // A move or edit queued ahead may have changed which step sits here: write nothing then.
      if (!stepMatches(text, openedArgv)) return text;
      const next = addJsonOutput(text, target.step);
      out.written = (parse(next) as RunbookFile).steps?.[target.step]?.argv;
      return next;
    });
    const written = out.written;
    setBusy(false);
    const after = useRunbook.getState();
    if (after.saveError) {
      setError(after.saveError);
      after.clearSaveError();
      return;
    }
    // Keep compares against the argv this edit wrote, now that it is saved.
    if (written && after.open?.slug === loaded.slug && argvEqual(after.open.runbook.steps[target.step]?.argv, written)) {
      setOpenedArgv([...written]);
    } else {
      setError(CHANGED);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    // The step must still be the one this dialog was opened against, now and when the save runs.
    if (openedArgv === null) {
      setError(CHANGED);
      return;
    }
    let expected = openedArgv;
    // A run from another context (or a dialog opened before a switch) must never fill a value here.
    if (target.runId !== undefined && (ranInOtherContext(target.runId) || useRunbook.getState().contextEpoch !== openedEpoch)) {
      setError(OTHER_CONTEXT);
      return;
    }
    if (target.runId !== undefined) {
      const shown = useResults.getState().result;
      if (shown?.runId !== target.runId || !shown.source) {
        setError(NEWER_RUN);
        return;
      }
      expected = shown.source.argv;
    }
    const current = useRunbook.getState().open;
    const liveArgv = current?.slug === loaded.slug ? current.runbook.steps[target.step]?.argv : undefined;
    // The shown run predates this dialog's own "Show results as a table": the step is the same, the run has no JSON.
    if (target.runId !== undefined && !requestsJson(expected) && argvEqual(liveArgv, openedArgv) && requestsJson(openedArgv)) {
      setError(NO_JSON_RUN);
      return;
    }
    if (current?.slug !== loaded.slug || !argvEqual(liveArgv, expected)) {
      setError(CHANGED);
      return;
    }
    const def = { name, label: label.trim() || field, field, list, secret };
    // Checked here first, so a refusal shows in the dialog instead of dropping the edit queue.
    try {
      addKeep(current.text, target.step, def);
    } catch (err) {
      setError(errorText(err, "Couldn't keep this value."));
      return;
    }
    setBusy(true);
    setError(null);
    const { applyEdit, clearSaveError } = useRunbook.getState();
    clearSaveError();
    // A move or edit queued ahead may have changed which step sits here: write nothing then.
    await applyEdit((text) => (stepMatches(text, expected) ? addKeep(text, target.step, def) : text));
    const after = useRunbook.getState();
    setBusy(false);
    if (after.saveError) {
      setError(after.saveError);
      after.clearSaveError();
      return;
    }
    if (after.open?.slug !== loaded.slug || after.open.runbook.steps[target.step]?.keep?.[name] !== field) {
      setError(CHANGED);
      return;
    }
    // A test run is still in memory: fill the value now, the way the step's own run would.
    if (target.runId !== undefined) {
      const rows = parsedFor(target.runId);
      const why = rows === null && hadJson(target.runId) ? "notList" : undefined;
      const got = list ? extractList(rows, field, why) : extractOne(rows, field, why);
      if ("error" in got) {
        after.setStepNote(target.step, got.error);
        after.setStepStatus(target.step, "attention");
      } else {
        after.setValue(name, "items" in got ? got.items.join("\n") : got.value);
        // An older keep's "Needs attention" no longer applies: this run's value is in.
        if (after.stepNote[target.step] !== undefined || after.stepStatus[target.step] === "attention") {
          after.setStepNote(target.step, null);
          if (after.stepStatus[target.step] === "attention") after.setStepStatus(target.step, "done");
        }
      }
    }
    onClose();
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
          <BookmarkSimple size={16} weight="regular" aria-hidden className="text-faint" />
          Use this in later steps
        </Dialog.Title>
        <p className="mt-1 text-[12px] text-muted">
          Step {target.step + 1} keeps one part of its result. Later steps use it as{" "}
          <code className="font-mono text-fg">{`\${${name || "name"}}`}</code>.
        </p>
      </div>
      <div className="grid gap-4 p-4">
        {needsJson && (
          <div className="grid gap-2">
            <p className="text-warn">{NEEDS_JSON}</p>
            {canAsk && (
              <button
                type="button"
                onClick={() => void turnOnJson()}
                disabled={busy}
                className="w-fit rounded-ctl border border-line-strong px-2.5 py-1 text-fg hover:bg-sunken disabled:opacity-45"
              >
                Show results as a table
              </button>
            )}
          </div>
        )}

        <div className="grid gap-1.5">
          <label htmlFor={`${ids}-field`} className="text-fg">
            Field <span className="font-mono text-[12px] text-muted">(in the JSON result)</span>
          </label>
          {usePicker ? (
            <>
              <select
                id={`${ids}-field`}
                value={pick ?? curated[0]!.name}
                onChange={(e) => setPick(e.target.value)}
                aria-describedby={fieldDescribedBy}
                className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 text-fg"
              >
                {curated.map((f) => (
                  <option key={f.name} value={f.name}>{`${f.label} (${f.name})`}</option>
                ))}
                <option value={OTHER}>Another field…</option>
              </select>
              {pick === OTHER && (
                <input
                  aria-label="Field name"
                  aria-describedby={fieldDescribedBy}
                  value={typed}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setTyped(e.target.value)}
                  className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 font-mono text-fg"
                />
              )}
            </>
          ) : (
            <input
              id={`${ids}-field`}
              value={typed}
              autoFocus={target.field === undefined}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={fieldDescribedBy}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 font-mono text-fg"
            />
          )}
          {noFieldsText && <p id={`${ids}-field-note`} className="text-[12px] text-muted">{noFieldsText}</p>}
          {rawDotKey && <p id={`${ids}-field-dot`} className="text-[12px] text-danger">{DOT_KEY}</p>}
          <p id={`${ids}-field-help`} className="text-[12px] text-muted">The name in the step's JSON result, like EnvironmentId.</p>
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={`${ids}-name`} className="text-fg">
            Variable name <span className="font-mono text-[12px] text-muted">{`(\${${name || "name"}})`}</span>
          </label>
          <input
            id={`${ids}-name`}
            value={name}
            autoComplete="off"
            spellCheck={false}
            maxLength={40}
            aria-invalid={nameProblem !== null}
            aria-describedby={`${ids}-name-help`}
            onChange={(e) => {
              setNameText(e.target.value);
              setError(null);
            }}
            className={`rounded-ctl border bg-bg px-2.5 py-1.5 font-mono text-fg ${nameProblem ? "border-danger" : "border-line-strong"}`}
          />
          <p id={`${ids}-name-help`} className={`text-[12px] ${nameProblem ? "text-danger" : "text-muted"}`}>
            {nameProblem ?? (existing ? "This variable already exists, so Bridge fills it in." : "Type the name of an existing variable to fill that one in.")}
          </p>
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={`${ids}-label`} className="text-fg">Label</label>
          <input
            id={`${ids}-label`}
            value={existing ? (existing.label ?? name) : label}
            disabled={existing !== undefined}
            autoComplete="off"
            maxLength={200}
            onChange={(e) => setLabelText(e.target.value.replace(/[\r\n]+/g, " "))}
            className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 text-fg disabled:opacity-60"
          />
        </div>

        <fieldset className="grid gap-1.5" disabled={existing !== undefined} aria-describedby={listLocked ? `${ids}-list-note` : undefined}>
          <legend className="mb-1.5 text-fg">Keep as</legend>
          <label className="flex items-center gap-2 text-fg">
            <input type="radio" name={`${ids}-kind`} checked={!list} onChange={() => setListChoice(false)} className="accent-accent" />
            One value
          </label>
          <label className="flex items-center gap-2 text-fg">
            <input type="radio" name={`${ids}-kind`} checked={list} disabled={listLocked} onChange={() => setListChoice(true)} className="accent-accent" />
            A list (one item per row)
          </label>
          {listLocked && <p id={`${ids}-list-note`} className="text-[12px] text-muted">{SECRET_NOT_LIST}</p>}
        </fieldset>

        {!existing && (
          <div className="grid gap-1">
            <label className="flex items-center gap-2 text-fg">
              <input
                type="checkbox"
                checked={secret}
                disabled={autoSecret || list}
                aria-describedby={autoSecret || list ? `${ids}-secret-help ${ids}-secret-lock` : `${ids}-secret-help`}
                onChange={(e) => setSecretChoice(e.target.checked)}
                className="accent-accent"
              />
              Secret
            </label>
            <p id={`${ids}-secret-help`} className="text-[12px] text-muted">Bridge keeps it in memory only and masks it.</p>
            {(autoSecret || list) && (
              <p id={`${ids}-secret-lock`} className="text-[12px] text-muted">{autoSecret ? "This field looks like a secret, so it is always kept as one." : "A list can't be secret."}</p>
            )}
          </div>
        )}

        <p className="text-[12px] text-muted">This step will always stop the run if it fails, because later steps need its value.</p>

        <span className="sr-only" aria-live="polite">{busy ? "Saving…" : ""}</span>
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">
            Cancel
          </button>
          <button
            type="submit"
            disabled={disabled}
            className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            Keep
          </button>
        </div>
      </div>
    </form>
  );
}
