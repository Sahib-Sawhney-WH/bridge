import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppContext, Context } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { ContextBar } from "./ContextBar";
import { installCommand } from "./install";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

let context: AppContext;
const defaultContext: Context = {
  id: "default", name: "Default", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0,
};
const listSubscriptions = vi.fn();
const listPacProfiles = vi.fn();
const setSubscription = vi.fn((_id: string) => Promise.resolve());
const selectPacProfile = vi.fn((_index: number) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getContext: () => Promise.resolve(context),
    listContexts: () => Promise.resolve([defaultContext]),
    activeContext: () => Promise.resolve(defaultContext),
    listSubscriptions: () => listSubscriptions(),
    setSubscription: (id: string) => setSubscription(id),
    listPacProfiles: () => listPacProfiles(),
    selectPacProfile: (index: number) => selectPacProfile(index),
    selectEnvironment: () => Promise.resolve(),
    listKubeContexts: () => Promise.resolve([]),
    selectKubeContext: () => Promise.resolve(),
    updateStatus: () => Promise.resolve(null),
  },
}));

const signedIn: AppContext = {
  az: { state: "signedIn", tenantId: "t", tenantName: "Northwind Traders", subscriptionId: "s1", subscriptionName: "Northwind-Prod-01", user: "ines@northwind.com" },
  pac: { state: "signedIn", profileName: "prod", user: "ines@northwind.com", environmentName: "Northwind (default)", environmentUrl: null },
  kube: { state: "missing" },
};

function renderBar() {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ContextBar /></QueryClientProvider>);
}

beforeEach(() => {
  run.mockClear();
  setSubscription.mockClear();
  context = signedIn;
  listSubscriptions.mockReset().mockResolvedValue([
    { id: "s1", name: "Northwind-Prod-01", tenantId: "t", isDefault: true },
    { id: "s2", name: "Northwind-Dev", tenantId: "t", isDefault: false },
  ]);
  listPacProfiles.mockReset().mockResolvedValue([]);
  selectPacProfile.mockClear();
  useBridge.setState({ pacProfileMissing: null });
});

test("a context's missing pac profile shows a warning until you choose another", async () => {
  useBridge.setState({ pacProfileMissing: "old-profile" });
  listPacProfiles.mockResolvedValue([
    { index: 1, active: true, name: "prod", user: "ines@northwind.com", cloud: null, environmentName: null, environmentUrl: null },
  ]);
  renderBar();
  const trigger = await screen.findByRole("button", { name: "Power Platform: Profile 'old-profile' not found" });
  expect(screen.getByText("Profile 'old-profile' not found")).toHaveClass("text-warn");
  await userEvent.click(trigger);
  expect(await screen.findByText(/Choose another profile/)).toBeInTheDocument();
  await userEvent.click(await screen.findByRole("button", { name: /prod/ }));
  expect(selectPacProfile).toHaveBeenCalledWith(1);
  await waitFor(() => expect(useBridge.getState().pacProfileMissing).toBeNull());
  expect(await screen.findByRole("button", { name: "Power Platform: Northwind (default)" })).toBeInTheDocument();
});

test("signed in shows tenant, subscription and environment", async () => {
  renderBar();
  expect(await screen.findByText("Northwind Traders")).toBeInTheDocument();
  expect(screen.getByText("Northwind-Prod-01")).toBeInTheDocument();
  expect(screen.getByText("Northwind (default)")).toBeInTheDocument();
});

test("switch subscription", async () => {
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Northwind-Prod-01/ }));
  await userEvent.click(await screen.findByRole("button", { name: "Northwind-Dev" }));
  expect(setSubscription).toHaveBeenCalledWith("s2");
});

test("signed out offers sign in through the terminal", async () => {
  context = { az: { state: "signedOut" }, pac: { state: "missing" }, kube: { state: "missing" } };
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Signed out/ }));
  await userEvent.click(screen.getByRole("button", { name: "Sign in with a device code" }));
  expect(run).toHaveBeenCalledWith(["az", "login", "--use-device-code"], "az login --use-device-code", expect.anything());
  expect(screen.getByText(/Power Platform CLI not found/)).toBeInTheDocument();
});

test("missing CLI shows the shared install command", async () => {
  context = { az: { state: "missing" }, pac: { state: "signedOut" }, kube: { state: "missing" } };
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Azure CLI not found/ }));
  expect(screen.getByText(installCommand("az"))).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
});

test("kube segment appears only when kubectl is installed", async () => {
  renderBar();
  await screen.findByText("Northwind Traders");
  expect(screen.queryByRole("button", { name: /Kubernetes:/ })).toBeNull();

  context = {
    ...signedIn,
    kube: { state: "active", context: "aks-northwind-prod", cluster: "northwind-prod-aks", namespace: "apps" },
  };
  renderBar();
  expect(await screen.findByRole("button", { name: "Kubernetes: aks-northwind-prod" })).toBeInTheDocument();
});

test("invalidating ['context'] refetches without Missing queryFn errors", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ContextBar /></QueryClientProvider>);
  expect(await screen.findByText("Northwind Traders")).toBeInTheDocument();
  context = {
    ...signedIn,
    az: { state: "signedIn", tenantId: "t", tenantName: "Contoso Updated", subscriptionId: "s2", subscriptionName: "Contoso-Dev", user: "ines@northwind.com" },
  };
  await client.invalidateQueries({ queryKey: ["context"] });
  expect(await screen.findByText("Contoso Updated")).toBeInTheDocument();
  expect(screen.queryByText(/Missing queryFn|Couldn't read sign-in state/)).toBeNull();
});

test("shows an error when subscriptions fail to load", async () => {
  listSubscriptions.mockRejectedValue(new Error("az exploded"));
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Northwind-Prod-01/ }));
  expect(await screen.findByText(/Couldn't load your subscriptions: .*az exploded/)).toBeInTheDocument();
});

test("shows an error, not the empty state, when profiles fail to load", async () => {
  listPacProfiles.mockRejectedValue(new Error("pac exploded"));
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Power Platform: Northwind \(default\)/ }));
  expect(await screen.findByText(/Couldn't load your profiles: .*pac exploded/)).toBeInTheDocument();
  expect(screen.queryByText(/No profiles yet/)).not.toBeInTheDocument();
});
