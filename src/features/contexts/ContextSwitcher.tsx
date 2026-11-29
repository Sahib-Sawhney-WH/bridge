import { useEffect, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, Stack } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { AppContext } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { ContextDialog, refreshContexts } from "./ContextDialog";
import { popoverClass, segmentClass } from "./styles";

const itemClass =
  "flex w-full cursor-default items-center gap-2 rounded-ctl px-2.5 py-1.5 text-left outline-none data-[highlighted]:bg-bg";

function ProdBadge({ title }: { title?: string }) {
  return (
    <span title={title} className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">
      PROD
    </span>
  );
}

export function ContextSwitcher() {
  const queryClient = useQueryClient();
  const contexts = useQuery({ queryKey: ["contexts"], queryFn: ipc.listContexts });
  const active = useQuery({ queryKey: ["activeContext"], queryFn: ipc.activeContext });
  // Reads the cached live context (populated by ContextBar) without triggering an extra CLI probe.
  // Keeping `queryFn: ipc.getContext` with `enabled: false` (instead of `skipToken`) ensures
  // `invalidateQueries({ queryKey: ["context"] })` never fails with `Missing queryFn`.
  const liveContext = useQuery<AppContext>({
    queryKey: ["context"],
    queryFn: () => ipc.getContext(),
    staleTime: 60_000,
    enabled: false,
  });
  const running = useBridge((s) => s.run?.status === "running");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"new" | "edit" | null>(null);
  const [switching, setSwitching] = useState(false);
  // State updates are async; the ref stops a second pick in the same tick.
  const switchingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active.data) useBridge.getState().setActiveContext(active.data);
  }, [active.data]);

  // While the menu or the dialog is open, Ctrl+Enter must not run the form behind it.
  const modalActive = open || dialog !== null;
  useEffect(() => (modalActive ? useBridge.getState().acquireModal() : undefined), [modalActive]);

  if (active.isLoading) return <div className="mx-2 h-3.5 w-24 rounded-ctl bg-raised" aria-label="Loading contexts" />;
  if (!active.data) return <span className="px-2 text-[12px] text-danger">Couldn't read contexts: {String(active.error)}</span>;
  const current = active.data;
  const policyProduction = liveContext.data?.policyProduction === true;
  const effectiveProduction = current.production || policyProduction;

  const switchTo = async (id: string) => {
    if (switchingRef.current) return;
    switchingRef.current = true;
    setSwitching(true);
    setError(null);
    try {
      const result = await ipc.switchContext(id);
      useBridge.getState().setPacProfileMissing(result.pacProfileMissing);
      refreshContexts(queryClient);
      setOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
  };

  return (
    <>
      <DropdownMenu.Root
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (o) setError(null);
        }}
      >
        <DropdownMenu.Trigger
          ref={triggerRef}
          disabled={running}
          title={running ? "Wait for the current run to finish" : current.name}
          aria-label={`Context: ${current.name}${effectiveProduction ? ", production" : ""}`}
          className={`${segmentClass} shrink-0 max-w-48 disabled:opacity-50 disabled:hover:bg-transparent`}
        >
          <Stack size={14} className="shrink-0 text-faint" />
          <span className="truncate text-fg">{current.name}</span>
          {effectiveProduction && (
            <ProdBadge title={!current.production && policyProduction ? "Marked production by your organization's policy." : undefined} />
          )}
          <CaretDown size={12} className="shrink-0 text-faint" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="start" sideOffset={6} className={popoverClass}>
            <div className="p-1">
              <DropdownMenu.Label className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Contexts</DropdownMenu.Label>
              {contexts.isError && (
                <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">
                  Couldn't load your contexts: {String(contexts.error)}
                </p>
              )}
              <DropdownMenu.RadioGroup value={current.id}>
                {(contexts.data ?? []).map((c) => (
                  <DropdownMenu.RadioItem
                    key={c.id}
                    value={c.id}
                    disabled={switching}
                    onSelect={(e) => {
                      if (c.id === current.id) return;
                      // Keep the menu open until the switch settles, so an error can show here.
                      e.preventDefault();
                      void switchTo(c.id);
                    }}
                    className={`${itemClass} data-[disabled]:opacity-50`}
                  >
                    <span className="w-4">{c.id === current.id && <Check size={14} className="text-accent-fg" />}</span>
                    <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
                    {(c.production || (c.id === current.id && policyProduction)) && <ProdBadge />}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
              {switching && (
                <p role="status" className="px-2.5 py-1 text-[12px] text-muted">
                  Switching…
                </p>
              )}
              {error && (
                <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">
                  {error}
                </p>
              )}
            </div>
            <DropdownMenu.Separator className="h-px bg-line" />
            <div className="p-1">
              <DropdownMenu.Item onSelect={() => setDialog("new")} className={`${itemClass} text-muted data-[highlighted]:text-fg`}>
                <span className="w-4" />
                New context…
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => setDialog("edit")} className={`${itemClass} text-muted data-[highlighted]:text-fg`}>
                <span className="w-4" />
                <span className="min-w-0 flex-1 truncate">Edit '{current.name}'…</span>
              </DropdownMenu.Item>
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <ContextDialog
        mode={dialog ?? "new"}
        context={dialog === "edit" ? current : undefined}
        open={dialog !== null}
        onOpenChange={(o) => !o && setDialog(null)}
        returnFocusTo={triggerRef}
      />
    </>
  );
}
