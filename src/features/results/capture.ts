import { requestsJson } from "../../lib/argv";
import { extractJson, toObjects, type JsonObject } from "./parse";
import { useResults } from "./store";
import { extractTextTable } from "./textTable";
import { maskedColumns } from "../runbooks/keep";
import { buildTable, type RunSource } from "./table";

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
  source?: RunSource;
  /** The context epoch the run started in. */
  epoch: number;
};

/** Bumped on every context switch. A run that ends in another epoch than it started in gets no table. */
let contextEpoch = 0;

/** The last run that started: its id and the context epoch it started in. A switch never clears it. */
let lastRun: { runId: string; epoch: number } | null = null;

/** The one run being captured. Its text lives here until exit, then only the parsed table is kept. */
let current: Capture | null = null;

/** The last finished run's parsed rows. Memory only, never logged; the next `startCapture` drops them. */
let parsed: { runId: string; rows: JsonObject[] | null; json: boolean } | null = null;

/** Drops the parsed rows (the runbook closed). */
export function forgetParsed(): void {
  parsed = null;
}

/**
 * The context changed: the parsed rows go, and a run still going gets no table or rows when it ends
 * (its output came from the old tenant). The terminal still shows what the CLI printed.
 */
export function contextSwitched(): void {
  contextEpoch++;
  parsed = null;
}

/** True when `runId` is the last run and it started in another context than the active one. */
export function ranInOtherContext(runId: string): boolean {
  return lastRun?.runId === runId && lastRun.epoch !== contextEpoch;
}

/** The finished run's rows (an array of objects, or one object as a row), or null. Valid until the next run starts. */
export function parsedFor(runId: string): JsonObject[] | null {
  return parsed?.runId === runId ? parsed.rows : null;
}

/** True when the finished run printed JSON, even if it wasn't objects (so a keep can say why). */
export function hadJson(runId: string): boolean {
  return parsed?.runId === runId && parsed.json;
}

/**
 * A run is starting. The previous result goes (latest run only). `capture` is false for runs that
 * aren't catalog commands (sign-in from the context bar): those never get a table.
 * `cols` is the terminal width, used to undo hard wraps.
 */
export function startCapture(runId: string, argv: string[], cols: number, capture: boolean, source?: RunSource): void {
  // The table unmounts with the clear below; keep keyboard focus from falling to <body>.
  if (document.getElementById("output-panel-table")?.contains(document.activeElement)) {
    document.getElementById("output-tab-terminal")?.focus();
  }
  useResults.getState().clear();
  parsed = null;
  lastRun = { runId, epoch: contextEpoch };
  current = capture
    ? { runId, cols, wantTable: requestsJson(argv), pac: argv[0] === "pac", chunks: [], size: 0, overflow: false, source, epoch: contextEpoch }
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
  // Started before a context switch: its rows belong to the old tenant (final I5).
  if (code !== 0 || c.overflow || c.epoch !== contextEpoch) return;
  const raw = c.chunks.join("");
  const json = extractJson(raw, c.cols);
  const objects = toObjects(json);
  // Only runbook steps keep values, so only they hold parsed rows.
  parsed = c.source ? { runId, rows: objects, json: json !== undefined } : null;
  if (objects) {
    useResults.getState().show({ runId, ...withSource(buildTable(objects), c.source) }, c.wantTable);
    return;
  }
  if (!c.pac) return;
  const text = extractTextTable(raw, c.cols);
  if (text) useResults.getState().show({ runId, ...withSource(text, c.source) }, c.wantTable);
}

function withSource<T extends { columns: string[] }>(table: T, source: RunSource | undefined): T & { source?: RunSource; masked: string[] } {
  return { ...table, ...(source ? { source } : {}), masked: source ? maskedColumns(source.secretFields, table.columns) : [] };
}
