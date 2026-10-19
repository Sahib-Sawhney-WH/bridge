import type { Gate, LoadedRunbook, RunbookFile } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { handleRunExit } from "../terminal/runInTerminal";
import { runAll, runStep, stopRunAll } from "./run";
import { useRunbook } from "./store";

let gates: Gate[] = [];
const m = vi.hoisted(() => ({ runGate: vi.fn(), runCommand: vi.fn() }));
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
  useBridge.setState(useBridge.getInitialState());
  useBridge.setState({ activeContext: ctx("a") });
  useRunbook.setState({ open: loaded(), values: { vault: "kv1", value: "hunter2" }, stepStatus: {}, runAllState: null, saveError: null });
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
