import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ipc } from "../../lib/ipc";
import type { Settings, SettingsPatch } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { SettingsDialog } from "./SettingsDialog";

const base: Settings = {
  theme: "system",
  updateUrl: null,
  updateUrlLocked: false,
  canUpdate: true,
  defaultShell: null,
  availableShells: [
    { id: "powershell", label: "Windows PowerShell" },
    { id: "pwsh", label: "PowerShell 7 (pwsh)" },
  ],
  activeShellLabel: "Windows PowerShell",
};
const settings = vi.hoisted(() => ({ current: null as unknown as Settings }));

vi.mock("../../lib/ipc", () => ({
  ipc: {
    getSettings: vi.fn(() => Promise.resolve(settings.current)),
    setSettings: vi.fn((patch: SettingsPatch) => {
      const nextShell = patch.defaultShell === undefined ? settings.current.defaultShell : patch.defaultShell || null;
      const activeShellLabel =
        settings.current.availableShells.find((s) => s.id === nextShell)?.label ?? "Windows PowerShell";
      settings.current = {
        ...settings.current,
        ...patch,
        ai: patch.ai ? { ...(settings.current.ai ?? { enabled: false, provider: "azureOpenAi", azureAuth: "entraId" }), ...patch.ai } : settings.current.ai,
        updateUrl: patch.updateUrl === undefined ? settings.current.updateUrl : patch.updateUrl || null,
        defaultShell: nextShell,
        activeShellLabel,
      };
      return Promise.resolve(settings.current);
    }),
    checkForUpdates: vi.fn(() => Promise.resolve(null)),
    listRunbookLibraries: vi.fn(() => Promise.resolve([])),
    pickRunbookLibraryFolder: vi.fn(() => Promise.resolve(null)),
    addRunbookLibrary: vi.fn(),
    removeRunbookLibrary: vi.fn(() => Promise.resolve()),
    refreshRunbookLibrary: vi.fn(() => Promise.resolve("Already up to date.")),
    aiTestConnection: vi.fn(() => Promise.resolve({ ok: true, message: "Connection succeeded." })),
    aiSetApiKey: vi.fn(() => Promise.resolve({ hasApiKey: true, source: "keychain" as const })),
    aiClearApiKey: vi.fn(() => Promise.resolve({ hasApiKey: false, source: "none" as const })),
  },
}));

const mocked = ipc as unknown as {
  getSettings: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
  listRunbookLibraries: ReturnType<typeof vi.fn>;
  addRunbookLibrary: ReturnType<typeof vi.fn>;
  removeRunbookLibrary: ReturnType<typeof vi.fn>;
  refreshRunbookLibrary: ReturnType<typeof vi.fn>;
  aiTestConnection: ReturnType<typeof vi.fn>;
  aiSetApiKey: ReturnType<typeof vi.fn>;
  aiClearApiKey: ReturnType<typeof vi.fn>;
};

let client: QueryClient;
function Dialog() {
  return <SettingsDialog />;
}
function render(ui: React.ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useBridge.setState({ settingsOpen: true, modalOpen: false });
  return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  settings.current = { ...base };
  mocked.setSettings.mockClear();
  mocked.checkForUpdates.mockClear();
  delete document.documentElement.dataset.theme;
});
afterEach(() => act(() => useBridge.setState({ settingsOpen: false, modalOpen: false })));

test("picking Light saves it and applies it", async () => {
  render(<Dialog />);
  await userEvent.click(await screen.findByRole("radio", { name: "Light" }));
  expect(mocked.setSettings).toHaveBeenCalledWith({ theme: "light" });
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
});

test("an http address shows the backend's message", async () => {
  mocked.setSettings.mockRejectedValueOnce("Use an https:// address.");
  render(<Dialog />);
  await userEvent.type(await screen.findByLabelText("Check for updates from"), "http://x.example/u.json");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(mocked.setSettings).toHaveBeenCalledWith({ updateUrl: "http://x.example/u.json" });
  expect(await screen.findByText("Use an https:// address.")).toBeInTheDocument();
});

test("saving an address re-checks the update status", async () => {
  render(<Dialog />);
  const invalidate = vi.spyOn(client, "invalidateQueries");
  await userEvent.type(await screen.findByLabelText("Check for updates from"), "https://u.example/bridge.json");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["update"] }));
  expect(client.getQueryData(["settings"])).toMatchObject({ updateUrl: "https://u.example/bridge.json" });
});

test("a policy-set address is read-only", async () => {
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  render(<Dialog />);
  expect(await screen.findByLabelText("Check for updates from")).toBeDisabled();
  expect(screen.getByLabelText("Check for updates from")).toHaveValue("https://corp.example/u.json");
  expect(screen.getByText("Set by your organization's policy.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
});

test("under policy, changing the theme never sends an address", async () => {
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  render(<Dialog />);
  await userEvent.click(await screen.findByRole("radio", { name: "Dark" }));
  expect(mocked.setSettings).toHaveBeenCalledTimes(1);
  expect(mocked.setSettings).toHaveBeenCalledWith({ theme: "dark" });
});

test("a build without an update key can't set an address", async () => {
  settings.current = { ...base, canUpdate: false };
  render(<Dialog />);
  expect(await screen.findByLabelText("Check for updates from")).toBeDisabled();
  expect(screen.getByText("This build can't install updates.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
});

test("Check now checks the saved address and shows what it found", async () => {
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  mocked.checkForUpdates.mockResolvedValueOnce({ version: "0.3.0", notes: null }).mockResolvedValueOnce(null);
  render(<Dialog />);
  // Works under policy too: that's the address an administrator may have just changed.
  await userEvent.click(await screen.findByRole("button", { name: "Check now" }));
  expect(mocked.checkForUpdates).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Bridge 0.3.0 is available. Install it from the bar at the top.")).toBeInTheDocument();
  expect(client.getQueryData(["update"])).toEqual({ version: "0.3.0", notes: null });
  await userEvent.click(screen.getByRole("button", { name: "Check now" }));
  expect(await screen.findByText("No update found.")).toBeInTheDocument();
  expect(client.getQueryData(["update"])).toBeNull();
});

test("Check now is hidden without a saved address or an update key", async () => {
  render(<Dialog />);
  await screen.findByLabelText("Check for updates from");
  expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
});

test("opening Settings re-reads them, so a policy applied while Bridge runs shows as locked", async () => {
  render(<Dialog />);
  expect(await screen.findByLabelText("Check for updates from")).toBeEnabled();
  act(() => useBridge.setState({ settingsOpen: false }));
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  act(() => useBridge.setState({ settingsOpen: true }));
  await waitFor(() => expect(screen.getByLabelText("Check for updates from")).toBeDisabled());
  expect(screen.getByLabelText("Check for updates from")).toHaveValue("https://corp.example/u.json");
  expect(screen.getByText("Set by your organization's policy.")).toBeInTheDocument();
});

test("while open, Ctrl+Enter can't run the form", async () => {
  render(<Dialog />);
  await screen.findByRole("dialog", { name: "Settings" });
  expect(useBridge.getState().modalOpen).toBe(true);
  await userEvent.keyboard("{Escape}");
  expect(useBridge.getState().settingsOpen).toBe(false);
  expect(useBridge.getState().modalOpen).toBe(false);
});

test("closing restores the guard that was there before, never clearing it", async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useBridge.setState({ modalOpen: true, settingsOpen: true });
  rtlRender(<QueryClientProvider client={client}><Dialog /></QueryClientProvider>);
  await screen.findByRole("dialog", { name: "Settings" });
  await userEvent.keyboard("{Escape}");
  expect(useBridge.getState().settingsOpen).toBe(false);
  expect(useBridge.getState().modalOpen).toBe(true);
});

test("picking a default shell saves it, updates the shell label, and works under an update policy", async () => {
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  render(<Dialog />);
  const select = await screen.findByLabelText("Default shell");
  expect(select).toHaveValue("");
  await userEvent.selectOptions(select, "pwsh");
  expect(mocked.setSettings).toHaveBeenCalledWith({ defaultShell: "pwsh" });
  expect(await screen.findByText("Saved. The terminal is restarting with PowerShell 7 (pwsh).")).toBeInTheDocument();
  expect(useBridge.getState().shellLabel).toBe("PowerShell 7 (pwsh)");

  await userEvent.selectOptions(select, "");
  expect(mocked.setSettings).toHaveBeenLastCalledWith({ defaultShell: "" });
  expect(useBridge.getState().shellLabel).toBe("Windows PowerShell");
});

test("a shell save failure restores the previous selection and shows the error", async () => {
  mocked.setSettings.mockRejectedValueOnce("Choose one of the installed shells.");
  render(<Dialog />);
  const select = await screen.findByLabelText("Default shell");
  await userEvent.selectOptions(select, "pwsh");
  expect(await screen.findByText("Choose one of the installed shells.")).toBeInTheDocument();
  expect(select).toHaveValue("");
});

test("shows the read-only Organization policy summary when active or corrupt", async () => {
  settings.current = {
    ...base,
    policy: {
      active: true,
      corrupt: false,
      blockedCount: 2,
      confirmCount: 1,
      productionRuleCount: 3,
      aiLockedOff: true,
      allowedAiEndpointsCount: 1,
      runbookLibraryCount: 1,
    },
  };
  const { unmount } = render(<Dialog />);
  expect(await screen.findByText("2 blocked command rules")).toBeInTheDocument();
  expect(screen.getByText("1 typed-confirmation rule")).toBeInTheDocument();
  expect(screen.getByText("3 automatic production rules")).toBeInTheDocument();
  expect(screen.getByText("AI assist disabled by policy")).toBeInTheDocument();
  expect(screen.getByText("1 managed runbook library")).toBeInTheDocument();
  unmount();

  settings.current = {
    ...base,
    policy: {
      active: true,
      corrupt: true,
      blockedCount: 0,
      confirmCount: 0,
      productionRuleCount: 0,
      aiLockedOff: true,
      allowedAiEndpointsCount: 0,
      runbookLibraryCount: 0,
    },
  };
  render(<Dialog />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Your organization's policy file couldn't be read.");
});

test("lists mounted runbook libraries, refreshes git repos, adds and removes user libraries", async () => {
  mocked.listRunbookLibraries.mockResolvedValue([
    { id: "policy:0", name: "Org Ops", path: "/etc/org-rb", readOnly: true, source: "policy", isGitRepo: true, gitBranch: "main", missing: false },
    { id: "user:1", name: "Team", path: "C:/team-rb", readOnly: true, source: "user", isGitRepo: false, missing: false },
  ]);
  mocked.addRunbookLibrary.mockResolvedValueOnce({
    id: "user:2", name: "Extra", path: "C:/extra-rb", readOnly: true, source: "user", isGitRepo: false, missing: false,
  });
  render(<Dialog />);
  expect(await screen.findByText("Org Ops")).toBeInTheDocument();
  expect(screen.getByText("Organization")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Remove Org Ops" })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Refresh Org Ops" }));
  expect(mocked.refreshRunbookLibrary).toHaveBeenCalledWith("policy:0");
  expect(await screen.findByText("Org Ops: Already up to date.")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Remove Team" }));
  expect(mocked.removeRunbookLibrary).toHaveBeenCalledWith("user:1");

  await userEvent.click(screen.getByRole("button", { name: "Add folder…" }));
  await userEvent.type(screen.getByLabelText("Library name"), "Extra");
  await userEvent.type(screen.getByLabelText("Folder path"), "C:/extra-rb");
  await userEvent.click(screen.getByRole("button", { name: "Add library" }));
  expect(mocked.addRunbookLibrary).toHaveBeenCalledWith("Extra", "C:/extra-rb", true);
  mocked.listRunbookLibraries.mockResolvedValue([]);
});

test("AI assist is off by default, configures providers and API key in keychain, and respects policy lock", async () => {
  const { unmount } = render(<Dialog />);
  const toggle = await screen.findByRole("checkbox", { name: "Enable AI assist in Command Palette" });
  expect(toggle).not.toBeChecked();

  await userEvent.click(toggle);
  await userEvent.selectOptions(screen.getByLabelText("Provider"), "openaiCompatible");
  await userEvent.type(screen.getByLabelText("Endpoint"), "https://api.example.com/v1");
  await userEvent.type(screen.getByLabelText("Model"), "gpt-4o-mini");

  // Save API key directly to OS credential store; input clears immediately.
  const keyInput = screen.getByLabelText("API key");
  await userEvent.type(keyInput, "sk-test-secret");
  await userEvent.click(screen.getByRole("button", { name: "Save key" }));
  expect(mocked.aiSetApiKey).toHaveBeenCalledWith("sk-test-secret");
  expect(await screen.findByText("Saved in OS credential store")).toBeInTheDocument();
  expect(keyInput).toHaveValue("");

  // Test connection tests the candidate config without persisting enabled: true first.
  mocked.setSettings.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(mocked.aiTestConnection).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "openaiCompatible", endpoint: "https://api.example.com/v1", model: "gpt-4o-mini" }),
  );
  expect(mocked.setSettings).not.toHaveBeenCalled();
  expect(await screen.findByText("Connection succeeded.")).toBeInTheDocument();

  // Save AI settings persists the config; Clear removes the keychain key.
  await userEvent.click(screen.getByRole("button", { name: "Save AI settings" }));
  expect(mocked.setSettings).toHaveBeenCalledWith(
    expect.objectContaining({ ai: expect.objectContaining({ enabled: true, provider: "openaiCompatible" }) }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(mocked.aiClearApiKey).toHaveBeenCalled();
  unmount();

  // When policy locks AI off, the enable toggle is hidden behind the locked banner.
  settings.current = { ...base, aiLockedOff: true };
  render(<Dialog />);
  expect(await screen.findByText("AI assist is disabled by your organization's policy.")).toBeInTheDocument();
  expect(screen.queryByRole("checkbox", { name: "Enable AI assist in Command Palette" })).not.toBeInTheDocument();
});
