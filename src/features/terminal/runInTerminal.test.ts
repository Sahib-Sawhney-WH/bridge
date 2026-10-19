import { useBridge } from "../../lib/store";
import { useResults } from "../results/store";
import { appendOutput, finishCapture, parsedFor } from "../results/capture";
import { handleRunExit, runInTerminal } from "./runInTerminal";
import { terminalBus } from "./terminalBus";

const shellWrite = vi.fn();
const runCommand = vi.fn();
vi.mock("../../lib/ipc", () => ({
  ipc: {
    shellWrite: (d: string) => shellWrite(d),
    runCommand: (...a: unknown[]) => runCommand(...a),
  },
}));

beforeEach(() => {
  shellWrite.mockClear();
  runCommand.mockReset();
  useBridge.setState(useBridge.getInitialState());
});

test("run exit writes locally and never sends input to the shell", () => {
  const write = vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  useBridge.getState().startRun({ runId: "r1", display: "az x", commandId: null, startedAt: 1, status: "running" });
  handleRunExit("r1", 0, 5);
  expect(shellWrite).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledWith(expect.stringContaining("exit 0"));
  expect(write.mock.calls[0]![0]).toMatch(/\r\n\r\n$/);
  expect(useBridge.getState().run?.status).toBe("done");
});

test("run passes a null confirmation by default", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  await runInTerminal(["az", "group", "list"], "az group list", { commandId: "az group list" });
  expect(runCommand).toHaveBeenCalledWith(expect.any(String), "az group list", ["az", "group", "list"], 80, 24, null, null);
});

test("a passed confirmation reaches ipc.runCommand", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  await runInTerminal(["az", "group", "delete"], "az group delete", { commandId: "az group delete", confirmation: "my-rg" });
  expect(runCommand).toHaveBeenCalledWith(expect.any(String), "az group delete", ["az", "group", "delete"], 80, 24, "my-rg", null);
});

test("starting a run clears the previous table", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  useResults.setState({ result: { runId: "old", columns: ["a"], rows: [] }, tab: "table" });
  await runInTerminal(["az", "group", "list"], "az group list", { commandId: "az group list" });
  expect(useResults.getState().result).toBeNull();
  expect(useResults.getState().tab).toBe("terminal");
});

test("resolves true when the run started and passes the runbook tag", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  const ok = await runInTerminal(["az", "group", "list"], "az group list", { commandId: "az group list", runbook: { name: "R", step: 1 } });
  expect(ok).toBe(true);
  expect(runCommand).toHaveBeenCalledWith(expect.any(String), "az group list", ["az", "group", "list"], 80, 24, null, { name: "R", step: 1 });
});

test("resolves false while another run is running, and when runCommand rejects", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  runCommand.mockRejectedValueOnce("refused");
  expect(await runInTerminal(["az", "x"], "az x")).toBe(false);
  useBridge.getState().startRun({ runId: "busy", display: "az y", commandId: null, startedAt: 1, status: "running" });
  expect(await runInTerminal(["az", "x"], "az x")).toBe(false);
  expect(runCommand).toHaveBeenCalledTimes(1);
});

test("afterExit receives the exit code", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  const afterExit = vi.fn();
  await runInTerminal(["az", "x"], "az x", { afterExit });
  const runId = useBridge.getState().run?.runId ?? "";
  handleRunExit(runId, 3, 1);
  expect(afterExit).toHaveBeenCalledWith(3, runId);
});

test("afterExit gets the run id, and a runbook step is captured without a command id", async () => {
  vi.spyOn(terminalBus, "write").mockImplementation(() => {});
  vi.spyOn(terminalBus, "size").mockReturnValue({ cols: 80, rows: 24 });
  const seen: [number | null, string][] = [];
  const source = { slug: "s", step: 1, secretFields: [], keepable: true, argv: [], modified: 1 };
  await runInTerminal(["az", "group", "list", "-o", "json"], "az group list -o json", {
    runbook: { name: "R", step: 1 },
    source,
    afterExit: (code, runId) => {
      seen.push([code, runId]);
      expect(parsedFor(runId)).toEqual([{ name: "rg-a" }]);
    },
  });
  const runId = runCommand.mock.calls[0]![0] as string;
  appendOutput(runId, '[{"name":"rg-a"}]');
  finishCapture(runId, 0);
  handleRunExit(runId, 0, 3);
  expect(seen).toEqual([[0, runId]]);
  expect(useResults.getState().result?.source).toEqual(source);
});
