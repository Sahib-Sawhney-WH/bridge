import groups from "../../../tests/fixtures/resolvers/az-group-list.json";
import create from "../../../tests/fixtures/runbooks/outputs/pac-admin-create.json";
import sp from "../../../tests/fixtures/runbooks/outputs/az-ad-sp-create-for-rbac.json";
import type { Gate, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { appendOutput, finishCapture } from "../results/capture";
import { handleRunExit, runInTerminal } from "../terminal/runInTerminal";
import { runAllBlocked } from "./RunAllDialog";
import { CHANGED_DURING_RUN, lowerFirst, runAll, runStep, stopRunAll } from "./run";
import { useRunbook } from "./store";

let gates: Gate[] = [];
const m = vi.hoisted(() => ({ runGate: vi.fn(), runCommand: vi.fn(), startCapture: vi.fn() }));
// The real capture runs; startCapture is watched so a test can see the source a run carries.
vi.mock("../results/capture", async (importOriginal) => {
  const real = await importOriginal<typeof import("../results/capture")>();
  m.startCapture.mockImplementation(real.startCapture);
  return { ...real, startCapture: (...a: Parameters<typeof real.startCapture>) => m.startCapture(...a) };
});
vi.mock("../../lib/ipc", () => ({
  ipc: {
    runGate: (...a: unknown[]) => m.runGate(...a),
    runCommand: (...a: unknown[]) => m.runCommand(...a),
  },
}));

const RB: RunbookFile = {
  name: "Rotate",
  variables: { vault: { label: "Key vault" }, value: { label: "Secret name", secret: true } },
  steps: [
    { title: "Show", argv: ["az", "keyvault", "show", "--name", "${vault}"] },
    { title: "Set", argv: ["az", "keyvault", "secret", "set", "--vault-name", "${vault}", "--value", "${value}"] },
    { title: "List", argv: ["az", "keyvault", "secret", "list", "--vault-name", "${vault}"] },
  ],
};

function loaded(rb: RunbookFile = RB): LoadedRunbook {
  return {
    slug: "rotate",
    text: "x",
    runbook: rb,
    steps: [
      { commandId: "az keyvault show", risk: "low" },
      { commandId: "az keyvault secret set", risk: "medium" },
      { commandId: "az keyvault secret list", risk: "low" },
    ],
    warnings: [],
    modified: 1,
  };
}

const ctx = (id: string) => ({ id, name: id, production: false, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0 });

/** The run ids `runCommand` was called with, in order. */
const runIds = () => m.runCommand.mock.calls.map((c) => c[0] as string);
const argvOf = (n: number) => m.runCommand.mock.calls[n]?.[2] as string[];

/** Waits until `runCommand` has been called `n` times, then exits that run with `code`. */
async function exitRun(n: number, code: number | null) {
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(n));
  handleRunExit(runIds()[n - 1]!, code, 10);
}

const message = () => useRunbook.getState().runAllState?.message;

beforeEach(() => {
  gates = [];
  m.runGate.mockReset();
  m.runCommand.mockReset();
  m.runGate.mockImplementation(() => Promise.resolve(gates.shift() ?? { kind: "none" }));
  m.runCommand.mockResolvedValue(undefined);
  m.startCapture.mockClear();
  useBridge.setState(useBridge.getInitialState());
  useBridge.setState({ activeContext: ctx("a") });
  useRunbook.setState({ open: loaded(), values: { vault: "kv1", value: "hunter2" }, stepStatus: {}, stepNote: {}, runAllState: null, saveError: null });
});

test("a step runs its substituted argv with the runbook tag", async () => {
  expect(await runStep(1)).toBe("started");
  const call = m.runCommand.mock.calls[0]!;
  expect(call[1]).toBe("az keyvault secret set");
  expect(call[2]).toEqual(["az", "keyvault", "secret", "set", "--vault-name", "kv1", "--value", "hunter2"]);
  expect(call[6]).toEqual({ name: "Rotate", step: 2 });
  expect(useRunbook.getState().stepStatus[1]).toBe("running");
  handleRunExit(runIds()[0]!, 0, 10);
  expect(useRunbook.getState().stepStatus[1]).toBe("done");
});

test("the terminal echo masks secret values", async () => {
  await runStep(1);
  expect(useBridge.getState().run?.display).not.toContain("hunter2");
});

test("a failed exit marks the step failed", async () => {
  await runStep(0);
  handleRunExit(runIds()[0]!, 3, 10);
  expect(useRunbook.getState().stepStatus[0]).toBe("failed");
});

test("a step with an empty variable does not run", async () => {
  useRunbook.setState({ values: { vault: "kv1" } });
  expect(await runStep(1)).toEqual({ error: "Fill in Secret name." });
  expect(m.runGate).not.toHaveBeenCalled();
  expect(m.runCommand).not.toHaveBeenCalled();
});

test("a step arms the repeat confirm with its argv", async () => {
  gates = [{ kind: "repeat" }];
  expect(await runStep(1)).toBe("repeat");
  const c = useBridge.getState().confirm;
  expect(c?.kind === "repeat" && c.argv).toEqual(["az","keyvault", "secret", "set", "--vault-name", "kv1", "--value", "hunter2"]);
  expect(c?.kind === "repeat" && c.runbook).toEqual({ name: "Rotate", step: 2 });
  expect(m.runCommand).not.toHaveBeenCalled();
});

test("a step whose values change during the gate does not run", async () => {
  m.runGate.mockImplementation(() => {
    useRunbook.setState({ values: { vault: "kv2", value: "hunter2" } });
    return Promise.resolve({ kind: "none" });
  });
  expect(await runStep(0)).toBe("stale");
  expect(m.runCommand).not.toHaveBeenCalled();
});

test("run all runs every step in order and stops at a failure", async () => {
  const done = runAll();
  await exitRun(1, 0);
  await exitRun(2, 1);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(2);
  expect(argvOf(0)).toEqual(["az", "keyvault", "show", "--name", "kv1"]);
  expect(m.runCommand.mock.calls[1]?.[6]).toEqual({ name: "Rotate", step: 2 });
  expect(message()).toBe("Run all stopped after step 2: it failed.");
  expect(useRunbook.getState().stepStatus).toEqual({ 0: "done", 1: "failed" });
});

test("run all finishes when every step succeeds", async () => {
  const done = runAll();
  await exitRun(1, 0);
  await exitRun(2, 0);
  await exitRun(3, 0);
  await done;
  expect(message()).toBe("Run all finished. All 3 steps ran.");
});

test("stopOnFailure false lets run all continue past a failure", async () => {
  const steps = RB.steps.map((s, i) => (i === 1 ? { ...s, stopOnFailure: false } : s));
  useRunbook.setState({ open: loaded({ ...RB, steps }) });
  const done = runAll();
  await exitRun(1, 0);
  await exitRun(2, 1);
  await exitRun(3, 0);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(3);
  expect(message()).toBe("Run all finished. All 3 steps ran.");
});

test("run all stops before a step when the context changed", async () => {
  const done = runAll();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useBridge.setState({ activeContext: ctx("b") });
  handleRunExit(runIds()[0]!, 0, 10);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(message()).toBe("Run all stopped before step 2: the context changed.");
});

test("run all stops when a dialog opened between steps", async () => {
  const done = runAll();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useBridge.setState({ paletteOpen: true });
  handleRunExit(runIds()[0]!, 0, 10);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(message()).toBe("Run all stopped before step 2: a dialog was open.");
});

test("run all stops when the runbook changed between steps", async () => {
  const done = runAll();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useRunbook.setState({ open: { ...loaded(), modified: 2 } });
  handleRunExit(runIds()[0]!, 0, 10);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(message()).toBe("Run all stopped before step 2: the runbook changed.");
});

test("run all stops when a step needs confirmation", async () => {
  gates = [{ kind: "none" }, { kind: "repeat" }];
  const done = runAll();
  await exitRun(1, 0);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(message()).toBe("Run all stopped before step 2: this step needs confirmation. Run it on its own.");
  // F10: run all never arms a confirm or opens the PROD dialog.
  expect(useBridge.getState().confirm).toBeNull();
});

test("a typeName gate stops run all without opening the PROD dialog", async () => {
  gates = [{ kind: "typeName", expected: "kv1", hint: "--name" }];
  await runAll();
  expect(m.runCommand).not.toHaveBeenCalled();
  expect(message()).toBe("Run all stopped before step 1: this step needs confirmation. Run it on its own.");
  expect(useBridge.getState().confirm).toBeNull();
});

test("run all stops before a step with an empty variable", async () => {
  useRunbook.setState({ values: { vault: "kv1" } });
  const done = runAll();
  await exitRun(1, 0);
  await done;
  expect(message()).toBe("Run all stopped before step 2: Fill in Secret name.");
});

test("Stop after this step", async () => {
  const done = runAll();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  expect(useRunbook.getState().runAllState).toEqual({ step: 1, stopping: false, message: null });
  stopRunAll();
  expect(useRunbook.getState().runAllState?.stopping).toBe(true);
  handleRunExit(runIds()[0]!, 0, 10);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(message()).toBe("Run all stopped after step 1.");
});

test("closing the runbook mid-run leaves the next runbook's state alone", async () => {
  const done = runAll();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useRunbook.getState().closeRunbook();
  handleRunExit(runIds()[0]!, 0, 10);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().runAllState).toBeNull();
});

// Kept values (Task 8). A run's output goes through the real capture, as App.tsx feeds it.

/** Waits for run `n`, prints `json` as its output (when given), then exits it with `code`. */
async function exitWith(n: number, code: number | null, json?: unknown) {
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(n));
  const id = runIds()[n - 1]!;
  if (json !== undefined) appendOutput(id, `${JSON.stringify(json, null, 2)}\n`);
  finishCapture(id, code);
  handleRunExit(id, code, 10);
}

const SETUP: RunbookFile = {
  name: "Set up a team environment",
  variables: {
    name: { label: "Environment name" },
    group: { label: "Group" },
    env: { label: "Environment" },
    members: { label: "Team members", list: true },
  },
  steps: [
    { title: "Create", argv: ["pac", "admin", "create", "--name", "${name}", "--type", "Sandbox", "--json"], keep: { env: "EnvironmentId" } },
    { title: "Members", argv: ["az", "ad", "group", "member", "list", "--group", "${group}", "-o", "json"], keep: { members: "userPrincipalName" } },
    {
      title: "Add",
      argv: ["pac", "admin", "assign-user", "--environment", "${env}", "--user", "${members}", "--role", "Basic User"],
      forEach: "members",
      stopOnFailure: false,
    },
  ],
};

function loadedAs(rb: RunbookFile, slug = "setup"): LoadedRunbook {
  return { slug, text: "x", runbook: rb, steps: rb.steps.map(() => ({ risk: "low" as const })), warnings: [], modified: 1 };
}

const values = () => useRunbook.getState().values;
const ENV_ID = create.EnvironmentId;

test("a step that keeps a value fills it in on exit", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  expect(await runStep(0)).toBe("started");
  await exitWith(1, 0, create);
  expect(values().env).toBe(ENV_ID);
  expect(useRunbook.getState().stepStatus[0]).toBe("done");
});

test("re-running a keeping step clears the value first", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" }, stepNote: { 0: "Expected one EnvironmentId, found none." } });
  expect(await runStep(0)).toBe("started");
  expect(values().env).toBe("");
  expect(useRunbook.getState().stepNote[0]).toBeUndefined();
  expect(useRunbook.getState().stepStatus[0]).toBe("running");
  await exitWith(1, 0, create);
  expect(values().env).toBe(ENV_ID);
});

test("an ambiguous keep marks the step and run all stops there", async () => {
  const rb: RunbookFile = {
    name: "Groups",
    variables: { rg: { label: "Resource group" } },
    steps: [
      { title: "List", argv: ["az", "group", "list", "-o", "json"], keep: { rg: "name" } },
      { title: "Show", argv: ["az", "group", "show", "--name", "${rg}"] },
    ],
  };
  useRunbook.setState({ open: loadedAs(rb, "groups"), values: {} });
  const done = runAll();
  await exitWith(1, 0, groups);
  await done;
  expect(useRunbook.getState().stepStatus[0]).toBe("attention");
  expect(useRunbook.getState().stepNote[0]).toBe("Expected one name, found 3.");
  expect(message()).toBe("Run all stopped after step 1: expected one name, found 3.");
  expect(m.runCommand).toHaveBeenCalledTimes(1);
});

// Defensive: the loader refuses a keeping step with stopOnFailure: false (decision 4), but run.ts must not rely on it.
test("a keep that needs attention stops run all even when the step continues past failures", async () => {
  const rb: RunbookFile = {
    name: "Groups",
    variables: { rg: { label: "Resource group" } },
    steps: [
      { title: "List", argv: ["az", "group", "list", "-o", "json"], keep: { rg: "name" }, stopOnFailure: false },
      { title: "Show", argv: ["az", "group", "show", "--name", "${rg}"] },
    ],
  };
  useRunbook.setState({ open: loadedAs(rb, "groups"), values: {} });
  const done = runAll();
  await exitWith(1, 0, []);
  await done;
  expect(message()).toBe("Run all stopped after step 1: expected one name, found none.");
});

test("keeping is all-or-nothing", async () => {
  const rb: RunbookFile = {
    name: "SP",
    variables: { a: { label: "App" }, b: { label: "Missing" } },
    steps: [{ title: "Create", argv: ["az", "ad", "sp", "create-for-rbac", "-o", "json"], keep: { a: "appId", b: "missing" } }],
  };
  useRunbook.setState({ open: loadedAs(rb, "sp"), values: {} });
  await runStep(0);
  await exitWith(1, 0, sp);
  expect(values().a).toBe("");
  expect(values().b).toBe("");
  expect(useRunbook.getState().stepStatus[0]).toBe("attention");
  expect(useRunbook.getState().stepNote[0]).toBe("Expected one missing, found none.");
});

test("a kept list is stored one item per line", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  await runStep(1);
  await exitWith(1, 0, [{ userPrincipalName: "a@x" }, { userPrincipalName: "" }, { userPrincipalName: "b@x" }]);
  expect(values().members).toBe("a@x\nb@x");
  expect(useRunbook.getState().stepStatus[1]).toBe("done");
});

test("JSON that isn't objects says so", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  await runStep(0);
  await exitWith(1, 0, ["a", "b"]);
  expect(useRunbook.getState().stepNote[0]).toBe("This step's result isn't a list of objects, so Bridge couldn't keep EnvironmentId.");
});

test("a result that isn't JSON says so", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  await runStep(0);
  await exitWith(1, 0);
  expect(useRunbook.getState().stepNote[0]).toBe("This step's result wasn't JSON, so Bridge couldn't keep EnvironmentId.");
});

test("a failed keeping step leaves the value empty", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" } });
  await runStep(0);
  await exitWith(1, 1, create);
  expect(values().env).toBe("");
  expect(useRunbook.getState().stepStatus[0]).toBe("failed");
});

test("run all's readiness ignores kept variables that are still empty", () => {
  expect(runAllBlocked(loadedAs(SETUP), { name: "x", group: "g" })).toBeNull();
  expect(runAllBlocked(loadedAs(SETUP), { name: "x" })).toBe("Fill in Group.");
  const typed: RunbookFile = {
    name: "Team",
    variables: { env: { label: "Environment" }, members: { label: "Team members", list: true } },
    steps: [{ title: "Add", argv: ["pac", "admin", "assign-user", "--environment", "${env}", "--user", "${members}"], forEach: "members" }],
  };
  expect(runAllBlocked(loadedAs(typed), { env: "e", members: "" })).toBe("Fill in Team members.");
  expect(runAllBlocked(loadedAs(typed), { env: "e", members: " \r\n " })).toBe("Fill in Team members.");
  expect(runAllBlocked(loadedAs(typed), { env: "e", members: "a@x" })).toBeNull();
});

test("a kept value that starts with a dash is refused like a typed one", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  await runStep(0);
  await exitWith(1, 0, { EnvironmentId: "-x" });
  expect(values().env).toBe("-x");
  useRunbook.getState().setValue("members", "a@x");
  const out = await runStep(2);
  expect(typeof out === "object" && out.error).toContain("can't start with '-' here");
  expect(m.runCommand).toHaveBeenCalledTimes(1);
});

test("a step's run tells the capture which secret fields it keeps", async () => {
  const rb: RunbookFile = {
    name: "SP",
    variables: { app: { label: "App" }, pw: { label: "Password", secret: true } },
    steps: [{ title: "Create", argv: ["az", "ad", "sp", "create-for-rbac", "-o", "json"], keep: { app: "appId", pw: "password" } }],
  };
  useRunbook.setState({ open: loadedAs(rb, "sp"), values: {} });
  await runStep(0);
  expect(m.startCapture.mock.calls[0]?.[4]).toEqual({ slug: "sp", step: 0, secretFields: ["password"], keepable: true });
  await exitWith(1, 0, sp);
  expect(values().pw).toBe(sp.password);
  expect(values().app).toBe(sp.appId);
});

test("a loop step's run is not keepable", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e", members: "a@x" } });
  await runStep(2);
  expect(m.startCapture.mock.calls[0]?.[4]).toEqual({ slug: "setup", step: 2, secretFields: [], keepable: false });
});

test("lowerFirst lowercases only the first letter", () => {
  expect(lowerFirst("Expected one EnvironmentId, found 3.")).toBe("expected one EnvironmentId, found 3.");
  expect(lowerFirst("")).toBe("");
});

test("a note that begins with the field path keeps its case in run all's message", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  const done = runAll();
  await exitWith(1, 0, { EnvironmentId: { nested: 1 } });
  await done;
  expect(useRunbook.getState().stepNote[0]).toBe("EnvironmentId is not a single value.");
  expect(message()).toBe("Run all stopped after step 1: EnvironmentId is not a single value.");
});

test("a cancelled PROD confirm keeps the step's old kept values", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" }, stepNote: { 0: "n" } });
  gates = [{ kind: "typeName", expected: "x", hint: "--name" }];
  expect(await runStep(0)).toBe("typeName");
  useBridge.getState().setConfirm(null); // Cancel
  expect(values().env).toBe("old");
  expect(useRunbook.getState().stepNote[0]).toBe("n");
  expect(m.runCommand).not.toHaveBeenCalled();
});

test("a confirmed PROD run clears the old kept values as it starts, then keeps the new ones", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" } });
  gates = [{ kind: "typeName", expected: "x", hint: "--name" }];
  await runStep(0);
  const c = useBridge.getState().confirm;
  if (c?.kind !== "typeName") throw new Error("no confirm");
  const ran = runInTerminal(c.argv, c.display, { runbook: c.runbook, afterExit: c.afterExit, source: c.source, onStart: c.onStart, confirmation: "x" });
  expect(values().env).toBe("");
  await ran;
  await exitWith(1, 0, create);
  expect(values().env).toBe(ENV_ID);
});

test("a stale run keeps the step's old kept values", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" } });
  m.runGate.mockImplementation(() => {
    useRunbook.getState().setValue("name", "y");
    return Promise.resolve({ kind: "none" });
  });
  expect(await runStep(0)).toBe("stale");
  expect(values().env).toBe("old");
});

test("run all stopped for a confirmation keeps the step's old kept values", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" } });
  gates = [{ kind: "repeat" }];
  await runAll();
  expect(message()).toBe("Run all stopped before step 1: this step needs confirmation. Run it on its own.");
  expect(values().env).toBe("old");
});

test("a keep never applies to a file that changed while the step ran", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  await runStep(0);
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useRunbook.getState().closeRunbook();
  useRunbook.getState().showLoaded({ ...loadedAs(SETUP), modified: 2 });
  await exitWith(1, 0, create);
  expect(values().env).toBeUndefined();
  expect(useRunbook.getState().stepStatus[0]).toBe("attention");
  expect(useRunbook.getState().stepNote[0]).toBe(CHANGED_DURING_RUN);
});
