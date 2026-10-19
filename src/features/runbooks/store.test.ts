import type { LoadedRunbook } from "../../lib/schema";
import { useRunbook } from "./store";

const save = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", () => ({ ipc: { saveRunbook: (...a: unknown[]) => save(...a), getRunbook: (...a: unknown[]) => get(...a) } }));

const loaded = (text: string, modified: number): LoadedRunbook => ({
  slug: "r",
  text,
  runbook: { name: "R", variables: { v: { default: "d" }, s: { secret: true } }, steps: [] },
  steps: [],
  warnings: [],
  modified,
});

beforeEach(() => {
  save.mockReset();
  get.mockReset();
  useRunbook.setState({ open: loaded("a b", 1), values: {}, saveError: null, pending: null, stepStatus: { 0: "done" } });
});

test("opening a runbook fills non-secret defaults and clears step statuses", async () => {
  get.mockResolvedValue(loaded("x", 5));
  await useRunbook.getState().openRunbook("r");
  expect(useRunbook.getState().values).toEqual({ v: "d" });
  expect(useRunbook.getState().stepStatus).toEqual({});
  useRunbook.getState().closeRunbook();
  expect(useRunbook.getState().values).toEqual({});
});

test("save errors keep the old runbook and show the message", async () => {
  save.mockRejectedValue("This runbook changed on disk. Reopen it to see the changes.");
  await useRunbook.getState().applyEdit((t) => t + "!");
  expect(useRunbook.getState().saveError).toBe("This runbook changed on disk. Reopen it to see the changes.");
  expect(useRunbook.getState().open?.text).toBe("a b");
});

test("an edit that changes nothing saves nothing", async () => {
  await useRunbook.getState().applyEdit((t) => t);
  expect(save).not.toHaveBeenCalled();
});

test("queued edits each apply to the previous save's text", async () => {
  save.mockImplementation(
    (_slug: string, text: string, expected: number) => new Promise((r) => setTimeout(() => r(loaded(text, expected + 1)), 10)),
  );
  const a = useRunbook.getState().applyEdit((t) => t.replace("a", "A"));
  const b = useRunbook.getState().applyEdit((t) => t.replace("b", "B"));
  await Promise.all([a, b]);
  expect(save).toHaveBeenNthCalledWith(1, "r", "A b", 1);
  expect(save).toHaveBeenNthCalledWith(2, "r", "A B", 2);
  expect(useRunbook.getState().open?.text).toBe("A B");
});

test("a failed save drops the edits queued behind it", async () => {
  save.mockRejectedValueOnce("This runbook changed on disk. Reopen it to see the changes.");
  const a = useRunbook.getState().applyEdit((t) => t + "1");
  const b = useRunbook.getState().applyEdit((t) => t + "2");
  await Promise.all([a, b]);
  expect(save).toHaveBeenCalledTimes(1);
});
