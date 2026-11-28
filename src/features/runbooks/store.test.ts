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

test("notes and keep requests are per step and go on close and on open", async () => {
  const s = () => useRunbook.getState();
  s().setStepStatus(1, "attention");
  s().setStepNote(1, "Expected one name, found 3.");
  s().requestKeep({ step: 1, field: "name" });
  expect(s().stepNote).toEqual({ 1: "Expected one name, found 3." });
  expect(s().keepRequest).toEqual({ step: 1, field: "name" });
  s().setStepNote(1, null);
  expect(s().stepNote).toEqual({});
  s().setStepNote(0, "x");
  s().closeRunbook();
  expect(s().stepNote).toEqual({});
  expect(s().keepRequest).toBeNull();
  s().setStepNote(0, "x");
  s().requestKeep({ step: 0 });
  s().showLoaded(loaded("y", 3));
  expect(s().stepNote).toEqual({});
  expect(s().keepRequest).toBeNull();
});

test("a move or delete clears the notes and the keep request, because they are keyed by index", async () => {
  useRunbook.setState({ stepNote: { 0: "Expected one name, found 3." }, keepRequest: { step: 0 } });
  save.mockResolvedValueOnce(loaded("b a", 2));
  await useRunbook.getState().applyEdit((t) => t.split(" ").reverse().join(" "), { structural: true });
  expect(useRunbook.getState().stepNote).toEqual({});
  expect(useRunbook.getState().keepRequest).toBeNull();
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

test("a save that finishes after the runbook was closed changes nothing", async () => {
  let finish: (v: LoadedRunbook) => void = () => {};
  save.mockImplementation(() => new Promise<LoadedRunbook>((r) => (finish = r)));
  const p = useRunbook.getState().applyEdit((t) => t + "!");
  await new Promise((r) => setTimeout(r, 0)); // the save is now in flight
  useRunbook.getState().closeRunbook();
  finish(loaded("a b!", 2));
  await p;
  expect(useRunbook.getState().open).toBeNull();
  expect(useRunbook.getState().saveError).toBeNull();
});

test("a save error after the runbook was swapped is discarded", async () => {
  let fail: (e: string) => void = () => {};
  save.mockImplementation(() => new Promise<LoadedRunbook>((_r, rej) => (fail = rej)));
  const p = useRunbook.getState().applyEdit((t) => t + "!");
  await new Promise((r) => setTimeout(r, 0)); // the save is now in flight
  useRunbook.setState({ open: { ...loaded("other", 7), slug: "other" } });
  fail("This runbook changed on disk. Reopen it to see the changes.");
  await p;
  expect(useRunbook.getState().open?.slug).toBe("other");
  expect(useRunbook.getState().saveError).toBeNull();
});

test("a move or delete clears Done and Failed, because statuses are keyed by index", async () => {
  useRunbook.setState({ stepStatus: { 0: "done", 1: "failed", 2: "running" } });
  save.mockResolvedValueOnce(loaded("b a", 2));
  await useRunbook.getState().applyEdit((t) => t.split(" ").reverse().join(" "), { structural: true });
  expect(useRunbook.getState().stepStatus).toEqual({ 2: "running" });
});

test("a plain edit keeps the statuses, and a failed structural save does too", async () => {
  useRunbook.setState({ stepStatus: { 0: "done", 1: "failed" } });
  save.mockResolvedValueOnce(loaded("a b!", 2));
  await useRunbook.getState().applyEdit((t) => t + "!");
  expect(useRunbook.getState().stepStatus).toEqual({ 0: "done", 1: "failed" });
  save.mockRejectedValueOnce("nope");
  await useRunbook.getState().applyEdit((t) => t + "?", { structural: true });
  expect(useRunbook.getState().stepStatus).toEqual({ 0: "done", 1: "failed" });
});

test("onSaved fires on a successful save only", async () => {
  const saved = vi.fn();
  useRunbook.getState().setOnSaved(saved);
  save.mockResolvedValueOnce(loaded("a b!", 2));
  await useRunbook.getState().applyEdit((t) => t + "!");
  expect(saved).toHaveBeenCalledTimes(1);
  save.mockRejectedValueOnce("nope");
  await useRunbook.getState().applyEdit((t) => t + "?");
  await useRunbook.getState().applyEdit((t) => t);
  expect(saved).toHaveBeenCalledTimes(1);
  useRunbook.getState().setOnSaved(null);
});

test("an edit queued for one runbook is skipped when another is open when it runs", async () => {
  let finish: (v: LoadedRunbook) => void = () => {};
  save.mockImplementationOnce(() => new Promise<LoadedRunbook>((r) => (finish = r)));
  const first = useRunbook.getState().applyEdit((t) => t + "1");
  await new Promise((r) => setTimeout(r, 0)); // the first save is now in flight
  const second = useRunbook.getState().applyEdit((t) => t + "2"); // queued for "r"
  useRunbook.setState({ open: { ...loaded("other", 7), slug: "other" } });
  finish(loaded("a b1", 2));
  await Promise.all([first, second]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.text).toBe("other");
});

test("an edit queued with no runbook open does nothing once one opens", async () => {
  let finish: (v: LoadedRunbook) => void = () => {};
  save.mockImplementationOnce(() => new Promise<LoadedRunbook>((r) => (finish = r)));
  const first = useRunbook.getState().applyEdit((t) => t + "1");
  await new Promise((r) => setTimeout(r, 0));
  useRunbook.getState().closeRunbook();
  const second = useRunbook.getState().applyEdit((t) => t + "2"); // queued with nothing open
  useRunbook.setState({ open: { ...loaded("fresh", 9), slug: "new" } });
  finish(loaded("a b1", 2));
  await Promise.all([first, second]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(useRunbook.getState().open?.text).toBe("fresh");
});
