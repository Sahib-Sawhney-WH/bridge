import { joinWrapped, stripAnsi, unwrapConpty } from "./parse";
import type { Cell, TableRow } from "./table";

/**
 * pac prints fixed-width text tables: a header line, then one line per row, with columns aligned
 * by character position. This turns one into the same row objects the JSON path builds. Indices
 * are characters (`Array.from`), and positions past a line's end count as spaces.
 */
export type TextTable = { columns: string[]; rows: TableRow[] };

const isSpace = (c: string | undefined) => c === undefined || c === " " || c === "\t";
const isBlank = (line: string) => line.trim() === "";
/** A line of only dashes, equals signs and spaces, under a header. */
const isSeparator = (line: string) => /^[\s=-]*[=-][\s=-]*$/.test(line);

/** A header word starts at `p`: a non-space at the line start or after a space. */
const isWordStart = (chars: string[], p: number) => !isSpace(chars[p]) && (p === 0 || isSpace(chars[p - 1]));
/** A strong start is at the line start or after two spaces: always a column. */
const isStrong = (chars: string[], p: number) => p === 0 || (isSpace(chars[p - 1]) && isSpace(chars[p - 2]));

/** Column starts in `header` (characters), given the table's data rows. */
function columnStarts(header: string[], rows: string[][]): number[] {
  const starts: number[] = [];
  for (let p = 0; p < header.length; p++) {
    if (!isWordStart(header, p)) continue;
    // A weak start (one space before it) is a column only if every row has a gutter at p-1 and
    // some row has data at p. A space inside a header like "Display Name" rarely lines up so.
    if (isStrong(header, p) || (rows.every((r) => isSpace(r[p - 1])) && rows.some((r) => !isSpace(r[p])))) {
      starts.push(p);
    }
  }
  return starts;
}

function strongStartCount(chars: string[]): number {
  let n = 0;
  for (let p = 0; p < chars.length; p++) if (isWordStart(chars, p) && isStrong(chars, p)) n++;
  return n;
}

/**
 * A first column ending in ":" (the text before the first gap of two spaces or a tab) is a
 * key/value line ("Org ID:      123") or a message ("Warning:  …"), not a header.
 */
const startsWithLabel = (line: string) => (line.split(/ {2,}|\t/)[0] ?? "").trimEnd().endsWith(":");

/**
 * The first line that can head a table: no indent, not a separator or a label, two strong starts,
 * then a data line. Separators are never candidates, which keeps a top border out of the header
 * and keeps the scan linear on a long run of separator lines.
 */
function findHeader(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isSeparator(line) || startsWithLabel(line)) continue;
    const chars = Array.from(line);
    if (isSpace(chars[0]) || strongStartCount(chars) < 2) continue;
    let j = i + 1;
    while (j < lines.length && isSeparator(lines[j] ?? "")) j++;
    const next = lines[j];
    if (next !== undefined && !isBlank(next)) return i;
  }
  return -1;
}

/** Characters `from` up to `to` (or the end), trimmed. */
const slice = (chars: string[], from: number, to: number | undefined) => chars.slice(from, to).join("").trim();

/** A table in plain text (LF line ends), or null when there is no table or no data rows. */
export function parseTextTable(text: string): TextTable | null {
  const lines = text.split("\n");
  const h = findHeader(lines);
  if (h < 0) return null;
  const header = Array.from(lines[h] ?? "");

  const data: string[][] = [];
  for (const line of lines.slice(h + 1)) {
    if (isBlank(line)) break;
    if (isSeparator(line)) continue;
    data.push(Array.from(line));
  }
  if (data.length === 0) return null;

  const starts = columnStarts(header, data);
  // A Set, not an object: a "__proto__" header must count like any other name.
  const names = starts.map((s, k) => slice(header, s, starts[k + 1]));
  const used = new Set(names);
  const columns = names.map((name, k) => {
    if (names.indexOf(name) === k) return name;
    // A repeat: the next number no header uses yet, so "Name, Name, Name (2)" can't collide.
    let n = 2;
    while (used.has(`${name} (${n})`)) n++;
    const unique = `${name} (${n})`;
    used.add(unique);
    return unique;
  });

  const rows: TableRow[] = data.map((chars, index) => {
    // No prototype: a "__proto__" column must stay a plain key, as in `flattenRow`.
    const cells = Object.create(null) as Record<string, Cell>;
    starts.forEach((s, k) => {
      const name = columns[k];
      if (name !== undefined) cells[name] = slice(chars, s, starts[k + 1]);
    });
    return { index, cells };
  });
  return { columns, rows };
}

/** A table in a run's raw terminal output. Wrapped lines are joined first when `cols > 0`. */
export function extractTextTable(raw: string, cols: number): TextTable | null {
  const text = stripAnsi(unwrapConpty(raw, cols));
  return parseTextTable(cols > 0 ? joinWrapped(text, cols) : text);
}
