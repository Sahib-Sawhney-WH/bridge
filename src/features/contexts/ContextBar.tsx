import { useQuery } from "@tanstack/react-query";
import { GearSix } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import { ariaMod, modLabel } from "../../lib/platform";
import { useBridge } from "../../lib/store";
import { AzSegment } from "./AzSegment";
import { ContextSwitcher } from "./ContextSwitcher";
import { KubeSegment } from "./KubeSegment";
import { PacSegment } from "./PacSegment";
import { UpdateNotice } from "../settings/UpdateNotice";

export function ContextBar() {
  const context = useQuery({ queryKey: ["context"], queryFn: ipc.getContext, staleTime: 60_000 });
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  const openSettings = useBridge((s) => s.openSettings);
  const mod = modLabel();
  const aria = ariaMod();
  return (
    <header aria-label="Context" className="flex h-10 shrink-0 items-center gap-1 overflow-hidden border-b border-line bg-chrome px-2">
      <ContextSwitcher />
      <span className="h-4 w-px shrink-0 bg-line" aria-hidden />
      {context.isLoading && (
        <div className="flex shrink-0 gap-3 px-2" aria-label="Loading sign-in state">
          <div className="h-3.5 w-44 rounded-ctl bg-raised" />
          <div className="h-3.5 w-32 rounded-ctl bg-raised" />
        </div>
      )}
      {context.isError && (
        <span
          title={`Couldn't read sign-in state: ${String(context.error)}`}
          className="min-w-0 truncate px-2 text-[12px] text-danger"
        >
          Couldn't read sign-in state: {String(context.error)}
        </span>
      )}
      {context.data && (
        <>
          <AzSegment az={context.data.az} />
          <span className="h-4 w-px shrink-0 bg-line" aria-hidden />
          <PacSegment pac={context.data.pac} />
          {context.data.kube.state !== "missing" && (
            <>
              <span className="h-4 w-px shrink-0 bg-line" aria-hidden />
              <KubeSegment kube={context.data.kube} />
            </>
          )}
        </>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <UpdateNotice />
        <button
          type="button"
          aria-label={`Settings (${mod} ,)`}
          aria-keyshortcuts={`${aria}+Comma`}
          title={`Settings (${mod} ,)`}
          onClick={openSettings}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-ctl text-faint hover:bg-raised hover:text-muted"
        >
          <GearSix size={16} weight="regular" aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          className="flex h-7 shrink-0 items-center gap-2 whitespace-nowrap rounded-ctl px-2 text-[12px] text-faint hover:bg-raised hover:text-muted"
        >
          <span>Search commands</span>
          <kbd className="shrink-0 whitespace-nowrap rounded-ctl border border-line px-1.5 font-mono text-[12px]">{mod} K</kbd>
        </button>
      </div>
    </header>
  );
}
