import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import { useBridge } from "../../lib/store";
import { Palette } from "./Palette";

const missing = vi.hoisted(() => ({ on: false, history: [] as unknown[] }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([
      { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
      { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
      { id: "pac env list", cli: "pac", summary: "List all Dataverse environments.", risk: "low" },
    ]),
    catalogStatus: () => Promise.resolve(missing.on ? [{ cli: "pac", state: "missing", version: null, commands: 0, generatedAt: null, skipped: [], message: null }] : [{ cli: "az", state: "ready", version: "2.81.0", commands: 6003, generatedAt: Date.now(), skipped: [], message: null }]),
    listHistory: () => Promise.resolve(missing.history),
    getCommand: () => Promise.resolve(fixture),
  },
}));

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
