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
