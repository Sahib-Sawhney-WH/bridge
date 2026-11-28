import { type FormEvent, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { type Confirm, useBridge } from "../../lib/store";

type Loop = Extract<Confirm, { kind: "loop" }>;

/**
 * The one confirmation for a high-risk "for each" loop. Lists every item's masked preview; in PROD
 * the user types the number of items. Run starts the loop; nothing runs per item without it. Mounted once in App.
 */
export function LoopConfirmDialog() {
  const confirm = useBridge((s) => s.confirm);
  const setConfirm = useBridge((s) => s.setConfirm);
  const open = confirm?.kind === "loop";
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && setConfirm(null)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[10vh] left-1/2 flex max-h-[80vh] w-[min(640px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          {open && <LoopBody confirm={confirm} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function LoopBody({ confirm }: { confirm: Loop }) {
  const contextName = useBridge((s) => s.activeContext?.name);
  const setConfirm = useBridge((s) => s.setConfirm);
  const [typed, setTyped] = useState("");
  const ok = !confirm.production || typed === String(confirm.count);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    setConfirm(null);
    confirm.onConfirm();
  };

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
          {confirm.production && (
            <span className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">PROD</span>
          )}
          <span className="min-w-0 truncate">{confirm.title}</span>
        </Dialog.Title>
        {confirm.production && contextName && <p className="mt-1 truncate text-[12px] text-muted">{contextName}</p>}
      </div>
      {/* Focusable, so a long list scrolls from the keyboard. */}
      <ol aria-label="Items" tabIndex={0} className="grid min-h-0 gap-1.5 overflow-y-auto p-4 focus-visible:outline-accent">
        {confirm.displays.map((d, k) => (
          <li key={k} className="flex items-baseline gap-2">
            <span className="w-8 shrink-0 text-right text-[12px] text-faint">{k + 1}</span>
            <code className="min-w-0 break-all font-mono text-[12px] text-fg">{d}</code>
          </li>
        ))}
      </ol>
      <div className="border-t border-line px-4 py-3">
        {confirm.production ? (
          <label className="grid gap-1 text-[12px] text-muted">
            <span>
              Type <strong className="font-mono text-fg">{confirm.count}</strong> (the number of items) to confirm
            </span>
            <input
              autoFocus
              autoComplete="off"
              spellCheck={false}
              inputMode="numeric"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              className="rounded-ctl border border-line-strong bg-bg px-2 py-1 font-mono text-[13px] text-fg focus:border-accent"
            />
          </label>
        ) : (
          <p className="text-[12px] text-muted">This is a high-risk step. Check every item before you run it.</p>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <Dialog.Close type="button" className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">
          Cancel
        </Dialog.Close>
        <button
          type="submit"
          disabled={!ok}
          className="rounded-ctl bg-danger px-2.5 py-1 font-medium text-on-danger disabled:cursor-not-allowed disabled:opacity-45"
        >
          Run
        </button>
      </div>
    </form>
  );
}
