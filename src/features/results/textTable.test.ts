import envList from "../../../tests/fixtures/results/pac-env-list.txt?raw";
import adminList from "../../../tests/fixtures/results/pac-admin-list.txt?raw";
import authList from "../../../tests/fixtures/contexts/pac-auth-list.txt?raw";
import contextsAdminList from "../../../tests/fixtures/contexts/pac-admin-list.txt?raw";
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

test("the contexts admin list fixture parses too", () => {
  const t = extractTextTable(contextsAdminList, 0);
  expect(t?.columns).toEqual(["Active", "Environment", "Environment ID", "Environment Url", "Type", "Organization ID"]);
  expect(col(t, "Environment")).toEqual(["Northwind (default)", "Northwind Prod", "Northwind Dev"]);
  expect(col(t, "Active")).toEqual(["", "*", ""]);
  expect(t?.rows[1]?.cells["Organization ID"]).toBe("00000000-0000-0000-0000-0000000000a2");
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

test("ConPTY last-row wraps and CUP-indented blank Active cells keep rows and headers intact", () => {
  const cols = 80;
  // Simulate ConPTY: header wraps across 2 terminal lines (> cols once unwrapped), then rows on the
  // bottom row wrap with `\r\n\x1b[30;80H` at cols-1 and start blank Active cells with `\x1b[30;8H`.
  const lines = envList.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  const conptyWrap = (line: string) => {
    let out = "";
    let i = 0;
    while (i + cols - 1 < line.length) {
      out += line.slice(i, i + cols - 1) + `\r\n\x1b[30;${cols}H` + line.slice(i + cols - 1, i + cols);
      i += cols;
    }
    return out + line.slice(i);
  };
  const raw = [
    `\x1b[1;1H${lines[0]}`,
    `\x1b[2;1H${lines[1]}`,
    // Row 0 starts with 7 spaces -> ConPTY moves straight to col 8.
    `\r\n\x1b[30;8H${conptyWrap(lines[2]!.slice(7))}`,
    `\r\n${conptyWrap(lines[3]!)}`,
    `\r\n\x1b[30;8H${conptyWrap(lines[4]!.slice(7))}`,
    `\r\n\x1b[30;8H${conptyWrap(lines[5]!.slice(7))}`,
  ].join("");
  const parsed = extractTextTable(raw, cols);
  const expected = extractTextTable(envList, 0);
  expect(parsed?.columns).toEqual(expected?.columns);
  expect(parsed?.rows).toEqual(expected?.rows);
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

test("no file of pac help text gives a table", () => {
  const help = import.meta.glob<string>("../../../tests/fixtures/catalog/pac/*.txt", { query: "?raw", import: "default", eager: true });
  const files = Object.entries(help);
  expect(files.length).toBeGreaterThanOrEqual(4);
  for (const [path, text] of files) expect([path, extractTextTable(text, 0)]).toEqual([path, null]);
});

test("key/value lines and a warning are not a header", () => {
  expect(parseTextTable("Org ID:      123\nUnique Name: unq1\n")).toBeNull();
  expect(parseTextTable("Warning:  the old flag is deprecated.\nUse --new instead.\n")).toBeNull();
});

test("a top border is not the header", () => {
  const t = parseTextTable("=====  =====\nName   Kind\n-----  ----\na      b\n");
  expect(t?.columns).toEqual(["Name", "Kind"]);
  expect(t?.rows.map((r) => r.cells)).toEqual([{ Name: "a", Kind: "b" }]);
});

// Linear in the number of lines: a quadratic scan takes many seconds here.
test("a long run of separator lines finishes and gives no table", () => {
  expect(parseTextTable(`Name  Kind\n${"----  ----\n".repeat(50_000)}`)).toBeNull();
}, 2000);

test("accented names keep their columns", () => {
  const t = parseTextTable("Name          Kind\nCafé Ünïcode  dev\nNorthwind     prod\n");
  expect(t?.rows.map((r) => r.cells)).toEqual([{ Name: "Café Ünïcode", Kind: "dev" }, { Name: "Northwind", Kind: "prod" }]);
});

test("a numbered name never collides with a header that already has that name", () => {
  expect(parseTextTable("Name  Name  Name (2)\na     b     c\n")?.columns).toEqual(["Name", "Name (3)", "Name (2)"]);
  expect(parseTextTable("Name  Name (2)  Name\na     b         c\n")?.columns).toEqual(["Name", "Name (2)", "Name (3)"]);
});

test("known limit: one row with a space under a header's inner space splits it", () => {
  // One row gives no evidence either way (see constraints.md). This pins today's behaviour.
  const t = parseTextTable("Active Display Name   ID\n*      Contoso Sales  1\n");
  expect(t?.columns).toEqual(["Active", "Display", "Name", "ID"]);
  expect(t?.rows[0]?.cells).toMatchObject({ Display: "Contoso", Name: "Sales" });
});

test("a __proto__ header stays a plain column", () => {
  const t = parseTextTable("__proto__  Kind\nx          dev\n");
  expect(Object.keys(t?.rows[0]?.cells ?? {})).toEqual(["__proto__", "Kind"]);
});
