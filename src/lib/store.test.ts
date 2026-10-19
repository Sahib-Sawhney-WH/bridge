import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";
import { useBridge } from "./store";

const schema = fixture as CommandSchema;

beforeEach(() => useBridge.setState(useBridge.getInitialState()));

test("selecting a command seeds defaults and closes the palette", () => {
  useBridge.getState().setPaletteOpen(true);
  useBridge.getState().selectCommand({ ...schema, params: [{ ...schema.params[0]!, default: "x" }] });
  expect(useBridge.getState().values).toEqual({ "--name": "x" });
  expect(useBridge.getState().paletteOpen).toBe(false);
});

test("explicit values win over defaults", () => {
  useBridge.getState().selectCommand(schema, { "--name": "s1" });
  expect(useBridge.getState().values).toEqual({ "--name": "s1" });
});

test("run lifecycle", () => {
  const s = useBridge.getState();
  s.startRun({ runId: "r1", display: "az group list", commandId: "az group list", startedAt: 1, status: "running" });
  s.finishRun("other", 0, 10);
  expect(useBridge.getState().run?.status).toBe("running");
  s.finishRun("r1", 1, 2300);
  expect(useBridge.getState().run).toMatchObject({ status: "done", exitCode: 1, durationMs: 2300 });
});
