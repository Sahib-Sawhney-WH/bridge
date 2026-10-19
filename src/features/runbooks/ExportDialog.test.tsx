import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import type { ExportTarget, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { RunbookView } from "./RunbookView";
import { useRunbook } from "./store";

const m = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), exportRunbook: vi.fn(), saveExport: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getRunbook: (...a: unknown[]) => m.get(...a),
    getCommand: (...a: unknown[]) => m.command(...a),
    resolve: () => Promise.resolve({ options: [] }),
    exportRunbook: (...a: unknown[]) => m.exportRunbook(...a),
    saveExport: (...a: unknown[]) => m.saveExport(...a),
  },
}));

const ROTATE = readFileSync(resolve(__dirname, "../../../tests/fixtures/runbooks/rotate.yaml"), "utf8");
const WARNING = "Step 2 (Tag it): `a&b` contains &. On Windows, az runs through az.cmd, which can split or change this value.";
const REFUSAL = "GitHub Actions can't export a runbook whose text contains ${{ (step 1).";

function loaded(text: string): LoadedRunbook {
  const raw = parse(text) as RunbookFile;
  return { slug: "rotate", text, runbook: raw, steps: raw.steps.map(() => ({ risk: "low" as const })), warnings: [], modified: 1 };
}

async function openExport() {
  m.get.mockResolvedValue(loaded(ROTATE));
  await act(() => useRunbook.getState().openRunbook("rotate"));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunbookView />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Export…" }));
  return screen.findByRole("dialog", { name: /Export/ });
}

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.command.mockRejectedValue(new Error("no schema"));
  m.exportRunbook.mockImplementation((_slug: string, target: ExportTarget) => {
    if (target === "gitHubActions") return Promise.reject(REFUSAL);
    return Promise.resolve({ text: `# script for ${target}`, warnings: target === "powerShell" ? [WARNING] : [] });
  });
  m.saveExport.mockResolvedValue("C:\\out\\rotate.ps1");
  useBridge.setState(useBridge.getInitialState());
  useRunbook.getState().closeRunbook();
});

test("PowerShell preview lists cmd warnings and still saves", async () => {
  const dialog = await openExport();
  expect(await within(dialog).findByText("Check these values before running on Windows:")).toBeInTheDocument();
  expect(within(dialog).getByText(WARNING)).toBeInTheDocument();
  expect(within(dialog).getByText("# script for powerShell")).toBeInTheDocument();
  const save = within(dialog).getByRole("button", { name: "Save…" });
  expect(save).toBeEnabled();
  await userEvent.click(save);
  expect(m.saveExport).toHaveBeenCalledWith("rotate", "powerShell");
  expect(await within(dialog).findByText("Saved to C:\\out\\rotate.ps1.")).toBeInTheDocument();

  await userEvent.click(within(dialog).getByRole("radio", { name: "bash (.sh)" }));
  expect(await within(dialog).findByText("# script for bash")).toBeInTheDocument();
  expect(within(dialog).queryByText("Check these values before running on Windows:")).not.toBeInTheDocument();
  expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
});

test("export previews each target and refuses unsafe ones", async () => {
  const dialog = await openExport();
  for (const [label, target] of [
    ["bash (.sh)", "bash"],
    ["Azure DevOps (.yml)", "azureDevOps"],
  ] as const) {
    await userEvent.click(within(dialog).getByRole("radio", { name: label }));
    expect(await within(dialog).findByText(`# script for ${target}`)).toBeInTheDocument();
    expect(m.exportRunbook).toHaveBeenLastCalledWith("rotate", target);
  }
  await userEvent.click(within(dialog).getByRole("radio", { name: "GitHub Actions (.yml)" }));
  const alert = await within(dialog).findByRole("alert");
  expect(alert).toHaveTextContent(REFUSAL);
  // Announced once: the alert is not inside an aria-live region.
  expect(alert.closest("[aria-live]")).toBeNull();
  expect(within(dialog).queryByLabelText("Script preview")).not.toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "Save…" })).toBeDisabled();
});

test("CI targets explain RB_ names, worded for each target", async () => {
  const dialog = await openExport();
  await userEvent.click(within(dialog).getByRole("radio", { name: "Azure DevOps (.yml)" }));
  const note = await within(dialog).findByText(/RB_ plus the variable name in capitals/);
  expect(note).toHaveTextContent("a secret pipeline variable with that name, for example RB_VALUE");
  expect(note).not.toHaveTextContent("repository secret");
});

test("bash and PowerShell explain the RB_ names they read", async () => {
  const dialog = await openExport();
  await userEvent.click(within(dialog).getByRole("radio", { name: "PowerShell (.ps1)" }));
  expect(await within(dialog).findByText(/A secret comes from an environment variable named RB_/)).toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("radio", { name: "bash (.sh)" }));
  expect(await within(dialog).findByText(/reads each variable from an environment variable named RB_/)).toBeInTheDocument();
  expect(within(dialog).queryByText(/A secret comes from/)).not.toBeInTheDocument();
});

test("the GitHub note says repository secret", async () => {
  m.exportRunbook.mockImplementation(() => Promise.resolve({ text: "# ok", warnings: [] }));
  const dialog = await openExport();
  await userEvent.click(within(dialog).getByRole("radio", { name: "GitHub Actions (.yml)" }));
  expect(await within(dialog).findByText(/a repository secret with that name/)).toBeInTheDocument();
});

test("the export preview never contains a typed secret", async () => {
  m.get.mockResolvedValue(loaded(ROTATE));
  await act(() => useRunbook.getState().openRunbook("rotate"));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunbookView />
    </QueryClientProvider>,
  );
  await userEvent.type(screen.getByLabelText("New value"), "s3cr3t!");
  await userEvent.click(screen.getByRole("button", { name: "Export…" }));
  const dialog = await screen.findByRole("dialog", { name: /Export/ });
  await within(dialog).findByText("# script for powerShell");
  await waitFor(() => expect(m.exportRunbook).toHaveBeenCalled());
  for (const call of m.exportRunbook.mock.calls) expect(call).toEqual(["rotate", expect.any(String)]);
  expect(dialog).not.toHaveTextContent("s3cr3t!");
});
