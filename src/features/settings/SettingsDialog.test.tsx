import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ipc } from "../../lib/ipc";
import type { Settings, SettingsPatch } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { SettingsDialog } from "./SettingsDialog";

const base: Settings = { theme: "system", updateUrl: null, updateUrlLocked: false, canUpdate: true, defaultShell: null };
const settings = vi.hoisted(() => ({ current: null as unknown as Settings }));

vi.mock("../../lib/ipc", () => ({
  ipc: {
    getSettings: vi.fn(() => Promise.resolve(settings.current)),
    setSettings: vi.fn((patch: SettingsPatch) => {
      settings.current = { ...settings.current, ...patch, updateUrl: patch.updateUrl === undefined ? settings.current.updateUrl : patch.updateUrl || null };
      return Promise.resolve(settings.current);
    }),
  },
}));

const mocked = ipc as unknown as {
  getSettings: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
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
