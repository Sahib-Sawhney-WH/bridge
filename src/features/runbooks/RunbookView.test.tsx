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
import { KEPT_CLEARED, useRunbook } from "./store";

const m = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), copy: vi.fn(), command: vi.fn(), resolve: vi.fn(), runGate: vi.fn(), runCommand: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getRunbook: (...a: unknown[]) => m.get(...a),
    saveRunbook: (...a: unknown[]) => m.save(...a),
    copyRunbookToPersonal: (...a: unknown[]) => m.copy(...a),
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
  act(() => useBridge.getState().setConfirm({ kind: "repeat", argv, until: Date.now() + 50, contextId: null }));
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

const SETUP = `name: Set up a team
variables:
  name:
    label: Environment name
    default: contoso
  env:
    label: Environment
  members:
    label: Team members
    list: true
steps:
  - title: Create
    argv: [ "pac", "admin", "create", "--name", "\${name}", "--json" ]
    keep:
      env: EnvironmentId
  - title: Add
    argv: [ "pac", "admin", "assign-user", "--environment", "\${env}", "--user", "\${members}" ]
    forEach: members
`;
const MEMBERS3 = "avery@fabrikam.example\ncasey@fail.example\nrowan@fabrikam.example";
/** Each item's command as a loop ran it (stored with the loop). */
const RAN = MEMBERS3.split("\n").map((u) => `pac admin assign-user --environment e1 --user '${u}'`);
const stepItem = (n: number) => screen.getByRole("listitem", { name: `Step ${n}` });

test("a list variable is a one-item-per-line box with a count", async () => {
  await mount(SETUP);
  const box = screen.getByLabelText("Team members");
  expect(box.tagName).toBe("TEXTAREA");
  expect(within(screen.getByRole("group", { name: "Variables" })).getByText("${members}")).toBeInTheDocument();
  expect(screen.getByText("One item per line. 0 items. Used in step 2")).toBeInTheDocument();
  fireEvent.change(box, { target: { value: MEMBERS3 } });
  expect(screen.getByText("One item per line. 3 items. Used in step 2")).toBeInTheDocument();
  expect(useRunbook.getState().values.members).toBe(MEMBERS3);
});

test("a kept variable says where it comes from", async () => {
  await mount(SETUP);
  expect(screen.getByText("Fills in when step 1 runs.")).toBeInTheDocument();
  act(() => useRunbook.getState().setValue("env", "e1"));
  expect(screen.getByText("Kept from step 1's result.")).toBeInTheDocument();
  // Still editable.
  await userEvent.type(screen.getByLabelText("Environment"), "x");
  expect(useRunbook.getState().values.env).toBe("e1x");
});

test("a kept secret is masked in the variable panel", async () => {
  await mount(SETUP.replace("  env:\n    label: Environment", "  env:\n    label: Environment\n    secret: true"));
  expect(screen.getByLabelText("Environment")).toHaveAttribute("type", "password");
});

test("keep chips show and can be removed", async () => {
  await mount(SETUP);
  expect(within(stepItem(1)).getByText("${env} ← EnvironmentId")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Stop keeping ${env}" }));
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  expect((parse(lastSaved()) as RunbookFile).steps[0]?.keep).toBeUndefined();
});

test("a keeping step's stop box is locked on", async () => {
  await mount(SETUP);
  const box = within(stepItem(1)).getByLabelText("Stop if this step fails");
  expect(box).toBeChecked();
  expect(box).toBeDisabled();
  expect(box.closest("label")).toHaveAttribute("title", "A step that keeps values always stops if it fails.");
  // The reason is on screen too, not only in a tooltip, and the box points at it.
  const reason = within(stepItem(1)).getByText("A step that keeps values always stops if it fails.", { selector: "span" });
  expect(box).toHaveAttribute("aria-describedby", reason.id);
});

test("Keep from the result opens the keep dialog with no field, and is absent on a loop step", async () => {
  await mount(SETUP);
  expect(within(stepItem(2)).queryByRole("button", { name: "Keep from the result…" })).not.toBeInTheDocument();
  await userEvent.click(within(stepItem(1)).getByRole("button", { name: "Keep from the result…" }));
  expect(useRunbook.getState().keepRequest).toEqual({ step: 0 });
});

test("a step needing attention shows its note", async () => {
  await mount(SETUP);
  act(() => {
    useRunbook.getState().setStepStatus(0, "attention");
    useRunbook.getState().setStepNote(0, "Expected one name, found 3.");
  });
  expect(within(stepItem(1)).getByText("Needs attention")).toBeInTheDocument();
  const note = within(stepItem(1)).getByText("Expected one name, found 3.");
  expect(note).toHaveClass("text-warn");
  expect(note).toHaveAttribute("aria-live", "polite");
});

test("a loop step's template preview shows the list placeholder", async () => {
  await mount(SETUP);
  act(() => useRunbook.getState().setValue("members", MEMBERS3));
  expect(within(stepItem(2)).getByText("Runs once for each item in ${members} (3 items)")).toBeInTheDocument();
  const preview = within(stepItem(2)).getByLabelText("Command preview");
  expect(preview).toHaveTextContent("--user '${members}'");
  expect(preview).not.toHaveTextContent("avery");
});

test("a loop step shows its failures and copies them", async () => {
  const user = userEvent.setup();
  await mount(SETUP);
  act(() => {
    useRunbook.getState().setValue("members", MEMBERS3);
    useRunbook.getState().setValue("env", "e1");
    useRunbook.getState().setLoop(1, { items: MEMBERS3.split("\n"), displays: RAN, results: ["done", "failed", "done"], note: null });
  });
  const step = stepItem(2);
  expect(within(step).getByText("1 of 3 failed")).toBeInTheDocument();
  const failed = within(step).getByRole("list", { name: "Failed items" });
  expect(within(failed).getByText("casey@fail.example")).toBeInTheDocument();
  await user.click(within(step).getByRole("button", { name: "Copy failed items" }));
  expect(await navigator.clipboard.readText()).toBe("casey@fail.example");
  // Expanded: one line per item with its own preview and result.
  const lines = within(within(step).getByRole("list", { name: "Items" })).getAllByRole("listitem");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toHaveTextContent("--environment e1 --user 'casey@fail.example'");
  expect(lines[1]).toHaveTextContent("Failed");
  // The list matches what ran, so no second list shows.
  expect(within(step).queryByRole("list", { name: "Commands to run" })).not.toBeInTheDocument();
  // Lines show what ran, not what the values say now; the next run's commands show apart.
  act(() => useRunbook.getState().setValue("env", "e2"));
  expect(within(within(step).getByRole("list", { name: "Items" })).getAllByRole("listitem")[1]).toHaveTextContent("--environment e1");
  const next = within(within(step).getByRole("list", { name: "Commands to run" })).getAllByRole("listitem");
  expect(next[1]).toHaveTextContent("--environment e2 --user 'casey@fail.example'");
});

test("a loop step shows every item's command before its first run", async () => {
  await mount(SETUP);
  act(() => {
    useRunbook.getState().setValue("members", MEMBERS3);
    useRunbook.getState().setValue("env", "e1");
  });
  const list = within(stepItem(2)).getByRole("list", { name: "Commands to run" });
  expect(list.closest("details")).toHaveAttribute("open");
  const lines = within(list).getAllByRole("listitem");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toHaveTextContent("pac admin assign-user --environment e1 --user 'avery@fabrikam.example'");
  expect(lines[2]).toHaveTextContent("rowan@fabrikam.example");
});

test("Run all shows a loop step as its template, the item count and every item's command", async () => {
  await mount(SETUP);
  act(() => useRunbook.getState().setValue("members", MEMBERS3));
  await userEvent.click(screen.getByRole("button", { name: "Run all…" }));
  const dialog = await screen.findByRole("dialog");
  const step2 = within(within(dialog).getByRole("list", { name: "Steps to run" })).getAllByRole("listitem")[1]!;
  expect(within(step2).getByLabelText("Command preview")).toHaveTextContent("--user '${members}'");
  expect(within(step2).getByText("Runs once for each of 3 items:")).toBeInTheDocument();
  const lines = within(within(step2).getByRole("list", { name: "Step 2 items" })).getAllByRole("listitem");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toHaveTextContent("--user 'casey@fail.example'");
});

test("Run all says a kept list's items come from the keeping step", async () => {
  const kept = SETUP.replace("    keep:\n      env: EnvironmentId", "    keep:\n      env: EnvironmentId\n      members: users");
  await mount(kept);
  // A list from an earlier run: the keeping step replaces it, so it isn't shown as what will run.
  act(() => useRunbook.getState().setValue("members", MEMBERS3));
  await userEvent.click(screen.getByRole("button", { name: "Run all…" }));
  const dialog = await screen.findByRole("dialog");
  expect(
    within(dialog).getByText("Runs once for each item that step 1 keeps. Each item's command shows under step 2 once step 1 has run."),
  ).toBeInTheDocument();
  expect(within(dialog).queryByRole("list", { name: "Step 2 items" })).not.toBeInTheDocument();
});

test("a context switch's message shows in the runbook", async () => {
  await mount(SETUP);
  act(() => {
    useRunbook.getState().setValue("env", "e1");
    useRunbook.getState().forgetKept();
  });
  expect(screen.getByRole("status")).toHaveTextContent(KEPT_CLEARED);
  expect(useRunbook.getState().values).toEqual({ name: "contoso" });
});

test("a finished loop with no failures says all done; a running loop can be stopped", async () => {
  await mount(SETUP);
  act(() => {
    useRunbook.getState().setValue("members", "a@x\nb@x");
    useRunbook.getState().setLoop(1, { items: ["a@x", "b@x"], displays: ["a", "b"], results: ["done", "done"], note: null });
  });
  expect(within(stepItem(2)).getByText("All 2 done")).toBeInTheDocument();
  expect(within(stepItem(2)).queryByRole("button", { name: "Stop after this item" })).not.toBeInTheDocument();
  act(() => {
    useRunbook.getState().setLoop(1, { items: ["a@x", "b@x"], displays: ["a", "b"], results: ["running", "waiting"], note: null });
    useRunbook.getState().setStepStatus(1, "running");
  });
  await userEvent.click(within(stepItem(2)).getByRole("button", { name: "Stop after this item" }));
  expect(useRunbook.getState().loopStop).toBe(true);
  expect(within(stepItem(2)).getByRole("button", { name: "Stopping after this item" })).toBeDisabled();
});

test("a value can become a list", async () => {
  await mount(LITERAL);
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(within(dialog).getByLabelText("A list: run this step once for each item"));
  expect(within(dialog).queryByLabelText("Use it in every step with this value")).not.toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  const rb = parse(lastSaved()) as RunbookFile;
  expect(rb.steps[0]?.forEach).toBe("vault_name");
  expect(rb.variables.vault_name?.list).toBe(true);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(useRunbook.getState().values.vault_name).toBe("kv");
});

test("a value can use an existing variable", async () => {
  await mount(
    'name: Use\nvariables:\n  vault:\n    label: Vault\n    default: kv0\nsteps:\n  - title: Show\n    argv: [ "az", "keyvault", "show", "--vault-name", "kv", "--name", "x" ]\n',
  );
  await userEvent.click(screen.getByRole("button", { name: "Make kv a variable" }));
  const dialog = await screen.findByRole("dialog");
  await userEvent.selectOptions(within(dialog).getByLabelText("Or use an existing variable"), "vault");
  expect(within(dialog).queryByLabelText("Name")).not.toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("button", { name: "Use variable" }));
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  expect((parse(lastSaved()) as RunbookFile).steps[0]?.argv[4]).toBe("${vault}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("a policy-blocked step disables Run and Run all and shows the org reason", async () => {
  await mount(LITERAL);
  act(() => {
    const open = useRunbook.getState().open!;
    useRunbook.setState({
      open: { ...open, steps: [{ ...open.steps[0]!, blockedReason: "Blocked by IT policy." }] },
    });
  });
  expect(screen.getByText("Blocked")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Blocked by IT policy.");
  expect(runButtons()[0]).toBeDisabled();
  expect(screen.getByRole("button", { name: "Run all…" })).toBeDisabled();
});

test("a read-only library runbook hides edit controls, still runs, and copies to Personal", async () => {
  const personalCopy = loadedFrom(LITERAL, 2);
  m.copy.mockResolvedValueOnce(personalCopy);
  await mount(LITERAL);
  act(() => {
    const open = useRunbook.getState().open!;
    useRunbook.setState({
      open: { ...open, libraryId: "policy:0", libraryName: "Contoso Ops", readOnly: true },
    });
  });
  expect(screen.getByText("Contoso Ops")).toBeInTheDocument();
  expect(screen.getByText("Read-only")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Delete step" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Move up" })).not.toBeInTheDocument();
  expect(runButtons()[0]).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "Copy to Personal" }));
  expect(m.copy).toHaveBeenCalledWith("policy:0", "r");
  await waitFor(() => expect(screen.getByRole("button", { name: "Delete step" })).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Copy to Personal" })).not.toBeInTheDocument();
});
