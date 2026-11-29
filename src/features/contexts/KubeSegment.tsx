import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CloudSlash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { KubeState } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { popoverClass, segmentClass } from "./styles";

/** Top-bar Kubernetes context switcher. Shown only when kubectl is installed (`state !== "missing"`). */
export function KubeSegment({ kube }: { kube: KubeState }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const contexts = useQuery({
    queryKey: ["kubeContexts"],
    queryFn: ipc.listKubeContexts,
    enabled: open && kube.state !== "missing",
  });

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  if (kube.state === "missing") return null;

  const label = kube.state === "active" ? kube.context : "No kube context";
  const select = async (name: string) => {
    setError(null);
    setBusy(true);
    try {
      await ipc.selectKubeContext(name);
      void queryClient.invalidateQueries({ queryKey: ["context"] });
      void queryClient.invalidateQueries({ queryKey: ["kubeContexts"] });
      setOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setError(null);
      }}
    >
      <Popover.Trigger aria-label={`Kubernetes: ${label}`} title={`Kubernetes: ${label}`} className={segmentClass}>
        {kube.state === "active" ? (
          <>
            <span className="shrink-0 text-muted">Cluster</span>
            <span className="min-w-0 truncate text-fg">{kube.context}</span>
          </>
        ) : (
          <>
            <CloudSlash size={14} weight="regular" aria-hidden className="shrink-0 text-warn" />
            <span className="shrink-0 text-muted">Kubernetes</span>
            <span className="truncate text-warn">{label}</span>
          </>
        )}
        <CaretDown size={12} weight="regular" aria-hidden className="shrink-0 text-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className={popoverClass}>
          <div className="p-1">
            <p className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Kubernetes contexts</p>
            {contexts.isLoading && <div className="mx-2.5 my-2 h-4 w-40 rounded-ctl bg-sunken" />}
            {contexts.isError && (
              <p role="alert" className="px-2.5 py-1.5 text-[12px] text-danger">Couldn't load Kubernetes contexts: {String(contexts.error)}</p>
            )}
            {(contexts.data ?? []).length === 0 && !contexts.isLoading && !contexts.isError && (
              <p className="px-2.5 py-1.5 text-[12px] text-muted">
                No Kubernetes contexts in this Bridge context. Run <code className="font-mono text-fg">az aks get-credentials</code> to add one.
              </p>
            )}
            {(contexts.data ?? []).map((c) => (
              <button
                key={c.name}
                type="button"
                disabled={busy}
                onClick={() => void select(c.name)}
                className="flex w-full items-baseline gap-2 rounded-ctl px-2.5 py-1.5 text-left hover:bg-bg disabled:opacity-45"
              >
                <span className="w-4">{c.current && <Check size={14} weight="regular" aria-hidden className="text-accent-fg" />}</span>
                <span className="text-fg">{c.name}</span>
                {(c.namespace ?? c.cluster) && (
                  <span className="min-w-0 flex-1 truncate text-[12px] text-faint">{c.namespace ?? c.cluster}</span>
                )}
              </button>
            ))}
            {error && <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">{error}</p>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
