import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CommandForm } from "../form/CommandForm";
import { installCommand } from "../contexts/install";
import { useRunbook } from "../runbooks/store";
import { Palette } from "./Palette";

const missing = vi.hoisted(() => ({ on: false, optionalMissing: false, extraIndex: [] as unknown[], history: [] as unknown[] }));
const rb = vi.hoisted(() => ({
  list: { runbooks: [] as unknown[], skipped: [] as string[] },
  get: vi.fn((..._a: unknown[]) => Promise.resolve({})),
  imp: vi.fn((..._a: unknown[]) => Promise.resolve(null as unknown)),
}));
const resolver = vi.hoisted(() => ({ on: false, resolve: vi.fn((..._a: unknown[]) => Promise.resolve({ options: [] })) }));
const aiMock = vi.hoisted(() => ({
  enabled: false,
  suggest: vi.fn((..._a: unknown[]) => Promise.resolve({ suggestions: [] as unknown[], note: undefined as string | undefined })),
}));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([
      { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
      { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
      { id: "pac env list", cli: "pac", summary: "List all Dataverse environments.", risk: "low" },
      ...missing.extraIndex,
    ]),
    catalogStatus: () => Promise.resolve(
      missing.on
        ? [{ cli: "pac", state: "missing", version: null, commands: 0, generatedAt: null, skipped: [], message: null }]
        : missing.optionalMissing
          ? [
              { cli: "az", state: "ready", version: "2.81.0", commands: 6003, generatedAt: Date.now(), skipped: [], message: null },
              { cli: "kubectl", state: "missing", version: null, commands: 0, generatedAt: null, skipped: [], message: null },
              { cli: "azd", state: "missing", version: null, commands: 0, generatedAt: null, skipped: [], message: null },
            ]
          : [{ cli: "az", state: "ready", version: "2.81.0", commands: 6003, generatedAt: Date.now(), skipped: [], message: null }],
    ),
    listHistory: () => Promise.resolve(missing.history),
    // With resolver.on, every command is the fixture under its own id, with --name backed by a resolver.
    getCommand: (id: string) => Promise.resolve(resolver.on ? withNameResolver(id) : fixture),
    resolve: (...a: unknown[]) => resolver.resolve(...a),
    listRunbooks: () => Promise.resolve(rb.list),
    getRunbook: (...a: unknown[]) => rb.get(...a),
    importRunbook: (...a: unknown[]) => rb.imp(...a),
    getSettings: () =>
      Promise.resolve({
        theme: "system",
        updateUrl: null,
        updateUrlLocked: false,
        canUpdate: false,
        defaultShell: null,
        availableShells: [],
        activeShellLabel: "PowerShell",
        ai: { enabled: aiMock.enabled, provider: "local", azureAuth: "entraId" },
        aiLockedOff: false,
      }),
    aiSuggest: (...a: unknown[]) => aiMock.suggest(...a),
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
    expect(await navigator.clipboard.readText()).toBe(installCommand("pac"));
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

test("a loop item's history row names the item", async () => {
  missing.history = [
    { id: 1, ts: 1, cli: "az", commandId: "az group list", argv: ["az", "group", "list", "--password", "***"], context: { runbook: { name: "Ops", step: 3, item: 2 } }, exitCode: 0, durationMs: 1 },
  ];
  try {
    useRunbook.setState({ pending: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    const search = await screen.findByRole("textbox", { name: "Search commands" });
    await user.click(search);
    await user.keyboard("{Tab}");
    await screen.findByRole("textbox", { name: "Search history" });
    expect(await screen.findByText("Ops · step 3 · item 2")).toBeInTheDocument();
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

const SECRETS = { slug: "secrets", name: "Secrets", description: "Rotate keys", stepCount: 2, hasHighRisk: true };
const loadedSecrets = (warnings: string[] = []) => ({
  slug: "secrets",
  text: "",
  runbook: { name: "Secrets", variables: {}, steps: [] },
  steps: [],
  warnings,
  modified: 1,
});

test("Tab cycles commands, history, runbooks", async () => {
  useBridge.setState({ paletteOpen: true });
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  await user.click(await screen.findByRole("textbox", { name: "Search commands" }));
  const selected = () => screen.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent);
  expect(screen.getAllByRole("tab")).toHaveLength(3);
  expect(selected()).toEqual(["commands"]);
  await user.keyboard("{Tab}");
  expect(selected()).toEqual(["history"]);
  await user.keyboard("{Tab}");
  expect(selected()).toEqual(["runbooks"]);
  expect(screen.getByRole("textbox", { name: "Search runbooks" })).toHaveAttribute("placeholder", "Search runbooks");
  expect(await screen.findByText("No runbooks yet. Use Add to runbook in the form, or import a YAML file.")).toBeInTheDocument();
  await user.keyboard("{Tab}");
  expect(selected()).toEqual(["commands"]);
});

test("searching runbooks by description", async () => {
  rb.list = { runbooks: [SECRETS, { slug: "envs", name: "Environments", stepCount: 1, hasHighRisk: false }], skipped: ["bad.yaml: not a runbook", "x.yaml: oops"] };
  try {
    useBridge.setState({ paletteOpen: true });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "runbooks" }));
    expect(await screen.findAllByRole("option")).toHaveLength(2);
    expect(screen.getByText("2 files skipped")).toHaveAttribute("title", ["bad.yaml: not a runbook", "x.yaml: oops"].join("\n"));
    await user.type(screen.getByRole("textbox", { name: "Search runbooks" }), "rotate");
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Secrets");
    expect(options[0]).toHaveTextContent("Rotate keys");
    expect(options[0]).toHaveTextContent("2 steps");
    expect(options[0]).toHaveTextContent("High risk");
  } finally {
    rb.list = { runbooks: [], skipped: [] };
  }
});

test("Enter opens the runbook in place of the form", async () => {
  rb.list = { runbooks: [SECRETS], skipped: [] };
  rb.get.mockResolvedValue(loadedSecrets());
  try {
    useRunbook.setState({ open: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "runbooks" }));
    await screen.findByRole("option");
    await user.click(screen.getByRole("textbox", { name: "Search runbooks" }));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(useRunbook.getState().open?.slug).toBe("secrets"));
    expect(rb.get).toHaveBeenCalledWith("secrets");
    expect(useBridge.getState().paletteOpen).toBe(false);
  } finally {
    rb.list = { runbooks: [], skipped: [] };
    useRunbook.getState().closeRunbook();
  }
});

test("Import opens the imported runbook and shows its warnings", async () => {
  rb.imp.mockResolvedValue(loadedSecrets(["Step 1: --bogus isn't a flag of az group list."]));
  try {
    useRunbook.setState({ open: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    const { RunbookView } = await import("../runbooks/RunbookView");
    render(<QueryClientProvider client={new QueryClient()}><Palette /><RunbookView /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "runbooks" }));
    await user.click(screen.getByRole("button", { name: "Import…" }));
    expect(await screen.findByText("Step 1: --bogus isn't a flag of az group list.")).toBeInTheDocument();
    expect(useRunbook.getState().open?.slug).toBe("secrets");
    expect(useBridge.getState().paletteOpen).toBe(false);
  } finally {
    rb.imp.mockReset();
    useRunbook.getState().closeRunbook();
  }
});

test("a failed import shows its reason in the footer", async () => {
  rb.imp.mockRejectedValue("That file isn't a runbook.");
  try {
    useBridge.setState({ paletteOpen: true });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "runbooks" }));
    await user.click(screen.getByRole("button", { name: "Import…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That file isn't a runbook.");
    expect(useBridge.getState().paletteOpen).toBe(true);
  } finally {
    rb.imp.mockReset();
  }
});

test("Ctrl+O in the Runbooks tab imports, and the input announces it", async () => {
  rb.imp.mockResolvedValue(loadedSecrets([]));
  try {
    useRunbook.setState({ open: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    expect(await screen.findByRole("textbox", { name: "Search commands" })).not.toHaveAttribute("aria-keyshortcuts");
    await user.click(screen.getByRole("tab", { name: "runbooks" }));
    const input = screen.getByRole("textbox", { name: "Search runbooks" });
    expect(input).toHaveAttribute("aria-keyshortcuts", "Control+O");
    expect(screen.getByText("Ctrl+O imports")).toBeInTheDocument();
    input.focus();
    await user.keyboard("{Control>}o{/Control}");
    await waitFor(() => expect(rb.imp).toHaveBeenCalledTimes(1));
  } finally {
    rb.imp.mockReset();
    useRunbook.getState().closeRunbook();
  }
});

test("on macOS, Runbooks import announces Meta+O and accepts Cmd+O", async () => {
  const spy = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  rb.imp.mockResolvedValue(loadedSecrets([]));
  try {
    useRunbook.setState({ open: null });
    useBridge.setState({ paletteOpen: true, command: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await user.click(await screen.findByRole("tab", { name: "runbooks" }));
    const input = screen.getByRole("textbox", { name: "Search runbooks" });
    expect(input).toHaveAttribute("aria-keyshortcuts", "Meta+O");
    expect(screen.getByText("Cmd+O imports")).toBeInTheDocument();
    input.focus();
    await user.keyboard("{Meta>}o{/Meta}");
    await waitFor(() => expect(rb.imp).toHaveBeenCalledTimes(1));
  } finally {
    spy.mockRestore();
    rb.imp.mockReset();
    useRunbook.getState().closeRunbook();
  }
});

test("typing 'theme' offers Settings", async () => {
  useBridge.setState({ paletteOpen: true, settingsOpen: false });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "theme");
  expect(screen.getAllByRole("option")[0]).toHaveTextContent("Settings");
  await userEvent.keyboard("{Enter}");
  expect(useBridge.getState().settingsOpen).toBe(true);
  expect(useBridge.getState().paletteOpen).toBe(false);
  useBridge.setState({ settingsOpen: false });
});

test("Settings comes after matching commands, and 'update' doesn't offer it", async () => {
  useBridge.setState({ paletteOpen: true, settingsOpen: false });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  const input = screen.getByRole("textbox", { name: "Search commands" });
  await userEvent.type(input, "set");
  const options = await screen.findAllByRole("option");
  expect(options[0]).toHaveTextContent("az keyvault secret set");
  expect(options.at(-1)).toHaveTextContent("Settings");
  await userEvent.clear(input);
  await userEvent.type(input, "update");
  expect(screen.queryByRole("option", { name: /Settings/ })).toBeNull();
});

test("the Settings item does nothing while another dialog is open", async () => {
  useBridge.setState({ paletteOpen: true, settingsOpen: false, modalOpen: true });
  try {
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "theme");
    await userEvent.keyboard("{Enter}");
    expect(useBridge.getState().settingsOpen).toBe(false);
    expect(useBridge.getState().modalOpen).toBe(true);
  } finally {
    useBridge.setState({ modalOpen: false });
  }
});

test("installed kubectl commands group under their own heading; missing optional CLIs use the More CLIs popover", async () => {
  missing.optionalMissing = true;
  missing.extraIndex = [{ id: "kubectl get", cli: "kubectl", summary: "List Kubernetes resources.", risk: "low" }];
  try {
    useBridge.setState({ paletteOpen: true });
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    // Missing optional CLIs do not spam inline "Install kubectl:" banners in the palette footer.
    expect(await screen.findByRole("button", { name: "More CLIs" })).toBeInTheDocument();
    expect(screen.queryByText("Install kubectl:")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More CLIs" }));
    expect(await screen.findByText(installCommand("kubectl"))).toBeInTheDocument();
    expect(screen.getByText(installCommand("azd"))).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "kubectl");
    expect(await screen.findByText("Kubernetes CLI (kubectl)")).toBeInTheDocument();
  } finally {
    missing.optionalMissing = false;
    missing.extraIndex = [];
    useBridge.setState({ paletteOpen: false });
  }
});

test("Ask AI is hidden when disabled, shows grounded suggestions when enabled, and pre-fills the form without running", async () => {
  useBridge.setState({ paletteOpen: true, command: null, values: {}, run: null });
  const { unmount } = render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  expect(screen.queryByRole("button", { name: /Ask AI/ })).not.toBeInTheDocument();
  unmount();

  aiMock.enabled = true;
  aiMock.suggest.mockResolvedValueOnce({
    suggestions: [
      {
        commandId: "az keyvault secret set",
        summary: "Save a secret to a key vault",
        risk: "medium",
        explanation: "Stores a secret in your Key Vault.",
        values: { "--vault-name": "kv-ops", "--name": "db-pass" },
        droppedFlags: 1,
      },
    ],
    note: undefined,
  });
  try {
    useBridge.setState({ paletteOpen: true, command: null, values: {}, run: null });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
    const input = await screen.findByRole("textbox", { name: "Search commands" });
    await user.type(input, "store a secret in kv-ops");
    await user.keyboard("{Shift>}{Enter}{/Shift}");

    expect(aiMock.suggest).toHaveBeenCalledWith("store a secret in kv-ops");
    expect(await screen.findByText("Stores a secret in your Key Vault.")).toBeInTheDocument();
    expect(screen.getByText("Dropped 1 unsupported flag.")).toBeInTheDocument();

    // ArrowDown and Tab both move focus into the AI suggestion card instead of switching to History.
    await user.keyboard("{ArrowDown}");
    const card = screen.getByRole("button", { name: /az keyvault secret set/ });
    expect(card).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(input).toHaveFocus();
    await user.keyboard("{Tab}");
    expect(card).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(useBridge.getState().command?.id).toBe("az keyvault secret set"));
    expect(useBridge.getState().values["--vault-name"]).toBe("kv-ops");
    expect(useBridge.getState().values["--name"]).toBe("db-pass");
    expect(useBridge.getState().values["--value"]).toBeUndefined();
    expect(useBridge.getState().run).toBeNull();
  } finally {
    aiMock.enabled = false;
    useBridge.setState({ paletteOpen: false });
  }
});
