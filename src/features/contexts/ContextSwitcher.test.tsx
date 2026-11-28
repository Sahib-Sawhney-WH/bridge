import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Context, ContextPatch, EnvironmentType, SwitchResult } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { ContextSwitcher } from "./ContextSwitcher";

const ctx = (over: Partial<Context>): Context => ({
  id: "default", name: "Default", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0, ...over,
});
const defaultCtx = ctx({});
const contoso = ctx({ id: "c1", name: "Contoso", production: true, azConfigDir: "C:/x", createdAt: 1 });

let contexts: Context[];
let active: Context;
const switchContext = vi.fn((_id: string): Promise<SwitchResult> => Promise.resolve({ context: contoso, pacProfileMissing: null }));
const updateContext = vi.fn((_id: string, _p: ContextPatch) => Promise.resolve(active));
const deleteContext = vi.fn((_id: string): Promise<SwitchResult | null> => Promise.resolve(null));
const environmentType = vi.fn((_url: string): Promise<EnvironmentType | null> => Promise.resolve(null));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    listContexts: () => Promise.resolve(contexts),
    activeContext: () => Promise.resolve(active),
    switchContext: (id: string) => switchContext(id),
    createContext: () => Promise.resolve(contoso),
    updateContext: (id: string, p: ContextPatch) => updateContext(id, p),
    deleteContext: (id: string) => deleteContext(id),
    environmentType: (url: string) => environmentType(url),
    listPacProfiles: () => Promise.resolve([]),
  },
}));

function renderSwitcher() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ContextSwitcher />
    </QueryClientProvider>,
  );
}

async function openEdit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit 'Contoso'…" }));
  return screen.findByRole("dialog");
}

beforeEach(() => {
  contexts = [defaultCtx, contoso];
  active = contoso;
  switchContext.mockClear();
  updateContext.mockClear();
  deleteContext.mockClear();
  useBridge.setState({ pacProfileMissing: null, modalOpen: false });
  environmentType.mockReset().mockResolvedValue(null);
  useBridge.setState({ run: null, activeContext: null });
});

afterEach(() => {
  vi.useRealTimers();
});

test("shows the active name and a PROD badge for production", async () => {
  renderSwitcher();
  const trigger = await screen.findByRole("button", { name: "Context: Contoso, production" });
  expect(trigger).toHaveTextContent("Contoso");
  expect(trigger).toHaveTextContent("PROD");
  await waitFor(() => expect(useBridge.getState().activeContext?.id).toBe("c1"));
});

test("a non-production context has no badge", async () => {
  active = defaultCtx;
  renderSwitcher();
  const trigger = await screen.findByRole("button", { name: "Context: Default" });
  expect(trigger).not.toHaveTextContent("PROD");
});

test("picking another context switches to it", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Default" }));
  expect(switchContext).toHaveBeenCalledWith("default");
});

test("the active context is the checked menu item", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  expect(await screen.findByRole("menuitemradio", { name: /Contoso/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("menuitemradio", { name: "Default" })).toHaveAttribute("aria-checked", "false");
});

test("a second pick while a switch is pending doesn't switch again", async () => {
  const fabrikam = ctx({ id: "c3", name: "Fabrikam", createdAt: 2 });
  contexts = [defaultCtx, contoso, fabrikam];
  let finish: (r: SwitchResult) => void = () => {};
  switchContext.mockImplementationOnce(() => new Promise<SwitchResult>((r) => (finish = r)));
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Default" }));
  expect(await screen.findByText("Switching…")).toBeInTheDocument();
  const other = screen.getByRole("menuitemradio", { name: "Fabrikam" });
  expect(other).toHaveAttribute("aria-disabled", "true");
  await user.click(other);
  expect(switchContext).toHaveBeenCalledTimes(1);
  await act(async () => finish({ context: defaultCtx, pacProfileMissing: null }));
  await waitFor(() => expect(screen.queryByText("Switching…")).not.toBeInTheDocument());
});

test("a switch remembers a pac profile that wasn't found", async () => {
  switchContext.mockResolvedValueOnce({ context: defaultCtx, pacProfileMissing: "old-profile" });
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Default" }));
  await waitFor(() => expect(useBridge.getState().pacProfileMissing).toBe("old-profile"));
  // The next switch that finds its profile clears it.
  switchContext.mockResolvedValueOnce({ context: contoso, pacProfileMissing: null });
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Default" }));
  await waitFor(() => expect(useBridge.getState().pacProfileMissing).toBeNull());
});

test("the menu and the dialog count as open modals, so Ctrl+Enter can't run behind them", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await screen.findByRole("button", { name: /^Context: Contoso/ });
  expect(useBridge.getState().modalOpen).toBe(false);
  await user.click(screen.getByRole("button", { name: /^Context: Contoso/ }));
  await waitFor(() => expect(useBridge.getState().modalOpen).toBe(true));
  await user.click(await screen.findByRole("menuitem", { name: "Edit 'Contoso'…" }));
  await screen.findByRole("dialog");
  expect(useBridge.getState().modalOpen).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(useBridge.getState().modalOpen).toBe(false);
});

test("closing the dialog puts focus back on the context trigger", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await openEdit(user);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: /^Context: Contoso/ })).toHaveFocus();
});

test("shows a switch error inside the menu", async () => {
  switchContext.mockRejectedValueOnce("Wait for the current run to finish.");
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Default" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Wait for the current run to finish.");
});

test("the trigger is disabled while a run is in progress", async () => {
  useBridge.setState({ run: { runId: "r", display: "az group list", commandId: null, startedAt: 0, status: "running" } });
  renderSwitcher();
  const trigger = await screen.findByRole("button", { name: /^Context: Contoso/ });
  expect(trigger).toBeDisabled();
  expect(trigger).toHaveAttribute("title", "Wait for the current run to finish");
});

test("a Production environment offers to mark the context, and nothing saves until Save", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  active = ctx({ id: "c2", name: "Fabrikam" });
  contexts = [defaultCtx, active];
  environmentType.mockResolvedValue("production");
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: "Context: Fabrikam" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit 'Fabrikam'…" }));
  await screen.findByRole("dialog");
  await user.type(screen.getByLabelText(/Environment/), "https://fab.crm.dynamics.com");
  await act(() => vi.advanceTimersByTimeAsync(450));
  expect(environmentType).toHaveBeenCalledWith("https://fab.crm.dynamics.com");
  expect(await screen.findByRole("status")).toHaveTextContent("This environment is a Production type.");
  const box = screen.getByRole("checkbox", { name: /Production/ });
  expect(box).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "Mark as production" }));
  expect(box).toBeChecked();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(updateContext).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(updateContext).toHaveBeenCalledWith("c2", {
    name: "Fabrikam", production: true, pacProfile: "", pacEnvironment: "https://fab.crm.dynamics.com",
  });
});

test("a sandbox environment shows no hint", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  active = ctx({ id: "c2", name: "Fabrikam" });
  contexts = [defaultCtx, active];
  environmentType.mockResolvedValue("sandbox");
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: "Context: Fabrikam" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit 'Fabrikam'…" }));
  await screen.findByRole("dialog");
  await user.type(screen.getByLabelText(/Environment/), "https://fab-dev.crm.dynamics.com");
  await act(() => vi.advanceTimersByTimeAsync(450));
  await waitFor(() => expect(environmentType).toHaveBeenCalled());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Mark as production" })).not.toBeInTheDocument();
});

test("delete asks for confirmation inside the dialog first", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await openEdit(user);
  await user.click(screen.getByRole("button", { name: "Delete context" }));
  expect(screen.getByText("Delete 'Contoso' and its sign-in folders?")).toBeInTheDocument();
  expect(deleteContext).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(deleteContext).toHaveBeenCalledWith("c1");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("deleting the active context reports the fallback's missing pac profile", async () => {
  deleteContext.mockResolvedValueOnce({ context: defaultCtx, pacProfileMissing: "gone" });
  const user = userEvent.setup();
  renderSwitcher();
  await openEdit(user);
  await user.click(screen.getByRole("button", { name: "Delete context" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(useBridge.getState().pacProfileMissing).toBe("gone"));
});

test("a delete error shows inline and keeps the dialog open", async () => {
  deleteContext.mockRejectedValueOnce("Couldn't remove the sign-in folder for 'Contoso'. Close any az windows using it and try again.");
  const user = userEvent.setup();
  renderSwitcher();
  await openEdit(user);
  await user.click(screen.getByRole("button", { name: "Delete context" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn't remove the sign-in folder for 'Contoso'/);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

test("the Default context can't be deleted", async () => {
  active = defaultCtx;
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: "Context: Default" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit 'Default'…" }));
  await screen.findByRole("dialog");
  expect(screen.queryByRole("button", { name: "Delete context" })).not.toBeInTheDocument();
});

test("a non-production context shows PROD when elevated by organization policy", async () => {
  active = defaultCtx;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["context"], {
    az: { state: "signedOut" },
    pac: { state: "signedOut" },
    kube: { state: "active", context: "aks-east-prod", cluster: null, namespace: null },
    policyProduction: true,
  });
  render(
    <QueryClientProvider client={client}>
      <ContextSwitcher />
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", { name: "Context: Default, production" });
  expect(trigger).toHaveTextContent("PROD");
  expect(screen.getByTitle("Marked production by your organization's policy.")).toBeInTheDocument();
});

test("a new context needs a name and doesn't switch", async () => {
  const user = userEvent.setup();
  renderSwitcher();
  await user.click(await screen.findByRole("button", { name: /^Context: Contoso/ }));
  await user.click(await screen.findByRole("menuitem", { name: "New context…" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Switch to it from the context menu, then sign in.");
  expect(screen.queryByLabelText(/Environment/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  await user.type(screen.getByLabelText("Name"), "Tailspin");
  await user.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(switchContext).not.toHaveBeenCalled();
});
