import type { BuiltCommand } from "../../lib/argv";
import type { Gate } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { gateAndRun } from "./gateAndRun";

let gate: Gate = { kind: "none" };
const runGate = vi.fn((_id: string | null, _argv: string[]) => Promise.resolve(gate));
vi.mock("../../lib/ipc", () => ({
  ipc: { runGate: (id: string | null, argv: string[]) => runGate(id, argv) },
}));
let started = true;
const runInTerminal = vi.fn((..._a: unknown[]) => Promise.resolve(started));
vi.mock("../terminal/runInTerminal", () => ({
  runInTerminal: (...a: unknown[]) => runInTerminal(...a),
}));

const built: BuiltCommand = { argv: ["az", "group", "delete", "--name", "rg-x"], kinds: ["program", "path", "path", "flag", "value"] };
const tag = { name: "R", step: 2 };
const req = { built, commandId: "az group delete", isCurrent: () => true };

beforeEach(() => {
  runGate.mockClear();
  runInTerminal.mockClear();
  gate = { kind: "none" };
  started = true;
  useBridge.setState(useBridge.getInitialState());
});

test("a clear gate runs the command and reports it started", async () => {
  const afterExit = vi.fn();
  expect(await gateAndRun({ ...req, runbook: tag, afterExit })).toBe("started");
  expect(runGate).toHaveBeenCalledWith("az group delete", built.argv);
  expect(runInTerminal).toHaveBeenCalledWith(built.argv, expect.any(String), { commandId: "az group delete", afterExit, runbook: tag });
});

test("reports notStarted when the run did not start", async () => {
  started = false;
  expect(await gateAndRun(req)).toBe("notStarted");
});

test("typeName stores the built preview and runbook tag", async () => {
  gate = { kind: "typeName", expected: "rg-x", hint: "--name" };
  expect(await gateAndRun({ ...req, runbook: tag })).toBe("typeName");
  const c = useBridge.getState().confirm;
  expect(c?.kind).toBe("typeName");
  if (c?.kind === "typeName") {
    expect(c.built.argv).toEqual(built.argv);
    expect(c.runbook).toEqual(tag);
    expect(c.expected).toBe("rg-x");
  }
  expect(runInTerminal).not.toHaveBeenCalled();
});

test("repeat arms a confirm that carries the runbook tag", async () => {
  gate = { kind: "repeat" };
  expect(await gateAndRun({ ...req, runbook: tag })).toBe("repeat");
  const c = useBridge.getState().confirm;
  expect(c?.kind === "repeat" && c.runbook).toEqual(tag);
  expect(runInTerminal).not.toHaveBeenCalled();
});

test("a stale request never runs", async () => {
  expect(await gateAndRun({ ...req, isCurrent: () => false })).toBe("stale");
  expect(runInTerminal).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBeNull();
});

test("an open palette makes the request stale", async () => {
  useBridge.setState({ paletteOpen: true });
  expect(await gateAndRun(req)).toBe("stale");
  expect(runInTerminal).not.toHaveBeenCalled();
});

test("a matching repeat confirm runs without asking the gate again", async () => {
  useBridge.setState({ confirm: { kind: "repeat", argv: built.argv, until: Date.now() + 5000, contextId: null } });
  expect(await gateAndRun(req)).toBe("started");
  expect(runGate).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBeNull();
  expect(runInTerminal).toHaveBeenCalledTimes(1);
});

test("an expired, different, or other-context repeat confirm is not used", async () => {
  useBridge.setState({ confirm: { kind: "repeat", argv: ["az", "other"], until: Date.now() + 5000, contextId: null } });
  await gateAndRun(req);
  expect(runGate).toHaveBeenCalledTimes(1);
  useBridge.setState({ confirm: { kind: "repeat", argv: built.argv, until: Date.now() - 1, contextId: null } });
  await gateAndRun(req);
  expect(runGate).toHaveBeenCalledTimes(2);
  useBridge.setState({ activeContext: ctxA, confirm: { kind: "repeat", argv: built.argv, until: Date.now() + 5000, contextId: "other" } });
  await gateAndRun(req);
  expect(runGate).toHaveBeenCalledTimes(3);
});

test("armConfirm: false ignores a matching live repeat: asks the gate, does not run or touch confirm", async () => {
  const live = { kind: "repeat" as const, argv: built.argv, until: Date.now() + 5000, contextId: null };
  useBridge.setState({ confirm: live });
  gate = { kind: "repeat" };
  expect(await gateAndRun({ ...req, armConfirm: false })).toBe("repeat");
  expect(runGate).toHaveBeenCalledTimes(1);
  expect(runInTerminal).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBe(live);
});

test("a gate failure comes back as an error", async () => {
  runGate.mockRejectedValueOnce(new Error("boom"));
  expect(await gateAndRun(req)).toEqual({ error: "boom" });
});

test("armConfirm: false returns repeat and typeName without setting a confirm or running", async () => {
  gate = { kind: "repeat" };
  expect(await gateAndRun({ ...req, armConfirm: false })).toBe("repeat");
  gate = { kind: "typeName", expected: "rg-x", hint: "--name" };
  expect(await gateAndRun({ ...req, armConfirm: false })).toBe("typeName");
  expect(useBridge.getState().confirm).toBeNull();
  expect(runInTerminal).not.toHaveBeenCalled();
});

test("armConfirm: false still runs when the gate is clear", async () => {
  expect(await gateAndRun({ ...req, armConfirm: false })).toBe("started");
});

const ctxA = { id: "a", name: "A", production: true, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0 };

test("a covered run starts at once and passes the expected name", async () => {
  useBridge.setState({ activeContext: ctxA });
  gate = { kind: "typeName", expected: "rg-x", hint: "--name" };
  const covered = { level: "typeName" as const, contextId: "a" };
  expect(await gateAndRun({ ...req, armConfirm: false, covered })).toBe("started");
  expect(runInTerminal).toHaveBeenLastCalledWith(built.argv, expect.any(String), expect.objectContaining({ confirmation: "rg-x" }));
  gate = { kind: "repeat" };
  expect(await gateAndRun({ ...req, armConfirm: false, covered: { level: "repeat", contextId: "a" } })).toBe("started");
  expect(runInTerminal.mock.lastCall?.[2]).not.toHaveProperty("confirmation", expect.anything());
  expect(useBridge.getState().confirm).toBeNull();
  expect(runInTerminal).toHaveBeenCalledTimes(2);
});

test("a covered run never goes above the confirmed level", async () => {
  useBridge.setState({ activeContext: ctxA });
  gate = { kind: "typeName", expected: "rg-x", hint: "--name" };
  expect(await gateAndRun({ ...req, armConfirm: false, covered: { level: "repeat", contextId: "a" } })).toBe("uncovered");
  gate = { kind: "repeat" };
  expect(await gateAndRun({ ...req, armConfirm: false, covered: { level: "none", contextId: "a" } })).toBe("uncovered");
  expect(runInTerminal).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBeNull();
});

test("a covered run in another context is stale", async () => {
  useBridge.setState({ activeContext: ctxA });
  runGate.mockImplementationOnce(() => {
    useBridge.setState({ activeContext: { ...ctxA, id: "b" } });
    return Promise.resolve({ kind: "none" });
  });
  expect(await gateAndRun({ ...req, armConfirm: false, covered: { level: "typeName", contextId: "a" } })).toBe("stale");
  expect(runInTerminal).not.toHaveBeenCalled();
});

test("typeName keeps afterExit for the confirmed run", async () => {
  gate = { kind: "typeName", expected: "rg-x", hint: "--name" };
  const afterExit = vi.fn();
  await gateAndRun({ ...req, afterExit });
  const c = useBridge.getState().confirm;
  expect(c?.kind === "typeName" && c.afterExit).toBe(afterExit);
});

test("a policy-blocked gate returns the error and never runs even when covered", async () => {
  useBridge.setState({ activeContext: ctxA });
  gate = { kind: "blocked", reason: "Use PIM for role changes." };
  expect(await gateAndRun(req)).toEqual({ error: "Use PIM for role changes." });
  expect(await gateAndRun({ ...req, armConfirm: false, covered: { level: "typeName", contextId: "a" } })).toEqual({
    error: "Use PIM for role changes.",
  });
  expect(runInTerminal).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBeNull();
});
