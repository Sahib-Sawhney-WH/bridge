import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppContext } from "../../lib/schema";
import { ContextBar } from "./ContextBar";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

let context: AppContext;
const setSubscription = vi.fn((_id: string) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getContext: () => Promise.resolve(context),
    listSubscriptions: () => Promise.resolve([
      { id: "s1", name: "Northwind-Prod-01", tenantId: "t", isDefault: true },
      { id: "s2", name: "Northwind-Dev", tenantId: "t", isDefault: false },
    ]),
    setSubscription: (id: string) => setSubscription(id),
    listPacProfiles: () => Promise.resolve([]),
    selectPacProfile: () => Promise.resolve(),
    selectEnvironment: () => Promise.resolve(),
  },
}));

const signedIn: AppContext = {
  az: { state: "signedIn", tenantId: "t", tenantName: "Northwind Traders", subscriptionId: "s1", subscriptionName: "Northwind-Prod-01", user: "ines@northwind.com" },
  pac: { state: "signedIn", profileName: "prod", user: "ines@northwind.com", environmentName: "Northwind (default)", environmentUrl: null },
};

function renderBar() {
  return render(<QueryClientProvider client={new QueryClient()}><ContextBar /></QueryClientProvider>);
}

beforeEach(() => {
  run.mockClear();
  setSubscription.mockClear();
  context = signedIn;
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
  context = { az: { state: "signedOut" }, pac: { state: "missing" } };
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Signed out/ }));
  await userEvent.click(screen.getByRole("button", { name: "Sign in with a device code" }));
  expect(run).toHaveBeenCalledWith(["az", "login", "--use-device-code"], "az login --use-device-code", expect.anything());
  expect(screen.getByText(/Power Platform CLI not found/)).toBeInTheDocument();
});

test("missing CLI shows the shared install command", async () => {
  context = { az: { state: "missing" }, pac: { state: "signedOut" } };
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Azure CLI not found/ }));
  expect(screen.getByText("winget install Microsoft.AzureCLI")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
});
