import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KubeContext, KubeState } from "../../lib/schema";
import { KubeSegment } from "./KubeSegment";

const listKubeContexts = vi.fn<() => Promise<KubeContext[]>>();
const selectKubeContext = vi.fn<(name: string) => Promise<void>>();

vi.mock("../../lib/ipc", () => ({
  ipc: {
    listKubeContexts: () => listKubeContexts(),
    selectKubeContext: (name: string) => selectKubeContext(name),
  },
}));

function renderSegment(kube: KubeState, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={client}>
      <KubeSegment kube={kube} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  listKubeContexts.mockReset().mockResolvedValue([
    { name: "aks-northwind-prod", cluster: "northwind-prod-aks", namespace: "apps", current: true },
    { name: "aks-northwind-dev", cluster: "northwind-dev-aks", namespace: "default", current: false },
  ]);
  selectKubeContext.mockReset().mockResolvedValue();
});

test("renders nothing when kubectl is missing", () => {
  const { container } = renderSegment({ state: "missing" });
  expect(container).toBeEmptyDOMElement();
});

test("lists kube contexts and switches via selectKubeContext", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  renderSegment({ state: "active", context: "aks-northwind-prod", cluster: "northwind-prod-aks", namespace: "apps" }, client);
  await userEvent.click(screen.getByRole("button", { name: "Kubernetes: aks-northwind-prod" }));
  await userEvent.click(await screen.findByRole("button", { name: /aks-northwind-dev/ }));
  expect(selectKubeContext).toHaveBeenCalledWith("aks-northwind-dev");
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["context"] }));
});

test("shows a hint when no kube contexts exist and inline errors on failure", async () => {
  listKubeContexts.mockResolvedValueOnce([]);
  renderSegment({ state: "noContext" });
  await userEvent.click(screen.getByRole("button", { name: "Kubernetes: No kube context" }));
  expect(await screen.findByText(/az aks get-credentials/)).toBeInTheDocument();

  listKubeContexts.mockRejectedValueOnce(new Error("kubeconfig broken"));
  renderSegment({ state: "noContext" });
  await userEvent.click(screen.getAllByRole("button", { name: "Kubernetes: No kube context" })[1]!);
  expect(await screen.findByText(/Couldn't load Kubernetes contexts: .*kubeconfig broken/)).toBeInTheDocument();
});
