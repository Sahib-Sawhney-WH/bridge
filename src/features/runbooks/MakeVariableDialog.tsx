import { type FormEvent, useEffect, useId, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { BracketsCurly } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import { friendlyLabel } from "../../lib/labels";
import type { LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { flagBase, isValidName, ownVariable, RESERVED } from "./placeholders";
import { errorText, useRunbook } from "./store";
import { literalText, makeVariable, NAME_RESERVED, NAME_RULE, nameTaken, useVariable as swapInVariable } from "./yamlEdit";

/** The value chip that was clicked: a step and the index of a literal value in its argv. */
export type MakeTarget = { step: number; element: number };

/** `--vault-name` → `vault_name`, then `_2`, `_3` while reserved or already declared. */
function suggestName(flag: string, rb: RunbookFile): string {
  const base = flagBase(flag);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}_${n}`;
    if (!RESERVED.includes(name) && ownVariable(rb, name) === undefined) return name;
  }
}

/** The inline message for a name, or null when it can be used. Same wording as `makeVariable`. */
function nameProblem(name: string, rb: RunbookFile): string | null {
  if (!isValidName(name)) return NAME_RULE;
  if (RESERVED.includes(name.toLowerCase())) return NAME_RESERVED;
  if (ownVariable(rb, name) !== undefined) return nameTaken(name);
  return null;
}

type Props = {
  target: MakeTarget | null;
  /** `created` is true when the variable was saved; the view then moves focus itself. */
  onClose: (created: boolean) => void;
};

/** Ruling 15: turn a literal value into a variable, in this step or in every step with the same value. */
export function MakeVariableDialog({ target, onClose }: Props) {
  const runbook = useRunbook((s) => s.open);
  const open = target !== null && runbook !== null;
  const [created, setCreated] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCreated(false);
    return useBridge.getState().acquireModal();
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose(false)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          // The clicked chip is gone once the value became a variable; the view picks the next focus.
          onCloseAutoFocus={(e) => created && e.preventDefault()}
          className="fixed top-[14vh] left-1/2 w-[min(460px,calc(100vw-48px))] -translate-x-1/2 overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          {open && (
            <Body
              key={`${target.step}:${target.element}`}
              loaded={runbook}
              target={target}
              onCancel={() => onClose(false)}
              onCreated={() => {
                setCreated(true);
                onClose(true);
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type BodyProps = { loaded: LoadedRunbook; target: MakeTarget; onCancel: () => void; onCreated: () => void };

function Body({ loaded, target, onCancel, onCreated }: BodyProps) {
  const rb = loaded.runbook;
  const argv = rb.steps[target.step]?.argv ?? [];
  const flag = argv[target.element - 1] ?? "";
  const value = literalText(argv[target.element] ?? "");
  const commandId = loaded.steps[target.step]?.commandId;
  const ids = useId();
  const [name, setName] = useState(() => suggestName(flag, rb));
  const [label, setLabel] = useState(() => friendlyLabel(flag));
  const [everywhere, setEverywhere] = useState(true);
  const [asList, setAsList] = useState(false);
  // Empty means a new variable; otherwise the name of the existing one this value becomes.
  const [existing, setExisting] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The resolver comes from the step command's param for this flag (ruling 15).
  const command = useQuery({
    queryKey: ["command", commandId],
    queryFn: () => ipc.getCommand(commandId ?? ""),
    staleTime: Infinity,
    enabled: commandId !== undefined,
  });
  const param = command.data?.params.find((p) => p.name === flag || p.aliases.includes(flag));
  const resolver = param?.resolver;
  // Secret variables can only sit on secret flags; hide them for non-secret flags so the save never fails.
  const others = Object.entries(rb.variables).filter(([, def]) => !def.secret || param?.secret === true);

  const reuse = existing !== "";
  const problem = reuse ? null : nameProblem(name, rb);
  const disabled = busy || problem !== null || (!reuse && command.isLoading);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    const def = { name, label: label.trim() || name, everywhere, ...(asList ? { list: true } : {}), ...(!asList && resolver ? { resolver } : {}) };
    const change = (text: string) => (reuse ? swapInVariable(text, target.step, target.element, existing) : makeVariable(text, target.step, target.element, def));
    // Checked here first, so a refusal shows in the dialog instead of dropping the edit queue.
    try {
      change(loaded.text);
    } catch (err) {
      setError(errorText(err, "Couldn't make this a variable."));
      return;
    }
    setBusy(true);
    setError(null);
    const { applyEdit, clearSaveError, setValue } = useRunbook.getState();
    clearSaveError();
    await applyEdit(change);
    const after = useRunbook.getState();
    setBusy(false);
    if (after.saveError) {
      setError(after.saveError);
      after.clearSaveError();
      return;
    }
    // Success only when the same runbook is still open and the step now uses the variable.
    const used = reuse ? existing : name;
    const now = after.open;
    const saved = now?.slug === loaded.slug && ownVariable(now.runbook, used) !== undefined && now.runbook.steps[target.step]?.argv[target.element] === `\${${used}}`;
    if (!saved) {
      setError("The variable wasn't saved, because the runbook changed. Close this and try again.");
      return;
    }
    // A new variable starts with the value that was on the step (a list: its first item).
    if (!reuse) setValue(name, value);
    onCreated();
  };

  const nameError = problem && name !== "" ? problem : null;

  return (
    <form onSubmit={(e) => void submit(e)}>
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
          <BracketsCurly size={16} weight="regular" aria-hidden className="text-faint" />
          Make this a variable
        </Dialog.Title>
        <p className="mt-1 text-[12px] text-muted">
          <code className="font-mono text-fg">{flag} {value}</code> becomes <code className="font-mono text-fg">{`\${${reuse ? existing : name || "name"}}`}</code>
          {reuse ? "." : asList ? <>, with <code className="font-mono text-fg">{value}</code> as its first item.</> : <>, with <code className="font-mono text-fg">{value}</code> as its default.</>}
        </p>
      </div>
      <div className="grid gap-4 p-4">
        {others.length > 0 && (
          <div className="grid gap-1.5">
            <label htmlFor={`${ids}-existing`} className="text-fg">Or use an existing variable</label>
            <select
              id={`${ids}-existing`}
              value={existing}
              onChange={(e) => {
                setExisting(e.target.value);
                setError(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 text-fg"
            >
              <option value="">Make a new variable</option>
              {others.map(([n, def]) => (
                <option key={n} value={n}>{`${def.label || n} (\${${n}})`}</option>
              ))}
            </select>
          </div>
        )}
        {!reuse && (
        <>
        <div className="grid gap-1.5">
          <label htmlFor={`${ids}-name`} className="text-fg">Name</label>
          <input
            id={`${ids}-name`}
            value={name}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={40}
            aria-invalid={nameError !== null}
            aria-describedby={nameError ? `${ids}-name-error` : `${ids}-name-help`}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            className={`rounded-ctl border bg-bg px-2.5 py-1.5 font-mono text-fg ${nameError ? "border-danger" : "border-line-strong"}`}
          />
          {nameError ? (
            <p id={`${ids}-name-error`} className="text-[12px] text-danger">{nameError}</p>
          ) : (
            <p id={`${ids}-name-help`} className="text-[12px] text-muted">Steps use it as {`\${${name || "name"}}`}.</p>
          )}
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${ids}-label`} className="text-fg">Label</label>
          <input
            id={`${ids}-label`}
            value={label}
            autoComplete="off"
            maxLength={200}
            onChange={(e) => setLabel(e.target.value.replace(/[\r\n]+/g, " "))}
            className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 text-fg"
          />
        </div>
        <label className="flex items-center gap-2 text-fg">
          <input type="checkbox" checked={asList} onChange={(e) => setAsList(e.target.checked)} className="accent-accent" />
          A list: run this step once for each item
        </label>
        {!asList && (
          <label className="flex items-center gap-2 text-fg">
            <input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} className="accent-accent" />
            Use it in every step with this value
          </label>
        )}
        </>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">
            Cancel
          </button>
          <button
            type="submit"
            disabled={disabled}
            className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            {reuse ? "Use variable" : "Create"}
          </button>
        </div>
      </div>
    </form>
  );
}
