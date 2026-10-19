import { QueryClient } from "@tanstack/react-query";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { openCommand } from "./openCommand";

vi.mock("../../lib/ipc", () => ({ ipc: { getCommand: () => Promise.reject(new Error("served from the cache")) } }));

const groupList: CommandSchema = {
  id: "az group list", cli: "az", path: ["group", "list"], summary: "List resource groups.", examples: [], risk: "low",
  supportsJsonOutput: true,
  params: [{ name: "--tag", aliases: [], type: "string", required: false, help: "" }],
  source: { generatedFrom: "knack", cliVersion: "fixture" },
};

function client() {
  const c = new QueryClient();
  c.setQueryData(["command", groupList.id], groupList);
  return c;
}

beforeEach(() => useBridge.setState(useBridge.getInitialState()));

test("re-opening a history run that used -o json turns the table switch back on", async () => {
  await openCommand(client(), groupList.id, ["az", "group", "list", "--tag", "a=b", "-o", "json"]);
  expect(useBridge.getState().values).toEqual({ "--tag": "a=b" });
  expect(useBridge.getState().asTable).toBe(true);
});

test("a history run without -o json, or a plain open, leaves it off", async () => {
  await openCommand(client(), groupList.id, ["az", "group", "list"]);
  expect(useBridge.getState().asTable).toBe(false);
  useBridge.getState().setAsTable(true);
  await openCommand(client(), groupList.id);
  expect(useBridge.getState().asTable).toBe(false);
});
