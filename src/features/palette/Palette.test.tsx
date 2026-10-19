import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CommandForm } from "../form/CommandForm";
import { useRunbook } from "../runbooks/store";
import { Palette } from "./Palette";

const missing = vi.hoisted(() => ({ on: false, history: [] as unknown[] }));
const resolver = vi.hoisted(() => ({ on: false, resolve: vi.fn((..._a: unknown[]) => Promise.resolve({ options: [] })) }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([
      { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
      { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
      { id: "pac env list", cli: "pac", summary: "List all Dataverse environments.", risk: "low" },
    ]),
    catalogStatus: () => Promise.resolve(missing.on ? [{ cli: "pac", state: "missing", version: null, commands: 0, generatedAt: null, skipped: [], message: null }] : [{ cli: "az", state: "ready", version: "2.81.0", commands: 6003, generatedAt: Date.now(), skipped: [], message: null }]),
    listHistory: () => Promise.resolve(missing.history),
    // With resolver.on, every command is the fixture under its own id, with --name backed by a resolver.
    getCommand: (id: string) => Promise.resolve(resolver.on ? withNameResolver(id) : fixture),
    resolve: (...a: unknown[]) => resolver.resolve(...a),
  },
}));

function withNameResolver(id: string): CommandSchema {
  const schema = fixture as CommandSchema;
  return { ...schema, id, params: schema.params.map((p) => (p.name === "--name" ? { ...p, resolver: "secret-name" } : p)) };
}

test("type, arrow, enter opens the command in the form", async () => {
  useBridge.setState({ paletteOpen: true, command: null });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  expect(await screen.findByText("az 2.81.0 · 6,003 commands · updated today")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "save secret");
  expect(await screen.findByRole("option", { selected: true })).toHaveTextContent("az keyvault secret set");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(useBridge.getState().command?.id).toBe("az keyvault secret set"));
  expect(useBridge.getState().paletteOpen).toBe(false);
});

test("empty state invites a search", async () => {
  useBridge.setState({ paletteOpen: true });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  expect(await screen.findByText(/Type what you want to do/)).toBeInTheDocument();
});

test("results are grouped by CLI with a heading per group", async () => {
  useBridge.setState({ paletteOpen: true });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  await userEvent.type(await screen.findByRole("textbox", { name: "Search commands" }), "list");
  const options = await screen.findAllByRole("option");
  const ids = options.map((o) => o.textContent ?? "");
  const firstPac = ids.findIndex((t) => t.includes("pac env list"));
  expect(firstPac).toBe(ids.length - 1);
  expect(ids.slice(0, firstPac).every((t) => t.includes("az "))).toBe(true);
  expect(screen.getByText("Azure CLI (az)")).toBeInTheDocument();
  expect(screen.getByText("Power Platform CLI (pac)")).toBeInTheDocument();
});

test("Enter on the focused Copy button copies and does not open a command", async () => {
  missing.on = true;
  try {
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.type(await screen.findByRole("textbox", { name: "Search commands" }), "list");
    expect(await screen.findAllByRole("option")).not.toHaveLength(0);
    const copy = await screen.findByRole("button", { name: "Copy" });
    for (let i = 0; i < 4 && document.activeElement !== copy; i++) await user.tab({ shift: true });
    expect(copy).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe("winget install Microsoft.PowerAppsCLI");
    expect(useBridge.getState().command).toBeNull();
  } finally {
    missing.on = false;
  }
});

test("history rows show the context a run happened in, with a PROD tag", async () => {
  const row = (id: number, context: Record<string, unknown>) => ({ id, ts: id, cli: "az", commandId: null, argv: ["az", "group", "list", String(id)], context, exitCode: 0, durationMs: 1 });
  missing.history = [row(2, { contextName: "Contoso PROD", production: true }), row(1, {})];
  try {
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "history" }));
    const options = await screen.findAllByRole("option");
    expect(options[0]).toHaveTextContent("Contoso PROD");
    expect(options[0]).toHaveTextContent("PROD");
    expect(options[1]).not.toHaveTextContent("Contoso");
    expect(options[1]).not.toHaveTextContent("PROD");
  } finally {
    missing.history = [];
  }
});

test("picking a command hands focus to its first field without loading that field's list", async () => {
  // Ctrl+K from a resolver field, then pick another command whose first field is the same one.
  resolver.on = true;
  try {
    useBridge.setState({ paletteOpen: false, command: withNameResolver("az keyvault secret set"), values: {} });
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CommandForm />
        <Palette />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Name" }));
    await waitFor(() => expect(resolver.resolve).toHaveBeenCalledTimes(1));
    resolver.resolve.mockClear();
    act(() => useBridge.getState().setPaletteOpen(true));
    await user.type(await screen.findByRole("textbox", { name: "Search commands" }), "group list");
    expect(await screen.findByRole("option", { selected: true })).toHaveTextContent("az group list");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(useBridge.getState().command?.id).toBe("az group list"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Name" })).toHaveFocus());
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByRole("combobox", { name: "Name" })).toHaveFocus();
    expect(resolver.resolve).not.toHaveBeenCalled();
  } finally {
    resolver.on = false;
  }
});

test("Alt+Enter on a history row opens the picker", async () => {
  missing.history = [
    { id: 1, ts: 1, cli: "az", commandId: "az group list", argv: ["az", "group", "list", "--password", "***"], context: { runbook: { name: "Ops", step: 3 } }, exitCode: 0, durationMs: 1 },
  ];
  try {
    useRunbook.setState({ pending: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    const search = await screen.findByRole("textbox", { name: "Search commands" });
    await user.click(search);
    await user.keyboard("{Tab}");
    expect(await screen.findByRole("textbox", { name: "Search history" })).toHaveAttribute("aria-keyshortcuts", "Alt+Enter");
    expect(await screen.findByText("Ops · step 3")).toBeInTheDocument();
    expect(screen.getByText("Alt+Enter adds to a runbook")).toBeInTheDocument();
    await screen.findByRole("option");
    await user.keyboard("{Alt>}{Enter}{/Alt}");
    expect(useBridge.getState().paletteOpen).toBe(false);
    const argv = useRunbook.getState().pending?.argv ?? [];
    expect(argv).toContain("${password}");
    expect(argv).not.toContain("***");
    expect(useBridge.getState().command).toBeNull();
  } finally {
    missing.history = [];
  }
});

test("the row button captures a history row with a command id and is not a tab stop", async () => {
  missing.history = [
    { id: 1, ts: 1, cli: "az", commandId: "az group list", argv: ["az", "group", "list"], context: {}, exitCode: 0, durationMs: 1 },
    { id: 2, ts: 2, cli: "az", commandId: null, argv: ["az", "x"], context: {}, exitCode: 0, durationMs: 1 },
  ];
  try {
    useRunbook.setState({ pending: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "history" }));
    const buttons = await screen.findAllByRole("button", { name: "Add to runbook" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAttribute("tabindex", "-1");
    await user.click(buttons[0]!);
    expect(useRunbook.getState().pending?.argv).toEqual(["az", "group", "list"]);
    expect(useBridge.getState().paletteOpen).toBe(false);
  } finally {
    missing.history = [];
  }
});
