import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowCircleUp } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { popoverClass } from "../contexts/styles";
import { useRunbook } from "../runbooks/store";
import { errorText, UPDATE_KEY } from "./keys";

/** "Update available" in the context bar. Installs only when you click, and never during a run. */
export function UpdateNotice() {
  // App also fills this from the update://available event; this query covers a check that finished before it listened.
  const update = useQuery({ queryKey: UPDATE_KEY, queryFn: ipc.updateStatus });
  const queryClient = useQueryClient();
  const running = useBridge((s) => s.run?.status === "running");
  // Between Run all steps no single run is active, but a restart would still cut the runbook short.
  const runAllActive = useRunbook((s) => s.runAllState !== null && s.runAllState.message === null);
  const [open, setOpen] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = running || runAllActive;

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  if (!update.data) return null;
  const { version, notes } = update.data;

  const install = async () => {
    if (busy || installing) return;
    setInstalling(true);
    setError(null);
    try {
      await ipc.installUpdate();
    } catch (e) {
      setError(errorText(e, "Couldn't install the update. Try again later."));
      // A refusal may have dropped the update in the backend; re-read so a stale notice goes away.
      void queryClient.invalidateQueries({ queryKey: UPDATE_KEY });
    } finally {
      setInstalling(false);
    }
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setError(null);
      }}
    >
      <Popover.Trigger className="flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] text-accent-fg hover:bg-raised data-[state=open]:bg-raised">
        <ArrowCircleUp size={14} weight="regular" aria-hidden />
        Update available: {version}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} className={`${popoverClass} grid gap-3 p-3`}>
          <p className="text-fg">Bridge {version} is ready. Installing it closes Bridge, including the terminal session, and opens the new version.</p>
          {notes && <p className="max-h-40 overflow-y-auto text-[12px] whitespace-pre-wrap text-muted">{notes}</p>}
          {busy && <p className="text-[12px] text-muted">Wait for the current run to finish, then install.</p>}
          <p aria-live="polite" className={`text-[12px] empty:hidden ${error ? "text-danger" : "text-muted"}`}>
            {error ?? (installing ? "Downloading and checking the update…" : "")}
          </p>
          <button
            type="button"
            disabled={busy || installing}
            onClick={() => void install()}
            className="justify-self-end rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            Install and restart
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
