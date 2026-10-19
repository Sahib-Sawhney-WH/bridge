import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, Stack } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { ContextDialog, refreshContexts } from "./ContextDialog";
import { popoverClass, segmentClass } from "./styles";

const itemClass =
  "flex w-full cursor-default items-center gap-2 rounded-ctl px-2.5 py-1.5 text-left outline-none data-[highlighted]:bg-bg";

function ProdBadge() {
  return <span className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">PROD</span>;
}

export function ContextSwitcher() {
  const queryClient = useQueryClient();
  const contexts = useQuery({ queryKey: ["contexts"], queryFn: ipc.listContexts });
  const active = useQuery({ queryKey: ["activeContext"], queryFn: ipc.activeContext });
  const running = useBridge((s) => s.run?.status === "running");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"new" | "edit" | null>(null);

  useEffect(() => {
    if (active.data) useBridge.getState().setActiveContext(active.data);
  }, [active.data]);

  if (active.isLoading) return <div className="mx-2 h-3.5 w-24 rounded-ctl bg-raised" aria-label="Loading contexts" />;
  if (!active.data) return <span className="px-2 text-[12px] text-danger">Couldn't read contexts: {String(active.error)}</span>;
  const current = active.data;

  const switchTo = async (id: string) => {
    setError(null);
    try {
      await ipc.switchContext(id);
      refreshContexts(queryClient);
      setOpen(false);
    } catch (err) {
      setError(String(err));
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
          disabled={running}
          title={running ? "Wait for the current run to finish" : undefined}
          aria-label={`Context: ${current.name}${current.production ? ", production" : ""}`}
          className={`${segmentClass} disabled:opacity-50 disabled:hover:bg-transparent`}
        >
          <Stack size={14} className="text-faint" />
          <span className="text-fg">{current.name}</span>
          {current.production && <ProdBadge />}
          <CaretDown size={12} className="text-faint" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="start" sideOffset={6} className={popoverClass}>
            <div className="p-1">
              <DropdownMenu.Label className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Contexts</DropdownMenu.Label>
              {contexts.isError && <p className="px-2.5 py-1 text-[12px] text-danger">Couldn't load your contexts: {String(contexts.error)}</p>}
              {(contexts.data ?? []).map((c) => (
                <DropdownMenu.Item
                  key={c.id}
                  onSelect={(e) => {
                    if (c.id === current.id) return;
                    e.preventDefault();
                    void switchTo(c.id);
                  }}
                  className={itemClass}
                >
                  <span className="w-4">{c.id === current.id && <Check size={14} className="text-accent-fg" />}</span>
                  <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
                  {c.production && <ProdBadge />}
                </DropdownMenu.Item>
              ))}
              {error && <p className="px-2.5 py-1 text-[12px] text-danger">{error}</p>}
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
      />
    </>
  );
}
