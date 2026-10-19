import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import type { CommandSchema, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { appendOutput, finishCapture, startCapture } from "../results/capture";
import { KeepDialog } from "./KeepDialog";
import { type KeepTarget, useRunbook } from "./store";

const m = vi.hoisted(() => ({ save: vi.fn(), command: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: { saveRunbook: (...a: unknown[]) => m.save(...a), getCommand: (...a: unknown[]) => m.command(...a) },
}));

const ENV_ID = "11111111-2222-3333-4444-555555555555";
const JSON_TEXT = 'name: Setup\nsteps:\n  - title: Create\n    argv: ["pac", "admin", "create", "--name", "x", "--json"]\n';
const PLAIN_TEXT = 'name: Setup\nsteps:\n  - title: Create\n    argv: ["pac", "admin", "create", "--name", "x"]\n';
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
  startCapture(runId, ["pac", "admin", "create", "--json"], 120, true, { slug: "setup", step: 0, secretFields: [], keepable: true, argv: ["pac", "admin", "create", "--name", "x", "--json"], modified: 1 });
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

test("a step without JSON output offers to turn on Show results as a table", async () => {
  await mount(PLAIN_TEXT, create, { step: 0, field: "EnvironmentId" });
  expect(screen.getByText("This step must ask for JSON output first.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Show results as a table" }));
  await waitFor(() => expect((parse(lastSaved()) as RunbookFile).steps[0]?.argv).toContain("--json"));
  await waitFor(() => expect(screen.queryByText("This step must ask for JSON output first.")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Keep" })).toBeEnabled();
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

test("a step that changed since the run is kept but not filled from the old output", async () => {
  ran("r1", { EnvironmentId: ENV_ID });
  await mount(JSON_TEXT, create, { step: 0, field: "EnvironmentId", rows: 1, runId: "r1" });
  const text = JSON_TEXT.replace('"x"', '"y"');
  useRunbook.setState({ open: loadedFrom(text, 1) });
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(m.save).toHaveBeenCalled());
  await waitFor(() => expect(useRunbook.getState().stepNote[0]).toBe("This step changed since that run, so Bridge didn't fill the value in. Run the step again."));
  expect(useRunbook.getState().values.environment_id).toBeUndefined();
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
