import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CloudSlash, Warning } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { PacState } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { runInTerminal } from "../terminal/runInTerminal";
import { CopyButton, installCommand } from "./install";
import { popoverClass, segmentClass } from "./styles";

export function PacSegment({ pac }: { pac: PacState }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [env, setEnv] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useBridge((s) => s.run?.status === "running");
  const missingProfile = useBridge((s) => s.pacProfileMissing);
  const profiles = useQuery({ queryKey: ["pacProfiles"], queryFn: ipc.listPacProfiles, enabled: open && pac.state !== "missing" });

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["context"] });
    void queryClient.invalidateQueries({ queryKey: ["pacProfiles"] });
  };
  const act = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      refresh();
      setOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const signIn = (argv: string[]) => {
    if (running) return;
    setOpen(false);
    void runInTerminal(argv, argv.join(" "), { afterExit: refresh });
  };

  // The context names a profile Bridge couldn't select, so pac still points at the previous one.
  const missing = pac.state !== "missing" && missingProfile !== null ? `Profile '${missingProfile}' not found` : null;
  const label =
    missing ??
    (pac.state === "signedIn" ? pac.environmentName ?? "No environment" : pac.state === "signedOut" ? "Signed out" : "Power Platform CLI not found");

  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setError(null);
      }}
    >
      <Popover.Trigger aria-label={`Power Platform: ${label}`} title={`Power Platform: ${label}`} className={segmentClass}>
        {missing ? (
          <>
            <Warning size={14} className="shrink-0 text-warn" />
            <span className="truncate text-warn">{missing}</span>
          </>
        ) : pac.state === "signedIn" ? (
          <>
            <span className="shrink-0 text-muted">Environment</span>
            <span className="min-w-0 truncate text-fg">{label}</span>
          </>
        ) : (
          <>
            <CloudSlash size={14} className="shrink-0 text-warn" />
            {pac.state === "signedOut" && <span className="shrink-0 text-muted">Power Platform</span>}
            <span className="truncate text-warn">{label}</span>
          </>
        )}
        <CaretDown size={12} className="shrink-0 text-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className={popoverClass}>
          {pac.state === "missing" ? (
            <div className="grid gap-2 p-3">
              <p className="text-muted">Install the Power Platform CLI, then restart Bridge.</p>
              <div className="flex items-center gap-3">
                <code className="min-w-0 flex-1 rounded-ctl bg-sunken px-2 py-1.5 font-mono text-[12px]">{installCommand("pac")}</code>
                <CopyButton text={installCommand("pac")} />
              </div>
            </div>
          ) : (
            <>
              <div className="p-1">
                {missing && <p className="px-2.5 pt-2 text-[12px] text-warn">{missing}. Choose another profile below.</p>}
                <p className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Profiles</p>
                {profiles.isError && (
                  <p role="alert" className="px-2.5 py-1.5 text-[12px] text-danger">Couldn't load your profiles: {String(profiles.error)}</p>
                )}
                {(profiles.data ?? []).length === 0 && !profiles.isLoading && !profiles.isError && (
                  <p className="px-2.5 py-1.5 text-muted">No profiles yet. Sign in to create one.</p>
                )}
                {(profiles.data ?? []).map((p) => (
                  <button
                    key={p.index}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await ipc.selectPacProfile(p.index);
                        useBridge.getState().setPacProfileMissing(null);
                      })
                    }
                    className="flex w-full items-baseline gap-2 rounded-ctl px-2.5 py-1.5 text-left hover:bg-bg"
                  >
                    <span className="w-4">{p.active && <Check size={14} className="text-accent-fg" />}</span>
                    <span className="text-fg">{p.name ?? `Profile ${p.index}`}</span>
                    <span className="min-w-0 flex-1 truncate text-[12px] text-faint">{p.user}</span>
                  </button>
                ))}
              </div>
              {pac.state === "signedIn" && (
                <label className="grid gap-1 border-t border-line p-3 text-[12px] text-faint">
                  <span>Switch environment <code className="font-mono">--environment</code></span>
                  <input
                    value={env}
                    disabled={busy}
                    onChange={(e) => setEnv(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && env.trim() && void act(() => ipc.selectEnvironment(env.trim()))}
                    placeholder="Name, ID or URL, then press Enter"
                    className="rounded-ctl border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg focus:border-accent"
                  />
                </label>
              )}
              {error && <p role="alert" className="px-3 pb-2 text-[12px] text-danger">{error}</p>}
              <div className="flex gap-2 border-t border-line p-3">
                <button
                  type="button"
                  disabled={running}
                  title={running ? "Wait for the current run to finish" : undefined}
                  onClick={() => signIn(["pac", "auth", "create"])}
                  className="rounded-ctl bg-accent px-2.5 py-1 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Sign in
                </button>
                <button
                  type="button"
                  disabled={running}
                  title={running ? "Wait for the current run to finish" : undefined}
                  onClick={() => signIn(["pac", "auth", "create", "--deviceCode"])}
                  className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Sign in with a device code
                </button>
              </div>
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
