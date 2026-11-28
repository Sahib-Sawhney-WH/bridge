# pac Text Tables Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a successful pac run, Bridge turns pac's fixed-width text table (for example `pac env list`) into the existing Table tab. For pac commands that have a `--json` switch, "Show results as a table" adds `--json` instead of `-o json`.

**Architecture:**
- A new pure TS module, `src/features/results/textTable.ts`, finds the header line in pac's output, works out the column starts, and slices each row into cells. It reuses `stripAnsi` and `joinWrapped` from `parse.ts`.
- `capture.ts` tries the JSON path first, as today. For a pac run with no JSON, it tries the text table next. Both paths end in the same `useResults.show(...)`.
- `argv.ts` gains `tableArgs(schema)`, the one place that decides which tokens the table switch adds (`-o json` for az, `--json` for pac commands that have it). `canShowTable`, `buildCommand`, `requestsJson`, the form label and the runbook capture all go through it.

**Tech Stack:** React 18 + TypeScript strict, Zustand, Vitest. No Rust changes.

**Spec:** this request (user-approved follow-up to Part B), plus `docs/superpowers/plans/2026-10-19-part-b-table.md` for how the Table tab already works.

## Global Constraints

- **Never hide the command.** `--json` is ordinary argv, like `-o json` today. It shows in the preview, reaches the gate, and goes (redacted) into history.
- **Never auto-execute.** Nothing here starts a run.
- **Argv arrays end to end.** No string concatenation of commands.
- **Output stays in memory.** The table holds the latest run only, in `useResults`. Never persist output, never log it, never send it over IPC, never write it to history. No new `console.*` calls.
- **Caps stay as they are:** `MAX_CAPTURE_CHARS` (20 MB) in `capture.ts`, `RENDER_CAP` (5,000 rows) in `ResultsTable.tsx`.
- **Fixtures use fictional data only** (contoso, northwind). Never real tenant names, users or IDs.
- **TS strict,** `noUncheckedIndexedAccess` on. No `any` without a comment.
- **Copy:** plain English, short sentences, second person. The flag name sits next to the friendly label.
- **Concurrency:** another agent is editing `src/features/runbooks/` and `src/features/form/` (`Field.tsx`, `ResolverInput.tsx`, `useResolver.ts`). Task 3 touches one line in `src/features/runbooks/capture.ts` and the switch block in `CommandForm.tsx`. Rebase onto their work first, and keep those edits to the lines named.
- **Commits:** plain messages. No `Co-Authored-By` or any other AI attribution line (user rule).
- **Commands:** `pnpm test <file>`, `pnpm lint`, `pnpm typecheck`.

## Review Focus

1. **A terminal narrower than the table.** pac prints ~210-character lines. ConPTY hard-wraps them at the pane width. The parser must join wrapped lines first, or the header is cut in half. (Task 1 test: "a table hard-wrapped at 80 columns parses the same".)
2. **Output that is not a table.** `pac env who` (key/value lines), pac help text, and "Connected as …" alone must give no table, not a broken one. (Task 1 test: "help text, env who and a bare preamble give no table".)
3. **A multi-word header over values with spaces.** "Display Name" must stay one column when some names have a space where the header has one. (Task 1 test: "Display Name stays one column although Contoso Sales has a space under it".)
4. **The user ticks the form's own `--json` box and the switch.** argv must hold `--json` once. (Task 3 test: "the switch and the --json box together add --json once".)
5. **A history re-run of a pac `--json` command.** It must come back with the switch on and `--json` once. (Task 3 test: "openCommand restores the switch from a pac --json argv".)

Known limit, not pinned by a test: with only one data row whose value has a space exactly under a header's inner space (one environment called "Contoso Sales"), "Display Name" splits into "Display" and "Name". One row gives no evidence either way. See ruling 3.

---

## Plan rulings

1. **Parsing lives in TS, not Rust.**
   - The run's output already arrives in the webview (`runner://output`) and is buffered in `capture.ts`, under the 20 MB cap. The JSON path parses it there.
   - Parsing in Rust would mean sending up to 20 MB back over a new IPC call, or keeping run output in the backend next to the history and log code. Both break "output stays in memory, in one place".
   - The Rust parser in `src-tauri/src/resolvers/parse.rs` (`table`, `header_at`, `column_starts`) needs a known column name to find the header. Here no names are known. So the TS module ports its ideas (character indices, start-of-word columns, separator lines skipped, a blank line ends the table) and adds data-driven column detection. `parse.rs` stays unchanged.
2. **Finding the header.** Work on lines after `stripAnsi`, and after `joinWrapped(text, cols)` when `cols > 0` (always join first: an unjoined wrapped table parses as garbage, so trying it first is wrong). The header is the first line that:
   - starts with a non-space character (help text and `env who` lines are indented, or have no double gaps), and
   - has at least two "strong" column starts (see 3), and
   - is followed, after any separator lines (only `-`, `=`, spaces, tabs), by a non-blank line.
   Preamble lines such as "Connected as …", "Listing all environments from your tenant..." and blanks are skipped this way, because they have no double-space gaps.
   Data rows run from there until the first blank line or the end. Separator lines are skipped. A header with no data rows gives no table.
3. **Column starts (the rule).** Indices are characters (`Array.from(line)`), as in `parse.rs`. Positions past a line's end count as spaces. A header word start is an index `p` where `header[p]` is not a space and `p == 0` or `header[p-1]` is a space.
   - **Strong start:** `p == 0`, or `header[p-1]` and `header[p-2]` are both spaces. Always a column. pac separates columns with 2+ spaces in the header whenever a header is narrower than its widest value.
   - **Weak start** (exactly one space before it, as in "Active Display", "Index Active Kind", "Type Environment"): a column only if
     - (a) every data row has a space at `p-1`, and
     - (b) at least one data row has a non-space at `p`.
   - Why: a real column is a vertical gutter at `p-1` in every row, with data starting at `p`. A space inside a header ("Display Name") almost never lines up with a space in every value. In the env list fixture "Northwind Dev" has `n` at `p-1`, so "Display Name" stays whole. Rule (b) stops a split when every value is short and the right part would be empty in all rows.
   - Data rows may use a single space between columns (a 36-character GUID, then the URL). That is fine, because those boundaries are strong in the header.
   - Tested on the existing `tests/fixtures/contexts/pac-auth-list.txt` and `pac-admin-list.txt` and on two new fixtures. A prototype of this rule produced the expected columns for all four, and no table for `pac-env-who.txt` and every file in `tests/fixtures/catalog/pac/`.
4. **Cells** are the characters from a column start to the next start (the last column runs to the line end), trimmed. Empty cells are `""`. Column names are the trimmed header slices. A repeated name gets " (2)", " (3)" and so on, so no column is lost. Rows are prototype-less objects (`Object.create(null)`), as in `flattenRow`. `index` is the row's position, as for JSON.
5. **When a pac run gets a text table.** Only when `argv[0] === "pac"`, the run exited 0, there was no overflow, and the JSON path found nothing. az runs keep JSON only. The Table tab appears with its badge. It opens by itself only when the argv asked for JSON (`wantTable`), as today. pac text output was not asked for, so the user stays on Terminal.
6. **Which tokens the switch adds** (`tableArgs`):
   - pac command with a param named `--json` of type `bool` → `["--json"]`. (`--json` is in `SWITCH_NAMES` in `src-tauri/src/catalog/pac.rs`, so the catalog types it `bool`. pac's `supportsJsonOutput` is always `false`, so this is the only way a pac command gets the switch.)
   - `supportsJsonOutput` and no `-o`/`--output` param of its own → `["-o", "json"]` (unchanged).
   - Otherwise `null`: no switch.
   The first token's kind is `flag`, the rest `value`. With the switch on, `buildCommand` skips the `--json` param in its param loop and appends `--json` last, so it appears once and always last. That keeps the runbook capture's "table tokens stay last" splice correct.
7. **`requestsJson`** also returns true for a pac argv that contains `--json`. That drives `wantTable` (auto-open the Table tab) and the history round trip in `openCommand`.
8. **The label** next to the switch shows `tableArgs(command).join(" ")`: `-o json` or `--json`.

## File map

| File | Status | Responsibility |
|---|---|---|
| `src/features/results/textTable.ts` | create | `parseTextTable`, `extractTextTable` |
| `src/features/results/textTable.test.ts` | create | header, column-rule, wrap and negative tests |
| `tests/fixtures/results/pac-env-list.txt` | create | fictional `pac env list` output |
| `tests/fixtures/results/pac-admin-list.txt` | create | fictional `pac admin list` output with its 4-line preamble |
| `src/features/results/capture.ts` | modify | try the text table for pac runs |
| `src/features/results/capture.test.ts` | modify | pac text run → table; az text run → none |
| `README.md` | modify | one bullet in "Results table" |
| `src/lib/argv.ts` | modify | `tableArgs`, `canShowTable`, `buildCommand`, `requestsJson` |
| `src/lib/argv.test.ts` | modify | pac `--json` tests |
| `src/features/form/CommandForm.tsx` | modify | label shows `tableArgs(command)` |
| `src/features/form/CommandForm.test.tsx` | modify | pac switch test |
| `src/features/runbooks/capture.ts` | modify | line 53: tail length from `tableArgs` |
| `src/features/runbooks/capture.test.ts` | modify | pac `--json` stays last |
| `src/features/palette/openCommand.test.ts` | modify | pac history round trip |

## Dependency graph

Task 2 needs Task 1. Task 3 is independent of both. Order: 1 → 2 → 3 (or 3 in parallel).

| Task | Model tier |
|---|---|
| 1. Text table parser | opus |
| 2. Capture wiring and README | haiku |
| 3. pac `--json` table switch | sonnet |

---

### Task 1: Text table parser (pure) — model tier: opus

**Files:**
- Create: `src/features/results/textTable.ts`, `tests/fixtures/results/pac-env-list.txt`, `tests/fixtures/results/pac-admin-list.txt`
- Test: `src/features/results/textTable.test.ts`

**Interfaces:**
- Consumes: `stripAnsi(text: string): string` and `joinWrapped(text: string, cols: number): string` from `./parse`; `type TableRow` and `type Cell` from `./table`.
- Produces:
  - `parseTextTable(text: string): { columns: string[]; rows: TableRow[] } | null` — `text` is already plain (LF line ends). `null` when there is no table or no data rows.
  - `extractTextTable(raw: string, cols: number): { columns: string[]; rows: TableRow[] } | null` — `parseTextTable(cols > 0 ? joinWrapped(stripAnsi(raw), cols) : stripAnsi(raw))`.

- [ ] **Step 1: Create the fixtures** exactly as below (no trailing spaces; LF or CRLF both fine, `stripAnsi` normalises).

`tests/fixtures/results/pac-env-list.txt`:
```
Connected as ines.okafor@contoso.com
Active Display Name                                                Environment ID                       Environment URL                                            Unique Name
       Contoso (default)                                           00000000-0000-0000-0000-000000000011 https://contoso.crm.dynamics.com/                          unq0000011
*      Contoso Sales                                               00000000-0000-0000-0000-000000000012 https://contoso-sales.crm.dynamics.com/                    unq0000012
       Northwind Dev                                               00000000-0000-0000-0000-000000000013 https://northwind-dev.crm.dynamics.com/                    unq0000013
       Northwind Trading Europe                                    00000000-0000-0000-0000-000000000014 https://northwind-eu.crm4.dynamics.com/                    unq0000014
```

`tests/fixtures/results/pac-admin-list.txt`:
```
Connected as ines.okafor@contoso.com

Listing all environments from your tenant...

Listing environment groups from your tenant...
Active Environment               Group     Environment ID                       Environment Url                          Type       Organization ID
       Contoso (default)                   00000000-0000-0000-0000-000000000021 https://contoso.crm.dynamics.com/        Default    00000000-0000-0000-0000-0000000000b1
*      Contoso Sales             Sales     00000000-0000-0000-0000-000000000022 https://contoso-sales.crm.dynamics.com/  Production 00000000-0000-0000-0000-0000000000b2
       Northwind Dev             Dev Team  00000000-0000-0000-0000-000000000023 https://northwind-dev.crm.dynamics.com/  Sandbox    00000000-0000-0000-0000-0000000000b3
```

- [ ] **Step 2: Write the failing tests** in `src/features/results/textTable.test.ts`:

```ts
import envList from "../../../tests/fixtures/results/pac-env-list.txt?raw";
import adminList from "../../../tests/fixtures/results/pac-admin-list.txt?raw";
import authList from "../../../tests/fixtures/contexts/pac-auth-list.txt?raw";
import envWho from "../../../tests/fixtures/contexts/pac-env-who.txt?raw";
import adminHelp from "../../../tests/fixtures/catalog/pac/admin.txt?raw";
import { extractTextTable, parseTextTable } from "./textTable";

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
/** Hard-wrap every line at `cols`, as ConPTY does. */
const wrap = (s: string, cols: number) =>
  s.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => (l.match(new RegExp(`.{1,${cols}}`, "g")) ?? [""]).join("\r\n")).join("\r\n");
const col = (t: ReturnType<typeof parseTextTable>, name: string) => t?.rows.map((r) => r.cells[name]);

test("env list: preamble skipped, Active is its own column, Display Name stays whole", () => {
  const t = extractTextTable(crlf(envList), 0);
  expect(t?.columns).toEqual(["Active", "Display Name", "Environment ID", "Environment URL", "Unique Name"]);
  expect(col(t, "Active")).toEqual(["", "*", "", ""]);
  expect(col(t, "Display Name")).toEqual(["Contoso (default)", "Contoso Sales", "Northwind Dev", "Northwind Trading Europe"]);
  expect(t?.rows[1]?.cells["Environment URL"]).toBe("https://contoso-sales.crm.dynamics.com/");
  expect(t?.rows.map((r) => r.index)).toEqual([0, 1, 2, 3]);
});

test("Display Name stays one column although Contoso Sales has a space under it", () => {
  // "Contoso Sales" and "Contoso (default)" have a space at the header's inner space; "Northwind Dev" does not.
  expect(parseTextTable(envList.replace(/\r/g, ""))?.columns).toContain("Display Name");
});

test("admin list: four preamble lines skipped, an empty Group cell is empty", () => {
  const t = extractTextTable(adminList, 0);
  expect(t?.columns).toEqual(["Active", "Environment", "Group", "Environment ID", "Environment Url", "Type", "Organization ID"]);
  expect(col(t, "Group")).toEqual(["", "Sales", "Dev Team"]);
  expect(col(t, "Type")).toEqual(["Default", "Production", "Sandbox"]);
});

test("auth list: single-space headers that are real columns split", () => {
  const t = extractTextTable(authList, 0);
  expect(t?.columns).toEqual(["Index", "Active", "Kind", "Name", "User", "Cloud", "Type", "Environment", "Environment Url"]);
  expect(t?.rows[1]?.cells).toMatchObject({ Index: "[2]", Active: "*", Type: "User", Environment: "Northwind (default)" });
});

test("a table hard-wrapped at 80 columns parses the same", () => {
  expect(extractTextTable(wrap(envList, 80), 80)).toEqual(extractTextTable(envList, 0));
  expect(extractTextTable(wrap(adminList, 80), 80)).toEqual(extractTextTable(adminList, 0));
});

test("ANSI colours and ConPTY cursor moves are ignored", () => {
  const raw = "\x1b[?25l\x1b[HConnected as a@contoso.com\r\nName\x1b[3CKind\r\n\x1b[32mcontoso\x1b[0m  dev\r\n\x1b[?25h";
  expect(extractTextTable(raw, 120)).toEqual({ columns: ["Name", "Kind"], rows: [{ index: 0, cells: { Name: "contoso", Kind: "dev" } }] });
});

test("separator lines are skipped and a blank line ends the table", () => {
  const t = parseTextTable("Name     Kind\n-------  ----\ncontoso  dev\n\nnorthwind  prod\n");
  expect(t?.rows.map((r) => r.cells.Name)).toEqual(["contoso"]);
});

test("a weak start with no data under it is not a column", () => {
  // Every value is short, so "Name" would be empty in every row.
  expect(parseTextTable("Active Display Name   ID\n*      Dev            1\n       Test           2\n")?.columns).toEqual(["Active", "Display Name", "ID"]);
});

test("repeated header names get a number", () => {
  expect(parseTextTable("Name  Name\na     b\n")?.columns).toEqual(["Name", "Name (2)"]);
});

test("help text, env who and a bare preamble give no table", () => {
  expect(extractTextTable(adminHelp, 0)).toBeNull();
  expect(extractTextTable(envWho, 0)).toBeNull();
  expect(extractTextTable("Connected as a@contoso.com\r\n", 120)).toBeNull();
  expect(extractTextTable("Name     Kind\r\n", 120)).toBeNull(); // header, no rows
  expect(extractTextTable("", 120)).toBeNull();
});

test("a __proto__ header stays a plain column", () => {
  const t = parseTextTable("__proto__  Kind\nx          dev\n");
  expect(Object.keys(t?.rows[0]?.cells ?? {})).toEqual(["__proto__", "Kind"]);
});
```

- [ ] **Step 3: Run the tests to verify they fail.** Run: `pnpm test src/features/results/textTable.test.ts`. Expected: FAIL, "Failed to resolve import ./textTable".

- [ ] **Step 4: Implement `src/features/results/textTable.ts`.** Follow rulings 2–4. The column rule, which the signature and tests don't fully pin:

```ts
const isSpace = (c: string | undefined) => c === undefined || c === " " || c === "\t";

/** Column starts in `header` (characters), given the table's data rows. */
function columnStarts(header: string[], rows: string[][]): number[] {
  const starts: number[] = [];
  for (let p = 0; p < header.length; p++) {
    if (isSpace(header[p]) || (p > 0 && !isSpace(header[p - 1]))) continue; // not a word start
    const strong = p === 0 || isSpace(header[p - 2]);
    const weakOk = rows.every((r) => isSpace(r[p - 1])) && rows.some((r) => !isSpace(r[p]));
    if (strong || weakOk) starts.push(p);
  }
  return starts;
}
```

Header detection: first line with `!isSpace(line[0])`, two or more strong starts, and a following non-blank, non-separator line. Use the same "strong" test for the header check.

- [ ] **Step 5: Run the tests to verify they pass.** Run: `pnpm test src/features/results/textTable.test.ts`, then `pnpm lint && pnpm typecheck`. Expected: all pass, no errors.

- [ ] **Step 6: Commit.**
```bash
git add src/features/results/textTable.ts src/features/results/textTable.test.ts tests/fixtures/results/
git commit -m "feat(results): parse pac fixed-width text tables"
```

---

### Task 2: Capture wiring and README — model tier: haiku

**Files:**
- Modify: `src/features/results/capture.ts` (`Capture` type, `startCapture`, `finishCapture`)
- Modify: `README.md` ("Results table" section)
- Test: `src/features/results/capture.test.ts`

**Interfaces:**
- Consumes: `extractTextTable(raw: string, cols: number)` from Task 1.
- Produces: no new exports. `Capture` gains `pac: boolean` (`argv[0] === "pac"`).

- [ ] **Step 1: Write the failing tests** (append to `capture.test.ts`):

```ts
const PAC_ARGV = ["pac", "env", "list"];
const PAC_OUT =
  "Connected as a@contoso.com\r\nActive Display Name        Environment ID\r\n" +
  "*      Contoso Sales       00000000-0000-0000-0000-000000000012\r\n" +
  "       Northwind Dev       00000000-0000-0000-0000-000000000013\r\n";

test("a pac text table that exits 0 shows as a table without switching to it", () => {
  startCapture("r1", PAC_ARGV, 120, true);
  appendOutput("r1", PAC_OUT);
  finishCapture("r1", 0);
  const { result, tab } = useResults.getState();
  expect(result?.columns).toEqual(["Active", "Display Name", "Environment ID"]);
  expect(result?.rows).toHaveLength(2);
  expect(tab).toBe("terminal");
});

test("pac JSON still wins over the text table", () => {
  startCapture("r1", [...PAC_ARGV, "--json"], 120, true);
  appendOutput("r1", 'Connected as a@contoso.com\r\n[{"name": "contoso"}]\r\n');
  finishCapture("r1", 0);
  expect(useResults.getState().result?.columns).toEqual(["name"]);
});

test("text tables are for pac only, and need exit 0 and no overflow", () => {
  startCapture("r1", ["az", "group", "list", "-o", "table"], 120, true);
  appendOutput("r1", PAC_OUT);
  finishCapture("r1", 0);
  expect(useResults.getState().result).toBeNull();

  startCapture("r2", PAC_ARGV, 120, true);
  appendOutput("r2", PAC_OUT);
  finishCapture("r2", 1);
  expect(useResults.getState().result).toBeNull();

  startCapture("r3", PAC_ARGV, 120, true);
  appendOutput("r3", " ".repeat(MAX_CAPTURE_CHARS));
  appendOutput("r3", PAC_OUT);
  finishCapture("r3", 0);
  expect(useResults.getState().result).toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail.** Run: `pnpm test src/features/results/capture.test.ts`. Expected: the first and second new tests FAIL (no result).

- [ ] **Step 3: Implement.** In `startCapture` set `pac: argv[0] === "pac"`. In `finishCapture`, after the overflow/exit check: join the chunks once into `raw`; try `toObjects(extractJson(raw, c.cols))` → `buildTable`; if that is null and `c.pac`, try `extractTextTable(raw, c.cols)`; if either gives a table, call `useResults.getState().show({ runId, ...table }, c.wantTable)`. No logging.

- [ ] **Step 4: Add one README bullet** under "## Results table", after the second bullet:

```
- pac prints most lists as a text table. When a pac command exits successfully, Bridge reads that table too and shows it in the **Table** tab.
```

- [ ] **Step 5: Run the tests to verify they pass.** Run: `pnpm test src/features/results/`, then `pnpm lint && pnpm typecheck`. Expected: all pass.

- [ ] **Step 6: Commit.**
```bash
git add src/features/results/capture.ts src/features/results/capture.test.ts README.md
git commit -m "feat(results): show pac text tables in the Table tab"
```

---

### Task 3: pac `--json` table switch — model tier: sonnet

**Files:**
- Modify: `src/lib/argv.ts` (`tableArgs` new; `canShowTable`, `buildCommand`, `requestsJson`)
- Modify: `src/features/form/CommandForm.tsx` (the `<code>-o json</code>` next to "Show results as a table")
- Modify: `src/features/runbooks/capture.ts` (line 53 only: `const tail = …`)
- Test: `src/lib/argv.test.ts`, `src/features/form/CommandForm.test.tsx`, `src/features/runbooks/capture.test.ts`, `src/features/palette/openCommand.test.ts`

**Interfaces:**
- Consumes: nothing from Tasks 1–2.
- Produces:
  - `tableArgs(schema: CommandSchema): string[] | null` — ruling 6.
  - `canShowTable(schema: CommandSchema): boolean` — now `tableArgs(schema) !== null`.
  - `requestsJson(argv: string[]): boolean` — also true for `argv[0] === "pac" && argv.includes("--json")`.
  - `buildCommand(schema, values, { asTable })` — with `asTable` and `tableArgs` non-null: skips a `--json` param in the loop when the args are `["--json"]`, then appends the args (first `flag`, rest `value`).

- [ ] **Step 1: Write the failing tests.** In `src/lib/argv.test.ts` (import `tableArgs`):

```ts
const pacEnvList: CommandSchema = {
  id: "pac env list", cli: "pac", path: ["env", "list"], summary: "List environments.", examples: [], risk: "low",
  supportsJsonOutput: false,
  params: [
    { name: "--filter", aliases: ["-f"], type: "string", required: false, help: "" },
    { name: "--json", aliases: [], type: "bool", required: false, help: "" },
  ],
  source: { generatedFrom: "help", cliVersion: "2.13.1" },
};

test("tableArgs: --json for pac commands that have it, -o json for JSON-capable az, else null", () => {
  expect(tableArgs(pacEnvList)).toEqual(["--json"]);
  expect(tableArgs(groupList)).toEqual(["-o", "json"]);
  expect(tableArgs({ ...pacEnvList, params: [] })).toBeNull();
  expect(tableArgs({ ...pacEnvList, params: [{ name: "--json", aliases: [], type: "string", required: false, help: "" }] })).toBeNull();
  expect(canShowTable(pacEnvList)).toBe(true);
});

test("the switch adds --json last for pac", () => {
  const built = buildCommand(pacEnvList, { "--filter": "contoso" }, { asTable: true });
  expect(built.argv).toEqual(["pac", "env", "list", "--filter", "contoso", "--json"]);
  expect(built.kinds.at(-1)).toBe("flag");
  expect(formatForDisplay(built)).toBe("pac env list --filter contoso --json");
});

test("the switch and the --json box together add --json once", () => {
  const built = buildCommand(pacEnvList, { "--json": true, "--filter": "x" }, { asTable: true });
  expect(built.argv.filter((a) => a === "--json")).toHaveLength(1);
  expect(built.argv.at(-1)).toBe("--json");
  expect(buildCommand(pacEnvList, { "--json": true }).argv).toEqual(["pac", "env", "list", "--json"]);
});

test("requestsJson sees pac's --json", () => {
  expect(requestsJson(["pac", "env", "list", "--json"])).toBe(true);
  expect(requestsJson(["az", "group", "list", "--json"])).toBe(false);
});
```

In `src/features/palette/openCommand.test.ts`, following that file's existing mock setup, add "openCommand restores the switch from a pac --json argv": open `pacEnvList` with argv `["pac", "env", "list", "--json"]`; expect `useBridge.getState().asTable` to be `true`, and `buildCommand(schema, values, { asTable: true }).argv` to contain `--json` once.

In `src/features/form/CommandForm.test.tsx`, add "the table switch shows --json for pac and adds it to the run": set `useBridge.setState({ command: pacEnvList })`; expect `screen.getByText("--json", { selector: "code" })`; click the switch; expect the preview `toHaveTextContent("pac env list --json")` and the run argv to end in `"--json"`.

In `src/features/runbooks/capture.test.ts`, add "a pac step keeps --json last after a missing required secret": a pac schema with `--json` (bool) and a required secret `--client-secret` left empty, `captureFromForm(schema, {}, true)`; expect `argv.at(-1)` to be `"--json"` and `argv.at(-2)` to be the secret's `${…}` placeholder.

- [ ] **Step 2: Run the tests to verify they fail.** Run: `pnpm test src/lib/argv.test.ts src/features/form/CommandForm.test.tsx src/features/runbooks/capture.test.ts src/features/palette/openCommand.test.ts`. Expected: FAIL (`tableArgs` is not exported; pac shows no switch).

- [ ] **Step 3: Implement.**
  - `argv.ts`: add `tableArgs` (ruling 6). Rewrite `canShowTable` on it. In `buildCommand`, compute `const extra = opts.asTable ? tableArgs(schema) : null;`, skip `p.name === "--json"` in the loop when `extra?.[0] === "--json"`, and append `extra` at the end. Extend `requestsJson` (ruling 7). Update the two doc comments to name both forms.
  - `CommandForm.tsx`: the `<code>` beside "Show results as a table" renders `tableArgs(command)?.join(" ")`. Change nothing else in that file.
  - `runbooks/capture.ts` line 53: `const tail = asTable ? (tableArgs(command)?.length ?? 0) : 0;` and import `tableArgs` in place of `canShowTable` if it is no longer used there. Change nothing else.

- [ ] **Step 4: Run the tests to verify they pass.** Same command as Step 2, then `pnpm test`, `pnpm lint && pnpm typecheck`. Expected: all pass. The existing `-o json` tests stay green unchanged.

- [ ] **Step 5: Commit.**
```bash
git add src/lib/argv.ts src/lib/argv.test.ts src/features/form/CommandForm.tsx src/features/form/CommandForm.test.tsx src/features/runbooks/capture.ts src/features/runbooks/capture.test.ts src/features/palette/openCommand.test.ts
git commit -m "feat(form): table switch adds --json for pac commands that have it"
```

---

## Spec coverage check

| Requirement | Task |
|---|---|
| pac fixed-width tables parse into the existing Table tab after a successful pac run, next to the JSON path | 1, 2 (ruling 5) |
| Decide and justify where parsing lives | Ruling 1 (TS) |
| Reuse or share the `parse.rs` approach: character indices, single-space headers, preamble, separators, blank line ends the table | 1 (rulings 1–4) |
| Column detection without known names, from data-row gaps plus header positions, tested on realistic fixtures | 1 (ruling 3; env list, admin list, auth list fixtures) |
| `env list` shape ("Connected as" preamble, "Active Display Name") | 1 (`pac-env-list.txt`) |
| `admin list` shape (4 preamble lines, "Active Environment … Group … Organization ID") | 1 (`pac-admin-list.txt`) |
| Fictional data only | Global Constraints; fixtures use contoso/northwind |
| pac commands with `--json`: the switch adds `--json` instead of `-o json`, visible in the preview | 3 (rulings 6–8) |
| Memory only, never logged, 20 MB and 5,000-row caps kept | Global Constraints; 2 (overflow test), `RENDER_CAP` unchanged |
| Plain English, short sentences | README bullet (2), label (3) |
| Don't collide with the concurrent runbooks work | Global Constraints; 3 limits `runbooks/capture.ts` to one line |
