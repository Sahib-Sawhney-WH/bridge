import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import { SECRET_MASK } from "../../lib/argv";
import type { CommandSchema, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { RunbookView } from "./RunbookView";
import { useRunbook } from "./store";

const m = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), command: vi.fn(), resolve: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getRunbook: (...a: unknown[]) => m.get(...a),
    saveRunbook: (...a: unknown[]) => m.save(...a),
    getCommand: (...a: unknown[]) => m.command(...a),
    resolve: (...a: unknown[]) => m.resolve(...a),
  },
}));

const COMMENTED = readFileSync(resolve(__dirname, "../../../tests/fixtures/runbooks/commented.yaml"), "utf8");
const LITERAL = 'name: Literal\nsteps:\n  - title: Show the vault\n    argv: [ "az", "keyvault", "show", "--vault-name", "kv", "--name", "x" ]\n';

/** What the Rust side would return for this text: the parsed file plus a command id per step. */
function loadedFrom(text: string, modified: number): LoadedRunbook {
  const raw = parse(text) as Partial<RunbookFile>;
  const runbook: RunbookFile = { name: raw.name ?? "", variables: raw.variables ?? {}, steps: raw.steps ?? [] };
  if (raw.description !== undefined) runbook.description = raw.description;
  const steps = runbook.steps.map((s) => {
    const end = s.argv.findIndex((a) => a.startsWith("-"));
    return { commandId: s.argv.slice(0, end < 0 ? undefined : end).join(" "), risk: "low" as const };
  });
  return { slug: "r", text, runbook, steps, warnings: [], modified };
}

const showVault: CommandSchema = {
  id: "az keyvault show",
  cli: "az",
  path: ["keyvault", "show"],
  summary: "Show a key vault.",
  examples: [],
  risk: "low",
  supportsJsonOutput: true,
  params: [{ name: "--vault-name", aliases: [], type: "string", required: true, help: "The vault.", resolver: "keyvault-name" }],
  source: { generatedFrom: "knack", cliVersion: "2.70.0" },
};

async function mount(text: string) {
  m.get.mockResolvedValue(loadedFrom(text, 1));
  await act(() => useRunbook.getState().openRunbook("r"));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunbookView />
    </QueryClientProvider>,
  );
}

const lastSaved = () => m.save.mock.calls.at(-1)?.[1] as string;
const previews = () => screen.getAllByLabelText("Command preview");

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.save.mockImplementation((_slug: string, text: string, expected: number) => Promise.resolve(loadedFrom(text, expected + 1)));
  m.command.mockResolvedValue(showVault);
  m.resolve.mockResolvedValue({ options: [] });
  useRunbook.getState().closeRunbook();
});

test("variables render as fields with the placeholder next to the label", async () => {
  await mount(COMMENTED);
  const vars = screen.getByRole("group", { name: "Variables" });
  expect(within(vars).getByLabelText("Key vault")).toHaveValue("kv-contoso-prod");
  expect(within(vars).getByText("${vault}")).toBeInTheDocument();
  expect(within(vars).getByText("${value}")).toBeInTheDocument();
  expect(within(vars).getByLabelText("New value")).toHaveAttribute("type", "password");
  expect(within(vars).getAllByText("Used in steps 1, 2, 3")).toHaveLength(1);
  expect(within(vars).getByText("Used in step 1")).toBeInTheDocument();
});

test("secret values stay in memory and are never saved", async () => {
  await mount(COMMENTED);
  await userEvent.type(screen.getByLabelText("New value"), "s3cr3t!");
  const title = screen.getByLabelText("Step 1 title");
  await userEvent.clear(title);
  await userEvent.type(title, "Set it{Enter}");
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  expect(lastSaved()).not.toContain("s3cr3t!");
  expect((parse(lastSaved()) as RunbookFile).steps[0]?.title).toBe("Set it");
  expect(useRunbook.getState().values.value).toBe("s3cr3t!");
});

test("previews mask secrets and update as variables are filled", async () => {
  await mount(COMMENTED);
  expect(previews()[0]).toHaveTextContent(`--vault-name kv-contoso-prod --name app-key --value ${SECRET_MASK}`);
  await userEvent.type(screen.getByLabelText("New value"), "hunter2");
  expect(previews()[0]).toHaveTextContent(SECRET_MASK);
  expect(previews()[0]).not.toHaveTextContent("hunter2");
  const vault = screen.getByLabelText("Key vault");
  await userEvent.clear(vault);
  await userEvent.type(vault, "kv-new");
  for (const p of previews()) expect(p).toHaveTextContent("--vault-name kv-new");
});

test("reorder with the keyboard keeps focus on the moved step", async () => {
  await mount(COMMENTED);
  const down = screen.getAllByRole("button", { name: "Move down" });
  act(() => down[0]!.focus());
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  const saved = lastSaved();
  expect((parse(saved) as RunbookFile).steps.map((s) => s.title)).toEqual(["List versions", "Set the new version", "Show the secret"]);
  expect(saved.indexOf("# Step B: read-only check.")).toBeLessThan(saved.indexOf("# Step A: writes the new version."));
  expect(saved).toContain("# Rotation runbook. Owned by the platform team.");
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Move down" })[1]).toHaveFocus());
  expect(screen.getAllByRole("button", { name: "Move up" })[0]).toBeDisabled();
  expect(screen.getAllByRole("button", { name: "Move down" })[2]).toBeDisabled();
});

test("make a value a variable", async () => {
  await mount(LITERAL);
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByLabelText("Name")).toHaveValue("vault_name");
  expect(within(dialog).getByLabelText("Label")).toHaveValue("Vault name");
  expect(within(dialog).getByLabelText("Use it in every step with this value")).toBeChecked();
  await waitFor(() => expect(m.command).toHaveBeenCalledWith("az keyvault show"));
  await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  const rb = parse(lastSaved()) as RunbookFile;
  expect(rb.steps[0]?.argv[4]).toBe("${vault_name}");
  expect(rb.variables.vault_name).toEqual({ label: "Vault name", default: "kv", resolver: "keyvault-name" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByLabelText("Vault name")).toHaveValue("kv");
});

test("a reserved name is refused inline", async () => {
  await mount(LITERAL);
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  const name = within(dialog).getByLabelText("Name");
  await userEvent.clear(name);
  await userEvent.type(name, "path");
  expect(within(dialog).getByText("This name is reserved. Pick another.")).toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();
  await userEvent.clear(name);
  await userEvent.type(name, "Vault");
  expect(within(dialog).getByText(/Use lowercase letters, digits and _/)).toBeInTheDocument();
  expect(m.save).not.toHaveBeenCalled();
});

test("Esc closes the runbook and clears its values", async () => {
  await mount(COMMENTED);
  await userEvent.type(screen.getByLabelText("New value"), "hunter2");
  fireEvent.keyDown(screen.getAllByRole("button", { name: "Move down" })[0]!, { key: "Escape" });
  expect(useRunbook.getState().open).toBeNull();
  expect(useRunbook.getState().values).toEqual({});
  expect(screen.queryByRole("region", { name: "Runbook" })).not.toBeInTheDocument();
});

test("a variable resolver loads without a command", async () => {
  await mount(COMMENTED);
  act(() => screen.getByLabelText("Key vault").focus());
  await waitFor(() => expect(m.resolve).toHaveBeenCalledWith("keyvault-name", null, false));
});

test("Esc in the make-variable dialog closes only the dialog", async () => {
  await mount(LITERAL);
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  await screen.findByRole("dialog");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(useRunbook.getState().open).not.toBeNull();
  expect(m.save).not.toHaveBeenCalled();
});

test("stop-on-failure and delete edit the file in place", async () => {
  await mount(COMMENTED);
  const boxes = screen.getAllByLabelText("Stop if this step fails");
  expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, false, true]);
  await userEvent.click(boxes[1]!);
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  expect(lastSaved()).not.toContain("stopOnFailure");
  await userEvent.click(screen.getAllByRole("button", { name: "Delete step" })[0]!);
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(2));
  const rb = parse(lastSaved()) as RunbookFile;
  expect(rb.steps.map((s) => s.title)).toEqual(["List versions", "Show the secret"]);
  expect(lastSaved()).not.toContain("# Step A");
  await waitFor(() => expect(screen.getByLabelText("Step 1 title")).toHaveFocus());
});

test("an empty runbook says how to add steps", async () => {
  await mount("name: Empty\nsteps: []\n");
  expect(screen.getByText("No steps yet. Use Add to runbook in the form or in history.")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Variables" })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Empty" })).toHaveFocus();
});
