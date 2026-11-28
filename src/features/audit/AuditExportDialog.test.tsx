import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuditExportResult, AuditFormat, AuditQueryResult, HistoryFilter } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { AuditExportDialog } from "./AuditExportDialog";

const queryAudit = vi.fn((_f: HistoryFilter): Promise<AuditQueryResult> =>
  Promise.resolve({
    total: 2,
    contexts: ["Contoso", "Default"],
    entries: [
      {
        id: 2,
        ts: 1_764_355_200_000,
        cli: "az",
        commandId: "az keyvault secret set",
        argv: ["az", "keyvault", "secret", "set", "--name", "k", "--value", "***"],
        context: { contextName: "Contoso", production: true },
        exitCode: 0,
        durationMs: 250,
      },
      {
        id: 1,
        ts: 1_764_355_100_000,
        cli: "kubectl",
        commandId: "kubectl delete",
        argv: ["kubectl", "delete", "pod", "p1"],
        context: { contextName: "Default", production: false },
        exitCode: null,
        durationMs: 0,
        policyBlocked: true,
      },
    ],
  }),
);
const exportAudit = vi.fn((_f: HistoryFilter, _fmt: AuditFormat): Promise<AuditExportResult | null> =>
  Promise.resolve({ path: "C:/exports/bridge-audit.csv", count: 2 }),
);

vi.mock("../../lib/ipc", () => ({
  ipc: {
    queryAudit: (f: HistoryFilter) => queryAudit(f),
    exportAudit: (f: HistoryFilter, fmt: AuditFormat) => exportAudit(f, fmt),
  },
}));

function mount() {
  useBridge.setState({ auditExportOpen: true, modalOpen: false, modalCount: 0 });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuditExportDialog />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  queryAudit.mockClear();
  exportAudit.mockClear();
  useBridge.setState(useBridge.getInitialState());
});

afterEach(() => {
  act(() => useBridge.setState(useBridge.getInitialState()));
});

test("shows matching preview count, filters queries, and exports the chosen format", async () => {
  const user = userEvent.setup();
  mount();
  expect(await screen.findByText("2 matching entries")).toBeInTheDocument();
  expect(useBridge.getState().modalOpen).toBe(true);
  expect(screen.getByText("blocked")).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText("CLI"), "az");
  await user.selectOptions(screen.getByLabelText("Context"), "Contoso");
  await user.click(screen.getByLabelText("Production contexts only"));
  await user.click(screen.getByRole("radio", { name: /JSON Lines/ }));

  await waitFor(() =>
    expect(queryAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ cli: "az", contextName: "Contoso", productionOnly: true, limit: 5 }),
    ),
  );

  await user.click(screen.getByRole("button", { name: "Export…" }));
  expect(exportAudit).toHaveBeenCalledWith(
    { cli: "az", contextName: "Contoso", productionOnly: true },
    "jsonl",
  );
  expect(await screen.findByText("Exported 2 entries to C:/exports/bridge-audit.csv.")).toBeInTheDocument();
});

test("shows an inline error when export fails and releases modal guard on close", async () => {
  exportAudit.mockRejectedValueOnce("Disk is full.");
  const user = userEvent.setup();
  mount();
  await screen.findByText("2 matching entries");
  await user.click(screen.getByRole("button", { name: "Export…" }));
  expect(await screen.findByText("Disk is full.")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(useBridge.getState().auditExportOpen).toBe(false);
  expect(useBridge.getState().modalOpen).toBe(false);
});

test("rejects inverted custom date ranges and disables Export", async () => {
  const user = userEvent.setup();
  mount();
  await screen.findByText("2 matching entries");

  await user.selectOptions(screen.getByLabelText("Date range"), "custom");
  await user.type(screen.getByLabelText("From date"), "2026-11-28");
  await user.type(screen.getByLabelText("To date"), "2026-11-01");

  expect(await screen.findByRole("alert")).toHaveTextContent("From date must be on or before To date.");
  expect(screen.getByRole("button", { name: "Export…" })).toBeDisabled();
});
