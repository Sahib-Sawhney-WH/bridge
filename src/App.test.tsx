import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { useBridge } from "./lib/store";

// xterm needs a real canvas, so the terminal pane is stubbed here.
vi.mock("./features/terminal/TerminalPane", () => ({ TerminalPane: () => <div /> }));

vi.mock("./lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([]),
    catalogStatus: () => Promise.resolve([]),
    listHistory: () => Promise.resolve([]),
    getContext: () => new Promise(() => {}),
    getCommand: () => Promise.reject(new Error("unused")),
  },
  events: {
    onRunExit: () => Promise.resolve(() => {}),
    onCatalogUpdated: () => Promise.resolve(() => {}),
  },
}));

function renderApp() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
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
