/* eslint-disable no-control-regex -- terminal output is full of control characters; matching them is the point. */

export type JsonObject = Record<string, unknown>;

/** OSC strings (window title, hyperlinks): ESC ] … BEL, or ESC ] … ESC \ */
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
/** Cursor forward (CUF), cursor position (CUP/HVP), any other CSI, newlines, plain runs, or lone ESC. */
const CURSOR_TOKENS = /\x1b\[(\d*)C|\x1b\[(\d*)(?:;(\d*))?[Hf]|\x1b\[[0-?]*[ -/]*[@-~]|\n|[^\x1b\n]+|\x1b/g;
/** Charset designation, e.g. ESC ( B. */
const CHARSET = /\x1b[()*+][0-9A-Za-z]/g;
/** Two-character escapes (ESC M, ESC =, ESC \ …). `[` is excluded: CSI is handled above. */
const ESC_PAIR = /\x1b[@-Z\\-_]/g;
/** C0 controls other than TAB, LF and ESC (CR is normalised first), plus DEL. */
const OTHER_CONTROLS = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;
/** A line that starts a JSON array or object. */
const JSON_START = /^[ \t]*[[{]/m;
/** A line that is only a closing bracket: how pretty-printed JSON ends. */
const CLOSER_LINE = /^[ \t]*[\]}][ \t]*$/gm;

/**
 * On the terminal's last row ConPTY wraps a long line as CRLF plus a move to the last column,
 * where the next character lands. Drop both so the line stays intact for JSON and text tables.
 */
export function unwrapConpty(raw: string, cols: number): string {
  return cols > 0 ? raw.replace(new RegExp(String.raw`\r?\n\x1b\[\d+;${cols}H`, "g"), "") : raw;
}

/** Plain text from a terminal stream, with line ends as LF and ConPTY cursor positioning preserved. */
export function stripAnsi(text: string): string {
  const cleaned = text
    .replace(OSC, "")
    .replace(CHARSET, "")
    .replace(ESC_PAIR, "")
    .replace(/\r\n?/g, "\n")
    .replace(OTHER_CONTROLS, "");

  let out = "";
  let lastRow: number | null = null;
  let curCol = 1;
  for (const m of cleaned.matchAll(CURSOR_TOKENS)) {
    const token = m[0];
    if (token === "\n") {
      out += "\n";
      curCol = 1;
      if (lastRow !== null) lastRow += 1;
    } else if (m[1] !== undefined) {
      // CUF: ESC [ n C — ConPTY uses this for runs of spaces.
      const n = Math.min(Number(m[1] || "1"), 1000);
      out += " ".repeat(n);
      curCol += n;
    } else if (m[2] !== undefined) {
      // CUP/HVP: ESC [ row ; col H — preserve same-row jumps as spaces and new-row column indents.
      const r = Number(m[2] || "1");
      const c = Number(m[3] || "1");
      if (lastRow !== null && r === lastRow && c >= curCol) {
        const gap = Math.min(c - curCol, 1000);
        out += " ".repeat(gap);
        curCol = c;
      } else {
        if (out.length > 0 && !out.endsWith("\n")) out += "\n";
        const indent = Math.min(Math.max(0, c - 1), 1000);
        if (indent > 0) out += " ".repeat(indent);
        lastRow = r;
        curCol = c;
      }
    } else if (token.startsWith("\x1b")) {
      // Drop any other CSI sequence or lone ESC.
    } else {
      out += token;
      curCol += [...token].length;
    }
  }
  return out;
}

/** Undo hard wraps: a line exactly `cols` wide was cut by the terminal, so it joins the next one. */
export function joinWrapped(text: string, cols: number): string {
  const lines = text.split("\n");
  const out: string[] = [];
  lines.forEach((line, i) => {
    out.push(line);
    if (i < lines.length - 1 && [...line].length !== cols) out.push("\n");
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
  const text = stripAnsi(unwrapConpty(raw, cols));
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
