import { type FormEvent, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListPlus, Plus } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { LoadedRunbook } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { Preview } from "../form/Preview";
import { type Capture, planCapture } from "./capture";
import { stepBuilt } from "./placeholders";
import { errorText, RUNBOOKS_KEY, useRunbook } from "./store";
import { addStep } from "./yamlEdit";

type Added = { slug: string; libraryId?: string; name: string; step: number };

/** Adds the captured step to a runbook the user picked, or to one they just created. Mounted once in App. */
export function AddToRunbookDialog() {
  const pending = useRunbook((s) => s.pending);
  const cancel = useRunbook((s) => s.cancelCapture);
  const open = pending !== null;

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && cancel()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[14vh] left-1/2 w-[min(520px,calc(100vw-48px))] -translate-x-1/2 overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          {pending && <Body capture={pending} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({ capture }: { capture: Capture }) {
  const queryClient = useQueryClient();
  const cancel = useRunbook((s) => s.cancelCapture);
  const list = useQuery({ queryKey: RUNBOOKS_KEY, queryFn: ipc.listRunbooks });
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Added | null>(null);
  const doneRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (added) doneRef.current?.focus();
  }, [added]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: RUNBOOKS_KEY });

  /** Saves straight to disk, for a runbook that isn't open in the view. */
  const addDirect = async (loaded: LoadedRunbook): Promise<Added> => {
    const text = addStep(loaded.text, planCapture(loaded.runbook, capture));
    const saved = loaded.libraryId
      ? await ipc.saveRunbook(loaded.slug, text, loaded.modified, loaded.libraryId)
      : await ipc.saveRunbook(loaded.slug, text, loaded.modified);
    refresh();
    return { slug: saved.slug, libraryId: saved.libraryId, name: saved.runbook.name, step: saved.runbook.steps.length };
  };

  const addTo = async (slug: string, libraryId?: string) => {
    setBusy(true);
    setError(null);
    try {
      const currentOpen = useRunbook.getState().open;
      const isSameOpen =
        currentOpen !== null &&
        !currentOpen.readOnly &&
        currentOpen.slug === slug &&
        (currentOpen.libraryId ?? "") === (libraryId ?? "");
      if (isSameOpen) {
        // The open view must see this edit, so it goes through the store's queue.
        const { applyEdit, clearSaveError } = useRunbook.getState();
        clearSaveError();
        await applyEdit((text) => {
          const latest = useRunbook.getState().open;
          if (!latest || latest.readOnly) throw new Error("The runbook was closed.");
          return addStep(text, planCapture(latest.runbook, capture));
        });
        const { saveError, open } = useRunbook.getState();
        if (saveError) {
          clearSaveError();
          throw new Error(saveError);
        }
        // The edit is skipped when another runbook was opened meanwhile; only this one counts.
        if (!open || open.slug !== slug || (open.libraryId ?? "") !== (libraryId ?? "")) {
          throw new Error("The runbook was closed.");
        }
        setAdded({ slug, libraryId, name: open.runbook.name, step: open.runbook.steps.length });
      } else {
        const fetched = libraryId ? await ipc.getRunbook(slug, libraryId) : await ipc.getRunbook(slug);
        setAdded(await addDirect(fetched));
      }
    } catch (e) {
      setError(errorText(e, "Something went wrong. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const made = await ipc.createRunbook(name.trim());
      refresh();
      setAdded(await addDirect(made));
    } catch (err) {
      setError(errorText(err, "Something went wrong. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const openIt = async () => {
    if (!added) return;
    try {
      await useRunbook.getState().openRunbook(added.slug, added.libraryId);
      cancel();
    } catch (e) {
      setError(errorText(e, "Something went wrong. Try again."));
    }
  };

  const writableRunbooks = (list.data?.runbooks ?? []).filter((r) => !r.readOnly);

  const preview = stepBuilt({ title: capture.title, argv: capture.argv }, { name: "", variables: capture.variables, steps: [] }, {});

  return (
    <div>
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
          <ListPlus size={16} weight="regular" aria-hidden className="text-faint" />
          Add to runbook
        </Dialog.Title>
        <p className="mt-1 text-[12px] text-muted">{capture.title}</p>
      </div>
      <div className="grid gap-3 p-4">
        <Preview built={preview} />
        <p aria-live="polite" className="text-fg empty:hidden">
          {added ? `Added to ${added.name} as step ${added.step}.` : ""}
        </p>
        {added ? (
          <>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => void openIt()} className="rounded-ctl border border-line-strong px-3 py-1.5 text-muted hover:text-fg">
                Open runbook
              </button>
              <button ref={doneRef} type="button" onClick={cancel} className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent">
                Done
              </button>
            </div>
          </>
        ) : (
          <>
            <p id="pick-runbook" className="text-[12px] text-muted">
              Pick a runbook to add this step to.
            </p>
            <ul aria-labelledby="pick-runbook" className="grid max-h-[30vh] gap-0.5 overflow-y-auto">
              {list.isError && <li className="px-2 py-2 text-danger">Couldn't load your runbooks.</li>}
              {writableRunbooks.map((r) => (
                <li key={`${r.libraryId ?? "personal"}-${r.slug}`}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void addTo(r.slug, r.libraryId)}
                    className="flex w-full items-baseline gap-3 rounded-ctl px-3 py-2 text-left hover:bg-bg focus:bg-bg disabled:opacity-45"
                  >
                    <span className="min-w-0 flex-1 truncate text-fg">{r.name}</span>
                    {r.libraryName && (
                      <span className="shrink-0 rounded-ctl border border-line-strong px-1.5 py-0.5 text-[11px] text-faint">
                        {r.libraryName}
                      </span>
                    )}
                    <span className="shrink-0 text-[12px] text-faint">{r.stepCount === 1 ? "1 step" : `${r.stepCount} steps`}</span>
                  </button>
                </li>
              ))}
              {list.data && writableRunbooks.length === 0 && (
                <li className="px-3 py-2 text-muted">
                  {list.data.runbooks.length > 0 ? "No editable runbooks yet (read-only libraries are hidden)." : "You have no runbooks yet."}
                </li>
              )}
            </ul>
            {creating ? (
              <form onSubmit={(e) => void create(e)} className="flex items-end gap-2">
                <label className="grid flex-1 gap-1 text-[12px] text-muted">
                  Name
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="h-8 rounded-ctl border border-line-strong bg-bg px-2 text-[13px] text-fg"
                  />
                </label>
                <button type="submit" disabled={busy || !name.trim()} className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45">
                  Create
                </button>
              </form>
            ) : (
              <button type="button" onClick={() => setCreating(true)} className="flex items-center gap-1.5 justify-self-start text-accent-fg hover:underline">
                <Plus size={14} weight="regular" aria-hidden />
                New runbook…
              </button>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
        {!added && (
          <div className="flex justify-end">
            <button type="button" onClick={cancel} className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
