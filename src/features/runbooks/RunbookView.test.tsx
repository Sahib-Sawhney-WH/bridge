import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import { SECRET_MASK } from "../../lib/argv";
import type { CommandSchema, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { ConfirmDialog } from "../guardrails/ConfirmDialog";
import { handleRunExit } from "../terminal/runInTerminal";
import { RunbookView } from "./RunbookView";
import { useRunbook } from "./store";

const m = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), command: vi.fn(), resolve: vi.fn(), runGate: vi.fn(), runCommand: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getRunbook: (...a: unknown[]) => m.get(...a),
    saveRunbook: (...a: unknown[]) => m.save(...a),
    getCommand: (...a: unknown[]) => m.command(...a),
    resolve: (...a: unknown[]) => m.resolve(...a),
    runGate: (...a: unknown[]) => m.runGate(...a),
    runCommand: (...a: unknown[]) => m.runCommand(...a),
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

async function mount(text: string, edit: (l: LoadedRunbook) => LoadedRunbook = (l) => l) {
  m.get.mockResolvedValue(edit(loadedFrom(text, 1)));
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
  m.runGate.mockResolvedValue({ kind: "none" });
  m.runCommand.mockResolvedValue(undefined);
  useBridge.setState(useBridge.getInitialState());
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

test("a Done label doesn't stay on the step that takes the moved step's place", async () => {
  await mount(COMMENTED);
  act(() => useRunbook.getState().setStepStatus(0, "done"));
  const step = (n: number) => screen.getByRole("listitem", { name: `Step ${n}` });
  expect(step(1)).toHaveTextContent("Done");
  await userEvent.click(screen.getAllByRole("button", { name: "Move down" })[0]!);
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(step(1)).not.toHaveTextContent("Done"));
  expect(step(2)).not.toHaveTextContent("Done");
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

const runButtons = () => screen.getAllByRole("button", { name: /^Run( again to confirm)?$/ });

test("Run all is disabled with high-risk steps", async () => {
  await mount(COMMENTED, (l) => ({ ...l, steps: l.steps.map((s, i) => (i === 1 ? { ...s, risk: "high" as const } : s)) }));
  const runAll = screen.getByRole("button", { name: "Run all…" });
  expect(runAll).toBeDisabled();
  expect(runAll).toHaveAttribute("title", "This runbook has high-risk steps. Run it step by step.");
  expect(screen.getByText("This runbook has high-risk steps. Run it step by step.")).toBeVisible();
  // Each step can still run on its own.
  expect(runButtons()[1]).toBeEnabled();
});

test("a step's Run button runs its substituted argv with the runbook tag", async () => {
  await mount(COMMENTED);
  await userEvent.type(screen.getByLabelText("New value"), "hunter2");
  await userEvent.click(runButtons()[0]!);
  await waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  const call = m.runCommand.mock.calls[0]!;
  expect(call[2]).toEqual(["az", "keyvault", "secret", "set", "--vault-name", "kv-contoso-prod", "--name", "app-key", "--value", "hunter2"]);
  expect(call[6]).toEqual({ name: "Rotate a key vault secret", step: 1 });
  expect(await screen.findByText("Running")).toBeInTheDocument();
  for (const b of runButtons()) expect(b).toBeDisabled();
  act(() => handleRunExit(call[0] as string, 0, 5));
  expect(screen.getByText("Done")).toBeInTheDocument();
  expect(runButtons()[0]).toBeEnabled();
});

test("a step with an empty variable shows why it can't run", async () => {
  await mount(COMMENTED);
  await userEvent.click(runButtons()[0]!);
  expect(await screen.findByRole("alert")).toHaveTextContent("Fill in New value.");
  expect(m.runGate).not.toHaveBeenCalled();
});

test("a repeat confirm shows Run again to confirm on the matching step", async () => {
  m.runGate.mockResolvedValue({ kind: "repeat" });
  await mount(COMMENTED);
  await userEvent.click(runButtons()[1]!);
  await waitFor(() => expect(runButtons()[1]).toHaveTextContent("Run again to confirm"));
  expect(runButtons()[0]).toHaveTextContent(/^Run$/);
  expect(runButtons()[2]).toHaveTextContent(/^Run$/);
  // The second press runs without asking the gate again.
  await userEvent.click(runButtons()[1]!);
  await waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  expect(m.runGate).toHaveBeenCalledTimes(1);
});

test("the repeat label clears when its 5 seconds are up", async () => {
  await mount(COMMENTED);
  const argv = ["az", "keyvault", "secret", "list-versions", "--vault-name", "kv-contoso-prod", "--name", "app-key"];
  act(() => useBridge.getState().setConfirm({ kind: "repeat", argv, until: Date.now() + 50 }));
  expect(runButtons()[1]).toHaveTextContent("Run again to confirm");
  await waitFor(() => expect(runButtons()[1]).toHaveTextContent(/^Run$/));
  expect(useBridge.getState().confirm).toBeNull();
});

test("Run all lists every step, runs from its Run button and stops after this step", async () => {
  await mount(COMMENTED);
  await userEvent.click(screen.getByRole("button", { name: "Run all…" }));
  const dialog = await screen.findByRole("dialog");
  const items = within(within(dialog).getByRole("list", { name: "Steps to run" })).getAllByRole("listitem");
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveTextContent("Set the new version");
  expect(within(dialog).getByRole("button", { name: "Run" })).toBeDisabled();
  expect(within(dialog).getByText("Fill in New value.")).toBeInTheDocument();
  expect(m.runGate).not.toHaveBeenCalled();
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

  await userEvent.type(screen.getByLabelText("New value"), "hunter2");
  await userEvent.click(screen.getByRole("button", { name: "Run all…" }));
  const again = await screen.findByRole("dialog");
  expect(within(again).getAllByLabelText("Command preview")[0]).not.toHaveTextContent("hunter2");
  await userEvent.click(within(again).getByRole("button", { name: "Run" }));
  await waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByText("Running step 1 of 3")).toBeInTheDocument();
  const stop = screen.getByRole("button", { name: "Stop after this step" });
  await waitFor(() => expect(stop).toHaveFocus());
  await userEvent.click(stop);
  act(() => handleRunExit(m.runCommand.mock.calls[0]![0] as string, 0, 5));
  const line = await screen.findByText("Run all stopped after step 1.");
  expect(line).toHaveAttribute("aria-live", "polite");
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Run all…" })).toBeEnabled();
});

test("step controls are locked while a move is saving", async () => {
  await mount(COMMENTED);
  let finish: () => void = () => {};
  m.save.mockImplementationOnce(
    (_slug: string, text: string, expected: number) =>
      new Promise((r) => {
        finish = () => r(loadedFrom(text, expected + 1));
      }),
  );
  const title = screen.getByLabelText("Step 3 title");
  await userEvent.click(screen.getAllByRole("button", { name: "Move down" })[0]!);
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  for (const b of runButtons()) expect(b).toBeDisabled();
  for (const box of screen.getAllByLabelText("Stop if this step fails")) expect(box).toBeDisabled();
  expect(title).toHaveAttribute("readonly");
  // A title commit with the old index is dropped, not saved onto whichever step moved there.
  fireEvent.change(title, { target: { value: "Renamed" } });
  fireEvent.keyDown(title, { key: "Enter" });
  await act(async () => finish());
  await waitFor(() => expect(runButtons()[0]).toBeEnabled());
  expect(m.save).toHaveBeenCalledTimes(1);
  expect((parse(lastSaved()) as RunbookFile).steps.map((s) => s.title)).toEqual(["List versions", "Set the new version", "Show the secret"]);
  expect(screen.getByLabelText("Step 3 title")).toHaveValue("Show the secret");
});

test("make-variable reports an error when the saved runbook lacks the variable", async () => {
  await mount(LITERAL);
  // The save lands, but the file that comes back doesn't declare the variable.
  m.save.mockImplementation((_slug: string, _text: string, expected: number) => Promise.resolve(loadedFrom(LITERAL + "# changed\n", expected + 1)));
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(m.command).toHaveBeenCalled());
  await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("The variable wasn't saved, because the runbook changed.");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(useRunbook.getState().values.vault_name).toBeUndefined();
});

test("make-variable reports an error when another runbook opened during the save", async () => {
  await mount(LITERAL);
  m.save.mockImplementation((_slug: string, text: string, expected: number) => {
    useRunbook.setState({ open: { ...loadedFrom(LITERAL, 9), slug: "other" } });
    return Promise.resolve(loadedFrom(text, expected + 1));
  });
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(m.command).toHaveBeenCalled());
  await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("The variable wasn't saved");
  expect(useRunbook.getState().values.vault_name).toBeUndefined();
});

test("a step confirmed in the PROD dialog gets its status when it exits", async () => {
  m.runGate.mockResolvedValue({ kind: "typeName", expected: "kv-contoso-prod", hint: "--vault-name" });
  await mount(COMMENTED);
  render(<ConfirmDialog />);
  // An old result from an earlier run.
  act(() => useRunbook.getState().setStepStatus(1, "failed"));
  expect(screen.getByText("Failed")).toBeInTheDocument();
  await userEvent.click(runButtons()[1]!);
  const dialog = await screen.findByRole("dialog");
  // While the confirm is pending, the old result is gone.
  expect(screen.queryByText("Failed")).not.toBeInTheDocument();
  expect(useRunbook.getState().stepStatus[1]).toBeUndefined();
  await userEvent.type(within(dialog).getByLabelText(/to confirm/), "kv-contoso-prod");
  await userEvent.click(within(dialog).getByRole("button", { name: "Run" }));
  await waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  const call = m.runCommand.mock.calls[0]!;
  expect(call[5]).toBe("kv-contoso-prod");
  expect(call[6]).toEqual({ name: "Rotate a key vault secret", step: 2 });
  act(() => handleRunExit(call[0] as string, 0, 5));
  expect(screen.getByText("Done")).toBeInTheDocument();
  expect(useRunbook.getState().stepStatus[1]).toBe("done");
});

test("a pending repeat confirm clears the step's old status", async () => {
  m.runGate.mockResolvedValue({ kind: "repeat" });
  await mount(COMMENTED);
  act(() => useRunbook.getState().setStepStatus(1, "done"));
  expect(screen.getByText("Done")).toBeInTheDocument();
  await userEvent.click(runButtons()[1]!);
  await waitFor(() => expect(runButtons()[1]).toHaveTextContent("Run again to confirm"));
  expect(screen.queryByText("Done")).not.toBeInTheDocument();
});

test("running a single step clears an old run-all message", async () => {
  await mount(COMMENTED);
  act(() => useRunbook.getState().setRunAllState({ step: 1, stopping: false, message: "Run all stopped after step 1." }));
  expect(screen.getByText("Run all stopped after step 1.")).toBeInTheDocument();
  await userEvent.click(runButtons()[1]!);
  await waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("Run all stopped after step 1.")).not.toBeInTheDocument();
  expect(useRunbook.getState().runAllState).toBeNull();
});
