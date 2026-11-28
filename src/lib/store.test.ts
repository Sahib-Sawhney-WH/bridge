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

const enumParam = (name: string, dflt: unknown, choices: string[]) => ({
  name, aliases: [], type: "enum" as const, required: false, default: dflt, choices, help: "",
});

test("enum defaults take the matching choice's casing", () => {
  useBridge.getState().selectCommand({ ...schema, params: [enumParam("--sku", "Basic", ["basic", "premium"])] });
  expect(useBridge.getState().values).toEqual({ "--sku": "basic" });
});

test("enum defaults that match no choice, or are boolean, are dropped", () => {
  useBridge.getState().selectCommand({
    ...schema,
    params: [enumParam("--commit-trigger-enabled", true, ["false", "true"]), enumParam("--tier", "Gold", ["basic"])],
  });
  expect(useBridge.getState().values).toEqual({});
});

const cmdWith = (cli: "az" | "pac", name: string): CommandSchema => ({
  ...schema,
  cli,
  params: [{ name, aliases: [], type: "string", required: false, help: "" }],
});
const pacCommandWith = (name: string) => cmdWith("pac", name);
const azCommandWith = (name: string) => cmdWith("az", name);

test("pac --environment starts as the active context's environment", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "Contoso", production: true, azConfigDir: "x", pacProfile: null, pacEnvironment: "https://c.crm.dynamics.com/", createdAt: 1 });
  useBridge.getState().selectCommand(pacCommandWith("--environment"));
  expect(useBridge.getState().values["--environment"]).toBe("https://c.crm.dynamics.com/");
});

test("explicit values (history re-run, examples) are never overridden by the context", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "C", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: "https://c.crm.dynamics.com/", createdAt: 1 });
  useBridge.getState().selectCommand(pacCommandWith("--environment"), { "--environment": "https://other/" });
  expect(useBridge.getState().values["--environment"]).toBe("https://other/");
});

test("az commands are not pre-filled", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "C", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: "https://c/", createdAt: 1 });
  useBridge.getState().selectCommand(azCommandWith("--environment"));
  expect(useBridge.getState().values["--environment"]).toBeUndefined();
});

test("selecting another command clears a pending confirmation", () => {
  useBridge.getState().setConfirm({ kind: "repeat", argv: ["az"], until: Date.now() + 5000, contextId: null });
  useBridge.getState().selectCommand(azCommandWith("--name"));
  expect(useBridge.getState().confirm).toBeNull();
});

test("clearing the command clears a pending confirmation", () => {
  useBridge.getState().setConfirm({ kind: "repeat", argv: ["az"], until: Date.now() + 5000, contextId: null });
  useBridge.getState().clearCommand();
  expect(useBridge.getState().confirm).toBeNull();
});

test("the table switch starts off and resets on every command selection", () => {
  const s = useBridge.getState();
  expect(s.asTable).toBe(false);
  s.selectCommand(schema);
  useBridge.getState().setAsTable(true);
  expect(useBridge.getState().asTable).toBe(true);
  useBridge.getState().selectCommand(schema);
  expect(useBridge.getState().asTable).toBe(false);
  useBridge.getState().selectCommand(schema, undefined, { asTable: true });
  expect(useBridge.getState().asTable).toBe(true);
  useBridge.getState().clearCommand();
  expect(useBridge.getState().asTable).toBe(false);
});

test("openSettings opens Settings and closes the palette, but never over another dialog or a confirmation", () => {
  useBridge.setState({ settingsOpen: false, paletteOpen: true, modalOpen: false, confirm: null });
  useBridge.getState().openSettings();
  expect(useBridge.getState()).toMatchObject({ settingsOpen: true, paletteOpen: false });
  useBridge.setState({ settingsOpen: false, modalOpen: true });
  useBridge.getState().openSettings();
  expect(useBridge.getState().settingsOpen).toBe(false);
  useBridge.setState({ modalOpen: false, confirm: { kind: "repeat", argv: ["az"], until: Date.now() + 1000, contextId: null } });
  useBridge.getState().openSettings();
  expect(useBridge.getState().settingsOpen).toBe(false);
  useBridge.setState({ confirm: null });
});
