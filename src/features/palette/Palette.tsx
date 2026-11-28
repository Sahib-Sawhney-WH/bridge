import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowsClockwise, BookOpen, ClockCounterClockwise, DownloadSimple, Export, GearSix, ListPlus, MagnifyingGlass, Sparkle } from "@phosphor-icons/react";
import { formatCount } from "../../lib/format";
import { ipc } from "../../lib/ipc";
import { ariaMod, hasPrimaryMod, modLabel } from "../../lib/platform";
import type { AiSuggestResult, AiSuggestion, CatalogStatus, HistoryEntry, IndexEntry, RunbookSummary } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CLI_LABELS, CopyButton, CORE_CLIS, installCommand } from "../contexts/install";
import { popoverClass } from "../contexts/styles";
import { RiskTag } from "../guardrails/RiskTag";
import { captureFromHistory } from "../runbooks/capture";
import { searchRunbooks } from "../runbooks/search";
import { errorText, RUNBOOKS_KEY, useRunbook } from "../runbooks/store";
import { SETTINGS_KEY } from "../settings/keys";
import { openCommand } from "./openCommand";
import { groupByCli, prepareTargets, recentCommands, search } from "./search";

type Mode = "commands" | "history" | "runbooks";
type Item =
  | { kind: "command"; entry: IndexEntry }
  | { kind: "history"; entry: HistoryEntry }
  | { kind: "runbook"; entry: RunbookSummary }
  | { kind: "action"; id: "settings" };

/** Words that offer Settings. "update" is left out, so `az ... update` stays first on Enter. */
const SETTINGS_WORDS = ["settings", "theme", "dark", "light", "preferences"];
const offersSettings = (query: string): boolean => {
  const q = query.trim().toLowerCase();
  return q !== "" && SETTINGS_WORDS.some((w) => w.startsWith(q));
};

const MODES: Mode[] = ["commands", "history", "runbooks"];
const nextMode = (m: Mode): Mode => MODES[(MODES.indexOf(m) + 1) % MODES.length] ?? "commands";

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
      const head = s.version ? `${s.cli} ${s.version}` : s.cli;
      const count = s.commands === 1 ? "1 command" : `${formatCount(s.commands)} commands`;
      const base = `${head} · ${count}`;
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
  const [footerError, setFooterError] = useState<string | null>(null);
  const [refreshingLib, setRefreshingLib] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<AiSuggestResult | null>(null);
  const aiSeq = useRef(0);
  const refreshSeq = useRef(0);
  const aiPanelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Only fetched when the palette is open; `skipToken` avoids warnings in unit tests that don't mock getSettings.
  const settings = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: ipc.getSettings ? ipc.getSettings : skipToken,
    staleTime: 0,
    enabled: open,
  });
  const aiEnabled = Boolean(settings.data?.ai?.enabled && !settings.data?.aiLockedOff);

  const index = useQuery({ queryKey: ["index"], queryFn: ipc.searchIndex, staleTime: Infinity });
  const statuses = useQuery({ queryKey: ["catalogStatus"], queryFn: ipc.catalogStatus });
  const historyQuery = mode === "history" ? query.trim() : "";
  const history = useQuery({
    queryKey: ["history", historyQuery],
    queryFn: () => ipc.listHistory(historyQuery || null, 50),
    enabled: open,
  });
  const runbookList = useQuery({ queryKey: RUNBOOKS_KEY, queryFn: ipc.listRunbooks, enabled: open && mode === "runbooks" });
  const targets = useMemo(() => prepareTargets(index.data ?? []), [index.data]);

  const items: Item[] = useMemo(() => {
    if (mode === "history") return (history.data ?? []).map((entry) => ({ kind: "history", entry }));
    if (mode === "runbooks") {
      const matched = searchRunbooks(runbookList.data?.runbooks ?? [], query);
      // Keep library groups contiguous even during fuzzy search so headers never repeat.
      const order: string[] = [];
      const groups = new Map<string, RunbookSummary[]>();
      for (const entry of matched) {
        const k = entry.libraryId ?? "";
        if (!groups.has(k)) {
          order.push(k);
          groups.set(k, []);
        }
        groups.get(k)!.push(entry);
      }
      return order.flatMap((k) => (groups.get(k) ?? []).map((entry) => ({ kind: "runbook" as const, entry })));
    }
    const found = query.trim() ? groupByCli(search(targets, query)) : recentCommands(history.data ?? [], index.data ?? [], 6);
    const commands: Item[] = found.map((entry) => ({ kind: "command", entry }));
    // After the commands, so Enter on a query like "set" still opens the command.
    return offersSettings(query) ? [...commands, { kind: "action", id: "settings" }] : commands;
  }, [mode, query, targets, history.data, index.data, runbookList.data]);

  const clampedActive = items.length ? Math.min(active, items.length - 1) : 0;

  useEffect(() => setActive(0), [query, mode]);
  useEffect(() => {
    refreshSeq.current += 1;
    setFooterError(null);
  }, [mode, open]);
  useEffect(() => {
    aiSeq.current += 1;
    setAiLoading(false);
    setAiError(null);
    setAiResult(null);
  }, [query, mode, open]);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setMode("commands");
    }
  }, [open]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${clampedActive}"]`)?.scrollIntoView({ block: "nearest" });
  }, [clampedActive]);

  const choose = async (item: Item | undefined) => {
    if (!item) return;
    setFooterError(null);
    if (item.kind === "action") {
      useBridge.getState().openSettings();
    } else if (item.kind === "runbook") {
      // Opening only shows the runbook. Nothing runs.
      try {
        await useRunbook.getState().openRunbook(item.entry.slug, item.entry.libraryId);
        setOpen(false);
      } catch (e) {
        setFooterError(errorText(e, "Couldn't open that runbook."));
      }
    } else if (item.kind === "command") {
      try {
        await openCommand(queryClient, item.entry.id);
      } catch (e) {
        setFooterError(errorText(e, "Couldn't open that command."));
      }
    } else if (item.entry.commandId) {
      try {
        await openCommand(queryClient, item.entry.commandId, item.entry.argv);
      } catch (e) {
        setFooterError(errorText(e, "Couldn't open that command."));
      }
    }
  };

  const importFile = async () => {
    setFooterError(null);
    try {
      const loaded = await ipc.importRunbook();
      if (!loaded) return;
      void queryClient.invalidateQueries({ queryKey: RUNBOOKS_KEY });
      useRunbook.getState().showLoaded(loaded);
      setOpen(false);
    } catch (e) {
      setFooterError(errorText(e, "Couldn't import that file."));
    }
  };

  /** Alt+Enter and the row button: turn a past run into a runbook step. Never runs anything. */
  const capture = (item: Item | undefined) => {
    if (!item || item.kind !== "history" || !item.entry.commandId) return;
    const summary = (index.data ?? []).find((c) => c.id === item.entry.commandId)?.summary ?? null;
    useRunbook.getState().startCapture(captureFromHistory(item.entry, summary));
    setOpen(false);
  };

  const askAi = async () => {
    const prompt = query.trim();
    if (!aiEnabled || mode !== "commands" || !prompt || aiLoading) return;
    const seq = ++aiSeq.current;
    setAiLoading(true);
    setAiError(null);
    setAiResult(null);
    try {
      const res = await ipc.aiSuggest(prompt);
      if (seq !== aiSeq.current) return;
      setAiResult(res);
    } catch (e) {
      if (seq !== aiSeq.current) return;
      setAiError(errorText(e, "AI assist couldn't suggest a command."));
    } finally {
      if (seq === aiSeq.current) setAiLoading(false);
    }
  };

  const pickSuggestion = async (s: AiSuggestion) => {
    setFooterError(null);
    try {
      await openCommand(queryClient, s.commandId, undefined, s.values);
    } catch (e) {
      setFooterError(errorText(e, "Couldn't open that command."));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key.toLowerCase() === "o" && hasPrimaryMod(e) && !e.shiftKey) {
      e.preventDefault();
      if (mode === "runbooks") void importFile();
    } else if (e.key === "Enter" && e.shiftKey && aiEnabled && mode === "commands" && query.trim()) {
      e.preventDefault();
      void askAi();
    } else if (e.key === "Enter" && e.altKey) {
      e.preventDefault();
      if (mode === "history") capture(items[clampedActive]);
    } else if (e.key === "ArrowDown") {
      if (aiEnabled && mode === "commands" && aiResult && aiResult.suggestions.length > 0) {
        const firstCard = aiPanelRef.current?.querySelector<HTMLButtonElement>("[data-ai-card]");
        if (firstCard) {
          e.preventDefault();
          firstCard.focus();
          return;
        }
      }
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(a + 1, items.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      void choose(items[clampedActive]);
    } else if (e.key === "Tab" && !e.shiftKey) {
      if (aiEnabled && mode === "commands" && aiResult && aiResult.suggestions.length > 0) {
        const firstCard = aiPanelRef.current?.querySelector<HTMLButtonElement>("[data-ai-card]");
        if (firstCard) {
          e.preventDefault();
          e.stopPropagation();
          firstCard.focus();
          return;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      setMode(nextMode);
    }
  };

  const libraries = runbookList.data?.libraries ?? [];
  const hasLibraries = libraries.length > 0;
  const gitLibraries = libraries.filter((l) => l.isGitRepo && !l.missing);

  const refreshLibrary = async (id: string) => {
    if (refreshingLib) return;
    const seq = ++refreshSeq.current;
    setRefreshingLib(id);
    setFooterError(null);
    try {
      await ipc.refreshRunbookLibrary(id);
      void queryClient.invalidateQueries({ queryKey: RUNBOOKS_KEY });
      void queryClient.invalidateQueries({ queryKey: ["runbookLibraries"] });
    } catch (e) {
      if (seq === refreshSeq.current) setFooterError(errorText(e, "Couldn't refresh that library."));
    } finally {
      setRefreshingLib(null);
    }
  };

  const mod = modLabel();
  const aria = ariaMod();
  const skipped = runbookList.data?.skipped ?? [];
  const heading = mode === "history" ? "History" : mode === "runbooks" ? "Runbooks" : query.trim() ? "Results" : "Recent";
  const empty =
    mode === "runbooks"
      ? query.trim()
        ? "No runbooks match. Try part of a name or description."
        : "No runbooks yet. Use Add to runbook in the form, or import a YAML file."
      : mode === "history"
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
            {mode === "history" ? (
              <ClockCounterClockwise size={16} className="text-faint" />
            ) : mode === "runbooks" ? (
              <BookOpen size={16} className="text-faint" />
            ) : (
              <MagnifyingGlass size={16} className="text-faint" />
            )}
            <input
              ref={inputRef}
              autoFocus
              onKeyDown={onKeyDown}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={mode === "history" ? "Search what you've run" : mode === "runbooks" ? "Search runbooks" : "What do you want to do?"}
              aria-label={mode === "history" ? "Search history" : mode === "runbooks" ? "Search runbooks" : "Search commands"}
              aria-controls="palette-results"
              aria-keyshortcuts={
                mode === "history"
                  ? "Alt+Enter"
                  : mode === "runbooks"
                    ? `${aria}+O`
                    : aiEnabled
                      ? "Shift+Enter"
                      : undefined
              }
              aria-activedescendant={items.length ? `palette-item-${clampedActive}` : undefined}
              className="h-12 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-faint"
            />
            {aiEnabled && mode === "commands" && (
              <button
                type="button"
                disabled={aiLoading || !query.trim()}
                onClick={() => void askAi()}
                title="Ask AI (Shift+Enter)"
                className="flex shrink-0 items-center gap-1 rounded-ctl border border-line-strong px-2 py-1 text-[12px] text-fg hover:bg-bg disabled:opacity-45"
              >
                <Sparkle size={13} weight="regular" aria-hidden />
                {aiLoading ? "Thinking…" : "Ask AI"}
              </button>
            )}
            <div role="tablist" aria-label="Search in" className="flex rounded-ctl border border-line p-0.5 text-[12px]">
              {MODES.map((m) => (
                <button
                  key={m}
                  role="tab"
                  type="button"
                  aria-selected={mode === m}
                  onClick={() => {
                    setMode(m);
                    inputRef.current?.focus();
                  }}
                  className={`rounded-ctl px-2 py-0.5 capitalize ${mode === m ? "bg-bg text-fg" : "text-faint hover:text-muted"}`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          {aiEnabled && mode === "commands" && (aiLoading || aiError || aiResult) && (
            <section ref={aiPanelRef} aria-label="AI suggestions" className="border-b border-line bg-bg/60 px-4 py-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px] text-faint">
                <span className="flex items-center gap-1.5">
                  <Sparkle size={12} weight="regular" aria-hidden />
                  AI suggestions (pre-fills form only — never runs automatically)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    aiSeq.current += 1;
                    setAiLoading(false);
                    setAiError(null);
                    setAiResult(null);
                    inputRef.current?.focus();
                  }}
                  className="rounded-ctl px-1.5 py-0.5 text-[11px] text-muted hover:bg-raised hover:text-fg"
                >
                  Dismiss
                </button>
              </div>
              <div aria-live="polite" className="sr-only">
                {aiLoading
                  ? "Looking up matching catalog commands."
                  : aiResult
                    ? aiResult.suggestions.length > 0
                      ? `${aiResult.suggestions.length} AI ${aiResult.suggestions.length === 1 ? "suggestion" : "suggestions"} ready. Press Down arrow or Tab to select.`
                      : (aiResult.note ?? "No AI suggestions.")
                    : ""}
              </div>
              {aiLoading && <p className="text-[12px] text-muted">Looking up matching catalog commands…</p>}
              {aiError && (
                <p role="alert" className="text-[12px] text-danger">
                  {aiError}
                </p>
              )}
              {aiResult?.note && aiResult.suggestions.length === 0 && (
                <p className="text-[12px] text-muted">{aiResult.note}</p>
              )}
              {aiResult && aiResult.suggestions.length > 0 && (
                <div className="grid gap-1.5">
                  {aiResult.suggestions.map((s, idx) => {
                    const entries = Object.entries(s.values);
                    return (
                      <button
                        key={s.commandId}
                        type="button"
                        data-ai-card={idx}
                        onKeyDown={(e) => {
                          const cards = Array.from(
                            aiPanelRef.current?.querySelectorAll<HTMLButtonElement>("[data-ai-card]") ?? [],
                          );
                          if (e.key === "ArrowDown") {
                            e.preventDefault();
                            cards[idx + 1]?.focus();
                          } else if (e.key === "ArrowUp") {
                            e.preventDefault();
                            if (idx === 0) inputRef.current?.focus();
                            else cards[idx - 1]?.focus();
                          }
                        }}
                        onClick={() => void pickSuggestion(s)}
                        className="grid gap-1 rounded-ctl border border-line-strong bg-raised px-3 py-2 text-left hover:border-accent focus:border-accent"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[12px] font-medium text-fg">{s.commandId}</span>
                          <RiskTag risk={s.risk} />
                          {s.blockedReason && (
                            <span className="rounded-ctl bg-danger px-1.5 py-0.5 text-[11px] font-medium text-on-danger">
                              Blocked by policy
                            </span>
                          )}
                        </div>
                        <p className="text-[12px] text-muted">{s.explanation}</p>
                        {s.blockedReason && <p className="text-[11px] text-danger">{s.blockedReason}</p>}
                        {entries.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {entries.map(([k, v]) => (
                              <code key={k} className="rounded-ctl bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-fg">
                                {typeof v === "boolean" ? (v ? k : `${k}=false`) : `${k} ${v}`}
                              </code>
                            ))}
                          </div>
                        )}
                        {s.droppedFlags > 0 && (
                          <p className="text-[11px] text-warn">
                            Dropped {s.droppedFlags} unsupported {s.droppedFlags === 1 ? "flag" : "flags"}.
                          </p>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
          <div className="flex flex-wrap items-center gap-2 px-4 pt-3 pb-1 text-[12px] text-faint">
            <span>{heading}</span>
            {mode === "runbooks" &&
              gitLibraries.map((lib) => (
                <button
                  key={lib.id}
                  type="button"
                  disabled={refreshingLib !== null}
                  aria-label={`Refresh ${lib.name}`}
                  onClick={() => void refreshLibrary(lib.id)}
                  className="ml-auto flex items-center gap-1 rounded-ctl border border-line px-1.5 py-0.5 text-[11px] text-muted hover:bg-bg hover:text-fg disabled:opacity-45"
                >
                  <ArrowsClockwise size={12} weight="regular" aria-hidden />
                  {refreshingLib === lib.id ? `Refreshing ${lib.name}…` : `Refresh ${lib.name}`}
                </button>
              ))}
          </div>
          <ul id="palette-results" ref={listRef} role="listbox" aria-label={heading} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {items.length === 0 && <li role="presentation" className="px-2 py-6 text-center text-muted">{empty}</li>}
            {items.map((item, i) => {
              const selected = i === clampedActive;
              const key =
                item.kind === "action"
                  ? `action-${item.id}`
                  : item.kind === "command"
                    ? item.entry.id
                    : item.kind === "runbook"
                      ? `rb-${item.entry.libraryId ?? "personal"}-${item.entry.slug}`
                      : String(item.entry.id);
              const prev = items[i - 1];
              const showGroup =
                mode === "commands" && !!query.trim() && item.kind === "command" && (prev?.kind !== "command" || prev.entry.cli !== item.entry.cli);
              const showLibGroup =
                mode === "runbooks" &&
                hasLibraries &&
                item.kind === "runbook" &&
                (prev?.kind !== "runbook" || (prev.entry.libraryId ?? "") !== (item.entry.libraryId ?? ""));
              return (
                <Fragment key={key}>
                {showGroup && item.kind === "command" && (
                  <li role="presentation" className="px-3 pt-2 pb-1 text-[12px] text-faint">{CLI_LABELS[item.entry.cli]}</li>
                )}
                {showLibGroup && item.kind === "runbook" && (
                  <li role="presentation" className="px-3 pt-2 pb-1 text-[12px] text-faint">
                    {item.entry.libraryName ?? "Personal"}
                  </li>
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
                  {item.kind === "action" ? (
                    <>
                      <GearSix size={14} weight="regular" aria-hidden className="shrink-0 self-center text-faint" />
                      <span className="min-w-0 flex-1 truncate text-fg">Settings</span>
                      <kbd className="shrink-0 rounded-ctl border border-line px-1.5 font-mono text-[12px] text-faint">{mod} ,</kbd>
                    </>
                  ) : item.kind === "runbook" ? (
                    <>
                      <span className="min-w-0 flex-1 truncate">
                        <span className="text-fg">{item.entry.name}</span>
                        {item.entry.description && <span className="ml-3 text-muted">{item.entry.description}</span>}
                      </span>
                      {item.entry.readOnly && (
                        <span className="shrink-0 rounded-ctl border border-line-strong px-1.5 py-0.5 text-[11px] text-faint">Read-only</span>
                      )}
                      {item.entry.hasBlocked && (
                        <span className="shrink-0 rounded-ctl bg-danger px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-on-danger">
                          Blocked
                        </span>
                      )}
                      {item.entry.hasHighRisk && <RiskTag risk="high" />}
                      <span className="shrink-0 text-[12px] text-faint">{item.entry.stepCount === 1 ? "1 step" : `${item.entry.stepCount} steps`}</span>
                    </>
                  ) : item.kind === "command" ? (
                    <>
                      <span className="min-w-0 flex-1 truncate text-fg">{item.entry.summary}</span>
                      {item.entry.status === "preview" && <span className="text-[12px] text-warn">Preview</span>}
                      {item.entry.status === "experimental" && <span className="text-[12px] text-warn">Experimental</span>}
                      {item.entry.status === "deprecated" && <span className="text-[12px] text-warn">Deprecated</span>}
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
                      <span className={`shrink-0 text-[12px] ${item.entry.policyBlocked || item.entry.exitCode !== 0 ? "text-danger" : "text-faint"}`}>
                        {item.entry.policyBlocked
                          ? "blocked"
                          : item.entry.exitCode === 0
                            ? when(item.entry.ts)
                            : `exit ${item.entry.exitCode ?? "?"}`}
                      </span>
                    </>
                  )}
                </li>
                </Fragment>
              );
            })}
          </ul>
          <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2 text-[12px] text-faint">
            {(statuses.data ?? [])
              .filter((s) => CORE_CLIS.includes(s.cli) || s.state !== "missing")
              .map((s) => (
                <span key={s.cli} className={s.state === "error" || s.state === "missing" ? "text-warn" : undefined} title={s.skipped.length ? `${s.skipped.length} groups skipped:\n${s.skipped.slice(0, 20).join("\n")}` : undefined}>
                  {statusLine(s)}
                </span>
              ))}
            {(() => {
              const missingOptional = (statuses.data ?? []).filter((s) => !CORE_CLIS.includes(s.cli) && s.state === "missing");
              if (missingOptional.length === 0) return null;
              return (
                <Popover.Root>
                  <Popover.Trigger asChild>
                    <button type="button" className="rounded-ctl px-1.5 py-0.5 text-muted hover:bg-bg hover:text-fg">
                      More CLIs
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content align="start" side="top" sideOffset={6} className={`${popoverClass} w-auto max-w-md p-3`}>
                      <p className="mb-2 text-[12px] text-muted">Install an optional CLI, then restart Bridge to use its commands:</p>
                      <div className="grid gap-2 text-[12px]">
                        {missingOptional.map((s) => {
                          const cmd = installCommand(s.cli);
                          return (
                            <div key={s.cli} className="flex items-center gap-2">
                              <span className="w-16 shrink-0 font-mono text-fg">{s.cli}</span>
                              <code className="min-w-0 flex-1 overflow-x-auto rounded-ctl bg-sunken px-2 py-1 font-mono text-fg">{cmd}</code>
                              <CopyButton text={cmd} />
                            </div>
                          );
                        })}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              );
            })()}
            {mode === "history" && (
              <>
                <button
                  type="button"
                  onClick={() => useBridge.getState().openAuditExport()}
                  className="flex items-center gap-1 rounded-ctl px-1.5 py-0.5 text-muted hover:bg-bg hover:text-fg"
                >
                  <Export size={14} weight="regular" aria-hidden />
                  Export audit…
                </button>
                <span>Alt+Enter adds to a runbook</span>
              </>
            )}
            {mode === "runbooks" && (
              <>
                <button
                  type="button"
                  onClick={() => void importFile()}
                  className="flex items-center gap-1 rounded-ctl px-1.5 py-0.5 text-muted hover:bg-bg hover:text-fg"
                >
                  <DownloadSimple size={14} weight="regular" aria-hidden />
                  Import…
                </button>
                <span>{mod}+O imports</span>
                {skipped.length > 0 && (
                  <span title={skipped.slice(0, 20).join("\n")}>{skipped.length === 1 ? "1 file skipped" : `${skipped.length} files skipped`}</span>
                )}
              </>
            )}
            {footerError && (
              <span role="alert" className="min-w-0 truncate text-danger">
                {footerError}
              </span>
            )}
            {aiEnabled && mode === "commands" && <span className="shrink-0">Shift+Enter asks AI</span>}
            <span className="ml-auto shrink-0">Tab switches to {nextMode(mode)}</span>
          </footer>
          {(statuses.data ?? []).filter((s) => CORE_CLIS.includes(s.cli) && s.state === "missing").map((s) => {
            const cmd = installCommand(s.cli);
            return (
              <div key={`install-${s.cli}`} className="flex items-center gap-2 border-t border-line px-4 py-2 text-[12px]">
                <span className="text-muted">Install {s.cli}:</span>
                <code className="font-mono text-fg">{cmd}</code>
                <span className="ml-auto"><CopyButton text={cmd} /></span>
              </div>
            );
          })}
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
      ? `${rb.name} · step ${rb.step}${"item" in rb && typeof rb.item === "number" ? ` · item ${rb.item}` : ""}`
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
