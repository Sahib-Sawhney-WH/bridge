import groups from "../../../tests/fixtures/resolvers/az-group-list.json";
import create from "../../../tests/fixtures/runbooks/outputs/pac-admin-create.json";
import sp from "../../../tests/fixtures/runbooks/outputs/az-ad-sp-create-for-rbac.json";
import members from "../../../tests/fixtures/runbooks/outputs/az-ad-group-member-list.json";
import type { Gate, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { appendOutput, finishCapture } from "../results/capture";
import { handleRunExit, runInTerminal } from "../terminal/runInTerminal";
import { runAllBlocked } from "./RunAllDialog";
import { CHANGED_DURING_RUN, CONTEXT_CHANGED_DURING_RUN, LOOP_RUNNING, lowerFirst, runAll, runStep, stopRunAll } from "./run";
import { KEPT_CLEARED, useRunbook } from "./store";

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
  useRunbook.setState({ open: loaded(), values: { vault: "kv1", value: "hunter2" }, stepStatus: {}, stepNote: {}, loops: {}, loopStop: false, runAllState: null, saveError: null });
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
  expect(m.startCapture.mock.calls[0]?.[4]).toEqual({ slug: "sp", step: 0, secretFields: ["password"], keepable: true, argv: ["az", "ad", "sp", "create-for-rbac", "-o", "json"] });
  await exitWith(1, 0, sp);
  expect(values().pw).toBe(sp.password);
  expect(values().app).toBe(sp.appId);
});

test("a loop step's run is not keepable", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e", members: "a@x" } });
  await runStep(2);
  await vi.waitFor(() => expect(m.startCapture).toHaveBeenCalledTimes(1));
  expect(m.startCapture.mock.calls[0]?.[4]).toEqual({ slug: "setup", step: 2, secretFields: [], keepable: false, argv: SETUP.steps[2]!.argv });
  // The loop's only item ends, so no loop outlives this test.
  await exitWith(1, 0);
  await vi.waitFor(() => expect(useRunbook.getState().stepStatus[2]).toBe("done"));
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

test("a run the backend refuses keeps the step's old kept values", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "old" }, stepNote: { 0: "n" } });
  m.runCommand.mockRejectedValueOnce("Bridge is installing an update.");
  expect(await runStep(0)).toBe("notStarted");
  expect(values().env).toBe("old");
  expect(useRunbook.getState().stepNote[0]).toBe("n");
});

// "For each" loops (Task 9).

const MEMBERS = "avery@fabrikam.example\ncasey@fail.example\nrowan@fabrikam.example";
const ITEMS = MEMBERS.split("\n");
const userOf = (argv: string[]) => argv[argv.indexOf("--user") + 1]!;
const loopOf = (i: number) => useRunbook.getState().loops[i];
const statusOf = (i: number) => useRunbook.getState().stepStatus[i];
const noteOf = (i: number) => useRunbook.getState().stepNote[i];
/** Gates by argv: `pick` sees each argv (the loop gate and each item's own gate alike). */
const gateBy = (pick: (argv: string[]) => Gate) => m.runGate.mockImplementation((_id: unknown, argv: string[]) => Promise.resolve(pick(argv)));
const isAssign = (argv: string[]) => argv.includes("assign-user");

function loopConfirm() {
  const c = useBridge.getState().confirm;
  if (c?.kind !== "loop") throw new Error("no loop confirm");
  return c;
}

test("a loop runs every item in order and keeps going past a failure", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  expect(await runStep(2)).toBe("started");
  await exitWith(1, 0);
  await exitWith(2, 1);
  await exitWith(3, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("failed"));
  expect([0, 1, 2].map((n) => userOf(argvOf(n)))).toEqual(ITEMS);
  expect(loopOf(2)).toMatchObject({ items: ITEMS, results: ["done", "failed", "done"], note: null });
  // Each item's command as it ran is stored with the loop, so later edits can't change what it shows.
  expect(loopOf(2)?.displays).toHaveLength(3);
  expect(loopOf(2)?.displays[1]).toContain("casey@fail.example");
  expect(m.runCommand.mock.calls.map((c) => c[6])).toEqual([1, 2, 3].map((item) => ({ name: SETUP.name, step: 3, item })));
  // Every item's run goes through its own gate, after the loop's gate over every item.
  expect(m.runGate.mock.calls.filter((c) => isAssign(c[1] as string[]))).toHaveLength(6);
});

const FLAG_ITEM = "A value for members starts with '-' and would read as a flag.";

test("an item that would read as a flag refuses the whole loop before any item runs, as the scripts do", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: "a@x\n-bad\nb@x" } });
  expect(await runStep(2)).toEqual({ error: FLAG_ITEM });
  expect(m.runGate).not.toHaveBeenCalled();
  expect(m.runCommand).not.toHaveBeenCalled();
  expect(loopOf(2)).toBeUndefined();
  // A negative number is a value, not a flag.
  useRunbook.setState({ values: { env: "e1", members: "-5\n-1.5" } });
  expect(await runStep(2)).toBe("started");
  await exitWith(1, 0);
  await exitWith(2, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("done"));
  expect([0, 1].map((n) => userOf(argvOf(n)))).toEqual(["-5", "-1.5"]);
});

test("run all stops before a loop with an item that would read as a flag", async () => {
  const { members: _, ...vars } = SETUP.variables;
  const typed: RunbookFile = {
    ...SETUP,
    variables: { ...vars, members: { label: "Team members", list: true } },
    steps: [SETUP.steps[0]!, SETUP.steps[2]!],
  };
  useRunbook.setState({ open: loadedAs(typed), values: { name: "x", members: "a@x\n-bad" } });
  const done = runAll();
  await exitWith(1, 0, create);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  // Mid-sentence it reads like the scripts' text after "Step N:".
  expect(message()).toBe("Run all stopped before step 2: a value for members starts with '-' and would read as a flag.");
});

test("a value edited between items stops the loop and says so", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  expect(await runStep(2)).toBe("started");
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useRunbook.getState().setValue("env", "e2");
  await exitWith(1, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(noteOf(2)).toBe("Stopped before item 2: a value changed.");
});

test("a loop with no items asks for them", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: " \r\n " } });
  expect(await runStep(2)).toEqual({ error: "Fill in Team members." });
  expect(m.runGate).not.toHaveBeenCalled();
});

test("run all stops after a loop with failures unless stopOnFailure is false", async () => {
  const go = async (rb: RunbookFile) => {
    m.runCommand.mockClear();
    useRunbook.setState({ open: loadedAs(rb), values: { name: "x", group: "g" }, stepStatus: {}, runAllState: null });
    const done = runAll();
    await exitWith(1, 0, create);
    await exitWith(2, 0, members);
    await exitWith(3, 0);
    await exitWith(4, 1);
    await exitWith(5, 0);
    await done;
    expect([2, 3, 4].map((n) => userOf(argvOf(n)))).toEqual(ITEMS);
  };
  const { stopOnFailure: _, ...strict } = SETUP.steps[2]!;
  await go({ ...SETUP, steps: [SETUP.steps[0]!, SETUP.steps[1]!, strict] });
  expect(message()).toBe("Run all stopped after step 3: 1 of 3 items failed.");
  await go(SETUP);
  expect(message()).toBe("Run all finished. All 3 steps ran. Step 3: 1 of 3 items failed.");
});

test("a high-risk loop asks once and lists every item", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  gateBy((argv) => (isAssign(argv) ? { kind: "repeat" } : { kind: "none" }));
  expect(await runStep(2)).toBe("confirmLoop");
  const c = loopConfirm();
  expect(c.production).toBe(false);
  expect(c.count).toBe(3);
  expect(c.title).toBe("Run step 3 once for each of 3 items");
  expect(c.displays).toHaveLength(3);
  expect(c.displays[1]).toContain("casey@fail.example");
  expect(m.runCommand).not.toHaveBeenCalled();
  expect(m.runGate).toHaveBeenCalledTimes(3);

  useBridge.getState().setConfirm(null);
  c.onConfirm();
  await exitWith(1, 0);
  await exitWith(2, 0);
  await exitWith(3, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("done"));
  expect(m.runGate).toHaveBeenCalledTimes(6);
  expect(m.runCommand.mock.calls.map((call) => call[5])).toEqual([null, null, null]);
  expect(useBridge.getState().confirm).toBeNull();
});

test("the loop gate is the riskiest item's, not the first's", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  gateBy((argv) => (userOf(argv) === "rowan@fabrikam.example" ? { kind: "repeat" } : { kind: "none" }));
  expect(await runStep(2)).toBe("confirmLoop");
  expect(loopConfirm().count).toBe(3);
  expect(m.runCommand).not.toHaveBeenCalled();
});

test("a loop step's secret variables stay masked in the confirm", async () => {
  const rb: RunbookFile = {
    ...SETUP,
    variables: { ...SETUP.variables, pw: { label: "Password", secret: true } },
    steps: [SETUP.steps[0]!, SETUP.steps[1]!, { ...SETUP.steps[2]!, argv: [...SETUP.steps[2]!.argv, "--password", "${pw}"] }],
  };
  useRunbook.setState({ open: loadedAs(rb), values: { env: "e1", members: MEMBERS, pw: "hunter2" } });
  gateBy(() => ({ kind: "repeat" }));
  await runStep(2);
  expect(loopConfirm().displays.join(" ")).not.toContain("hunter2");
});

test("in PROD each covered run passes its own expected name", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  const names: Record<string, string> = { "avery@fabrikam.example": "u1", "casey@fail.example": "u2", "rowan@fabrikam.example": "u3" };
  gateBy((argv) => ({ kind: "typeName", expected: names[userOf(argv)]!, hint: "--user" }));
  expect(await runStep(2)).toBe("confirmLoop");
  const c = loopConfirm();
  expect(c.production).toBe(true);
  useBridge.getState().setConfirm(null);
  c.onConfirm();
  await exitWith(1, 0);
  await exitWith(2, 0);
  await exitWith(3, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("done"));
  expect(m.runCommand.mock.calls.map((call) => call[5])).toEqual(["u1", "u2", "u3"]);
});

test("a covered loop stops when an item's risk is above what was confirmed", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  let confirmed = false;
  gateBy((argv) => (confirmed && userOf(argv) === "casey@fail.example" ? { kind: "typeName", expected: "c", hint: "--user" } : { kind: "repeat" }));
  await runStep(2);
  const c = loopConfirm();
  useBridge.getState().setConfirm(null);
  confirmed = true;
  c.onConfirm();
  await exitWith(1, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(noteOf(2)).toBe("Stopped before item 2: the risk changed.");
  expect(loopOf(2)?.results).toEqual(["done", "waiting", "waiting"]);
});

test("an unconfirmed loop never runs an item that needs confirmation", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  let gated = 0;
  gateBy((argv) => (isAssign(argv) && ++gated === 5 ? { kind: "repeat" } : { kind: "none" }));
  expect(await runStep(2)).toBe("started");
  await exitWith(1, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(noteOf(2)).toBe("Stopped before item 2: the risk changed.");
  expect(useBridge.getState().confirm).toBeNull();
});

test("Stop after this item stops a loop", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  await runStep(2);
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useRunbook.getState().stopLoop();
  await exitWith(1, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(noteOf(2)).toBe("Stopped after item 1 of 3.");
  expect(loopOf(2)?.note).toBe("Stopped after item 1 of 3.");
});

test("Stop after this step stops run all's loop after the current item", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  const done = runAll();
  await exitWith(1, 0, create);
  await exitWith(2, 0, members);
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(3));
  stopRunAll();
  await exitWith(3, 0);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(3);
  expect(message()).toBe("Run all stopped in step 3 after item 1 of 3.");
});

test("a context switch stops a confirmed loop before the next item", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  gateBy((argv) => (isAssign(argv) ? { kind: "repeat" } : { kind: "none" }));
  await runStep(2);
  const c = loopConfirm();
  useBridge.getState().setConfirm(null);
  c.onConfirm();
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(1));
  useBridge.setState({ activeContext: ctx("b") });
  await exitWith(1, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(m.runCommand).toHaveBeenCalledTimes(1);
  expect(noteOf(2)).toBe("Stopped before item 2: the context changed.");
});

test("a context switch while the loop confirm is open stops it before item 1", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  gateBy((argv) => (isAssign(argv) ? { kind: "repeat" } : { kind: "none" }));
  await runStep(2);
  const c = loopConfirm();
  useBridge.setState({ activeContext: ctx("b") });
  useBridge.getState().setConfirm(null);
  c.onConfirm();
  await vi.waitFor(() => expect(statusOf(2)).toBe("attention"));
  expect(m.runCommand).not.toHaveBeenCalled();
  expect(noteOf(2)).toBe("Stopped before item 1: the context changed.");
});

test("run all refuses a loop that needs confirmation", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  gateBy((argv) => (isAssign(argv) && userOf(argv) === "rowan@fabrikam.example" ? { kind: "repeat" } : { kind: "none" }));
  const done = runAll();
  await exitWith(1, 0, create);
  await exitWith(2, 0, members);
  await done;
  expect(m.runCommand).toHaveBeenCalledTimes(2);
  expect(message()).toBe("Run all stopped before step 3: this step needs confirmation. Run it on its own.");
  expect(useBridge.getState().confirm).toBeNull();
});

test("no other run starts between a loop's items", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: "e1", members: MEMBERS } });
  expect(await runStep(2)).toBe("started");
  await exitWith(1, 0);
  // Between items 1 and 2 nothing is running in the terminal.
  expect(await runStep(2)).toEqual({ error: LOOP_RUNNING });
  expect(await runStep(0)).toEqual({ error: LOOP_RUNNING });
  await exitWith(2, 0);
  await exitWith(3, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("done"));
  expect(m.runCommand).toHaveBeenCalledTimes(3);
  expect(await runStep(0)).toBe("started");
});

test("run all stops when a loop confirm is open", async () => {
  useBridge.getState().setConfirm({ kind: "loop", production: false, title: "t", count: 1, displays: ["d"], onConfirm: () => {} });
  await runAll();
  expect(message()).toBe("Run all stopped before step 1: a dialog was open.");
});

test("a second Run during the loop's gate phase is refused, not run twice", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { env: "e1", members: MEMBERS } });
  let release: (g: Gate) => void = () => {};
  m.runGate.mockImplementationOnce(() => new Promise<Gate>((r) => (release = r)));
  const first = runStep(2);
  expect(await runStep(2)).toEqual({ error: LOOP_RUNNING });
  expect(await runStep(0)).toEqual({ error: LOOP_RUNNING });
  release({ kind: "none" });
  expect(await first).toBe("started");
  await exitWith(1, 0);
  await exitWith(2, 0);
  await exitWith(3, 0);
  await vi.waitFor(() => expect(statusOf(2)).toBe("done"));
  expect(m.runCommand).toHaveBeenCalledTimes(3);
  // The gate phase ends on every path: a refused loop (no items) lets the next Run through.
  useRunbook.setState({ values: { env: "e1", members: "" } });
  expect(await runStep(2)).toEqual({ error: "Fill in Team members." });
  expect(await runStep(0)).not.toEqual({ error: LOOP_RUNNING });
});

test("run all's stop message adds the item failures when a loop failed items and was stopped", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  const done = runAll();
  await exitWith(1, 0, create);
  await exitWith(2, 0, members);
  await vi.waitFor(() => expect(m.runCommand).toHaveBeenCalledTimes(3));
  stopRunAll();
  await exitWith(3, 1);
  await done;
  expect(message()).toBe("Run all stopped in step 3 after item 1 of 3. Step 3: 1 of 3 items failed.");
});

// A context switch (final I5).

test("a context switch clears kept values only, and says so", () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: ENV_ID, members: MEMBERS } });
  useRunbook.getState().forgetKept();
  expect(values()).toEqual({ name: "x", group: "g" });
  expect(useRunbook.getState().notice).toBe(KEPT_CLEARED);
  expect(KEPT_CLEARED).toBe("Kept values were cleared because you switched context. Run the keeping steps again.");
});

test("a context switch with nothing kept leaves no message", () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", env: "" }, notice: null });
  useRunbook.getState().forgetKept();
  expect(values()).toEqual({ name: "x" });
  expect(useRunbook.getState().notice).toBeNull();
});

test("the next run clears the message", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g", env: ENV_ID } });
  useRunbook.getState().forgetKept();
  expect(await runStep(0)).toBe("started");
  expect(useRunbook.getState().notice).toBeNull();
});

test("a keeping step that ends after a context switch keeps nothing", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { name: "x", group: "g" } });
  expect(await runStep(0)).toBe("started");
  useRunbook.getState().forgetKept();
  await exitWith(1, 0, create);
  expect(values().env).toBeUndefined();
  expect(useRunbook.getState().stepStatus[0]).toBe("attention");
  expect(useRunbook.getState().stepNote[0]).toBe(CONTEXT_CHANGED_DURING_RUN);
});

test("a context switch also drops the last run of a loop over a kept list", () => {
  useRunbook.setState({
    open: loadedAs(SETUP),
    values: { env: ENV_ID, members: MEMBERS },
    loops: { 2: { items: ITEMS, displays: ITEMS, results: ["done", "done", "done"], note: null } },
  });
  useRunbook.getState().forgetKept();
  expect(loopOf(2)).toBeUndefined();
});

test("a run refused before it starts keeps the context-switch message", async () => {
  useRunbook.setState({ open: loadedAs(SETUP), values: { group: "g", env: ENV_ID } });
  useRunbook.getState().forgetKept();
  // Step 1 needs a name: refused before it starts.
  expect(await runStep(0)).toEqual({ error: "Fill in Environment name." });
  expect(useRunbook.getState().notice).toBe(KEPT_CLEARED);
  // A loop refused for its empty list keeps it too.
  expect(await runStep(2)).toEqual({ error: "Fill in Team members." });
  expect(useRunbook.getState().notice).toBe(KEPT_CLEARED);
});
