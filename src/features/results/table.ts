import { isPlainObject, type JsonObject } from "./parse";

export type Cell = string | number | boolean | null;
/** `index` is the row's position in the command's output, which is the "unsorted" order. */
export type TableRow = { index: number; cells: Record<string, Cell> };
/** The latest run's parsed output. Memory only: never persisted, never sent to history. */
export type ResultTable = {
  runId: string;
  columns: string[];
  rows: TableRow[];
  /** Set when a runbook step ran this; the table hides kept-secret columns and can offer "Use this in later steps". */
  source?: RunSource;
  /** Columns whose cells must show the mask. */
  masked?: string[];
};
/** Where a result came from. `secretFields` are the step's kept fields that go into secret variables. */
export type RunSource = {
  slug: string;
  step: number;
  secretFields: string[];
  keepable: boolean;
  /** The step's template argv when it ran. The step index only means this step while the argv is unchanged. */
  argv: string[];
  /** The file's `modified` when it ran. */
  modified: number;
};
export type ColumnKind = "number" | "date" | "string";
export type SortState = { column: string; direction: "asc" | "desc" };

/** Columns come from the keys of this many rows. */
export const COLUMN_SAMPLE = 200;

const NUMERIC = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** A spreadsheet runs a cell starting with one of these as a formula. */
const FORMULA = /^[=+\-@\t\r]/;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function leaf(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return JSON.stringify(v);
}

/** One level of dot keys: {a: {b: 1, c: {d: 2}}, e: [1]} → {"a.b": 1, "a.c": '{"d":2}', e: "[1]"}. */
export function flattenRow(obj: JsonObject): Record<string, Cell> {
  // No prototype: JSON can carry a "__proto__" key, which must stay a plain column.
  const out = Object.create(null) as Record<string, Cell>;
  for (const [key, value] of Object.entries(obj)) {
    if (isPlainObject(value)) {
      const inner = Object.entries(value);
      if (inner.length === 0) out[key] = "{}";
      for (const [sub, v] of inner) out[`${key}.${sub}`] = leaf(v);
    } else {
      out[key] = leaf(value);
    }
  }
  return out;
}

/**
 * The union of keys in the first 200 rows, in first-seen order. A key that is null in every sampled
 * row while dotted columns for it exist (az's `tags: null` beside `tags: {env: …}`) keeps only those.
 */
export function deriveColumns(rows: Record<string, Cell>[]): string[] {
  const seen = new Set<string>();
  const nonNull = new Set<string>();
  for (const cells of rows.slice(0, COLUMN_SAMPLE)) {
    for (const [key, value] of Object.entries(cells)) {
      seen.add(key);
      if (value !== null) nonNull.add(key);
    }
  }
  const all = [...seen];
  return all.filter((key) => nonNull.has(key) || !all.some((other) => other.startsWith(`${key}.`)));
}

export function buildTable(objects: JsonObject[]): { columns: string[]; rows: TableRow[] } {
  const flat = objects.map(flattenRow);
  return { columns: deriveColumns(flat), rows: flat.map((cells, index) => ({ index, cells })) };
}

export function cellText(v: Cell | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}

/** Milliseconds for an ISO date/time; az writes 6 fractional digits and offsets without a colon. */
function dateValue(s: string): number {
  return Date.parse(
    s.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"),
  );
}

const isEmpty = (v: Cell | undefined): v is null | undefined | "" => v === null || v === undefined || v === "";

export function columnKind(rows: TableRow[], column: string): ColumnKind {
  let any = false;
  let numbers = true;
  let dates = true;
  for (const row of rows) {
    const v = row.cells[column];
    if (isEmpty(v)) continue;
    any = true;
    if (!(typeof v === "number" || (typeof v === "string" && NUMERIC.test(v)))) numbers = false;
    if (!(typeof v === "string" && ISO_DATE.test(v) && !Number.isNaN(dateValue(v)))) dates = false;
    if (!numbers && !dates) return "string";
  }
  if (!any) return "string";
  return numbers ? "number" : dates ? "date" : "string";
}

function sortKey(v: Cell | undefined, kind: ColumnKind): number | string | null {
  if (isEmpty(v)) return null;
  if (kind === "number") return typeof v === "number" ? v : Number(v);
  if (kind === "date") return dateValue(String(v));
  return String(v);
}

/** A new array. Empty cells go last in both directions; ties keep the output order. */
export function sortRows(rows: TableRow[], sort: SortState, kind: ColumnKind): TableRow[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  const keyed = rows.map((row) => ({ row, key: sortKey(row.cells[sort.column], kind) }));
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) {
      if (a.key === b.key) return a.row.index - b.row.index;
      return a.key === null ? 1 : -1;
    }
    const c = typeof a.key === "number" && typeof b.key === "number" ? a.key - b.key : collator.compare(String(a.key), String(b.key));
    return c !== 0 ? c * dir : a.row.index - b.row.index;
  });
  return keyed.map((k) => k.row);
}

/** Header click: ascending, then descending, then back to the output order. */
export function nextSort(current: SortState | null, column: string): SortState | null {
  if (current?.column !== column) return { column, direction: "asc" };
  return current.direction === "asc" ? { column, direction: "desc" } : null;
}

/** Case-insensitive substring match over the displayed columns. A blank query returns `rows` itself. */
export function filterRows(rows: TableRow[], columns: string[], query: string): TableRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => columns.some((c) => cellText(row.cells[c]).toLowerCase().includes(q)));
}

function csvField(v: Cell | undefined): string {
  let text = cellText(v);
  // CSV injection guard: a spreadsheet would run this as a formula. Numbers stay as they are.
  if (typeof v === "string" && FORMULA.test(text)) text = `'${text}`;
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** RFC 4180 with CRLF line ends: a header row, then every row given (not only the rendered ones). */
export function toCsv(columns: string[], rows: TableRow[]): string {
  const lines = [columns.map((c) => csvField(c)).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvField(row.cells[c])).join(","));
  return lines.join("\r\n");
}

export function rowsLabel(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "row" : "rows"}`;
}
