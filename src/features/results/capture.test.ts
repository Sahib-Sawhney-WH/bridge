import { appendOutput, contextSwitched, discardCapture, finishCapture, forgetParsed, hadJson, MAX_CAPTURE_CHARS, parsedFor, ranInOtherContext, startCapture } from "./capture";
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
  appendOutput("r1", '[{"a": 1}]');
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

test("pac JSON still wins over a text table printed before it", () => {
  startCapture("r1", [...PAC_ARGV, "--json"], 120, true);
  appendOutput("r1", PAC_OUT + '[{"name": "contoso"}]\r\n');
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

test("a new run moves focus from the table to the Terminal tab before the table goes", () => {
  document.body.innerHTML =
    '<button id="output-tab-terminal"></button><div id="output-panel-table"><div id="cell" tabindex="0"></div></div><div id="other" tabindex="0"></div>';
  document.getElementById("cell")!.focus();
  startCapture("r1", ARGV_JSON, 120, true);
  expect(document.activeElement).toBe(document.getElementById("output-tab-terminal"));

  document.getElementById("other")!.focus();
  startCapture("r2", ARGV_JSON, 120, true);
  expect(document.activeElement).toBe(document.getElementById("other"));
  document.body.innerHTML = "";
});

const SRC = { slug: "s", step: 1, secretFields: [], keepable: true, argv: [] };

test("parsedFor returns the finished run's rows and forgets them at the next run", () => {
  startCapture("r1", ARGV_JSON, 120, true, SRC);
  appendOutput("r1", JSON.stringify([{ a: 1 }]));
  expect(parsedFor("r1")).toBeNull();
  finishCapture("r1", 0);
  expect(parsedFor("r1")).toEqual([{ a: 1 }]);
  expect(parsedFor("other")).toBeNull();
  startCapture("r2", ARGV_JSON, 120, true);
  expect(parsedFor("r1")).toBeNull();
});

test("a failed run or non-object result has no parsed rows", () => {
  startCapture("r1", ARGV_JSON, 120, true, SRC);
  appendOutput("r1", "[1,2]");
  finishCapture("r1", 0);
  expect(parsedFor("r1")).toBeNull();
  expect(hadJson("r1")).toBe(true);
  startCapture("r2", ARGV_JSON, 120, true, SRC);
  appendOutput("r2", "[{\"a\":1}]");
  finishCapture("r2", 1);
  expect(parsedFor("r2")).toBeNull();
  expect(hadJson("r2")).toBe(false);
});

test("a runbook source masks its secret fields' columns", () => {
  const source = { slug: "s", step: 1, secretFields: ["password"], keepable: true, argv: [] };
  startCapture("r1", ARGV_JSON, 120, true, source);
  appendOutput("r1", JSON.stringify({ appId: "x", password: "p" }));
  finishCapture("r1", 0);
  expect(useResults.getState().result?.masked).toEqual(["password"]);
  expect(useResults.getState().result?.source).toEqual(source);
});

test("hadJson is false for plain text and a pac text table; runs without a source keep no rows", () => {
  startCapture("r1", ARGV_JSON, 120, true, SRC);
  appendOutput("r1", "just some text\r\n");
  finishCapture("r1", 0);
  expect(hadJson("r1")).toBe(false);
  startCapture("r2", PAC_ARGV, 120, true, SRC);
  appendOutput("r2", PAC_OUT);
  finishCapture("r2", 0);
  expect(hadJson("r2")).toBe(false);
  expect(parsedFor("r2")).toBeNull();
  startCapture("r3", ARGV_JSON, 120, true);
  appendOutput("r3", '[{"a":1}]');
  finishCapture("r3", 0);
  expect(parsedFor("r3")).toBeNull();
  startCapture("r4", ARGV_JSON, 120, true, SRC);
  appendOutput("r4", '[{"a":1}]');
  finishCapture("r4", 0);
  forgetParsed();
  expect(parsedFor("r4")).toBeNull();
});

test("a run that ends after a context switch gets no table and no rows", () => {
  const source = { slug: "s", step: 0, secretFields: [], keepable: true, argv: ARGV_JSON };
  startCapture("r1", ARGV_JSON, 120, true, source);
  appendOutput("r1", OUTPUT.slice(0, 10));
  contextSwitched();
  appendOutput("r1", OUTPUT.slice(10));
  finishCapture("r1", 0);
  expect(useResults.getState().result).toBeNull();
  expect(parsedFor("r1")).toBeNull();
  expect(hadJson("r1")).toBe(false);
  expect(ranInOtherContext("r1")).toBe(true);
  // The next run, in the new context, works as before.
  startCapture("r2", ARGV_JSON, 120, true, source);
  appendOutput("r2", OUTPUT);
  finishCapture("r2", 0);
  expect(useResults.getState().result?.runId).toBe("r2");
  expect(parsedFor("r2")).toHaveLength(2);
  expect(ranInOtherContext("r2")).toBe(false);
});
