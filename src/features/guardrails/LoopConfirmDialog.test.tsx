import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Confirm, useBridge } from "../../lib/store";
import { LoopConfirmDialog } from "./LoopConfirmDialog";

type Loop = Extract<Confirm, { kind: "loop" }>;

const displays = Array.from({ length: 12 }, (_, k) => `pac admin assign-user --user u${k + 1}@fabrikam.example`);

function arm(production: boolean, onConfirm = vi.fn()): Loop {
  const c: Loop = { kind: "loop", production, title: "Run step 3 once for each of 12 items", count: 12, displays, onConfirm };
  useBridge.setState({ ...useBridge.getInitialState(), confirm: c });
  return c;
}

const runButton = () => screen.getByRole("button", { name: "Run" });

test("in PROD, Run stays disabled until the item count is typed", async () => {
  const user = userEvent.setup();
  const c = arm(true);
  render(<LoopConfirmDialog />);
  expect(screen.getByText("PROD")).toBeInTheDocument();
  expect(screen.getByText("Run step 3 once for each of 12 items")).toBeInTheDocument();
  const list = screen.getByRole("list", { name: "Items" });
  for (const d of displays) expect(within(list).getByText(d)).toBeInTheDocument();
  const input = screen.getByLabelText("Type 12 (the number of items) to confirm");
  expect(runButton()).toBeDisabled();
  await user.type(input, "012");
  expect(runButton()).toBeDisabled();
  await user.clear(input);
  await user.type(input, "11");
  expect(runButton()).toBeDisabled();
  await user.clear(input);
  await user.type(input, "12");
  expect(runButton()).toBeEnabled();
  await user.click(runButton());
  expect(useBridge.getState().confirm).toBeNull();
  expect(c.onConfirm).toHaveBeenCalledTimes(1);
});

test("outside PROD, Run is enabled and lists every item", async () => {
  const user = userEvent.setup();
  const c = arm(false);
  render(<LoopConfirmDialog />);
  expect(screen.queryByText("PROD")).not.toBeInTheDocument();
  expect(screen.getByText("This is a high-risk step. Check every item before you run it.")).toBeInTheDocument();
  expect(within(screen.getByRole("list", { name: "Items" })).getAllByRole("listitem")).toHaveLength(12);
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(runButton()).toBeEnabled();
  await user.click(runButton());
  expect(c.onConfirm).toHaveBeenCalledTimes(1);
  expect(useBridge.getState().confirm).toBeNull();
});

test("Cancel clears the confirm and runs nothing", async () => {
  const user = userEvent.setup();
  const c = arm(false);
  render(<LoopConfirmDialog />);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(useBridge.getState().confirm).toBeNull();
  expect(c.onConfirm).not.toHaveBeenCalled();
});
