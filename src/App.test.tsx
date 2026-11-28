import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "./App";
import { startCapture } from "./features/results/capture";
import { useResults } from "./features/results/store";
import { KEPT_CLEARED, useRunbook } from "./features/runbooks/store";
import { useBridge } from "./lib/store";

// xterm needs a real canvas, so the terminal pane is stubbed here.
vi.mock("./features/terminal/TerminalPane", () => ({ TerminalPane: () => <div /> }));

type RunExit = { runId: string; code: number | null; durationMs: number };
const runExitHandlers: ((p: RunExit) => void)[] = [];
type RunOutput = { runId: string; data: string };
const runOutputHandlers: ((p: RunOutput) => void)[] = [];
const contextSwitchedHandlers: (() => void)[] = [];
const updateAvailableHandlers: ((u: { version: string; notes: string | null }) => void)[] = [];
const updateClearedHandlers: (() => void)[] = [];
const base = vi.hoisted(() => ({
  theme: "system",
  updateUrl: null,
  updateUrlLocked: false,
  canUpdate: true,
  defaultShell: null,
  availableShells: [{ id: "powershell", label: "Windows PowerShell" }],
  activeShellLabel: "Windows PowerShell",
}));

vi.mock("./lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([]),
    catalogStatus: () => Promise.resolve([]),
    listHistory: () => Promise.resolve([]),
    getContext: () => new Promise(() => {}),
    listContexts: () => new Promise(() => {}),
    activeContext: () => new Promise(() => {}),
    getCommand: () => Promise.reject(new Error("unused")),
    getSettings: () => Promise.resolve(base),
    updateStatus: () => Promise.resolve(null),
    listRunbooks: () => Promise.resolve({ runbooks: [], skipped: [] }),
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
    onUpdateAvailable: (cb: (u: { version: string; notes: string | null }) => void) => {
      updateAvailableHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onUpdateCleared: (cb: () => void) => {
      updateClearedHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onContextSwitched: (cb: () => void) => {
      contextSwitchedHandlers.push(cb);
      return Promise.resolve(() => {});
    },
    onShellRestarting: () => Promise.resolve(() => {}),
  },
}));

beforeEach(() => {
  useBridge.setState(useBridge.getInitialState());
  useResults.setState(useResults.getInitialState());
});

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

test("a context switch clears the open runbook's kept values, not its typed ones", () => {
  renderApp();
  const runbook = {
    name: "Setup",
    variables: { name: { label: "Name" }, env: { label: "Environment" } },
    steps: [{ title: "Create", argv: ["pac", "admin", "create", "--name", "${name}", "--json"], keep: { env: "EnvironmentId" } }],
  };
  act(() =>
    useRunbook.setState({
      open: { slug: "s", text: "x", runbook, steps: [{ risk: "low" }], warnings: [], modified: 1 },
      values: { name: "c2", env: "6a2f" },
      notice: null,
    }),
  );
  act(() => contextSwitchedHandlers.at(-1)?.());
  expect(useRunbook.getState().values).toEqual({ name: "c2" });
  expect(useRunbook.getState().notice).toBe(KEPT_CLEARED);
  act(() => useRunbook.getState().closeRunbook());
});

test("Ctrl+, opens Settings", () => {
  renderApp();
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  expect(useBridge.getState().settingsOpen).toBe(true);
  act(() => useBridge.getState().setSettingsOpen(false));
});

test("Ctrl+, does nothing while another dialog or a confirmation is open", () => {
  renderApp();
  act(() => useBridge.setState({ modalOpen: true }));
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  expect(useBridge.getState().settingsOpen).toBe(false);
  act(() => useBridge.setState({ modalOpen: false, confirm: { kind: "repeat", argv: ["az"], until: Date.now() + 1000, contextId: null } }));
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  expect(useBridge.getState().settingsOpen).toBe(false);
  act(() => useBridge.setState({ confirm: null }));
});

test("an update found at startup reaches the update status", () => {
  const client = new QueryClient();
  renderApp(client);
  act(() => updateAvailableHandlers.at(-1)?.({ version: "0.2.0", notes: null }));
  expect(client.getQueryData(["update"])).toEqual({ version: "0.2.0", notes: null });
});

test("an update the backend drops disappears from the bar", async () => {
  const client = new QueryClient();
  renderApp(client);
  // Let the notice's own status read (null here) finish first, so it can't overwrite the event.
  await waitFor(() => expect(client.getQueryState(["update"])?.status).toBe("success"));
  act(() => updateAvailableHandlers.at(-1)?.({ version: "0.2.0", notes: null }));
  expect(await screen.findByRole("button", { name: "Update available: 0.2.0" })).toBeInTheDocument();
  // A later check found nothing, policy turned updates off, or the address changed.
  act(() => updateClearedHandlers.at(-1)?.());
  expect(client.getQueryData(["update"])).toBeNull();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Update available: 0.2.0" })).toBeNull());
});

test("Ctrl+K does nothing while Settings is open", () => {
  renderApp();
  act(() => useBridge.setState({ settingsOpen: true, paletteOpen: false }));
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(useBridge.getState().paletteOpen).toBe(false);
  act(() => useBridge.getState().setSettingsOpen(false));
});

test("on macOS, Cmd opens the palette and Settings while Ctrl passes through", () => {
  const spy = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    act(() => useBridge.setState({ paletteOpen: false, settingsOpen: false }));
    renderApp();
    // Ctrl+K must not hijack the Unix terminal binding on macOS.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(useBridge.getState().paletteOpen).toBe(false);
    // Cmd+K opens the palette.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(useBridge.getState().paletteOpen).toBe(true);
    act(() => useBridge.setState({ paletteOpen: false }));
    // Cmd+, opens Settings.
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(useBridge.getState().settingsOpen).toBe(true);
    act(() => useBridge.getState().setSettingsOpen(false));
  } finally {
    spy.mockRestore();
  }
});
