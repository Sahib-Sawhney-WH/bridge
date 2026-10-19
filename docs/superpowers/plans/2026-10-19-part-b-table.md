# Part B: Results Table Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a JSON-capable command runs (optionally with a visible "Show results as a table" switch that adds `-o json`), Bridge parses the run's output and offers a sortable, filterable, copyable Table tab next to Terminal, for the latest run only and in memory only.

**Architecture:**
- Two pure TS modules do the work: `parse.ts` turns raw PTY output (ANSI, ConPTY cursor moves, warnings) into a JSON value, and `table.ts` turns objects into columns, rows, sorts, filters and CSV.
- A small frontend `capture.ts` accumulates the run's `runner://output` events (20 MB cap) that the webview already receives for xterm. On exit 0 it parses them and puts the result in a memory-only Zustand store (`useResults`).
- An `OutputTabs` component replaces the bare terminal in the right pane. It holds a Terminal/Table tablist, the existing status strip, the always-mounted terminal, and the `ResultsTable` (a real `<table role="grid">`).
- The switch lives in the form store (`asTable`). `buildCommand(schema, values, { asTable })` appends `-o json` as ordinary argv tokens, so the preview, the gate and the run all see the same argv.
- Rust changes are limited to `fake_cli` (a fixture JSON for `group list -o json`), so the e2e can drive a real JSON run.

**Tech Stack:** React 18 + TypeScript strict, Zustand, Tailwind v4 tokens, Phosphor icons, xterm.js, Vitest + Testing Library, Playwright over WebView2 CDP, Rust (the `fake-cli` bin only).

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md`, Part B ("Results table"), plus "Product principles that bind every part" and the Part B items under Testing and Acceptance criteria (acceptance 2).

## Global Constraints

- **Never hide the command.** The `-o json` the switch adds is ordinary argv. It shows in the preview, is copied with it, reaches the gate, and is stored (redacted) in history like any other token.
- **Never auto-execute.** Nothing in this plan starts a run. Turning the switch on, re-opening from history and switching tabs only change the form or the view.
- **Argv arrays end to end.** Never build a command string by concatenation. `-o` and `json` are two argv elements.
- **Never log raw commands.** No new `console.*` calls on argv or output. Run output is never logged, persisted, written to history, or sent over IPC. It lives in `useResults` (memory) for the latest run only.
- **Rust:** no `unwrap()`/`expect()` outside tests, `thiserror` errors, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` clean.
- **IPC:** all IPC goes through `src/lib/ipc.ts` (ESLint enforces this). This plan adds no new IPC command. It uses the existing `events.onRunOutput` / `events.onRunExit`.
- **TS strict,** `noUncheckedIndexedAccess` is on. No `any` without a comment.
- **Labels:** the flag name sits next to every friendly label. The switch reads "Show results as a table" with `-o json` next to it.
- **Copy and icons:** UI copy is plain English and second person. Icons are Phosphor, `weight="regular"`, `aria-hidden` when decorative.
- **Colours** come only from tokens (`text-fg`, `text-muted`, `text-faint`, `text-warn`, `bg-sunken`, `bg-raised`, `border-line`, `border-line-strong`, `border-accent`, `bg-accent`, `text-on-accent`). No hex values in components.
- **Accessibility:**
  - WCAG AA. Any new foreground/background pair is added to `src/styles/tokens.test.ts`.
  - Full keyboard flow and visible focus (the global `:focus-visible` outline in `app.css`).
  - New live regions use `aria-live="polite"`, never `role="status"`. The e2e suites call `getByRole("status")` in strict mode, and `StatusStrip` must stay the only status.
- **Commits:** plain messages, with no `Co-Authored-By` line or any other AI attribution line (user rule). The git identity is the repo's configured one.
- **Real CLIs:** tests that need them are `#[ignore]` / `test.skip` unless `BRIDGE_LIVE=1`. Nothing in this plan needs them.
- **Scope:** stay out of `resolvers/`, `src-tauri/src/resolvers*` and the combobox. Part A is planned concurrently.
- **Commands:**
  - `pnpm test` (Vitest; a single file: `pnpm test src/features/results/parse.test.ts`), `pnpm lint`, `pnpm typecheck`;
  - `cargo test --manifest-path src-tauri/Cargo.toml`, plus clippy as above;
  - `pnpm e2e` (its `pree2e` builds `bridge.exe` and `fake-cli`).
  - In PowerShell, put cargo on PATH first with `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`.

## Plan rulings against the spec

1. **Accumulation lives in the frontend.**
   - The webview already receives every `runner://output` chunk for xterm, so `capture.ts` keeps a second copy in a `string[]`.
   - Doing it in Rust would need a new IPC to fetch the text and would keep run output in the backend process, near the history and log code.
   - The frontend copy never leaves `useResults`.
2. **The 20 MB cap** is 20 × 1024 × 1024 UTF-16 code units of decoded output (`string.length`), counted as chunks arrive. Past the cap the buffer is dropped at once and the run gets no table.
3. **When the switch shows.** It appears when `supportsJsonOutput` is true and the command does **not define its own `-o` or `--output` param**.
   - This is stricter than the spec's "no -o/--output value": if the command had its own `-o`, argparse would bind `-o json` to that param, not to the output format.
   - The form can't otherwise hold an `-o` value, because az's global `--output` isn't in `CommandSchema.params`.
4. **The switch state** lives in the form store as `asTable`, not in `values`.
   - It defaults to off and resets on every `selectCommand`.
   - Re-opening a history entry whose argv contains `-o json` (or `--output json`) turns it back on, so the round trip is faithful.
5. **Which runs get a table.** Any run started with a catalog `commandId` (the form, the confirm dialog, what-if) is captured.
   - A table is offered whenever its output parses, not only when the switch was on, because az prints JSON by default.
   - The view switches to the Table tab automatically only when the run's argv asked for `-o json`. Otherwise the tab just appears with its badge.
   - Context-bar runs (`az login`, `pac auth …`) pass no `commandId` and are never captured.
6. **Latest run only.**
   - Starting any run clears the result and returns the view to Terminal, so prompts and device codes are visible.
   - A context switch also clears it, because the output belongs to the previous tenant.
7. **What-if never gets `-o json`.** The "Preview changes" button builds from the argv without the switch, because what-if's useful output is its formatted diff.
8. **ConPTY normalisation.** The PTY stream is a rendered screen, not raw stdout.
   - `stripAnsi` turns cursor-forward (`ESC[nC`, ConPTY's encoding of space runs) into n spaces and cursor-position (`ESC[r;cH`) into a newline. It drops every other CSI, OSC, charset and lone escape, and normalises CR/CRLF to LF.
   - `extractJson` starts at the first line that begins with `[` or `{`, so az warnings before the JSON are ignored. It ends at the last `]`/`}`, falling back to the last line that is only `]` or `}` so that warnings after the JSON are ignored too.
   - If that fails, it retries after joining lines exactly as wide as the terminal (`cols` at run start), which undoes hard wraps.
9. **Shapes.**
   - A single object is a one-row table.
   - An empty array is a table with a `0` badge and the message "The command returned an empty list."
   - An array of primitives, or a mixed array, gets no table (the spec says "array of objects").
10. **Columns.**
    - Columns are the union of keys in the first 200 flattened rows, in first-seen order.
    - A key that is `null` in every sampled row while dotted columns `key.*` exist (az's `tags: null` next to `tags: {env: …}`) keeps only the dotted columns.
    - An empty nested object shows as `{}`.
    - Rows are built on prototype-less objects, so a JSON key `__proto__` stays a plain column.
11. **Sorting.**
    - A header click cycles ascending → descending → original order.
    - A column sorts as numbers when every non-empty cell is a number or a numeric string. Otherwise it sorts as dates when every non-empty cell is an ISO 8601 date/time. Otherwise it sorts as strings, with a locale collator that has `numeric: true`.
    - Empty cells sort last in both directions, and ties keep the original order.
    - Per the WAI-ARIA APG, only the sorted column carries `aria-sort`.
12. **Filtering** is a case-insensitive substring match over the displayed columns' cell text.
13. **Copy as CSV** copies every filtered, sorted row, not just the 5,000 rendered ones.
    - It follows RFC 4180 (CRLF line ends; fields with `"`, `,`, CR, LF or edge whitespace are quoted).
    - String cells starting with `=`, `+`, `-`, `@`, TAB or CR get a leading `'` (CSV-injection guard). Numbers are untouched.
14. **Copy cell** copies the active cell: the one you last focused, or the first cell until then.
    - The table is a `<table role="grid">` with one roving tab stop.
    - Arrow keys, Home, End, PageUp and PageDown move between cells. Ctrl+C on a focused cell copies it.
    - It is still a real `<table>` element, as the spec asks. `role="grid"` is what makes arrow-key navigation correct for screen readers.
15. **The 5,000-row cap** applies to rendering, after filter and sort. The notice reads "Showing 5,000 of N rows. Filter to narrow them down.", where N is the filtered count. Numbers use `en-US` formatting.
16. **Layout.**
    - The right pane becomes: tablist ("Terminal", plus "Table" with a count badge once a result exists), then the existing `StatusStrip` (moved out of `TerminalPane`, so run status stays visible on both tabs), then the panels.
    - The terminal panel is never unmounted or `display:none`. It is `visibility:hidden` (`invisible`), so xterm keeps its size and scrollback.
    - Ctrl+` also selects the Terminal tab.
17. **The fake CLI.** When the args ask for `-o json` and a fixture exists (`group list` → `tests/fixtures/runner/az-group-list.json`), `fake-cli` prints **only** the fixture, with no `fake-run` echo line, as az would.
    - Part A's resolver e2e also needs `group list -o json` JSON from the fake CLI. This shape works for both.
    - If Part A has already landed a JSON-fixture branch in `fake_cli.rs`, reuse its mechanism and file, and point the e2e's `FIXTURE` constant at that file. The e2e derives every expectation from the fixture file, so either file works.

## File map

| File | Status | Responsibility |
|---|---|---|
| `src/features/results/parse.ts` | create | `stripAnsi`, `joinWrapped`, `extractJson`, `isPlainObject`, `toObjects` |
| `src/features/results/parse.test.ts` | create | the ANSI, ConPTY, warning, wrap and shape tests |
| `src/features/results/table.ts` | create | `Cell`, `TableRow`, `ResultTable`, `flattenRow`, `deriveColumns`, `buildTable`, `cellText`, `columnKind`, `sortRows`, `nextSort`, `filterRows`, `toCsv`, `rowsLabel` |
| `src/features/results/table.test.ts` | create | the flatten, columns, sort, filter and CSV tests |
| `src/lib/argv.ts` | modify | `buildCommand(…, { asTable })`, `canShowTable`, `requestsJson` |
| `src/lib/argv.test.ts` | modify | tests for the above |
| `src/lib/store.ts` | modify | `asTable`, `setAsTable`, `selectCommand(…, opts)` |
| `src/lib/store.test.ts` | modify | the switch reset and opts |
| `src/features/form/CommandForm.tsx` | modify | the switch UI, `asTable` at every build site, plain build for what-if |
| `src/features/form/CommandForm.test.tsx` | modify | the switch tests and the `beforeEach` reset |
| `src/features/guardrails/ConfirmDialog.tsx` | modify | build with `asTable` (same preview as the form) |
| `src/features/palette/openCommand.ts` | modify | restore `asTable` from a history argv |
| `src/features/palette/openCommand.test.ts` | create | the history round trip |
| `src/features/results/store.ts` | create | `useResults` (result, tab) |
| `src/features/results/capture.ts` | create | `startCapture`, `appendOutput`, `finishCapture`, `discardCapture`, `MAX_CAPTURE_CHARS` |
| `src/features/results/capture.test.ts` | create | the capture lifecycle, cap and auto-select |
| `src/features/terminal/runInTerminal.ts` | modify | start and discard the capture |
| `src/App.tsx` | modify | output/exit/context listeners, Ctrl+` tab, then mount `OutputTabs` |
| `src/App.test.tsx` | modify | the mock gains `onRunOutput`; capture and Ctrl+` tests |
| `src/features/results/ResultsTable.tsx` | create | toolbar, cap notice, `<table role="grid">` |
| `src/features/results/ResultsTable.test.tsx` | create | the table component tests |
| `src/features/results/OutputTabs.tsx` | create | tablist, status strip, terminal and table panels |
| `src/features/results/OutputTabs.test.tsx` | create | the tab tests |
| `src/features/terminal/TerminalPane.tsx` | modify | drop `StatusStrip` (moves to `OutputTabs`) |
| `src/styles/tokens.test.ts` | modify | the new contrast pairs |
| `tests/fixtures/runner/az-group-list.json` | create | the fake `az group list -o json` output |
| `src-tauri/src/bin/fake_cli.rs` | modify | `json_fixture`, print the fixture |
| `e2e/table.spec.ts` | create | the switch → run → table → sort → filter flow |
| `README.md` | modify | a "Results table" section |

## Dependency graph

1 (parse) and 2 (table) and 3 (switch) are independent of each other. 4 (capture) needs 1, 2 and 3 (`requestsJson`). 5 (UI) needs 2 and 4. 6 (fake CLI + e2e + README) needs 3 and 5.

Suggested order: 1 → 2 → 3 → 4 → 5 → 6.

| Task | Model tier |
|---|---|
| 1. Output parsing | haiku |
| 2. Table model | haiku |
| 3. The "Show results as a table" switch | sonnet |
| 4. Capture, results store and wiring | sonnet |
| 5. Table and tabs UI | opus |
| 6. Fake CLI fixture, e2e and README | sonnet |

---

### Task 1: Output parsing (pure) — model tier: haiku

**Files:**
- Create: `src/features/results/parse.ts`
- Test: `src/features/results/parse.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `stripAnsi(text: string): string`
  - `joinWrapped(text: string, cols: number): string`
  - `extractJson(raw: string, cols: number): unknown`, which returns `undefined` when there is no JSON
  - `type JsonObject = Record<string, unknown>`
  - `isPlainObject(v: unknown): v is JsonObject`
  - `toObjects(value: unknown): JsonObject[] | null`

- [ ] **Step 1: Write the failing tests** in `src/features/results/parse.test.ts`:

```ts
import { extractJson, joinWrapped, stripAnsi, toObjects } from "./parse";

test("stripAnsi removes colours and normalises line ends", () => {
  expect(stripAnsi("\x1b[32mok\x1b[0m\r\nnext\r")).toBe("ok\nnext\n");
});

test("stripAnsi drops OSC titles, private modes and charset switches", () => {
  expect(stripAnsi("\x1b]0;C:\\az.cmd\x07\x1b[?25l\x1b(Bdone\x1b[?25h")).toBe("done");
});

test("stripAnsi turns ConPTY cursor-forward into spaces and cursor-position into a newline", () => {
  expect(stripAnsi("a\x1b[3Cb")).toBe("a   b");
  expect(stripAnsi("a\x1b[Cb")).toBe("a b");
  expect(stripAnsi("a\x1b[5;1Hb")).toBe("a\nb");
});

test("extractJson reads pretty JSON wrapped in ConPTY noise", () => {
  const raw =
    "\x1b[?25l\x1b[2J\x1b[m\x1b[H[\r\n  {\r\n    \"name\": \"rg-web\",\r\n    \"count\": 2\r\n  }\r\n]\r\n" +
    "\x1b]0;C:\\fake-cli.exe\x07\x1b[?25h";
  expect(extractJson(raw, 120)).toEqual([{ name: "rg-web", count: 2 }]);
});

test("extractJson skips warnings before the JSON", () => {
  expect(extractJson("WARNING: This command is in preview.\r\n{\"a\": 1}\r\n", 120)).toEqual({ a: 1 });
});

test("extractJson skips a trailing warning that contains a brace", () => {
  expect(extractJson("[\n  {\"a\": 1}\n]\nWARNING: see {docs}\n", 120)).toEqual([{ a: 1 }]);
});

test("extractJson keeps runs of spaces inside strings", () => {
  expect(extractJson("{\"a\": \"x\x1b[3Cy\"}", 120)).toEqual({ a: "x   y" });
});

test("extractJson undoes hard wraps at the terminal width", () => {
  const json = '{"name":"abcdefghijklmnopqrstuvwxyz"}';
  const wrapped = (json.match(/.{1,10}/g) ?? []).join("\r\n");
  expect(extractJson(wrapped, 10)).toEqual({ name: "abcdefghijklmnopqrstuvwxyz" });
});

test("extractJson returns undefined for plain text and broken JSON", () => {
  expect(extractJson("fake-run group list\r\n", 120)).toBeUndefined();
  expect(extractJson("[{\"a\": 1}", 120)).toBeUndefined();
  expect(extractJson("", 120)).toBeUndefined();
});

test("joinWrapped joins only lines exactly as wide as the terminal", () => {
  expect(joinWrapped("abcd\nef\ngh", 4)).toBe("abcdef\ngh");
  expect(joinWrapped("abc\nde", 4)).toBe("abc\nde");
});

test("toObjects accepts an object or an array of objects only", () => {
  expect(toObjects({ a: 1 })).toEqual([{ a: 1 }]);
  expect(toObjects([{ a: 1 }, { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
  expect(toObjects([])).toEqual([]);
  expect(toObjects(["a", "b"])).toBeNull();
  expect(toObjects([{ a: 1 }, 2])).toBeNull();
  expect(toObjects([[1]])).toBeNull();
  expect(toObjects("x")).toBeNull();
  expect(toObjects(null)).toBeNull();
  expect(toObjects(undefined)).toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail.** Run: `pnpm test src/features/results/parse.test.ts`. Expected: FAIL, "Failed to resolve import ./parse".

- [ ] **Step 3: Implement** `src/features/results/parse.ts`:

```ts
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
  const text = stripAnsi(raw);
  const direct = parseSpan(text);
  if (direct !== undefined) return direct;
  return cols > 0 ? parseSpan(joinWrapped(text, cols)) : undefined;
}

export function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Rows for the table: an array of objects, or one object as a single row. Anything else gets no table. */
export function toObjects(value: unknown): JsonObject[] | null {
  if (isPlainObject(value)) return [value];
  if (Array.isArray(value) && value.every(isPlainObject)) return value;
  return null;
}
```

- [ ] **Step 4: Run the tests to verify they pass.** Run: `pnpm test src/features/results/parse.test.ts`. Expected: PASS (11 tests). Then run `pnpm lint` and `pnpm typecheck`. Expected: clean. The file-level `eslint-disable no-control-regex` carries its reason, and nothing else is disabled.

- [ ] **Step 5: Commit.**

```bash
git add src/features/results/parse.ts src/features/results/parse.test.ts
git commit -m "feat(results): parse JSON out of terminal output"
```

---

### Task 2: Table model (pure) — model tier: haiku

**Files:**
- Create: `src/features/results/table.ts`
- Test: `src/features/results/table.test.ts`

**Interfaces:**
- Consumes: `isPlainObject`, `JsonObject` from `./parse` (Task 1).
- Produces:
  - Types:
    - `type Cell = string | number | boolean | null`
    - `type TableRow = { index: number; cells: Record<string, Cell> }`
    - `type ResultTable = { runId: string; columns: string[]; rows: TableRow[] }`
    - `type ColumnKind = "number" | "date" | "string"`
    - `type SortState = { column: string; direction: "asc" | "desc" }`
  - `COLUMN_SAMPLE = 200`
  - Functions:
    - `flattenRow(obj: JsonObject): Record<string, Cell>`
    - `deriveColumns(rows: Record<string, Cell>[]): string[]`
    - `buildTable(objects: JsonObject[]): { columns: string[]; rows: TableRow[] }`
    - `cellText(v: Cell | undefined): string`
    - `columnKind(rows: TableRow[], column: string): ColumnKind`
    - `sortRows(rows: TableRow[], sort: SortState, kind: ColumnKind): TableRow[]`
    - `nextSort(current: SortState | null, column: string): SortState | null`
    - `filterRows(rows: TableRow[], columns: string[], query: string): TableRow[]`
    - `toCsv(columns: string[], rows: TableRow[]): string`
    - `rowsLabel(n: number): string` ("1 row", "5,001 rows")

- [ ] **Step 1: Write the failing tests** in `src/features/results/table.test.ts`:

```ts
import {
  buildTable, cellText, columnKind, deriveColumns, filterRows, flattenRow, nextSort, rowsLabel, sortRows, toCsv,
  type TableRow,
} from "./table";

const rowsOf = (values: unknown[], column = "v"): TableRow[] =>
  values.map((v, index) => ({ index, cells: { [column]: v as string | number | null } }));
const col = (rows: TableRow[], column = "v") => rows.map((r) => r.cells[column]);

test("flattenRow flattens one level and keeps deeper values as compact JSON", () => {
  expect({ ...flattenRow({ a: { b: 1, c: { d: 2 } }, e: [1, "x"], f: "s", g: null, h: {} }) }).toEqual({
    "a.b": 1, "a.c": '{"d":2}', e: '[1,"x"]', f: "s", g: null, h: "{}",
  });
});

test("flattenRow keeps a __proto__ key as a plain column", () => {
  const row = flattenRow(JSON.parse('{"__proto__": "x", "a": 1}') as Record<string, unknown>);
  expect(Object.keys(row)).toEqual(["__proto__", "a"]);
  expect(row["__proto__"]).toBe("x");
});

test("deriveColumns is the union of keys in first-seen order", () => {
  expect(deriveColumns([{ a: 1, b: 2 }, { c: 3, a: 4 }])).toEqual(["a", "b", "c"]);
});

test("deriveColumns only samples the first 200 rows", () => {
  const rows = Array.from({ length: 200 }, () => ({ a: 1 }) as Record<string, number>);
  expect(deriveColumns([...rows, { a: 1, late: 2 }])).toEqual(["a"]);
});

test("a key that is null where other rows have dotted columns keeps only the dotted ones", () => {
  const { columns } = buildTable([{ tags: { env: "prod" }, managedBy: null }, { tags: null, managedBy: null }]);
  expect(columns).toEqual(["tags.env", "managedBy"]);
});

test("buildTable keeps the original order as the row index", () => {
  const t = buildTable([{ n: "b" }, { n: "a" }]);
  expect(t.rows.map((r) => [r.index, r.cells.n])).toEqual([[0, "b"], [1, "a"]]);
});

test("cellText shows null and missing as empty", () => {
  expect([cellText(null), cellText(undefined), cellText(true), cellText(0), cellText("x")]).toEqual(["", "", "true", "0", "x"]);
});

test("columnKind detects numbers, numeric strings, ISO dates and strings", () => {
  expect(columnKind(rowsOf([10, 2, null, ""]), "v")).toBe("number");
  expect(columnKind(rowsOf(["10", "-2.5"]), "v")).toBe("number");
  expect(columnKind(rowsOf(["2024-03-01T10:00:00.123456+00:00", "2023-12-31", "2024-01-02 08:00:00Z"]), "v")).toBe("date");
  expect(columnKind(rowsOf(["10", "x"]), "v")).toBe("string");
  expect(columnKind(rowsOf([null]), "v")).toBe("string");
});

test("sortRows sorts numbers numerically, with empties last both ways", () => {
  const rows = rowsOf([10, null, 2, 33]);
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "number"))).toEqual([2, 10, 33, null]);
  expect(col(sortRows(rows, { column: "v", direction: "desc" }, "number"))).toEqual([33, 10, 2, null]);
});

test("sortRows sorts ISO dates by time, not text", () => {
  const rows = rowsOf(["2024-03-01T10:00:00+01:00", "2024-03-01T09:30:00Z", "2023-12-31"]);
  // 10:00+01:00 is 09:00Z, which is before 09:30Z.
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "date"))).toEqual([
    "2023-12-31", "2024-03-01T10:00:00+01:00", "2024-03-01T09:30:00Z",
  ]);
});

test("sortRows sorts strings case-insensitively with numeric parts, and is stable", () => {
  const rows = rowsOf(["vm10", "VM2", "vm2", "alpha"]);
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "string"))).toEqual(["alpha", "VM2", "vm2", "vm10"]);
});

test("nextSort cycles ascending, descending, off; a new column starts ascending", () => {
  expect(nextSort(null, "a")).toEqual({ column: "a", direction: "asc" });
  expect(nextSort({ column: "a", direction: "asc" }, "a")).toEqual({ column: "a", direction: "desc" });
  expect(nextSort({ column: "a", direction: "desc" }, "a")).toBeNull();
  expect(nextSort({ column: "a", direction: "desc" }, "b")).toEqual({ column: "b", direction: "asc" });
});

test("filterRows matches any displayed cell, case-insensitively", () => {
  const t = buildTable([{ name: "rg-web", location: "westeurope" }, { name: "rg-data", location: "NorthEurope" }]);
  expect(filterRows(t.rows, t.columns, "north").map((r) => r.cells.name)).toEqual(["rg-data"]);
  expect(filterRows(t.rows, t.columns, "  ")).toBe(t.rows);
  expect(filterRows(t.rows, ["name"], "europe")).toEqual([]);
});

test("toCsv quotes per RFC 4180 and guards against formulas", () => {
  const t = buildTable([
    { a: 'say "hi"', b: "x,y", c: 3 },
    { a: "=SUM(A1)", b: "line\nbreak", c: -1 },
    { a: " pad", b: null, c: "-5" },
  ]);
  expect(toCsv(t.columns, t.rows)).toBe(
    'a,b,c\r\n"say ""hi""","x,y",3\r\n\'=SUM(A1),"line\nbreak",-1\r\n" pad",,\'-5',
  );
});

test("rowsLabel uses en-US grouping and singular", () => {
  expect([rowsLabel(1), rowsLabel(0), rowsLabel(5001)]).toEqual(["1 row", "0 rows", "5,001 rows"]);
});
```

- [ ] **Step 2: Run the tests to verify they fail.** Run: `pnpm test src/features/results/table.test.ts`. Expected: FAIL, "Failed to resolve import ./table".

- [ ] **Step 3: Implement** `src/features/results/table.ts`:

```ts
import { isPlainObject, type JsonObject } from "./parse";

export type Cell = string | number | boolean | null;
/** `index` is the row's position in the command's output, which is the "unsorted" order. */
export type TableRow = { index: number; cells: Record<string, Cell> };
/** The latest run's parsed output. Memory only: never persisted, never sent to history. */
export type ResultTable = { runId: string; columns: string[]; rows: TableRow[] };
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
```

- [ ] **Step 4: Run the tests to verify they pass.** Run: `pnpm test src/features/results/table.test.ts`. Expected: PASS. Then run `pnpm lint` and `pnpm typecheck`. Expected: clean. (`sensitivity: "base"` makes `VM2` and `vm2` equal, so the stable tie-break keeps their input order. That is what the string test expects.)

- [ ] **Step 5: Commit.**

```bash
git add src/features/results/table.ts src/features/results/table.test.ts
git commit -m "feat(results): table model with flattening, typed sort, filter and CSV"
```

---

### Task 3: The "Show results as a table" switch — model tier: sonnet

**Files:**
- Modify: `src/lib/argv.ts` (`buildCommand` at lines 13–37; add two exports)
- Modify: `src/lib/store.ts` (type at lines 20–42, store at lines 72–95)
- Modify: `src/features/form/CommandForm.tsx` (lines 1, 5, 32–65, 80–127, 233–255)
- Modify: `src/features/guardrails/ConfirmDialog.tsx` (lines 30–37)
- Modify: `src/features/palette/openCommand.ts` (line 13)
- Test: `src/lib/argv.test.ts`, `src/lib/store.test.ts`, `src/features/form/CommandForm.test.tsx`, create `src/features/palette/openCommand.test.ts`

**Interfaces:**
- Consumes: the existing `CommandSchema`, `useBridge`, `buildCommand`, `argvToValues`.
- Produces:
  - `type BuildOptions = { asTable?: boolean }`
  - `buildCommand(schema: CommandSchema, values: FormValues, opts?: BuildOptions): BuiltCommand`. With `asTable` and `canShowTable(schema)`, it appends `"-o"` (kind `"flag"`) and `"json"` (kind `"value"`).
  - `canShowTable(schema: CommandSchema): boolean`
  - `requestsJson(argv: string[]): boolean`. True when argv holds `-o json` or `--output json` as adjacent elements.
  - Store: `asTable: boolean`, `setAsTable(on: boolean): void`, and `selectCommand(command, values?, opts?: { asTable?: boolean })`. `selectCommand` and `clearCommand` reset `asTable` to `opts?.asTable ?? false`.

- [ ] **Step 1: Write the failing argv tests.** Append to `src/lib/argv.test.ts`. Keep its existing imports and add `buildCommand`, `canShowTable`, `formatForDisplay`, `requestsJson`, `argvToValues` to them if they are not already imported, plus `import type { CommandSchema } from "./schema";`:

```ts
const groupList: CommandSchema = {
  id: "az group list", cli: "az", path: ["group", "list"], summary: "List resource groups.", examples: [], risk: "low",
  supportsJsonOutput: true,
  params: [{ name: "--tag", aliases: [], type: "string", required: false, help: "" }],
  source: { generatedFrom: "knack", cliVersion: "fixture" },
};

test("asTable appends -o json as two visible argv elements", () => {
  const built = buildCommand(groupList, { "--tag": "env=prod" }, { asTable: true });
  expect(built.argv).toEqual(["az", "group", "list", "--tag", "env=prod", "-o", "json"]);
  expect(built.kinds.slice(-2)).toEqual(["flag", "value"]);
  expect(formatForDisplay(built)).toBe("az group list --tag env=prod -o json");
});

test("without asTable nothing is added", () => {
  expect(buildCommand(groupList, {}).argv).toEqual(["az", "group", "list"]);
  expect(buildCommand(groupList, {}, { asTable: false }).argv).toEqual(["az", "group", "list"]);
});

test("asTable is ignored when the CLI can't print JSON or the command owns -o/--output", () => {
  expect(canShowTable(groupList)).toBe(true);
  const noJson = { ...groupList, supportsJsonOutput: false };
  expect(canShowTable(noJson)).toBe(false);
  expect(buildCommand(noJson, {}, { asTable: true }).argv).toEqual(["az", "group", "list"]);
  const ownOutput = { ...groupList, params: [{ name: "--output-file", aliases: ["-o"], type: "file" as const, required: false, help: "" }] };
  expect(canShowTable(ownOutput)).toBe(false);
  expect(canShowTable({ ...groupList, params: [{ name: "--output", aliases: [], type: "string" as const, required: false, help: "" }] })).toBe(false);
});

test("requestsJson finds -o json or --output json", () => {
  expect(requestsJson(["az", "group", "list", "-o", "json"])).toBe(true);
  expect(requestsJson(["az", "group", "list", "--output", "json"])).toBe(true);
  expect(requestsJson(["az", "group", "list", "-o", "table"])).toBe(false);
  expect(requestsJson(["az", "group", "list", "json"])).toBe(false);
  expect(requestsJson([])).toBe(false);
});

test("argvToValues ignores the -o json that the switch added", () => {
  expect(argvToValues(groupList, ["az", "group", "list", "--tag", "a=b", "-o", "json"])).toEqual({ "--tag": "a=b" });
});
```

- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm test src/lib/argv.test.ts`. Expected: FAIL (`canShowTable` / `requestsJson` are not exported; `buildCommand` ignores a third argument).

- [ ] **Step 3: Implement in `src/lib/argv.ts`.** Replace the `buildCommand` signature and its end, and add the two helpers below it:

```ts
export type BuildOptions = { asTable?: boolean };

export function buildCommand(schema: CommandSchema, values: FormValues, opts: BuildOptions = {}): BuiltCommand {
  // ...existing body unchanged up to the end of the `for (const p of schema.params)` loop...
  // Visible argv like any other flag: the preview, the gate and the run all see it.
  if (opts.asTable && canShowTable(schema)) {
    push("-o", "flag");
    push("json", "value");
  }
  return { argv, kinds };
}

/**
 * Whether Bridge may add `-o json`: the CLI can print JSON and the command has no `-o`/`--output`
 * of its own, which `-o json` would set instead of the output format.
 */
export function canShowTable(schema: CommandSchema): boolean {
  return schema.supportsJsonOutput && !schema.params.some((p) => [p.name, ...p.aliases].some((n) => n === "-o" || n === "--output"));
}

/** True when argv asks the CLI for JSON output (`-o json` or `--output json`). */
export function requestsJson(argv: string[]): boolean {
  return argv.some((a, i) => (a === "-o" || a === "--output") && argv[i + 1] === "json");
}
```

Keep the existing loop body exactly as it is. Only the signature line, the `if (opts.asTable …)` block before `return`, and the two new functions change.

- [ ] **Step 4: Run the argv tests.** Run: `pnpm test src/lib/argv.test.ts`. Expected: PASS.

- [ ] **Step 5: Write the failing store tests.** Append to `src/lib/store.test.ts`:

```ts
test("the table switch starts off and resets on every command selection", () => {
  const s = useBridge.getState();
  expect(s.asTable).toBe(false);
  s.selectCommand(schema);
  useBridge.getState().setAsTable(true);
  expect(useBridge.getState().asTable).toBe(true);
  useBridge.getState().selectCommand(schema);
  expect(useBridge.getState().asTable).toBe(false);
  useBridge.getState().selectCommand(schema, undefined, { asTable: true });
  expect(useBridge.getState().asTable).toBe(true);
  useBridge.getState().clearCommand();
  expect(useBridge.getState().asTable).toBe(false);
});
```

- [ ] **Step 6: Implement in `src/lib/store.ts`.** In `BridgeState` add:

```ts
  /** "Show results as a table": adds `-o json` to the argv. Off by default, reset per command. */
  asTable: boolean;
  setAsTable: (on: boolean) => void;
```

Change the `selectCommand` type to:

```ts
  selectCommand: (command: CommandSchema, values?: FormValues, opts?: { asTable?: boolean }) => void;
```

In the store body add `asTable: false,` next to `values: {},`, add `setAsTable: (asTable) => set({ asTable }),`, and replace `selectCommand`/`clearCommand` with:

```ts
  selectCommand: (command, values, opts) =>
    set((s) => ({
      command,
      values: values ?? withContext(defaults(command), command, s.activeContext),
      asTable: opts?.asTable ?? false,
      paletteOpen: false,
      confirm: null,
    })),
  clearCommand: () => set({ command: null, values: {}, asTable: false, confirm: null }),
```

Run: `pnpm test src/lib/store.test.ts`. Expected: PASS.

- [ ] **Step 7: Write the failing form tests.** In `src/features/form/CommandForm.test.tsx`, add `asTable: false` to the `useBridge.setState({...})` call in `beforeEach`, then append:

```ts
test("the table switch adds -o json to the preview and to the run", async () => {
  render(<CommandForm />);
  const toggle = screen.getByRole("switch", { name: "Show results as a table" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(screen.getByText("-o json")).toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Name"), "s");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv");
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(screen.getByLabelText("Command preview")).toHaveTextContent("az keyvault secret set --name s --vault-name kv -o json");
  await act(() => runCurrentCommand());
  expect(run.mock.calls[0]![0]).toEqual([...argv, "-o", "json"]);
  expect(runGate).toHaveBeenCalledWith(schema.id, [...argv, "-o", "json"]);
});

test("the table switch is hidden when the CLI can't print JSON", () => {
  useBridge.setState({ command: { ...schema, supportsJsonOutput: false } });
  render(<CommandForm />);
  expect(screen.queryByRole("switch", { name: "Show results as a table" })).not.toBeInTheDocument();
});

test("the table switch is hidden when the command has its own --output", () => {
  useBridge.setState({
    command: { ...schema, params: [...schema.params, { name: "--output", aliases: ["-o"], type: "string", required: false, help: "" }] },
  });
  render(<CommandForm />);
  expect(screen.queryByRole("switch", { name: "Show results as a table" })).not.toBeInTheDocument();
});
```

The keyvault fixture has `supportsJsonOutput: true` and no `-o` param, so the switch shows in the default setup. The test file already imports `act` and `userEvent`.

- [ ] **Step 8: Run them to verify they fail.** Run: `pnpm test src/features/form/CommandForm.test.tsx`. Expected: the three new tests FAIL (no switch); the existing tests still pass.

- [ ] **Step 9: Implement in `CommandForm.tsx`.** Every build site must pass `asTable`, or the post-gate `same()` check will silently refuse the run.

  1. Line 1: `import { useEffect, useId, useMemo, useRef, useState } from "react";`
  2. Line 5: `import { buildCommand, canShowTable, exampleToValues, formatForDisplay } from "../../lib/argv";`
  3. In `runCurrentCommand`:
     - line 32 destructures `asTable` too: `const { command, values, asTable, run, paletteOpen, modalOpen, confirm, setConfirm } = useBridge.getState();`
     - line 39 becomes `const built = buildCommand(command, values, { asTable });`
     - line 56 becomes `if (now.paletteOpen || now.modalOpen || now.command?.id !== command.id || !same(buildCommand(now.command, now.values, { asTable: now.asTable }).argv)) return;`
  4. In the component, after `const dismissedRunId = …` (line 91), add:

```ts
  const asTable = useBridge((s) => s.asTable);
  const setAsTable = useBridge((s) => s.setAsTable);
  const tableSwitchId = useId();
```

  5. The "changing any value cancels a pending repeat" effect (lines 109–113) depends on `[values, asTable]`, because the switch changes the argv too.
  6. Replace lines 125–127 (`built`, `errors` and the early-return guard) with:

```ts
  const built = useMemo(() => (command ? buildCommand(command, values, { asTable }) : null), [command, values, asTable]);
  // What-if never gets `-o json`: its useful output is the formatted diff.
  const plain = useMemo(() => (command ? buildCommand(command, values) : null), [command, values]);
  const errors = useMemo(() => (command ? validate(command, values) : {}), [command, values]);
  if (!command || !built || !plain) return null;
```

  7. In the what-if button's `onClick` (lines 252–256), use `plain`:

```tsx
                onClick={() => {
                  const argv = whatIfArgv(plain.argv);
                  // Same kinds as `plain`, so secret values stay masked in the echoed command.
                  void runInTerminal(argv, formatForDisplay({ ...plain, argv }), { commandId: whatIfId });
                }}
```

  8. In the footer, insert this immediately before `<Preview built={built} />`:

```tsx
        {canShowTable(command) && (
          <div className="flex items-center gap-2.5">
            <button
              id={tableSwitchId}
              type="button"
              role="switch"
              aria-checked={asTable}
              aria-labelledby={`${tableSwitchId}-label`}
              onClick={() => setAsTable(!asTable)}
              className={`relative h-5 w-9 shrink-0 rounded-full border ${asTable ? "border-accent bg-accent" : "border-line-strong bg-raised"}`}
            >
              <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full ${asTable ? "translate-x-[18px] bg-on-accent" : "translate-x-0.5 bg-faint"}`} />
            </button>
            <label id={`${tableSwitchId}-label`} htmlFor={tableSwitchId} className="text-fg">
              Show results as a table
            </label>
            <code className="font-mono text-[12px] text-faint">-o json</code>
          </div>
        )}
```

The switch is in the footer, outside `fieldsRef`, so the "focus the first field" effect never lands on it.

- [ ] **Step 10: ConfirmDialog and openCommand.**
  - In `ConfirmDialog.tsx`'s `ConfirmBody`, add `const asTable = useBridge((s) => s.asTable);` and change the build to `useMemo(() => (command ? buildCommand(command, values, { asTable }) : null), [command, values, asTable])`. The dialog's preview must equal the argv in `confirm.argv`.
  - In `openCommand.ts`, change the import to `import { argvToValues, canShowTable, requestsJson } from "../../lib/argv";` and line 13 to:

```ts
  const asTable = !!argv && requestsJson(argv) && canShowTable(schema);
  useBridge.getState().selectCommand(schema, argv ? argvToValues(schema, argv) : undefined, { asTable });
```

Create `src/features/palette/openCommand.test.ts`:

```ts
import { QueryClient } from "@tanstack/react-query";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { openCommand } from "./openCommand";

vi.mock("../../lib/ipc", () => ({ ipc: { getCommand: () => Promise.reject(new Error("served from the cache")) } }));

const groupList: CommandSchema = {
  id: "az group list", cli: "az", path: ["group", "list"], summary: "List resource groups.", examples: [], risk: "low",
  supportsJsonOutput: true,
  params: [{ name: "--tag", aliases: [], type: "string", required: false, help: "" }],
  source: { generatedFrom: "knack", cliVersion: "fixture" },
};

function client() {
  const c = new QueryClient();
  c.setQueryData(["command", groupList.id], groupList);
  return c;
}

beforeEach(() => useBridge.setState(useBridge.getInitialState()));

test("re-opening a history run that used -o json turns the table switch back on", async () => {
  await openCommand(client(), groupList.id, ["az", "group", "list", "--tag", "a=b", "-o", "json"]);
  expect(useBridge.getState().values).toEqual({ "--tag": "a=b" });
  expect(useBridge.getState().asTable).toBe(true);
});

test("a history run without -o json, or a plain open, leaves it off", async () => {
  await openCommand(client(), groupList.id, ["az", "group", "list"]);
  expect(useBridge.getState().asTable).toBe(false);
  useBridge.getState().setAsTable(true);
  await openCommand(client(), groupList.id);
  expect(useBridge.getState().asTable).toBe(false);
});
```

- [ ] **Step 11: Run all checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass. That includes `guardrails.test.tsx`, which builds the dialog preview with the default `asTable: false`.

- [ ] **Step 12: Commit.**

```bash
git add src/lib/argv.ts src/lib/argv.test.ts src/lib/store.ts src/lib/store.test.ts src/features/form/CommandForm.tsx src/features/form/CommandForm.test.tsx src/features/guardrails/ConfirmDialog.tsx src/features/palette/openCommand.ts src/features/palette/openCommand.test.ts
git commit -m "feat(form): Show results as a table switch adds a visible -o json"
```

---

### Task 4: Capture, results store and wiring — model tier: sonnet

**Files:**
- Create: `src/features/results/store.ts`, `src/features/results/capture.ts`
- Test: `src/features/results/capture.test.ts`
- Modify: `src/features/terminal/runInTerminal.ts` (lines 1–33)
- Modify: `src/App.tsx` (imports; the Ctrl+` branch at lines 26–28; the subscriptions at lines 39–56)
- Modify: `src/App.test.tsx` (the `events` mock; new tests)

**Interfaces:**
- Consumes:
  - `extractJson`, `toObjects` (Task 1)
  - `buildTable`, `ResultTable` (Task 2)
  - `requestsJson` (Task 3)
  - `events.onRunOutput`, `events.onRunExit`, `events.onContextSwitched` (existing, in `src/lib/ipc.ts`)
- Produces:
  - `type OutputTab = "terminal" | "table"`
  - `useResults`, a Zustand store `{ result: ResultTable | null; tab: OutputTab; setTab(tab); show(result, select: boolean); clear() }`. `setTab("table")` with no result stays on `"terminal"`. `clear()` sets `result: null, tab: "terminal"`.
  - `MAX_CAPTURE_CHARS = 20 * 1024 * 1024`
  - `startCapture(runId: string, argv: string[], cols: number, capture: boolean): void`
  - `appendOutput(runId: string, data: string): void`
  - `finishCapture(runId: string, code: number | null): void`
  - `discardCapture(runId: string): void`

- [ ] **Step 1: Write the failing tests** in `src/features/results/capture.test.ts`:

```ts
import { appendOutput, discardCapture, finishCapture, MAX_CAPTURE_CHARS, startCapture } from "./capture";
import { useResults } from "./store";

const ARGV_JSON = ["az", "group", "list", "-o", "json"];
const ARGV_PLAIN = ["az", "group", "list"];
const OUTPUT = '[\r\n  {"name": "rg-a", "properties": {"state": "Succeeded"}},\r\n  {"name": "rg-b"}\r\n]\r\n';

beforeEach(() => useResults.setState(useResults.getInitialState()));

test("a -o json run that exits 0 shows its table and selects the Table tab", () => {
  startCapture("r1", ARGV_JSON, 120, true);
  appendOutput("r1", OUTPUT.slice(0, 10));
  appendOutput("r1", OUTPUT.slice(10));
  finishCapture("r1", 0);
  const { result, tab } = useResults.getState();
  expect(result?.runId).toBe("r1");
  expect(result?.columns).toEqual(["name", "properties.state"]);
  expect(result?.rows).toHaveLength(2);
  expect(tab).toBe("table");
});

test("JSON from a run that didn't ask for it offers the table without switching to it", () => {
  startCapture("r1", ARGV_PLAIN, 120, true);
  appendOutput("r1", OUTPUT);
  finishCapture("r1", 0);
  expect(useResults.getState().result?.rows).toHaveLength(2);
  expect(useResults.getState().tab).toBe("terminal");
});

test("a non-zero exit, a non-JSON output or another run's output gives no table", () => {
  startCapture("r1", ARGV_JSON, 120, true);
  appendOutput("r1", OUTPUT);
  finishCapture("r1", 1);
  expect(useResults.getState().result).toBeNull();

  startCapture("r2", ARGV_JSON, 120, true);
  appendOutput("r2", "ERROR: something failed\r\n");
  finishCapture("r2", 0);
  expect(useResults.getState().result).toBeNull();

  startCapture("r3", ARGV_JSON, 120, true);
  appendOutput("other", OUTPUT);
  finishCapture("r3", 0);
  expect(useResults.getState().result).toBeNull();
});

test("output past 20 MB gives no table", () => {
  startCapture("r1", ARGV_JSON, 120, true);
  appendOutput("r1", " ".repeat(MAX_CAPTURE_CHARS));
  appendOutput("r1", "[{\"a\": 1}]");
  finishCapture("r1", 0);
  expect(useResults.getState().result).toBeNull();
});

test("starting a run clears the previous table (latest run only)", () => {
  startCapture("r1", ARGV_JSON, 120, true);
  appendOutput("r1", OUTPUT);
  finishCapture("r1", 0);
  expect(useResults.getState().result).not.toBeNull();
  startCapture("r2", ["az", "login"], 120, false);
  expect(useResults.getState().result).toBeNull();
  expect(useResults.getState().tab).toBe("terminal");
  appendOutput("r2", OUTPUT);
  finishCapture("r2", 0);
  expect(useResults.getState().result).toBeNull();
});

test("a run that failed to start is discarded", () => {
  startCapture("r1", ARGV_JSON, 120, true);
  discardCapture("r1");
  appendOutput("r1", OUTPUT);
  finishCapture("r1", 0);
  expect(useResults.getState().result).toBeNull();
});

test("setTab can't select the Table tab without a result", () => {
  useResults.getState().setTab("table");
  expect(useResults.getState().tab).toBe("terminal");
});
```

- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm test src/features/results/capture.test.ts`. Expected: FAIL, "Failed to resolve import ./capture".

- [ ] **Step 3: Implement `src/features/results/store.ts`.**

```ts
import { create } from "zustand";
import type { ResultTable } from "./table";

export type OutputTab = "terminal" | "table";

type ResultsState = {
  /** The latest run's parsed output. Memory only: never persisted, never sent to history, never logged. */
  result: ResultTable | null;
  tab: OutputTab;
  setTab: (tab: OutputTab) => void;
  /** `select` opens the Table tab: the run asked for `-o json`. */
  show: (result: ResultTable, select: boolean) => void;
  clear: () => void;
};

export const useResults = create<ResultsState>()((set) => ({
  result: null,
  tab: "terminal",
  setTab: (tab) => set((s) => ({ tab: tab === "table" && !s.result ? "terminal" : tab })),
  show: (result, select) => set((s) => ({ result, tab: select ? "table" : s.tab })),
  clear: () => set({ result: null, tab: "terminal" }),
}));
```

- [ ] **Step 4: Implement `src/features/results/capture.ts`.**

```ts
import { requestsJson } from "../../lib/argv";
import { extractJson, toObjects } from "./parse";
import { useResults } from "./store";
import { buildTable } from "./table";

/** Past this much output (UTF-16 code units of decoded text) the run gets no table. */
export const MAX_CAPTURE_CHARS = 20 * 1024 * 1024;

type Capture = { runId: string; cols: number; wantTable: boolean; chunks: string[]; size: number; overflow: boolean };

/** The one run being captured. Its text lives here until exit, then only the parsed table is kept. */
let current: Capture | null = null;

/**
 * A run is starting. The previous result goes (latest run only). `capture` is false for runs that
 * aren't catalog commands (sign-in from the context bar): those never get a table.
 * `cols` is the terminal width, used to undo hard wraps.
 */
export function startCapture(runId: string, argv: string[], cols: number, capture: boolean): void {
  useResults.getState().clear();
  current = capture ? { runId, cols, wantTable: requestsJson(argv), chunks: [], size: 0, overflow: false } : null;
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

/** On exit 0, parse the output; an array of objects or one object becomes the table. */
export function finishCapture(runId: string, code: number | null): void {
  const c = current;
  if (!c || c.runId !== runId) return;
  current = null;
  if (code !== 0 || c.overflow) return;
  const objects = toObjects(extractJson(c.chunks.join(""), c.cols));
  if (!objects) return;
  useResults.getState().show({ runId, ...buildTable(objects) }, c.wantTable);
}
```

Run: `pnpm test src/features/results/capture.test.ts`. Expected: PASS.

- [ ] **Step 5: Start and discard the capture in `runInTerminal.ts`.** Add `import { discardCapture, startCapture } from "../results/capture";`, then replace the body from `terminalBus.write(...)` to the end of the function with:

```ts
  terminalBus.write(`\r\n${ACCENT}›${RESET} ${display}\r\n`);
  const { cols, rows } = terminalBus.size();
  // Before the IPC call: output events can arrive before runCommand resolves.
  startCapture(runId, argv, cols, opts.commandId != null);
  try {
    await ipc.runCommand(runId, opts.commandId ?? null, argv, cols, rows, opts.confirmation ?? null);
  } catch (err) {
    afterExit.delete(runId);
    discardCapture(runId);
    const message = String(err);
    useBridge.getState().failRun(runId, message);
    terminalBus.write(`${RED}${message}${RESET}\r\n`);
  }
```

The existing `runInTerminal.test.ts` tests still pass unchanged. Add one test there:

```ts
test("starting a run clears the previous table", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  useResults.setState({ result: { runId: "old", columns: ["a"], rows: [] }, tab: "table" });
  await runInTerminal(["az", "group", "list"], "az group list", { commandId: "az group list" });
  expect(useResults.getState().result).toBeNull();
  expect(useResults.getState().tab).toBe("terminal");
});
```

with `import { useResults } from "../results/store";` at the top.

- [ ] **Step 6: Wire the events in `App.tsx`.** Add these imports:

```ts
import { appendOutput, finishCapture } from "./features/results/capture";
import { useResults } from "./features/results/store";
```

Change the Ctrl+` branch to:

```ts
      } else if (e.key === "`") {
        e.preventDefault();
        useResults.getState().setTab("terminal");
        terminalBus.focus();
```

Replace the `subs` array with:

```ts
    const subs = [
      events.onRunOutput((p) => appendOutput(p.runId, p.data)),
      events.onRunExit((p) => {
        // Parsed first, so the Table tab and "Done" appear together.
        finishCapture(p.runId, p.code);
        handleRunExit(p.runId, p.code, p.durationMs);
        void queryClient.invalidateQueries({ queryKey: ["history"] });
        // Any run may have changed where Bridge points (az account set, pac auth select, ...).
        void queryClient.invalidateQueries({ queryKey: ["context"] });
      }),
      events.onCatalogUpdated((statuses) => {
        queryClient.setQueryData(["catalogStatus"], statuses);
        void queryClient.invalidateQueries({ queryKey: ["index"] });
      }),
      // Also fires when deleting the active context falls back to Default.
      events.onContextSwitched(() => {
        // The table showed the previous tenant's output.
        useResults.getState().clear();
        void queryClient.invalidateQueries({ queryKey: ["context"] });
        void queryClient.invalidateQueries({ queryKey: ["activeContext"] });
      }),
    ];
```

- [ ] **Step 7: Update `App.test.tsx`.** The mock must provide `onRunOutput`, or the app throws on mount. Replace the `events` part of the `vi.mock("./lib/ipc", …)` factory and add the handler arrays:

```ts
type RunOutput = { runId: string; data: string };
const runOutputHandlers: ((p: RunOutput) => void)[] = [];
const contextSwitchedHandlers: (() => void)[] = [];
```

```ts
  events: {
    onRunOutput: (cb: (p: RunOutput) => void) => {
      runOutputHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onRunExit: (cb: (p: RunExit) => void) => {
      runExitHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onCatalogUpdated: () => Promise.resolve(() => {}),
    onContextSwitched: (cb: () => void) => {
      contextSwitchedHandlers.push(cb);
      return Promise.resolve(() => {});
    },
  },
```

Then append the tests. Import `act` from `@testing-library/react`, `startCapture` from `./features/results/capture`, and `useResults` from `./features/results/store`:

```ts
test("run output is captured and a JSON run offers the table", () => {
  renderApp();
  act(() => startCapture("r9", ["az", "group", "list", "-o", "json"], 120, true));
  act(() => runOutputHandlers.at(-1)?.({ runId: "r9", data: '[{"name": "rg-a"}]\r\n' }));
  act(() => runExitHandlers.at(-1)?.({ runId: "r9", code: 0, durationMs: 5 }));
  expect(useResults.getState().result?.rows).toHaveLength(1);
  expect(useResults.getState().tab).toBe("table");
});

test("a context switch clears the table; Ctrl+backtick returns to the terminal", () => {
  renderApp();
  act(() => useResults.setState({ result: { runId: "r1", columns: ["a"], rows: [] }, tab: "table" }));
  fireEvent.keyDown(window, { key: "`", ctrlKey: true });
  expect(useResults.getState().tab).toBe("terminal");
  act(() => contextSwitchedHandlers.at(-1)?.());
  expect(useResults.getState().result).toBeNull();
});
```

- [ ] **Step 8: Run all checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass.

- [ ] **Step 9: Commit.**

```bash
git add src/features/results/store.ts src/features/results/capture.ts src/features/results/capture.test.ts src/features/terminal/runInTerminal.ts src/features/terminal/runInTerminal.test.ts src/App.tsx src/App.test.tsx
git commit -m "feat(results): capture the latest run's output in memory and parse it on exit"
```

---

### Task 5: Table and tabs UI — model tier: opus

**Files:**
- Create: `src/features/results/ResultsTable.tsx`, `src/features/results/OutputTabs.tsx`
- Test: `src/features/results/ResultsTable.test.tsx`, `src/features/results/OutputTabs.test.tsx`
- Modify: `src/features/terminal/TerminalPane.tsx` (remove the `StatusStrip` import on line 8 and `<StatusStrip />` on line 102)
- Modify: `src/App.tsx` (mount `OutputTabs` instead of `TerminalPane`)
- Modify: `src/styles/tokens.test.ts` (the new pairs)

**Interfaces:**
- Consumes:
  - `ResultTable`, `cellText`, `columnKind`, `filterRows`, `sortRows`, `nextSort`, `toCsv`, `rowsLabel`, `SortState`, `ColumnKind` (Task 2)
  - `useResults`, `OutputTab` (Task 4)
  - the existing `TerminalPane` and `StatusStrip`
- Produces:
  - `ResultsTable({ table }: { table: ResultTable })` and `RENDER_CAP = 5000`
  - `OutputTabs()`, the right pane
  - Accessible names the e2e relies on:
    - tabs "Terminal" and "Table, N rows"
    - the grid "Results"
    - the searchbox "Filter rows"
    - the buttons "Copy cell" and "Copy as CSV"
    - column header buttons named by their key

- [ ] **Step 1: Write the failing table tests** in `src/features/results/ResultsTable.test.tsx`:

```tsx
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ResultsTable } from "./ResultsTable";
import { buildTable, type ResultTable } from "./table";

const groups = [
  { name: "rg-data", location: "northeurope", properties: { provisioningState: "Succeeded" }, count: 10 },
  { name: "rg-web", location: "westeurope", properties: { provisioningState: "Succeeded" }, count: 2 },
  { name: "rg-app", location: "eastus", properties: { provisioningState: "Deleting" }, count: 33, managedBy: null },
];
const table = (objects: Record<string, unknown>[] = groups): ResultTable => ({ runId: "r1", ...buildTable(objects) });

const writeText = vi.fn((_text: string) => Promise.resolve());
beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

const grid = () => screen.getByRole("grid", { name: "Results" });
const bodyRows = () => within(grid()).getAllByRole("row").slice(1);
const column = (i: number) => bodyRows().map((r) => within(r).getAllByRole("gridcell")[i]!.textContent);
const header = (name: string) => screen.getByRole("columnheader", { name });

test("renders a real table with flattened columns and a row count", () => {
  render(<ResultsTable table={table()} />);
  expect(grid().tagName).toBe("TABLE");
  expect(within(grid()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
    "name", "location", "properties.provisioningState", "count", "managedBy",
  ]);
  expect(screen.getByText("3 rows")).toBeInTheDocument();
  expect(column(4)).toEqual(["", "", ""]);
});

test("a header click cycles ascending, descending and the output order", () => {
  render(<ResultsTable table={table()} />);
  const sortName = () => fireEvent.click(within(header("name")).getByRole("button"));
  sortName();
  expect(header("name")).toHaveAttribute("aria-sort", "ascending");
  expect(column(0)).toEqual(["rg-app", "rg-data", "rg-web"]);
  sortName();
  expect(header("name")).toHaveAttribute("aria-sort", "descending");
  expect(column(0)).toEqual(["rg-web", "rg-data", "rg-app"]);
  sortName();
  expect(header("name")).not.toHaveAttribute("aria-sort");
  expect(column(0)).toEqual(["rg-data", "rg-web", "rg-app"]);
  expect(header("location")).not.toHaveAttribute("aria-sort");
});

test("numbers sort as numbers", () => {
  render(<ResultsTable table={table()} />);
  fireEvent.click(within(header("count")).getByRole("button"));
  expect(column(3)).toEqual(["2", "10", "33"]);
});

test("the filter matches any cell and says how many match", async () => {
  render(<ResultsTable table={table()} />);
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "NORTH" } });
  expect(await screen.findByText("1 of 3 rows")).toBeInTheDocument();
  expect(column(0)).toEqual(["rg-data"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "nothing-like-this" } });
  expect(await screen.findByText("No rows match “nothing-like-this”.")).toBeInTheDocument();
});

test("rendering stops at 5,000 rows with a notice", () => {
  render(<ResultsTable table={table(Array.from({ length: 5001 }, (_, i) => ({ n: i })))} />);
  expect(bodyRows()).toHaveLength(5000);
  expect(screen.getByText("Showing 5,000 of 5,001 rows. Filter to narrow them down.")).toBeInTheDocument();
}, 30_000);

test("an empty list says so", () => {
  render(<ResultsTable table={table([])} />);
  expect(screen.getByText("The command returned an empty list.")).toBeInTheDocument();
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
});

test("Copy as CSV copies every filtered, sorted row", async () => {
  render(<ResultsTable table={table()} />);
  fireEvent.click(within(header("name")).getByRole("button"));
  fireEvent.click(screen.getByRole("button", { name: "Copy as CSV" }));
  expect(writeText).toHaveBeenCalledWith(
    "name,location,properties.provisioningState,count,managedBy\r\n" +
      "rg-app,eastus,Deleting,33,\r\nrg-data,northeurope,Succeeded,10,\r\nrg-web,westeurope,Succeeded,2,",
  );
  expect(await screen.findByText("Copied 3 rows as CSV.")).toBeInTheDocument();
});

test("Copy cell copies the focused cell; arrows move and Ctrl+C copies", () => {
  render(<ResultsTable table={table()} />);
  const location = within(bodyRows()[0]!).getAllByRole("gridcell")[1]!;
  expect(location).toHaveAttribute("tabindex", "-1");
  act(() => location.focus());
  expect(location).toHaveAttribute("tabindex", "0");
  fireEvent.click(screen.getByRole("button", { name: "Copy cell" }));
  expect(writeText).toHaveBeenLastCalledWith("northeurope");
  fireEvent.keyDown(location, { key: "ArrowDown" });
  expect(document.activeElement).toHaveTextContent("westeurope");
  fireEvent.keyDown(document.activeElement!, { key: "c", ctrlKey: true });
  expect(writeText).toHaveBeenLastCalledWith("westeurope");
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toHaveAttribute("data-cell", "1:4");
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toHaveAttribute("data-cell", "1:0");
  expect(document.activeElement).toHaveTextContent("rg-web");
});
```

Sort order note: `rg-data` comes first in the output, so "original order" is data, web, app. That differs from both sorted orders, which is the point of the fixture.

- [ ] **Step 2: Write the failing tab tests** in `src/features/results/OutputTabs.test.tsx`:

```tsx
import { act, fireEvent, render, screen } from "@testing-library/react";
import { OutputTabs } from "./OutputTabs";
import { useResults } from "./store";
import { buildTable } from "./table";

// xterm needs a real canvas.
vi.mock("../terminal/TerminalPane", () => ({ TerminalPane: () => <div data-testid="terminal" /> }));
vi.mock("../../lib/ipc", () => ({ ipc: { cancelRun: () => Promise.resolve() } }));

const result = { runId: "r1", ...buildTable([{ name: "a" }, { name: "b" }]) };
beforeEach(() => useResults.setState(useResults.getInitialState()));

test("only the Terminal tab shows until a run has a table", () => {
  render(<OutputTabs />);
  expect(screen.getAllByRole("tab")).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("status")).toBeInTheDocument();
});

test("a result adds a Table tab with its count; the terminal stays mounted", () => {
  render(<OutputTabs />);
  act(() => useResults.getState().show(result, false));
  const tableTab = screen.getByRole("tab", { name: "Table, 2 rows" });
  expect(tableTab).toHaveAttribute("aria-selected", "false");
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
  fireEvent.click(tableTab);
  expect(tableTab).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("grid", { name: "Results" })).toBeInTheDocument();
  expect(screen.getByTestId("terminal")).toBeInTheDocument();
  expect(screen.getByText("Results ready: 2 rows in the Table tab.")).toBeInTheDocument();
});

test("arrow keys, Home and End move between tabs with a single tab stop", () => {
  render(<OutputTabs />);
  act(() => useResults.getState().show(result, false));
  const terminal = screen.getByRole("tab", { name: "Terminal" });
  const tableTab = screen.getByRole("tab", { name: "Table, 2 rows" });
  expect(terminal).toHaveAttribute("tabindex", "0");
  expect(tableTab).toHaveAttribute("tabindex", "-1");
  act(() => terminal.focus());
  fireEvent.keyDown(terminal, { key: "ArrowRight" });
  expect(tableTab).toHaveFocus();
  expect(tableTab).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(tableTab, { key: "Home" });
  expect(terminal).toHaveFocus();
  fireEvent.keyDown(terminal, { key: "End" });
  expect(tableTab).toHaveFocus();
  fireEvent.keyDown(tableTab, { key: "ArrowLeft" });
  expect(terminal).toHaveFocus();
});

test("a run that asked for a table opens it; clearing returns to Terminal", () => {
  render(<OutputTabs />);
  act(() => useResults.getState().show(result, true));
  expect(screen.getByRole("tab", { name: "Table, 2 rows" })).toHaveAttribute("aria-selected", "true");
  act(() => useResults.getState().clear());
  expect(screen.queryByRole("tab", { name: /Table/ })).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
});
```

- [ ] **Step 3: Run them to verify they fail.** Run: `pnpm test src/features/results`. Expected: the two new files FAIL on unresolved imports. Tasks 1, 2 and 4's tests still pass.

- [ ] **Step 4: Implement `src/features/results/ResultsTable.tsx`.**

```tsx
import { type KeyboardEvent, useDeferredValue, useMemo, useRef, useState } from "react";
import { CaretDown, CaretUp, Check, Copy, MagnifyingGlass } from "@phosphor-icons/react";
import {
  cellText, type ColumnKind, columnKind, filterRows, nextSort, type ResultTable, rowsLabel, type SortState, sortRows, toCsv,
} from "./table";

/** Rows rendered at most. Filtering, sorting and Copy as CSV still use every row. */
export const RENDER_CAP = 5000;
const PAGE = 20;
const fmt = (n: number) => n.toLocaleString("en-US");
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

type Copied = { what: "cell" | "csv"; message: string } | null;

export function ResultsTable({ table }: { table: ResultTable }) {
  const { columns, rows } = table;
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState<SortState | null>(null);
  const [active, setActive] = useState({ r: 0, c: 0 });
  const [copied, setCopied] = useState<Copied>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const kinds = useMemo(() => new Map<string, ColumnKind>(columns.map((c) => [c, columnKind(rows, c)])), [columns, rows]);
  const filtered = useMemo(() => filterRows(rows, columns, deferredQuery), [rows, columns, deferredQuery]);
  const sorted = useMemo(() => (sort ? sortRows(filtered, sort, kinds.get(sort.column) ?? "string") : filtered), [filtered, sort, kinds]);
  const visible = useMemo(() => sorted.slice(0, RENDER_CAP), [sorted]);
  // The active cell, kept inside what is rendered after a filter or sort.
  const r = clamp(active.r, 0, Math.max(0, visible.length - 1));
  const c = clamp(active.c, 0, Math.max(0, columns.length - 1));
  const filtering = deferredQuery.trim() !== "";

  const flash = (next: NonNullable<Copied>) => {
    setCopied(next);
    window.setTimeout(() => setCopied((cur) => (cur === next ? null : cur)), 1400);
  };
  const copyCell = async () => {
    const row = visible[r];
    const column = columns[c];
    if (!row || column === undefined) return;
    await navigator.clipboard.writeText(cellText(row.cells[column]));
    flash({ what: "cell", message: "Cell copied." });
  };
  const copyCsv = async () => {
    await navigator.clipboard.writeText(toCsv(columns, sorted));
    flash({ what: "csv", message: `Copied ${rowsLabel(sorted.length)} as CSV.` });
  };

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
      void copyCell();
    }
  };

  const toolButton =
    "flex items-center gap-1.5 rounded-ctl border border-line-strong px-2 py-1 text-[12px] text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45";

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
        <button type="button" onClick={() => void copyCell()} disabled={visible.length === 0 || columns.length === 0} className={toolButton}>
          {copied?.what === "cell" ? <Check size={14} weight="regular" aria-hidden /> : <Copy size={14} weight="regular" aria-hidden />}
          Copy cell
        </button>
        <button type="button" onClick={() => void copyCsv()} disabled={sorted.length === 0} className={toolButton}>
          {copied?.what === "csv" ? <Check size={14} weight="regular" aria-hidden /> : <Copy size={14} weight="regular" aria-hidden />}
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
                      className="border-b border-line-strong p-0 text-left font-medium"
                    >
                      <button
                        type="button"
                        onClick={() => setSort((s) => nextSort(s, col))}
                        title={`Sort by ${col}`}
                        className={`flex w-full items-center gap-1 px-3 py-1.5 whitespace-nowrap hover:text-fg ${dir ? "text-fg" : "text-muted"}`}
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
```

- [ ] **Step 5: Implement `src/features/results/OutputTabs.tsx`.**

```tsx
import { type KeyboardEvent, useRef } from "react";
import { Table as TableIcon, TerminalWindow } from "@phosphor-icons/react";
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
            <ResultsTable key={result.runId} table={result} />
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
```

- [ ] **Step 6: Move the status strip and mount the tabs.**
  - In `TerminalPane.tsx`, delete `import { StatusStrip } from "./StatusStrip";` and the `<StatusStrip />` line. The section stays `flex h-full flex-col bg-sunken`, with the host `div` as its only child.
  - In `App.tsx`, replace `import { TerminalPane } from "./features/terminal/TerminalPane";` with `import { OutputTabs } from "./features/results/OutputTabs";`, and `<TerminalPane />` with `<OutputTabs />`.
  - `App.test.tsx` still mocks `./features/terminal/TerminalPane`. That mock applies inside `OutputTabs` too, because it is the same module.

- [ ] **Step 7: Contrast pairs.** In `src/styles/tokens.test.ts`, extend `pairs` with the combinations the table and tabs introduce:

```ts
  ["text-muted", "bg-sunken"], ["text-faint", "bg-sunken"], ["text", "bg-raised"], ["warn", "bg-sunken"],
```

- [ ] **Step 8: Run all checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass, including the new contrast pairs (each computes above 4.5:1 with the current Graphite tokens). If a pair fails, use a passing token for that element rather than changing a token value. Token values belong to Part D's theme work.

- [ ] **Step 9: Look at it.** Run `pnpm tauri dev`. Open `az group list` with a signed-in az (or skip this if no CLI is available; Task 6's e2e screenshot covers it). Check the following:
  - the tab row and the status strip line up with the form pane's chrome;
  - the badge and the selected tab's accent underline read clearly;
  - long cells truncate with a tooltip;
  - the sticky header stays visible while scrolling;
  - keyboard focus is visible on tabs, header buttons and cells.

  Fix spacing only with existing tokens and Tailwind spacing.

- [ ] **Step 10: Commit.**

```bash
git add src/features/results/ResultsTable.tsx src/features/results/ResultsTable.test.tsx src/features/results/OutputTabs.tsx src/features/results/OutputTabs.test.tsx src/features/terminal/TerminalPane.tsx src/App.tsx src/styles/tokens.test.ts
git commit -m "feat(results): Table tab with sort, filter, copy as CSV and copy cell"
```

---

### Task 6: Fake CLI fixture, e2e and README — model tier: sonnet

**Files:**
- Create: `tests/fixtures/runner/az-group-list.json`
- Modify: `src-tauri/src/bin/fake_cli.rs`
- Create: `e2e/table.spec.ts`
- Modify: `README.md` (a new section after "Contexts and guardrails")

**Interfaces:**
- Consumes:
  - `launchApp()` from `e2e/app.ts`
  - the fixture catalog's `az group list` (`supportsJsonOutput: true`, one param `--tag`, low risk)
  - the UI names from Tasks 3 and 5
- Produces: `fake-cli group list -o json` prints exactly the fixture file.

- [ ] **Step 0: Check for Part A.** Run `git log --oneline -- src-tauri/src/bin/fake_cli.rs tests/fixtures/runner`.
  - If Part A already added a JSON-fixture mechanism for `group list`, keep it. Skip Steps 1–4 except for any test that is missing, and set `FIXTURE` in Step 5 to Part A's file.
  - Part A's fixture must have at least three groups, one location containing "north", and a nested `properties` object. If it lacks them, extend Part A's file rather than adding a second one.

- [ ] **Step 1: The fixture.** Create `tests/fixtures/runner/az-group-list.json`:

```json
[
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-web",
    "location": "westeurope",
    "managedBy": null,
    "name": "rg-web",
    "properties": { "provisioningState": "Succeeded" },
    "tags": { "env": "prod" },
    "type": "Microsoft.Resources/resourceGroups"
  },
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data",
    "location": "northeurope",
    "managedBy": null,
    "name": "rg-data",
    "properties": { "provisioningState": "Succeeded" },
    "tags": null,
    "type": "Microsoft.Resources/resourceGroups"
  },
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-app",
    "location": "eastus",
    "managedBy": null,
    "name": "rg-app",
    "properties": { "provisioningState": "Deleting" },
    "tags": { "env": "dev", "owner": "ops" },
    "type": "Microsoft.Resources/resourceGroups"
  }
]
```

- [ ] **Step 2: Write the failing Rust tests.** Append to `src-tauri/src/bin/fake_cli.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::json_fixture;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn group_list_with_json_output_prints_the_fixture() {
        for flag in ["-o", "--output"] {
            let out = json_fixture(&args(&["group", "list", flag, "json"])).expect("fixture");
            let value: serde_json::Value = serde_json::from_str(out).expect("fixture is JSON");
            assert!(value.as_array().is_some_and(|a| a.len() >= 3));
        }
        assert!(json_fixture(&args(&["group", "list", "--tag", "a=b", "-o", "json"])).is_some());
    }

    #[test]
    fn other_commands_and_formats_keep_echoing() {
        assert!(json_fixture(&args(&["group", "list"])).is_none());
        assert!(json_fixture(&args(&["group", "list", "-o", "table"])).is_none());
        assert!(json_fixture(&args(&["keyvault", "secret", "set", "-o", "json"])).is_none());
    }
}
```

Run: `cargo test --manifest-path src-tauri/Cargo.toml --bin fake-cli`. Expected: FAIL to compile, "cannot find function `json_fixture`".

- [ ] **Step 3: Implement.** Replace the top of `fake_cli.rs` (the doc comment and `main`) with:

```rust
//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
//! A command that has a JSON fixture and asks for `-o json` prints only that fixture (no echo
//! line), the way az prints JSON. The results-table e2e parses it.

const GROUP_LIST: &str = include_str!("../../../tests/fixtures/runner/az-group-list.json");

/// The fixture JSON for `args` (the argv after the program), when it asks for JSON output.
fn json_fixture(args: &[String]) -> Option<&'static str> {
    let wants_json = args.windows(2).any(|w| matches!(w[0].as_str(), "-o" | "--output") && w[1] == "json");
    if !wants_json {
        return None;
    }
    let path: Vec<&str> = args.iter().take_while(|a| !a.starts_with('-')).map(String::as_str).collect();
    match path.as_slice() {
        ["group", "list"] => Some(GROUP_LIST),
        _ => None,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(json) = json_fixture(&args) {
        print!("{json}");
        return;
    }
    println!("fake-run {}", args.join(" "));
    if args.iter().any(|a| a == "slow") {
        std::thread::sleep(std::time::Duration::from_secs(4));
    }
    if args.iter().any(|a| a == "fail") {
        eprintln!("simulated failure");
        std::process::exit(1);
    }
}
```

`serde_json` is already a dependency of the `bridge` package, so the bin's tests can use it.

- [ ] **Step 4: Run the Rust checks.** Run: `cargo test --manifest-path src-tauri/Cargo.toml --bin fake-cli`, then the full `cargo test --manifest-path src-tauri/Cargo.toml` and clippy. Expected: all pass, clippy clean.

- [ ] **Step 5: Write the e2e** in `e2e/table.spec.ts`:

```ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

// The file fake-cli prints for `group list -o json` (src-tauri/src/bin/fake_cli.rs). Expectations
// come from it, so the test holds whatever the fixture contains.
const FIXTURE = resolve("tests", "fixtures", "runner", "az-group-list.json");
const groups = JSON.parse(readFileSync(FIXTURE, "utf8")) as { name: string; location: string }[];

test("a JSON run with the table switch shows a sortable, filterable table", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group list");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group list");
  await page.keyboard.press("Enter");

  // The switch is off by default; turning it on puts the exact -o json in the preview.
  const toggle = page.getByRole("switch", { name: "Show results as a table" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByLabel("Command preview")).toHaveText("az group list");
  await toggle.click();
  await expect(page.getByLabel("Command preview")).toHaveText("az group list -o json");

  await page.keyboard.press("Control+Enter");
  const tableTab = page.getByRole("tab", { name: `Table, ${groups.length} rows` });
  await expect(tableTab).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  await expect(page.getByRole("status")).toContainText("Done in");

  const grid = page.getByRole("grid", { name: "Results" });
  await expect(grid.getByRole("columnheader", { name: "name", exact: true })).toBeVisible();
  await expect(grid.getByRole("columnheader", { name: "properties.provisioningState", exact: true })).toBeVisible();
  await page.screenshot({ path: "test-results/screens/10-table.png", animations: "disabled" });

  await grid.getByRole("button", { name: "name", exact: true }).click();
  await expect(grid.getByRole("columnheader", { name: "name", exact: true })).toHaveAttribute("aria-sort", "ascending");
  const first = [...groups].map((g) => g.name).sort((a, b) => a.localeCompare(b))[0]!;
  await expect(grid.getByRole("row").nth(1)).toContainText(first);

  const north = groups.filter((g) => g.location.includes("north"));
  await page.getByRole("searchbox", { name: "Filter rows" }).fill("north");
  await expect(grid.getByRole("row")).toHaveCount(north.length + 1);

  // The terminal is one click (or Ctrl+backtick) away, and kept its output.
  await page.keyboard.press("Control+`");
  await expect(page.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
  // The last group is near the bottom of the output, so it is still in xterm's rendered viewport.
  await expect(page.locator(".xterm-rows")).toContainText(groups.at(-1)!.name);
});
```

Ctrl+Enter is handled on `window` in the capture phase, so it runs even with focus on the switch. `az group list` is low risk, so no confirmation appears.

- [ ] **Step 6: Run the e2e suite.** Run (PowerShell): `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; pnpm e2e`. Expected: smoke, screens, guardrails and table all pass. The existing specs are unaffected:
  - their commands don't use `-o json`, so `fake-cli` still echoes and no table appears;
  - `getByRole("status")` still matches only `StatusStrip`.

  If the Table tab never appears, check the following before changing any parser rule:
  - Temporarily log `JSON.stringify(stripAnsi(text))` from `finishCapture` in a dev build, and remove the log before committing.
  - Then add the offending ConPTY sequence as a new `parse.test.ts` case, and fix `stripAnsi` so that test passes.

- [ ] **Step 7: README.** Add this section after "Contexts and guardrails":

```markdown
## Results table

- Commands that can print JSON show a **Show results as a table** switch (`-o json`). Turning it on adds `-o json` to the command, so you see it in the preview and it is copied with it.
- When a command exits successfully and prints a JSON list or object, a **Table** tab appears next to **Terminal** with the row count. If you turned the switch on, Bridge opens the tab for you.
- Click a column header to sort (numbers, dates and text each sort the right way). Filter across every cell, copy a cell, or copy the rows as CSV.
- Bridge shows the first 5,000 rows; filter to find the rest. Output larger than 20 MB gets no table.
- The table holds only your latest run, in memory. It is never saved or written to history, because command output can contain secrets.
```

- [ ] **Step 8: Run the whole suite.** Run: `pnpm lint && pnpm typecheck && pnpm test`, `cargo test --manifest-path src-tauri/Cargo.toml`, clippy, `pnpm e2e`. Expected: all green.

- [ ] **Step 9: Commit.**

```bash
git add tests/fixtures/runner/az-group-list.json src-tauri/src/bin/fake_cli.rs e2e/table.spec.ts README.md
git commit -m "test(e2e): a -o json run shows a sortable, filterable table; document the results table"
```

---

## Spec coverage check

| Spec requirement (Part B, principles, testing, acceptance) | Task |
|---|---|
| Switch appears when `supportsJsonOutput` and no `-o`/`--output` | 3 (`canShowTable`, ruling 3) |
| Turning it on adds `-o json` to argv, visible in the preview and copied with it; default off | 3 |
| Output accumulated in memory per run, 20 MB cap | 4 (`capture.ts`, ruling 2) |
| Exit 0 + ANSI-stripped text parses as an array of objects or one object | 1 (`stripAnsi`, `extractJson`, `toObjects`), 4 |
| Table tab next to Terminal with a count badge | 5 (`OutputTabs`) |
| Columns: union of the first 200 rows' keys, first-seen order | 2 (`deriveColumns`) |
| One-level dot flattening; deeper values and arrays as compact JSON | 2 (`flattenRow`) |
| Click header to sort; type-aware (numbers, ISO dates, strings) | 2 (`columnKind`, `sortRows`), 5 |
| Filter across all cells | 2 (`filterRows`), 5 |
| Copy as CSV, Copy cell | 2 (`toCsv`), 5 |
| Render cap 5,000 with "Showing 5,000 of N" | 5 (`RENDER_CAP`) |
| Latest run only; never persisted; never sent to history | 4 (`startCapture` clears; `useResults` is memory-only; nothing calls history) |
| Real `<table>`, sortable headers as buttons with `aria-sort`, keyboard-reachable tabs | 5 (ruling 14 for `role="grid"`) |
| Never hide the command / never auto-execute / argv arrays / no raw command logging | Global Constraints; 3 (argv tokens), 4 (no logging) |
| Raw terminal one click away | 5 (terminal always mounted; Ctrl+` selects it) |
| No `unwrap()` outside tests; IPC only via `ipc.ts` | 6 (`fake_cli` uses `Option`/`match`); 4 (existing `events` only) |
| Flag name next to the friendly label; WCAG AA | 3 (`-o json` beside the switch label), 5 (contrast pairs) |
| Vitest: table sort, filter, caps, CSV | 2, 5 |
| E2E: the table tab after a JSON run (fake runner) | 6 |
| Acceptance 2: a JSON run with the switch shows a sortable table, with `-o json` visible in the preview | 6 (e2e asserts both) |
| Commits carry no AI attribution | Global Constraints; every commit step |
