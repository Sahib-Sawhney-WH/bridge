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
