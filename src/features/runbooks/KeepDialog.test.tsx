import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import adminList from "../../../tests/fixtures/results/pac-admin-list.txt?raw";
import type { CommandSchema, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { appendOutput, contextSwitched, finishCapture, startCapture } from "../results/capture";
import { KeepDialog, OTHER_CONTEXT } from "./KeepDialog";
import { type KeepTarget, useRunbook } from "./store";
import { moveStep } from "./yamlEdit";

const m = vi.hoisted(() => ({ save: vi.fn(), command: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: { saveRunbook: (...a: unknown[]) => m.save(...a), getCommand: (...a: unknown[]) => m.command(...a) },
}));

const ENV_ID = "11111111-2222-3333-4444-555555555555";
const JSON_TEXT = 'name: Setup\nsteps:\n  - title: Create\n    argv: ["pac", "admin", "create", "--name", "x", "--json"]\n';
const TWO_STEPS = JSON_TEXT + '  - title: Other\n    argv: ["pac", "admin", "list", "--json"]\n';
const PLAIN_TEXT = 'name: Setup\nsteps:\n  - title: Create\n    argv: ["pac", "admin", "create", "--name", "x"]\n';
const PLAIN_STOP = PLAIN_TEXT + "    stopOnFailure: false\n";
const PLAIN_TWO = PLAIN_TEXT + '  - title: Other\n    argv: ["pac", "admin", "list"]\n';
const WITH_VAR = 'name: Setup\nvariables:\n  env:\n    label: Env\nsteps:\n  - title: Create\n    argv: ["pac", "admin", "create", "--name", "x", "--json"]\n';

function loadedFrom(text: string, modified: number): LoadedRunbook {
  const raw = parse(text) as Partial<RunbookFile>;
  const runbook: RunbookFile = { name: raw.name ?? "", variables: raw.variables ?? {}, steps: raw.steps ?? [] };
  return {
    slug: "setup",
    text,
    runbook,
    steps: runbook.steps.map(() => ({ commandId: "pac admin create", risk: "medium" as const })),
    warnings: [],
    modified,
  };
}

const create: CommandSchema = {
  id: "pac admin create",
  cli: "pac",
  path: ["admin", "create"],
  summary: "Create a new environment.",
  examples: [],
  risk: "medium",
  supportsJsonOutput: true,
  params: [{ name: "--json", aliases: [], type: "bool", required: false, help: "Print the result as JSON." }],
  resultFields: [
    { name: "EnvironmentId", label: "Environment ID" },
    { name: "EnvironmentUrl", label: "Environment URL" },
  ],
  source: { generatedFrom: "help", cliVersion: "1.0.0" },
};
const { resultFields: _curated, ...withoutFields } = create;
const noFields: CommandSchema = withoutFields;
const oldPac: CommandSchema = { ...withoutFields, params: [] };

function ran(runId: string, rows: unknown) {
  startCapture(runId, ["pac", "admin", "create", "--json"], 120, true, { slug: "setup", step: 0, secretFields: [], keepable: true, argv: ["pac", "admin", "create", "--name", "x", "--json"] });
  appendOutput(runId, JSON.stringify(rows));
  finishCapture(runId, 0);
}

async function mount(text: string, schema: CommandSchema, request: KeepTarget) {
  m.command.mockResolvedValue(schema);
  useRunbook.setState({ open: loadedFrom(text, 1), values: {}, keepRequest: request });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <KeepDialog />
    </QueryClientProvider>,
  );
  await screen.findByRole("dialog");
}
const lastSaved = () => m.save.mock.calls.at(-1)?.[1] as string;

beforeEach(() => {
  m.save.mockReset();
  m.command.mockReset();
  m.save.mockImplementation((_s: string, text: string, expected: number) => Promise.resolve(loadedFrom(text, expected + 1)));
  useBridge.setState(useBridge.getInitialState());
  useRunbook.getState().closeRunbook();
});

test("suggests a name and saves a keep that fills in at once", async () => {
  ran("r1", { EnvironmentId: ENV_ID, EnvironmentUrl: "https://x" });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  expect(screen.getByRole("heading", { name: "Use this in later steps" })).toBeInTheDocument();
  expect(screen.getByLabelText(/Variable name/)).toHaveValue("environment_id");
  expect(screen.getByLabelText("Label")).toHaveValue("EnvironmentId");
  expect(screen.getByRole("radio", { name: "One value" })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().values.environment_id).toBe(ENV_ID));
  const saved = parse(lastSaved()) as RunbookFile;
  expect(saved.steps[0]?.keep).toEqual({ environment_id: "EnvironmentId" });
  expect(useRunbook.getState().keepRequest).toBeNull();
});

test("a keep that fills in clears an older Needs attention note on the step", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  act(() => {
    useRunbook.getState().setStepStatus(0, "attention");
    useRunbook.getState().setStepNote(0, "Expected one name, found 3.");
  });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().values.environment_id).toBe(ENV_ID));
  expect(useRunbook.getState().stepNote[0]).toBeUndefined();
  expect(useRunbook.getState().stepStatus[0]).toBe("done");
});

test("a run from another context fills nothing and saves nothing", async () => {
  // The run finished in the old context; the dialog opens after the switch.
  ran("r1", { EnvironmentId: ENV_ID });
  contextSwitched();
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByText(OTHER_CONTEXT)).toBeInTheDocument();
  expect(OTHER_CONTEXT).toBe("That run was in a different context. Run the step again.");
  expect(m.save).not.toHaveBeenCalled();
  expect(useRunbook.getState().values.environment_id).toBeUndefined();
});

test("a context switch while the dialog is open refuses the keep", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  act(() => useRunbook.getState().forgetKept());
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByText(OTHER_CONTEXT)).toBeInTheDocument();
  expect(m.save).not.toHaveBeenCalled();
});

test("more than one row defaults to a list", async () => {
  ran("r1", [{ Name: "a" }, { Name: "b" }]);
  await mount(JSON_TEXT, create, { step: 0, field: "Name", rows: 2, runId: "r1" });
  expect(screen.getByRole("radio", { name: "A list (one item per row)" })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().values.name).toBe("a\nb"));
});

test("a secret-looking field is kept as a secret and can't be unticked", async () => {
  ran("r1", { appId: "a1", password: "pw-secret" });
  await mount(JSON_TEXT, create, { step: 0, field: "password", rows: 1, runId: "r1" });
  const box = screen.getByRole("checkbox", { name: "Secret" });
  expect(box).toBeChecked();
  expect(box).toBeDisabled();
  expect(screen.getByText("Bridge keeps it in memory only and masks it.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().values.password).toBe("pw-secret"));
  const saved = parse(lastSaved()) as RunbookFile;
  expect(saved.variables?.password?.secret).toBe(true);
  expect(lastSaved()).not.toContain("pw-secret");
});

test("keeping into an existing variable hides the secret checkbox", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(WITH_VAR, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  expect(screen.getByRole("checkbox", { name: "Secret" })).toBeInTheDocument();
  await userEvent.clear(screen.getByLabelText(/Variable name/));
  await userEvent.type(screen.getByLabelText(/Variable name/), "env");
  expect(screen.queryByRole("checkbox", { name: "Secret" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().values.env).toBe(ENV_ID));
});

test("without a result it lists the curated fields", async () => {
  await mount(JSON_TEXT, create, { step: 0 });
  const select = await screen.findByRole("combobox", { name: /Field/ });
  expect(screen.getByRole("option", { name: "Environment ID (EnvironmentId)" })).toBeInTheDocument();
  expect(select).toHaveValue("EnvironmentId");
  expect(screen.getByLabelText(/Variable name/)).toHaveValue("environment_id");
  await userEvent.selectOptions(select, "EnvironmentUrl");
  expect(screen.getByLabelText(/Variable name/)).toHaveValue("environment_url");
});

test("with no curated fields it says Bridge doesn't know and lets you type one", async () => {
  await mount(JSON_TEXT, noFields, { step: 0 });
  expect(await screen.findByText("Bridge doesn't know what this command returns. Run it once, or type the field name.")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: /Field/ }), "EnvironmentUrl");
  expect(screen.getByLabelText(/Variable name/)).toHaveValue("environment_url");
});

test("a pac that can't return JSON says so and offers no curated fields", async () => {
  await mount(PLAIN_TEXT, oldPac, { step: 0 });
  expect(await screen.findByText("This version of pac can't return JSON for this command. Update pac to keep values from it.")).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Show results as a table" })).not.toBeInTheDocument();
});

test("a step without JSON output offers to turn on Show results as a table, then keeps", async () => {
  await mount(PLAIN_STOP, create, { step: 0, field: "EnvironmentId" });
  expect(screen.getByText("This step must ask for JSON output first.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Show results as a table" }));
  await waitFor(() => expect((parse(lastSaved()) as RunbookFile).steps[0]?.argv).toContain("--json"));
  await waitFor(() => expect(screen.queryByText("This step must ask for JSON output first.")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Keep" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().keepRequest).toBeNull());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(m.save).toHaveBeenCalledTimes(2);
  const saved = parse(lastSaved()) as RunbookFile;
  expect(saved.steps[0]?.keep).toEqual({ environment_id: "EnvironmentId" });
  expect(saved.steps[0]?.argv).toContain("--json");
  expect(saved.steps[0]?.stopOnFailure).toBeUndefined();
});

test("after turning JSON on, keeping from a run without JSON says to run the step again", async () => {
  startCapture("r1", ["pac", "admin", "create", "--name", "x"], 0, true, { slug: "setup", step: 0, secretFields: [], keepable: true, argv: ["pac", "admin", "create", "--name", "x"] });
  appendOutput("r1", adminList);
  finishCapture("r1", 0);
  await mount(PLAIN_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  await userEvent.click(screen.getByRole("button", { name: "Show results as a table" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Keep" })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("That run didn't return JSON. Run the step again, then keep the value from the new run.");
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.runbook.steps[0]?.keep).toBeUndefined();
});

test("turning JSON on with a move queued ahead leaves the file unchanged", async () => {
  await mount(PLAIN_TWO, create, { step: 0, field: "EnvironmentId" });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  m.save.mockImplementationOnce(async (_s: string, text: string, expected: number) => {
    await gate;
    return loadedFrom(text, expected + 1);
  });
  const move = useRunbook.getState().applyEdit((t) => moveStep(t, 0, 1), { structural: true });
  await userEvent.click(screen.getByRole("button", { name: "Show results as a table" }));
  release();
  await move;
  await waitFor(() => expect(useRunbook.getState().open?.runbook.steps[1]?.title).toBe("Create"));
  await act(() => useRunbook.getState().applyEdit((t) => t));
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.runbook.steps.some((st) => st.argv.includes("--json"))).toBe(false);
});

test("a column whose key contains a dot is refused", async () => {
  ran("r1", { "@odata.context": "x", Name: "n" });
  await mount(JSON_TEXT, create, { step: 0, field: "@odata.context", rows: 1, runId: "r1" });
  expect(screen.getByText("Bridge can't keep a field whose name contains a dot.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
});

test("a refusal from the edit shows in an alert", async () => {
  await mount(JSON_TEXT, create, { step: 0, field: "bad field!" });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "bad field! isn't a field name Bridge can read. Use letters, digits, _, @ and -, with dots between nested names.",
  );
  expect(m.save).not.toHaveBeenCalled();
});

test("a path through a nested key with a dot is refused too", async () => {
  ran("r1", { a: { "b.c": 1 }, Name: "n" });
  await mount(JSON_TEXT, create, { step: 0, field: "a.b.c", rows: 1, runId: "r1" });
  expect(screen.getByText("Bridge can't keep a field whose name contains a dot.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
});

test("the dot refusal and the no-fields note describe the field input", async () => {
  ran("r1", { "@odata.context": "x" });
  await mount(JSON_TEXT, create, { step: 0, field: "@odata.context", rows: 1, runId: "r1" });
  const described = screen.getByRole("textbox", { name: /Field/ }).getAttribute("aria-describedby") ?? "";
  expect(described.split(" ").some((id) => document.getElementById(id)?.textContent === "Bridge can't keep a field whose name contains a dot.")).toBe(true);
});

test("a secret-looking field can't be a list, and says why", async () => {
  ran("r1", [{ password: "a" }, { password: "b" }]);
  await mount(JSON_TEXT, create, { step: 0, field: "password", rows: 2, runId: "r1" });
  expect(screen.getByRole("radio", { name: "A list (one item per row)" })).toBeDisabled();
  expect(screen.getByRole("radio", { name: "One value" })).toBeChecked();
  expect(screen.getByText("A secret can't be a list.")).toBeInTheDocument();
  expect(screen.getByText("This field looks like a secret, so it is always kept as one.")).toBeInTheDocument();
});

test("an argv edit while the dialog is open refuses outright and saves nothing", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  act(() => useRunbook.setState({ open: loadedFrom(JSON_TEXT.replace('"x"', '"y"'), 2) }));
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The value wasn't saved, because the runbook changed. Close this and try again.");
  expect(m.save).not.toHaveBeenCalled();
  expect(useRunbook.getState().values.environment_id).toBeUndefined();
});

test("without a run, an argv edit saved while the dialog is open refuses and leaves the file alone", async () => {
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId" });
  await act(() => useRunbook.getState().applyEdit((t) => t.replace('"x"', '"y"')));
  expect(m.save).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The value wasn't saved, because the runbook changed. Close this and try again.");
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.runbook.steps[0]?.keep).toBeUndefined();
});

test("a move queued ahead of Keep leaves the file unchanged", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(TWO_STEPS, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  m.save.mockImplementationOnce(async (_s: string, text: string, expected: number) => {
    await gate;
    return loadedFrom(text, expected + 1);
  });
  const move = useRunbook.getState().applyEdit((t) => moveStep(t, 0, 1), { structural: true });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  release();
  await move;
  await waitFor(() => expect(useRunbook.getState().open?.runbook.steps[1]?.title).toBe("Create"));
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.runbook.steps.every((st) => st.keep === undefined)).toBe(true);
  expect(useRunbook.getState().values.environment_id).toBeUndefined();
});

test("a newer run in the table is not the step changing", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  act(() => ran("r2", { EnvironmentId: "other" }));
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The table now shows a newer run. Use the button on that run.");
  expect(m.save).not.toHaveBeenCalled();
});

test("a field the run didn't return is kept, and the step needs attention", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "Nope", rows: 1, runId: "r1" });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(useRunbook.getState().stepNote[0]).toBe("Expected one Nope, found none."));
  expect(useRunbook.getState().stepStatus[0]).toBe("attention");
});

test("a reserved name is refused the way the edit refuses it", async () => {
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId" });
  await userEvent.clear(screen.getByLabelText(/Variable name/));
  await userEvent.type(screen.getByLabelText(/Variable name/), "rb_out");
  expect(screen.getByText("This name is reserved. Pick another.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
});

test("Cancel closes without saving", async () => {
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId" });
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(useRunbook.getState().keepRequest).toBeNull();
  expect(m.save).not.toHaveBeenCalled();
});
