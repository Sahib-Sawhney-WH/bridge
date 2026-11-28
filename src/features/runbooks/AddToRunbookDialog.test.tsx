import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse } from "yaml";
import type { LoadedRunbook, RunbookFile } from "../../lib/schema";
import { AddToRunbookDialog } from "./AddToRunbookDialog";
import { type Capture, planCapture } from "./capture";
import { useRunbook } from "./store";
import { addStep } from "./yamlEdit";

const m = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), save: vi.fn(), create: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    listRunbooks: () => m.list(),
    getRunbook: (...a: unknown[]) => m.get(...a),
    saveRunbook: (...a: unknown[]) => m.save(...a),
    createRunbook: (...a: unknown[]) => m.create(...a),
  },
}));

const TEXT = '# keep me\nname: R\nsteps:\n  - title: One\n    argv: [ "az", "group", "list" ]\n';
const capture: Capture = {
  title: "Save a secret",
  argv: ["az", "keyvault", "secret", "set", "--value", "${value}"],
  variables: { value: { label: "Value", secret: true } },
};
const file = (name: string, steps: number): RunbookFile => ({
  name,
  variables: {},
  steps: Array.from({ length: steps }, (_, i) => ({ title: `S${i}`, argv: ["az", "group", "list"] })),
});
const loaded = (text: string, modified: number, rb = file("R", 1)): LoadedRunbook => ({
  slug: "r",
  text,
  runbook: rb,
  steps: [],
  warnings: [],
  modified,
});

function mount() {
  const client = new QueryClient();
  const spy = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <AddToRunbookDialog />
    </QueryClientProvider>,
  );
  return spy;
}

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.list.mockResolvedValue({ runbooks: [{ slug: "r", name: "R", stepCount: 1, hasHighRisk: false }], skipped: [] });
  useRunbook.setState({ pending: null, open: null, saveError: null, values: {} });
});

test("picking a runbook appends the step and confirms", async () => {
  const l = loaded(TEXT, 10);
  m.get.mockResolvedValue(l);
  m.save.mockImplementation((_s: string, text: string) => Promise.resolve(loaded(text, 11, file("R", 2))));
  const spy = mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: /^R/ }));
  const expected = addStep(l.text, planCapture(l.runbook, capture));
  await waitFor(() => expect(m.save).toHaveBeenCalledWith("r", expected, 10));
  expect(expected).toContain("# keep me");
  expect(await screen.findByText("Added to R as step 2.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Done" })).toHaveFocus();
  expect(spy).toHaveBeenCalledWith({ queryKey: ["runbooks"] });
});

test("New runbook creates and adds", async () => {
  const made = { ...loaded("name: Ops\nsteps: []\n", 1, { name: "Ops", variables: {}, steps: [] }), slug: "ops" };
  m.create.mockResolvedValue(made);
  m.save.mockImplementation((_s: string, text: string) => Promise.resolve({ ...loaded(text, 2, file("Ops", 1)), slug: "ops" }));
  mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: "New runbook…" }));
  await userEvent.type(screen.getByLabelText("Name"), "Ops");
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(m.create).toHaveBeenCalledWith("Ops"));
  await waitFor(() => expect(m.save).toHaveBeenCalled());
  const [slug, text, expected] = m.save.mock.calls[0] as [string, string, number];
  expect([slug, expected]).toEqual(["ops", 1]);
  expect((parse(text) as RunbookFile).steps).toHaveLength(1);
  expect(await screen.findByText("Added to Ops as step 1.")).toBeInTheDocument();
});

test("the open runbook is edited through the store so its view stays current", async () => {
  const l = loaded(TEXT, 10);
  useRunbook.setState({ open: l });
  m.save.mockImplementation((_s: string, text: string) => Promise.resolve(loaded(text, 11, file("R", 2))));
  const saved = vi.fn();
  useRunbook.getState().setOnSaved(saved);
  mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: /^R/ }));
  expect(await screen.findByText("Added to R as step 2.")).toBeInTheDocument();
  expect(m.get).not.toHaveBeenCalled();
  expect(m.save).toHaveBeenCalledWith("r", addStep(l.text, planCapture(l.runbook, capture)), 10);
  expect(useRunbook.getState().open?.modified).toBe(11);
  expect(saved).toHaveBeenCalledTimes(1);
});

test("a stale save shows its message and keeps the dialog open", async () => {
  m.get.mockResolvedValue(loaded(TEXT, 10));
  m.save.mockRejectedValue("This runbook changed on disk. Reopen it to see the changes.");
  mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: /^R/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This runbook changed on disk. Reopen it to see the changes.");
  expect(useRunbook.getState().pending).not.toBeNull();
});

test("a stale save on the open runbook shows its message too", async () => {
  useRunbook.setState({ open: loaded(TEXT, 10) });
  m.save.mockRejectedValue("This runbook changed on disk. Reopen it to see the changes.");
  mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: /^R/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This runbook changed on disk.");
  expect(m.save).toHaveBeenCalledTimes(1);
});

test("adding to the open runbook fails when another runbook replaces it first", async () => {
  useRunbook.setState({ open: loaded(TEXT, 10) });
  let finish: (v: LoadedRunbook) => void = () => {};
  m.save.mockImplementationOnce(() => new Promise<LoadedRunbook>((r) => (finish = r)));
  // An earlier edit is still saving, so the dialog's edit waits in the queue.
  const earlier = useRunbook.getState().applyEdit((t) => t + "# earlier\n");
  mount();
  act(() => useRunbook.getState().startCapture(capture));
  await userEvent.click(await screen.findByRole("button", { name: /^R/ }));
  act(() => useRunbook.setState({ open: { ...loaded("name: Other\nsteps: []\n", 3, file("Other", 0)), slug: "other" } }));
  await act(async () => {
    finish(loaded(TEXT, 11));
    await earlier;
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("The runbook was closed.");
  expect(screen.queryByText(/^Added to/)).not.toBeInTheDocument();
  expect(m.save).toHaveBeenCalledTimes(1);
});

test("hides read-only library runbooks and passes libraryId for writable libraries", async () => {
  m.list.mockResolvedValue({
    runbooks: [
      { slug: "ops", name: "Org Ops", stepCount: 1, hasHighRisk: false, libraryId: "policy:abc", libraryName: "Org", readOnly: true },
      { slug: "ops", name: "Team Ops", stepCount: 1, hasHighRisk: false, libraryId: "user:1", libraryName: "Team", readOnly: false },
    ],
    skipped: [],
  });
  const libLoaded: LoadedRunbook = { ...loaded(TEXT, 5), slug: "ops", libraryId: "user:1", libraryName: "Team", readOnly: false };
  m.get.mockResolvedValue(libLoaded);
  m.save.mockResolvedValue({ ...libLoaded, modified: 6, runbook: file("Team Ops", 2) });
  mount();
  act(() => useRunbook.getState().startCapture(capture));

  expect(await screen.findByRole("button", { name: /Team Ops/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Org Ops/ })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: /Team Ops/ }));
  expect(m.get).toHaveBeenCalledWith("ops", "user:1");
  expect(m.save).toHaveBeenCalledWith("ops", expect.any(String), 5, "user:1");
  expect(await screen.findByText("Added to Team Ops as step 2.")).toBeInTheDocument();
});
