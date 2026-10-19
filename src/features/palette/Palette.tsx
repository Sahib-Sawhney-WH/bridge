import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClockCounterClockwise, ListPlus, MagnifyingGlass } from "@phosphor-icons/react";
import { formatCount } from "../../lib/format";
import { ipc } from "../../lib/ipc";
import type { CatalogStatus, HistoryEntry, IndexEntry } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CopyButton, INSTALL_COMMAND } from "../contexts/install";
import { RiskTag } from "../guardrails/RiskTag";
import { captureFromHistory } from "../runbooks/capture";
import { useRunbook } from "../runbooks/store";
import { openCommand } from "./openCommand";
import { groupByCli, prepareTargets, recentCommands, search } from "./search";

type Mode = "commands" | "history";
type Item = { kind: "command"; entry: IndexEntry } | { kind: "history"; entry: HistoryEntry };

function relativeDate(ts: number, now = Date.now()): string {
  const days = Math.max(0, Math.floor((startOfDay(now) - startOfDay(ts)) / 86_400_000));
  if (days === 0) return "updated today";
  if (days === 1) return "updated yesterday";
  return `updated ${days} days ago`;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

function statusLine(s: CatalogStatus): string {
  switch (s.state) {
    case "ready": {
      const base = `${s.cli} ${s.version ?? ""} · ${formatCount(s.commands)} commands`;
      return s.generatedAt ? `${base} · ${relativeDate(s.generatedAt)}` : base;
    }
    case "building":
      return s.commands ? `${s.cli}: updating catalog...` : `${s.cli}: building catalog...`;
    case "missing":
      return `${s.cli} not found`;
    case "error":
      return `${s.cli}: ${s.message ?? "catalog error"}`;
  }
}

function when(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function Palette() {
  const open = useBridge((s) => s.paletteOpen);
  const setOpen = useBridge((s) => s.setPaletteOpen);
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<Mode>("commands");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const index = useQuery({ queryKey: ["index"], queryFn: ipc.searchIndex, staleTime: Infinity });
  const statuses = useQuery({ queryKey: ["catalogStatus"], queryFn: ipc.catalogStatus });
  const historyQuery = mode === "history" ? query.trim() : "";
  const history = useQuery({
    queryKey: ["history", historyQuery],
    queryFn: () => ipc.listHistory(historyQuery || null, 50),
    enabled: open,
  });
  const targets = useMemo(() => prepareTargets(index.data ?? []), [index.data]);

  const items: Item[] = useMemo(() => {
    if (mode === "history") return (history.data ?? []).map((entry) => ({ kind: "history", entry }));
    const found = query.trim() ? groupByCli(search(targets, query)) : recentCommands(history.data ?? [], index.data ?? [], 6);
    return found.map((entry) => ({ kind: "command", entry }));
  }, [mode, query, targets, history.data, index.data]);

  useEffect(() => setActive(0), [query, mode]);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setMode("commands");
    }
  }, [open]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (item: Item | undefined) => {
    if (!item) return;
    if (item.kind === "command") await openCommand(queryClient, item.entry.id);
    else if (item.entry.commandId) await openCommand(queryClient, item.entry.commandId, item.entry.argv);
  };

  /** Alt+Enter and the row button: turn a past run into a runbook step. Never runs anything. */
  const capture = (item: Item | undefined) => {
    if (!item || item.kind !== "history" || !item.entry.commandId) return;
    const summary = (index.data ?? []).find((c) => c.id === item.entry.commandId)?.summary ?? null;
    useRunbook.getState().startCapture(captureFromHistory(item.entry, summary));
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && e.altKey) {
      e.preventDefault();
      if (mode === "history") capture(items[active]);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(a + 1, items.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      void choose(items[active]);
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      setMode((m) => (m === "commands" ? "history" : "commands"));
    }
  };

  const heading = mode === "history" ? "History" : query.trim() ? "Results" : "Recent";
  const empty =
    mode === "history"
      ? query.trim()
        ? "No past runs match. Try part of a command, like \"keyvault\"."
        : "Nothing has run yet. Commands you run appear here, with secrets removed."
      : query.trim()
        ? "No commands match. Try different words, like \"list resource groups\"."
        : "Type what you want to do, like \"create a storage account\" or \"list environments\".";

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-label="Command palette"
          className="fixed top-[12vh] left-1/2 flex max-h-[70vh] w-[min(680px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <Dialog.Title className="sr-only">Search commands</Dialog.Title>
          <div className="flex items-center gap-3 border-b border-line px-4">
            {mode === "history" ? <ClockCounterClockwise size={16} className="text-faint" /> : <MagnifyingGlass size={16} className="text-faint" />}
            <input
              autoFocus
              onKeyDown={onKeyDown}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={mode === "history" ? "Search what you've run" : "What do you want to do?"}
              aria-label={mode === "history" ? "Search history" : "Search commands"}
              aria-controls="palette-results"
              aria-keyshortcuts={mode === "history" ? "Alt+Enter" : undefined}
              aria-activedescendant={items.length ? `palette-item-${active}` : undefined}
              className="h-12 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-faint"
            />
            <div role="tablist" aria-label="Search in" className="flex rounded-ctl border border-line p-0.5 text-[12px]">
              {(["commands", "history"] as const).map((m) => (
                <button
                  key={m}
                  role="tab"
                  type="button"
                  aria-selected={mode === m}
                  onClick={() => setMode(m)}
                  className={`rounded-ctl px-2 py-0.5 capitalize ${mode === m ? "bg-bg text-fg" : "text-faint hover:text-muted"}`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          <div className="px-4 pt-3 pb-1 text-[12px] text-faint">{heading}</div>
          <ul id="palette-results" ref={listRef} role="listbox" aria-label={heading} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {items.length === 0 && <li className="px-2 py-6 text-center text-muted">{empty}</li>}
            {items.map((item, i) => {
              const selected = i === active;
              const key = item.kind === "command" ? item.entry.id : String(item.entry.id);
              const prev = items[i - 1];
              const showGroup =
                mode === "commands" && !!query.trim() && item.kind === "command" && (prev?.kind !== "command" || prev.entry.cli !== item.entry.cli);
              return (
                <Fragment key={key}>
                {showGroup && item.kind === "command" && (
                  <li role="presentation" className="px-3 pt-2 pb-1 text-[12px] text-faint">{item.entry.cli === "az" ? "Azure CLI (az)" : "Power Platform CLI (pac)"}</li>
                )}
                <li
                  id={`palette-item-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={selected}
                  onMouseMove={() => setActive(i)}
                  onClick={() => void choose(item)}
                  className={`flex cursor-default items-baseline gap-4 rounded-ctl px-3 py-2 ${selected ? "bg-bg" : ""}`}
                >
                  {item.kind === "command" ? (
                    <>
                      <span className="min-w-0 flex-1 truncate text-fg">{item.entry.summary}</span>
                      {item.entry.status === "preview" && <span className="text-[12px] text-warn">Preview</span>}
                      <RiskTag risk={item.entry.risk} />
                      <span className="shrink-0 font-mono text-[12px] text-faint">{item.entry.id}</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{item.entry.argv.join(" ")}</span>
                      <HistoryContext context={item.entry.context} />
                      {item.entry.commandId && (
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label="Add to runbook"
                          title="Add to runbook (Alt+Enter)"
                          onClick={(e) => {
                            e.stopPropagation();
                            capture(item);
                          }}
                          className="shrink-0 rounded-ctl p-1 text-faint hover:bg-raised hover:text-muted"
                        >
                          <ListPlus size={14} weight="regular" aria-hidden />
                        </button>
                      )}
                      <span className={`shrink-0 text-[12px] ${item.entry.exitCode === 0 ? "text-faint" : "text-danger"}`}>
                        {item.entry.exitCode === 0 ? when(item.entry.ts) : `exit ${item.entry.exitCode ?? "?"}`}
                      </span>
                    </>
                  )}
                </li>
                </Fragment>
              );
            })}
          </ul>
          <footer className="flex items-center gap-4 border-t border-line px-4 py-2 text-[12px] text-faint">
            {(statuses.data ?? []).map((s) => (
              <span key={s.cli} className={s.state === "error" || s.state === "missing" ? "text-warn" : undefined} title={s.skipped.length ? `${s.skipped.length} groups skipped:\n${s.skipped.slice(0, 20).join("\n")}` : undefined}>
                {statusLine(s)}
              </span>
            ))}
            {mode === "history" && <span>Alt+Enter adds to a runbook</span>}
            <span className="ml-auto">Tab switches to {mode === "commands" ? "history" : "commands"}</span>
          </footer>
          {(statuses.data ?? []).filter((s) => s.state === "missing").map((s) => (
            <div key={`install-${s.cli}`} className="flex items-center gap-2 border-t border-line px-4 py-2 text-[12px]">
              <span className="text-muted">Install {s.cli}:</span>
              <code className="font-mono text-fg">{INSTALL_COMMAND[s.cli]}</code>
              <span className="ml-auto"><CopyButton text={INSTALL_COMMAND[s.cli]} /></span>
            </div>
          ))}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The context a run happened in. Older rows have none, so everything is narrowed. */
function HistoryContext({ context }: { context: Record<string, unknown> }) {
  const name = typeof context.contextName === "string" && context.contextName ? context.contextName : null;
  const rb = context.runbook;
  const tag =
    rb && typeof rb === "object" && "name" in rb && "step" in rb && typeof rb.name === "string" && typeof rb.step === "number"
      ? `${rb.name} · step ${rb.step}`
      : null;
  if (!name && !tag) return null;
  return (
    <>
      {tag && <span className="max-w-[12rem] shrink-0 truncate text-[12px] text-faint">{tag}</span>}
      {name && <span className="max-w-[10rem] shrink-0 truncate text-[12px] text-faint">{name}</span>}
      {context.production === true && (
        <span className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">PROD</span>
      )}
    </>
  );
}
