import { useBridge } from "../../lib/store";
import { handleRunExit } from "./runInTerminal";
import { terminalBus } from "./terminalBus";

const shellWrite = vi.fn();
vi.mock("../../lib/ipc", () => ({ ipc: { shellWrite: (d: string) => shellWrite(d) } }));

beforeEach(() => {
  shellWrite.mockClear();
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
