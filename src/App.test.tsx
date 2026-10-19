import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { startCapture } from "./features/results/capture";
import { useResults } from "./features/results/store";
import { useBridge } from "./lib/store";

// xterm needs a real canvas, so the terminal pane is stubbed here.
vi.mock("./features/terminal/TerminalPane", () => ({ TerminalPane: () => <div /> }));

type RunExit = { runId: string; code: number | null; durationMs: number };
const runExitHandlers: ((p: RunExit) => void)[] = [];
type RunOutput = { runId: string; data: string };
const runOutputHandlers: ((p: RunOutput) => void)[] = [];
const contextSwitchedHandlers: (() => void)[] = [];

vi.mock("./lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([]),
    catalogStatus: () => Promise.resolve([]),
    listHistory: () => Promise.resolve([]),
    getContext: () => new Promise(() => {}),
    listContexts: () => new Promise(() => {}),
    activeContext: () => new Promise(() => {}),
    getCommand: () => Promise.reject(new Error("unused")),
  },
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
}));

function renderApp(client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

test("shows the empty state", () => {
  renderApp();
  expect(screen.getByRole("heading", { name: "What do you want to do?" })).toBeInTheDocument();
});

test("Ctrl+K opens the palette", () => {
  renderApp();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(useBridge.getState().paletteOpen).toBe(true);
});

test("a finished run refreshes history and the context bar", () => {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  renderApp(client);
  const onExit = runExitHandlers.at(-1);
  expect(onExit).toBeDefined();
  onExit?.({ runId: "r1", code: 0, durationMs: 5 });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["history"] });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["context"] });
});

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
