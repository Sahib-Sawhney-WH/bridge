import { type FormEvent, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { type Confirm, useBridge } from "../../lib/store";
import { Preview } from "../form/Preview";
import { runInTerminal } from "../terminal/runInTerminal";

type TypeName = Extract<Confirm, { kind: "typeName" }>;

/** The PROD confirmation for a high-risk command: type the resource name, then Run. Mounted once in App. */
export function ConfirmDialog() {
  const confirm = useBridge((s) => s.confirm);
  const setConfirm = useBridge((s) => s.setConfirm);
  const open = confirm?.kind === "typeName";
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && setConfirm(null)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[16vh] left-1/2 w-[min(520px,calc(100vw-48px))] -translate-x-1/2 overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          {open && <ConfirmBody confirm={confirm} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ConfirmBody({ confirm }: { confirm: TypeName }) {
  const activeContext = useBridge((s) => s.activeContext);
  const contextName = activeContext?.name;
  const setConfirm = useBridge((s) => s.setConfirm);
  const [typed, setTyped] = useState("");
  const matches = typed === confirm.expected;
  const showPolicyBadge = confirm.policyTriggered === true && !activeContext?.production;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!matches) return;
    setConfirm(null);
    void runInTerminal(confirm.argv, confirm.display, { commandId: confirm.commandId, confirmation: typed, runbook: confirm.runbook, afterExit: confirm.afterExit, source: confirm.source, onStart: confirm.onStart });
  };

  return (
    <form onSubmit={submit}>
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
          <span className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">
            {showPolicyBadge ? "POLICY" : "PROD"}
          </span>{" "}
          {contextName && <span className="min-w-0 truncate">· {contextName}</span>}
        </Dialog.Title>
      </div>
      <div className="grid gap-3 p-4">
        {confirm.policyReason && <p className="text-[12px] text-muted">{confirm.policyReason}</p>}
        <Preview built={confirm.built} />
        <label className="grid gap-1 text-[12px] text-muted">
          <span>
            Type <strong className="font-mono text-fg">{confirm.expected}</strong>{" "}
            {confirm.hint.startsWith("-") ? (
              <>
                (<code className="font-mono text-faint">{confirm.hint}</code>)
              </>
            ) : (
              `(the ${confirm.hint})`
            )}{" "}
            to confirm
          </span>
          <input
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="rounded-ctl border border-line-strong bg-bg px-2 py-1 font-mono text-[13px] text-fg focus:border-accent"
          />
        </label>
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <Dialog.Close className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">Cancel</Dialog.Close>
        <button
          type="submit"
          disabled={!matches}
          className="rounded-ctl bg-danger px-2.5 py-1 font-medium text-on-danger disabled:cursor-not-allowed disabled:opacity-45"
        >
          Run
        </button>
      </div>
    </form>
  );
}
