import { act, fireEvent, render, screen } from "@testing-library/react";
import type { LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useRunbook } from "../runbooks/store";
import { OutputTabs } from "./OutputTabs";
import { useResults } from "./store";
import { buildTable } from "./table";

// xterm needs a real canvas.
vi.mock("../terminal/TerminalPane", () => ({ TerminalPane: () => <div data-testid="terminal" /> }));
vi.mock("../../lib/ipc", () => ({ ipc: { cancelRun: () => Promise.resolve() } }));

const result = { runId: "r1", ...buildTable([{ name: "a" }, { name: "b" }]) };
beforeEach(() => {
  useResults.setState(useResults.getInitialState());
  useRunbook.setState(useRunbook.getInitialState());
});

function loaded(keep: Record<string, string>): LoadedRunbook {
  const runbook: RunbookFile = {
    name: "Setup",
    variables: { sp_password: { label: "Password", secret: true } },
    steps: [{ title: "Create", argv: ["az", "ad", "sp", "create", "-o", "json"], ...(Object.keys(keep).length ? { keep } : {}) }],
  };
  return { slug: "setup", text: "", runbook, steps: [{ commandId: "az ad sp create", risk: "low" }], warnings: [], modified: 1 };
}
const secretRows = buildTable([{ appId: "a1", password: "pw-secret" }]);
const source = { slug: "setup", step: 0, secretFields: [], keepable: true, argv: ["az", "ad", "sp", "create", "-o", "json"], modified: 1 };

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

test("the table masks a column once a later keep marks it secret", () => {
  useRunbook.setState({ open: loaded({}) });
  render(<OutputTabs />);
  act(() => useResults.getState().show({ runId: "r2", ...secretRows, source, masked: [] }, true));
  expect(screen.getByText("pw-secret")).toBeInTheDocument();
  act(() => useRunbook.setState({ open: loaded({ sp_password: "password" }) }));
  expect(screen.queryByText("pw-secret")).not.toBeInTheDocument();
  expect(screen.getByText("••••")).toBeInTheDocument();
});

test("Use this in later steps asks the open runbook to keep the column", () => {
  useRunbook.setState({ open: loaded({}) });
  render(<OutputTabs />);
  act(() => useResults.getState().show({ runId: "r2", ...secretRows, source, masked: [] }, true));
  fireEvent.click(screen.getByRole("button", { name: "Use this in later steps" }));
  expect(useRunbook.getState().keepRequest).toEqual({ step: 0, field: "appId", rows: 1, runId: "r2" });
});

test("no keep button for a loop step, another runbook, or a run that isn't a runbook step", () => {
  useRunbook.setState({ open: loaded({}) });
  render(<OutputTabs />);
  act(() => useResults.getState().show({ runId: "r2", ...secretRows, source: { ...source, keepable: false }, masked: [] }, true));
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
  act(() => useResults.getState().show({ runId: "r3", ...secretRows, source, masked: [] }, true));
  expect(screen.getByRole("button", { name: "Use this in later steps" })).toBeInTheDocument();
  act(() => useRunbook.setState({ open: { ...loaded({}), slug: "other" } }));
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
  act(() => useResults.getState().show({ runId: "r4", ...secretRows }, true));
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
});

test("a moved or edited step loses the keep button and the late masking", () => {
  useRunbook.setState({ open: loaded({}) });
  render(<OutputTabs />);
  act(() => useResults.getState().show({ runId: "r2", ...secretRows, source, masked: [] }, true));
  expect(screen.getByRole("button", { name: "Use this in later steps" })).toBeInTheDocument();
  // Moved: another step now sits at index 0.
  const moved = loaded({ sp_password: "password" });
  moved.runbook.steps = [{ title: "Other", argv: ["az", "group", "list", "-o", "json"] }, ...moved.runbook.steps];
  act(() => useRunbook.setState({ open: moved }));
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
  expect(screen.getByText("pw-secret")).toBeInTheDocument();
  // Edited: same index, different argv.
  const edited = loaded({});
  edited.runbook.steps[0]!.argv = ["az", "ad", "sp", "create", "--name", "x", "-o", "json"];
  act(() => useRunbook.setState({ open: edited }));
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
  // Back to the same argv: it matches again.
  act(() => useRunbook.setState({ open: loaded({ sp_password: "password" }) }));
  expect(screen.getByRole("button", { name: "Use this in later steps" })).toBeInTheDocument();
  expect(screen.queryByText("pw-secret")).not.toBeInTheDocument();
});
