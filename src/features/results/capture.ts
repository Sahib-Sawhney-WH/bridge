import { requestsJson } from "../../lib/argv";
import { extractJson, toObjects } from "./parse";
import { useResults } from "./store";
import { extractTextTable } from "./textTable";
import { buildTable } from "./table";

/** Past this much output (UTF-16 code units of decoded text) the run gets no table. */
export const MAX_CAPTURE_CHARS = 20 * 1024 * 1024;

type Capture = {
  runId: string;
  cols: number;
  wantTable: boolean;
  pac: boolean;
  chunks: string[];
  size: number;
  overflow: boolean;
};

/** The one run being captured. Its text lives here until exit, then only the parsed table is kept. */
let current: Capture | null = null;

/**
 * A run is starting. The previous result goes (latest run only). `capture` is false for runs that
 * aren't catalog commands (sign-in from the context bar): those never get a table.
 * `cols` is the terminal width, used to undo hard wraps.
 */
export function startCapture(runId: string, argv: string[], cols: number, capture: boolean): void {
  // The table unmounts with the clear below; keep keyboard focus from falling to <body>.
  if (document.getElementById("output-panel-table")?.contains(document.activeElement)) {
    document.getElementById("output-tab-terminal")?.focus();
  }
  useResults.getState().clear();
  current = capture
    ? { runId, cols, wantTable: requestsJson(argv), pac: argv[0] === "pac", chunks: [], size: 0, overflow: false }
    : null;
}

export function appendOutput(runId: string, data: string): void {
  const c = current;
  if (!c || c.runId !== runId || c.overflow) return;
  c.size += data.length;
  if (c.size > MAX_CAPTURE_CHARS) {
    // Drop what we have at once rather than hold 20 MB for a table we won't offer.
    c.overflow = true;
    c.chunks = [];
    return;
  }
  c.chunks.push(data);
}

/** The run never started (refused or failed to spawn). */
export function discardCapture(runId: string): void {
  if (current?.runId === runId) current = null;
}

/**
 * On exit 0, parse the output: an array of objects or one object becomes the table. A pac run with
 * no JSON falls back to its text table. az output is JSON only.
 */
export function finishCapture(runId: string, code: number | null): void {
  const c = current;
  if (!c || c.runId !== runId) return;
  current = null;
  if (code !== 0 || c.overflow) return;
  const raw = c.chunks.join("");
  const objects = toObjects(extractJson(raw, c.cols));
  if (objects) {
    useResults.getState().show({ runId, ...buildTable(objects) }, c.wantTable);
    return;
  }
  if (!c.pac) return;
  const text = extractTextTable(raw, c.cols);
  if (text) useResults.getState().show({ runId, ...text }, c.wantTable);
}
