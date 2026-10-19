import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { useBridge } from "./lib/store";

// xterm needs a real canvas, so the terminal pane is stubbed here.
vi.mock("./features/terminal/TerminalPane", () => ({ TerminalPane: () => <div /> }));

type RunExit = { runId: string; code: number | null; durationMs: number };
const runExitHandlers: ((p: RunExit) => void)[] = [];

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
    onRunExit: (cb: (p: RunExit) => void) => {
      runExitHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onCatalogUpdated: () => Promise.resolve(() => {}),
    onContextSwitched: () => Promise.resolve(() => {}),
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
