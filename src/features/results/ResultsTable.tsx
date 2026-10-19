import { type KeyboardEvent, useDeferredValue, useMemo, useRef, useState } from "react";
import { BookmarkSimple, CaretDown, CaretUp, Check, Copy, MagnifyingGlass } from "@phosphor-icons/react";
import { SECRET_MASK } from "../../lib/argv";
import { type Cell, cellText, columnKind, filterRows, nextSort, type ResultTable, rowsLabel, type SortState, sortRows, toCsv, type TableRow } from "./table";

/** Rows rendered at most. Filtering, sorting and Copy as CSV still use every row. */
export const RENDER_CAP = 5000;
const PAGE = 20;
const fmt = (n: number) => n.toLocaleString("en-US");
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

const NONE: string[] = [];

/** The rows with every non-empty cell of a masked column replaced by the mask. Done once, before filter, sort and copy. */
function maskRows(rows: TableRow[], masked: string[]): TableRow[] {
  if (masked.length === 0) return rows;
  return rows.map((row) => {
    const cells = Object.create(null) as Record<string, Cell>;
    Object.assign(cells, row.cells);
    for (const col of masked) {
      const v = cells[col];
      if (v !== null && v !== undefined && v !== "") cells[col] = SECRET_MASK;
    }
    return { index: row.index, cells };
  });
}

type Copied = { what: "cell" | "csv"; ok: boolean; message: string } | null;

type Props = {
  table: ResultTable;
  /** Columns that show the mask. Keep the array stable between renders. */
  masked?: string[];
  /** Offers "Use this in later steps" for the active cell's column. */
  onKeep?: (column: string) => void;
};

export function ResultsTable({ table, masked = NONE, onKeep }: Props) {
  const { columns } = table;
  const rows = useMemo(() => maskRows(table.rows, masked), [table.rows, masked]);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState<SortState | null>(null);
  const [active, setActive] = useState({ r: 0, c: 0 });
  const [copied, setCopied] = useState<Copied>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const filtered = useMemo(() => filterRows(rows, columns, deferredQuery), [rows, columns, deferredQuery]);
  // The kind is judged on the rows being sorted, so the sort never meets a value its kind can't read.
  const sorted = useMemo(
    () => (sort ? sortRows(filtered, sort, columnKind(filtered, sort.column)) : filtered),
    [filtered, sort],
  );
  const visible = useMemo(() => sorted.slice(0, RENDER_CAP), [sorted]);
  // The active cell, kept inside what is rendered after a filter or sort.
  const r = clamp(active.r, 0, Math.max(0, visible.length - 1));
  const c = clamp(active.c, 0, Math.max(0, columns.length - 1));
  const filtering = deferredQuery.trim() !== "";

  const flash = (next: NonNullable<Copied>) => {
    setCopied(next);
    window.setTimeout(() => setCopied((cur) => (cur === next ? null : cur)), 1400);
  };
  const copy = async (what: "cell" | "csv", text: string, message: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash({ what, ok: true, message });
    } catch {
      flash({ what, ok: false, message: "Couldn't copy." });
    }
  };
  const copyCell = () => {
    const row = visible[r];
    const column = columns[c];
    if (!row || column === undefined) return;
    void copy("cell", cellText(row.cells[column]), "Cell copied.");
  };
  const copyCsv = () => void copy("csv", toCsv(columns, sorted), `Copied ${rowsLabel(sorted.length)} as CSV.`);

  const focusCell = (nr: number, nc: number) => {
    const rr = clamp(nr, 0, visible.length - 1);
    const cc = clamp(nc, 0, columns.length - 1);
    setActive({ r: rr, c: cc });
    bodyRef.current?.querySelector<HTMLElement>(`[data-cell="${rr}:${cc}"]`)?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    const moves: Record<string, [number, number]> = {
      ArrowDown: [r + 1, c], ArrowUp: [r - 1, c], ArrowRight: [r, c + 1], ArrowLeft: [r, c - 1],
      Home: [r, 0], End: [r, columns.length - 1], PageDown: [r + PAGE, c], PageUp: [r - PAGE, c],
    };
    const move = moves[e.key];
    if (move && !e.altKey) {
      e.preventDefault();
      focusCell(move[0], move[1]);
      return;
    }
    // Ctrl+C copies the cell unless the user has selected text of their own.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !window.getSelection()?.toString()) {
      e.preventDefault();
      copyCell();
    }
  };

  const toolButton =
    "flex items-center gap-1.5 rounded-ctl border border-line-strong px-2 py-1 text-[12px] text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45";
  const copyIcon = (what: "cell" | "csv") =>
    copied?.what === what && copied.ok ? <Check size={14} weight="regular" aria-hidden /> : <Copy size={14} weight="regular" aria-hidden />;

  return (
    <div className="flex h-full min-h-0 flex-col bg-sunken">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <div className="relative min-w-[12rem] flex-1">
          <MagnifyingGlass size={14} weight="regular" aria-hidden className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter rows"
            placeholder="Filter rows"
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-ctl border border-line-strong bg-raised py-1 pr-2 pl-7 text-fg placeholder:text-faint"
          />
        </div>
        <span className="text-[12px] text-muted tabular-nums">
          {filtering ? `${fmt(sorted.length)} of ${rowsLabel(rows.length)}` : rowsLabel(rows.length)}
        </span>
        <button type="button" onClick={copyCell} disabled={visible.length === 0 || columns.length === 0} className={toolButton}>
          {copyIcon("cell")}
          Copy cell
        </button>
        {onKeep && (
          <button type="button" onClick={() => columns[c] !== undefined && onKeep(columns[c])} disabled={columns.length === 0} className={toolButton}>
            <BookmarkSimple size={14} weight="regular" aria-hidden />
            Use this in later steps
          </button>
        )}
        <button type="button" onClick={copyCsv} disabled={sorted.length === 0} className={toolButton}>
          {copyIcon("csv")}
          Copy as CSV
        </button>
        {/* Not role="status": StatusStrip is the app's one status region. */}
        <span className="sr-only" aria-live="polite">{copied?.message ?? ""}</span>
      </div>

      {sorted.length > RENDER_CAP && (
        <p className="border-b border-line px-4 py-1.5 text-[12px] text-warn">
          Showing {fmt(RENDER_CAP)} of {fmt(sorted.length)} rows. Filter to narrow them down.
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-muted">The command returned an empty list.</p>
        ) : sorted.length === 0 ? (
          <p className="px-4 py-6 text-muted">No rows match “{deferredQuery.trim()}”.</p>
        ) : (
          <table
            role="grid"
            aria-label="Results"
            aria-rowcount={sorted.length + 1}
            aria-colcount={columns.length}
            className="w-max min-w-full border-collapse font-mono text-[12px]"
          >
            <thead className="sticky top-0 z-10 bg-sunken">
              <tr aria-rowindex={1}>
                {columns.map((col) => {
                  const dir = sort?.column === col ? sort.direction : null;
                  return (
                    <th
                      key={col}
                      scope="col"
                      aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}
                      className="p-0 text-left font-medium shadow-[inset_0_-1px_0_var(--color-line-strong)]"
                    >
                      <button
                        type="button"
                        onClick={() => setSort((s) => nextSort(s, col))}
                        title={`Sort by ${col}`}
                        className={`flex w-full items-center gap-1 px-3 py-1.5 whitespace-nowrap hover:text-fg focus-visible:-outline-offset-2 ${dir ? "text-fg" : "text-muted"}`}
                      >
                        {col}
                        {dir === "asc" && <CaretUp size={12} weight="regular" aria-hidden />}
                        {dir === "desc" && <CaretDown size={12} weight="regular" aria-hidden />}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody ref={bodyRef} onKeyDown={onKeyDown}>
              {visible.map((row, ri) => (
                <tr key={row.index} aria-rowindex={ri + 2} className="border-b border-line hover:bg-raised">
                  {columns.map((col, ci) => {
                    const value = row.cells[col];
                    const text = cellText(value);
                    const isActive = ri === r && ci === c;
                    return (
                      <td
                        key={col}
                        role="gridcell"
                        data-cell={`${ri}:${ci}`}
                        tabIndex={isActive ? 0 : -1}
                        onFocus={() => setActive({ r: ri, c: ci })}
                        title={text.length > 40 ? text : undefined}
                        className={`max-w-[32ch] truncate px-3 py-1 focus-visible:-outline-offset-2 ${
                          typeof value === "number" ? "text-right tabular-nums" : ""
                        } ${isActive ? "bg-raised" : ""} text-fg`}
                      >
                        {text}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
