import { MagnifyingGlass } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc } from "../../lib/ipc";
import { modLabel } from "../../lib/platform";
import { useBridge } from "../../lib/store";
import { openCommand } from "../palette/openCommand";
import { recentCommands } from "../palette/search";
import { RunbookView } from "../runbooks/RunbookView";
import { useRunbook } from "../runbooks/store";
import { CommandForm } from "./CommandForm";

export function FormPane() {
  const command = useBridge((s) => s.command);
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  const queryClient = useQueryClient();
  const index = useQuery({ queryKey: ["index"], queryFn: ipc.searchIndex, staleTime: Infinity });
  const history = useQuery({ queryKey: ["history", ""], queryFn: () => ipc.listHistory(null, 50) });
  const openRunbook = useRunbook((s) => s.open);
  // An open runbook takes the pane; closing it (Esc) brings back the form as it was.
  if (openRunbook) return <RunbookView key={`${openRunbook.libraryId ?? ""}:${openRunbook.slug}`} />;
  // Keying by command.id resets per-command UI state (secret reveal toggles, collapsible sections, Show more).
  if (command) return <CommandForm key={command.id} />;
  const recent = recentCommands(history.data ?? [], index.data ?? [], 5);
  return (
    <section aria-label="Command form" className="flex h-full flex-col justify-center px-10">
      <h2 className="text-base font-semibold text-fg">What do you want to do?</h2>
      <p className="mt-1 max-w-[46ch] text-muted">
        Search across Azure, Power Platform, Kubernetes, and developer CLI commands. Bridge builds the form and shows the exact command before it runs.
      </p>
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="mt-5 flex w-full max-w-md items-center gap-3 rounded-ctl border border-line-strong bg-raised px-3 py-2.5 text-left text-muted hover:border-accent/60"
      >
        <MagnifyingGlass size={16} weight="regular" />
        <span className="flex-1">Search commands</span>
        <kbd className="rounded-ctl border border-line px-1.5 font-mono text-[12px] text-faint">{modLabel()} K</kbd>
      </button>
      {recent.length > 0 && (
        <div className="mt-8 max-w-md">
          <h3 className="mb-2 text-[12px] text-faint">Recent</h3>
          <ul className="grid gap-0.5">
            {recent.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => void openCommand(queryClient, e.id).catch(() => {})}
                  className="flex w-full items-baseline gap-3 rounded-ctl px-2 py-1.5 text-left hover:bg-raised"
                >
                  <span className="min-w-0 flex-1 truncate text-fg">{e.summary}</span>
                  <span className="shrink-0 font-mono text-[12px] text-faint">{e.id}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
