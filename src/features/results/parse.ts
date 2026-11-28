/* eslint-disable no-control-regex -- terminal output is full of control characters; matching them is the point. */

export type JsonObject = Record<string, unknown>;

/** OSC strings (window title, hyperlinks): ESC ] … BEL, or ESC ] … ESC \ */
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
/** Cursor forward. ConPTY writes runs of spaces this way, so it becomes spaces again. */
const CURSOR_FORWARD = /\x1b\[(\d*)C/g;
/** Cursor position. ConPTY sometimes starts a line with it instead of CRLF. */
const CURSOR_POSITION = /\x1b\[\d*(?:;\d*)?[Hf]/g;
/** Every other CSI sequence: colours, erase, private modes. */
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
/** Charset designation, e.g. ESC ( B. */
const CHARSET = /\x1b[()*+][0-9A-Za-z]/g;
/** Two-character escapes (ESC M, ESC =, ESC \ …). `[` is excluded: CSI is handled above. */
const ESC_PAIR = /\x1b[@-Z\\-_]/g;
/** C0 controls other than TAB and LF (CR is normalised first), plus DEL and any lone ESC. */
const OTHER_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;
/** A line that starts a JSON array or object. */
const JSON_START = /^[ \t]*[[{]/m;
/** A line that is only a closing bracket: how pretty-printed JSON ends. */
const CLOSER_LINE = /^[ \t]*[\]}][ \t]*$/gm;

/** Plain text from a terminal stream, with line ends as LF. */
export function stripAnsi(text: string): string {
  return text
    .replace(OSC, "")
    .replace(CURSOR_FORWARD, (_m, n: string) => " ".repeat(Math.min(Number(n || "1"), 1000)))
    .replace(CURSOR_POSITION, "\n")
    .replace(CSI, "")
    .replace(CHARSET, "")
    .replace(ESC_PAIR, "")
    .replace(/\r\n?/g, "\n")
    .replace(OTHER_CONTROLS, "");
}

/** Undo hard wraps: a line exactly `cols` wide was cut by the terminal, so it joins the next one. */
export function joinWrapped(text: string, cols: number): string {
  const lines = text.split("\n");
  const out: string[] = [];
  lines.forEach((line, i) => {
    out.push(line);
    if (i < lines.length - 1 && [...line].length < cols) out.push("\n");
  });
  return out.join("");
}

function tryParse(text: string, start: number, end: number): unknown {
  if (end < start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

function parseSpan(text: string): unknown {
  const start = text.search(JSON_START);
  if (start < 0) return undefined;
  const lastChar = Math.max(text.lastIndexOf("]"), text.lastIndexOf("}"));
  const found = tryParse(text, start, lastChar);
  if (found !== undefined) return found;
  // A trailing warning may contain a bracket: retry at the last line that is only "]" or "}".
  let closer = -1;
  for (const m of text.matchAll(CLOSER_LINE)) closer = (m.index ?? 0) + m[0].search(/[\]}]/);
  return closer >= 0 && closer !== lastChar ? tryParse(text, start, closer) : undefined;
}

/**
 * The JSON value in a run's output, or undefined. Tolerates warnings before and after it (az writes
 * them to stderr, which shares the terminal) and lines the terminal hard-wrapped at `cols`.
 */
export function extractJson(raw: string, cols: number): unknown {
  // On the terminal's last row ConPTY wraps a long line as CRLF plus a move to the last column, where the
  // next character lands. The line is one line: drop both, or the join below sees a short line and a blank one.
  const text = stripAnsi(cols > 0 ? raw.replace(new RegExp(String.raw`\r?\n\x1b\[\d+;${cols}H`, "g"), "") : raw);
  const direct = parseSpan(text);
  if (direct !== undefined) return direct;
  return cols > 0 ? parseSpan(joinWrapped(text, cols)) : undefined;
}

export function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Rows for the table: an array of objects, a Kubernetes `*List` envelope (`{ kind: "*List", items: [...] }`),
 * or one object as a single row. Anything else gets no table.
 */
export function toObjects(value: unknown): JsonObject[] | null {
  if (isPlainObject(value)) {
    if (
      typeof value.kind === "string" &&
      value.kind.endsWith("List") &&
      Array.isArray(value.items) &&
      value.items.every(isPlainObject)
    ) {
      return value.items;
    }
    return [value];
  }
  if (Array.isArray(value) && value.every(isPlainObject)) return value;
  return null;
}
