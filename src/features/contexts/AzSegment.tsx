import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CloudSlash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { AzState } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { runInTerminal } from "../terminal/runInTerminal";
import { CopyButton, installCommand } from "./install";
import { popoverClass, segmentClass } from "./styles";

export function AzSegment({ az }: { az: AzState }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [tenant, setTenant] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useBridge((s) => s.run?.status === "running");
  const subs = useQuery({ queryKey: ["subscriptions"], queryFn: ipc.listSubscriptions, enabled: open && az.state === "signedIn" });

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["context"] });
    void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
  };
  const signIn = (base: string[]) => {
    if (running) return;
    const t = tenant.trim();
    const argv = t && !base.includes("--tenant") ? [...base, "--tenant", t] : base;
    setOpen(false);
    void runInTerminal(argv, argv.join(" "), { afterExit: refresh });
  };

  const label =
    az.state === "signedIn" ? az.subscriptionName : az.state === "signedOut" ? "Signed out" : "Azure CLI not found";

  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setError(null);
      }}
    >
      <Popover.Trigger
        aria-label={`Azure: ${label}`}
        title={az.state === "signedIn" ? `${az.tenantName ?? az.tenantId} / ${az.subscriptionName}` : `Azure: ${label}`}
        className={segmentClass}
      >
        {az.state === "signedIn" ? (
          <>
            <span className="min-w-0 truncate text-muted">{az.tenantName ?? az.tenantId.slice(0, 8)}</span>
            <span className="shrink-0 text-faint">/</span>
            <span className="min-w-0 truncate text-fg">{az.subscriptionName}</span>
          </>
        ) : (
          <>
            <CloudSlash size={14} className="shrink-0 text-warn" />
            {az.state === "signedOut" && <span className="shrink-0 text-muted">Azure</span>}
            <span className="truncate text-warn">{label}</span>
          </>
        )}
        <CaretDown size={12} className="shrink-0 text-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className={popoverClass}>
          {az.state === "missing" && (
            <div className="grid gap-2 p-3">
              <p className="text-muted">Install the Azure CLI, then restart Bridge.</p>
              <div className="flex items-center gap-3">
                <code className="min-w-0 flex-1 rounded-ctl bg-sunken px-2 py-1.5 font-mono text-[12px]">{installCommand("az")}</code>
                <CopyButton text={installCommand("az")} />
              </div>
            </div>
          )}
          {az.state === "signedIn" && (
            <div className="p-1">
              <p className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Signed in as {az.user}</p>
              {subs.isLoading && <div className="mx-2.5 my-2 h-4 w-40 rounded-ctl bg-sunken" />}
              {subs.isError && <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">Couldn't load your subscriptions: {String(subs.error)}</p>}
              {(subs.data ?? []).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (busy) return;
                    setError(null);
                    setBusy(true);
                    try {
                      await ipc.setSubscription(s.id);
                      refresh();
                      setOpen(false);
                    } catch (err) {
                      setError(String(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-ctl px-2.5 py-1.5 text-left hover:bg-bg disabled:opacity-45"
                >
                  <span className="w-4">{s.id === az.subscriptionId && <Check size={14} className="text-accent-fg" />}</span>
                  <span className="flex-1 text-fg">{s.name}</span>
                </button>
              ))}
              {error && <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">{error}</p>}
            </div>
          )}
          {az.state !== "missing" && (
            <div className="grid gap-2 border-t border-line p-3">
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={running}
                  title={running ? "Wait for the current run to finish" : undefined}
                  onClick={() => signIn(["az", "login"])}
                  className="rounded-ctl bg-accent px-2.5 py-1 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {az.state === "signedIn" ? "Sign in again" : "Sign in"}
                </button>
                <button
                  type="button"
                  disabled={running}
                  title={running ? "Wait for the current run to finish" : undefined}
                  onClick={() => signIn(["az", "login", "--use-device-code"])}
                  className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Sign in with a device code
                </button>
              </div>
              <label className="grid gap-1 text-[12px] text-faint">
                <span>Tenant <code className="font-mono">--tenant</code> (optional)</span>
                <input
                  value={tenant}
                  disabled={running}
                  onChange={(e) => setTenant(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && tenant.trim() && signIn(["az", "login"])}
                  placeholder="contoso.onmicrosoft.com"
                  className="rounded-ctl border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg focus:border-accent"
                />
              </label>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
