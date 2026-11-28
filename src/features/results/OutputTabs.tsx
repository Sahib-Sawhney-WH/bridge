import { type KeyboardEvent, useMemo, useRef } from "react";
import { Table as TableIcon, TerminalWindow } from "@phosphor-icons/react";
import { maskedColumns, secretKeptFields, sourceMatches } from "../runbooks/keep";
import { useRunbook } from "../runbooks/store";
import { StatusStrip } from "../terminal/StatusStrip";
import { TerminalPane } from "../terminal/TerminalPane";
import { ResultsTable } from "./ResultsTable";
import { type OutputTab, useResults } from "./store";
import { rowsLabel } from "./table";

/** The right pane: Terminal and (after a JSON run) Table tabs, the run status, and both panels. */
export function OutputTabs() {
  const result = useResults((s) => s.result);
  const tab = useResults((s) => (s.result ? s.tab : "terminal"));
  const setTab = useResults((s) => s.setTab);
  const refs = useRef<Partial<Record<OutputTab, HTMLButtonElement | null>>>({});
  const tabs: OutputTab[] = result ? ["terminal", "table"] : ["terminal"];
  const count = result?.rows.length ?? 0;
  const open = useRunbook((s) => s.open);
  const requestKeep = useRunbook((s) => s.requestKeep);
  const source = result?.source;
  // After a move, delete or edit of the step, the index no longer names it: no keep button, no late masking.
  const sameRunbook = source !== undefined && sourceMatches(open, source);
  // The columns hiding a kept secret: the run's own, plus any the open runbook has gained since.
  const masked = useMemo(() => {
    if (!result) return [];
    const later = source && open && sourceMatches(open, source) ? maskedColumns(secretKeptFields(open.runbook, source.step), result.columns) : [];
    return [...new Set([...(result.masked ?? []), ...later])];
  }, [result, source, open]);
  const onKeep =
    result && source?.keepable && sameRunbook && !open?.readOnly
      ? (column: string) => requestKeep({ step: source.step, field: column, rows: result.rows.length, runId: result.runId })
      : undefined;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.indexOf(tab);
    const next =
      e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length]
      : e.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length]
      : e.key === "Home" ? tabs[0]
      : e.key === "End" ? tabs[tabs.length - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    refs.current[next]?.focus();
  };

  return (
    <div className="flex h-full flex-col bg-sunken">
      <div role="tablist" aria-label="Output" onKeyDown={onKeyDown} className="flex h-8 shrink-0 items-end gap-1 border-b border-line px-3">
        {tabs.map((t) => {
          const selected = tab === t;
          return (
            <button
              key={t}
              ref={(el) => {
                refs.current[t] = el;
              }}
              id={`output-tab-${t}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`output-panel-${t}`}
              aria-label={t === "table" ? `Table, ${rowsLabel(count)}` : undefined}
              tabIndex={selected ? 0 : -1}
              onClick={() => setTab(t)}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-2.5 py-1.5 text-[12px] ${
                selected ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg"
              }`}
            >
              {t === "terminal" ? <TerminalWindow size={14} weight="regular" aria-hidden /> : <TableIcon size={14} weight="regular" aria-hidden />}
              {t === "terminal" ? "Terminal" : "Table"}
              {t === "table" && (
                <span aria-hidden className="rounded-ctl border border-line-strong px-1 font-mono text-[11px] text-muted tabular-nums">
                  {count.toLocaleString("en-US")}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <StatusStrip />
      <div className="relative min-h-0 flex-1">
        {/* Never unmounted or display:none: xterm keeps its size and scrollback while the table shows. */}
        <div
          role="tabpanel"
          id="output-panel-terminal"
          aria-labelledby="output-tab-terminal"
          className={`absolute inset-0 ${tab === "terminal" ? "" : "invisible"}`}
        >
          <TerminalPane />
        </div>
        {result && (
          <div role="tabpanel" id="output-panel-table" aria-labelledby="output-tab-table" hidden={tab !== "table"} className="absolute inset-0">
            {/* A new run's table starts with no filter, sort or active cell. */}
            <ResultsTable key={result.runId} table={result} masked={masked} onKeep={onKeep} />
          </div>
        )}
      </div>
      {/* Not role="status": StatusStrip is the app's one status region. */}
      <span className="sr-only" aria-live="polite">
        {result ? `Results ready: ${rowsLabel(count)} in the Table tab.` : ""}
      </span>
    </div>
  );
}
