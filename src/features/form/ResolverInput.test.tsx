import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type { Context, ParamSchema, ResolveResult } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { Field } from "./Field";
import { AUTOFOCUS_FLAG } from "./ResolverInput";

let result: ResolveResult = { options: [] };
const resolve = vi.fn((_id: string, _cmd: string | null, _fresh: boolean) => Promise.resolve(result));
vi.mock("../../lib/ipc", () => ({
  ipc: { resolve: (id: string, cmd: string | null, fresh: boolean) => resolve(id, cmd, fresh) },
}));

const param: ParamSchema = {
  name: "--resource-group", aliases: ["-g"], type: "string", required: true,
  help: "Name of resource group.", resolver: "resource-group",
};

function Harness({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <Field param={param} value={value} commandId="az group delete" onChange={(v) => setValue(String(v))} />
      <output data-testid="value">{value}</output>
    </>
  );
}

const ctx = (id: string): Context => ({
  id, name: id, production: false, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0,
});
const combo = () => screen.getByRole("combobox", { name: "Resource group" });
/** The one polite live region that announces loading, empty and error states. */
const live = () => {
  const el = document.querySelector<HTMLElement>('[aria-live="polite"]');
  if (!el) throw new Error("no live region");
  return el;
};

beforeEach(() => {
  resolve.mockClear();
  result = { options: [{ value: "rg-a" }, { value: "rg-b", label: "Bravo" }, { value: "rg-c" }] };
  useBridge.setState({ activeContext: ctx("c1") });
});

test("nothing loads until you open the field, then options show with the flag name beside the label", async () => {
  render(<Harness />);
  expect(resolve).not.toHaveBeenCalled();
  expect(screen.getByText("--resource-group")).toBeInTheDocument();
  await userEvent.click(combo());
  expect(await screen.findByRole("option", { name: /rg-a/ })).toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith("resource-group", "az group delete", false);
  // A label shows with its value when they differ.
  const bravo = screen.getByRole("option", { name: /Bravo/ });
  expect(bravo).toHaveTextContent("rg-b");
});

test("the focus the form gives a newly picked command does not load", async () => {
  render(<Harness />);
  const input = combo();
  act(() => {
    input.dataset[AUTOFOCUS_FLAG] = "1";
    input.focus();
  });
  expect(input).toHaveFocus();
  expect(resolve).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowDown}");
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("listbox")).toBeInTheDocument();
});

test("typing filters the options, and any value can be typed", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  await userEvent.type(combo(), "bra");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await userEvent.clear(combo());
  await userEvent.type(combo(), "rg-not-listed");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(screen.queryByText("Nothing found. Type a value.")).not.toBeInTheDocument();
  expect(combo()).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByTestId("value")).toHaveTextContent("rg-not-listed");
});

test("Up and Down move, Enter picks, Esc closes", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("listbox");
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  const bravo = screen.getByRole("option", { name: /Bravo/ });
  expect(bravo).toHaveAttribute("aria-selected", "true");
  expect(combo()).toHaveAttribute("aria-activedescendant", bravo.id);
  await userEvent.keyboard("{ArrowUp}");
  expect(screen.getByRole("option", { name: /rg-a/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(screen.getByTestId("value")).toHaveTextContent("rg-b");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  expect(await screen.findByRole("listbox")).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
});

test("loading shows a quiet skeleton row", async () => {
  let release: (r: ResolveResult) => void = () => {};
  resolve.mockImplementationOnce(() => new Promise<ResolveResult>((r) => { release = r; }));
  render(<Harness />);
  expect(live()).toHaveTextContent("");
  await userEvent.click(combo());
  await waitFor(() => expect(live()).toHaveTextContent("Loading options"));
  expect(combo()).toHaveAttribute("aria-busy", "true");
  // The loading popup is visible, so the combobox says it's expanded and what it controls.
  expect(combo()).toHaveAttribute("aria-expanded", "true");
  const controls = combo().getAttribute("aria-controls");
  expect(controls).toBeTruthy();
  expect(document.getElementById(controls ?? "")).toBeInTheDocument();
  await act(async () => release({ options: [{ value: "rg-z" }] }));
  expect(await screen.findByRole("option", { name: /rg-z/ })).toBeInTheDocument();
  expect(live()).toHaveTextContent("");
});

test("an error shows inline with a Retry that skips the cache", async () => {
  result = { options: [], error: "az is not installed" };
  render(<Harness />);
  await userEvent.click(combo());
  await waitFor(() => expect(live()).toHaveTextContent("Couldn't load: az is not installed"));
  expect(screen.getAllByText("Couldn't load: az is not installed").length).toBeGreaterThan(0);
  result = { options: [{ value: "rg-a" }] };
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("resource-group", "az group delete", true));
  expect(await screen.findByRole("option", { name: /rg-a/ })).toBeInTheDocument();
  expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
  expect(live()).toHaveTextContent("");
});

test("an IPC failure is shown the same way", async () => {
  resolve.mockImplementationOnce(() => Promise.reject("boom"));
  render(<Harness />);
  await userEvent.click(combo());
  await waitFor(() => expect(live()).toHaveTextContent("Couldn't load: boom"));
});

test("an empty list says so and still takes typing", async () => {
  result = { options: [] };
  render(<Harness />);
  await userEvent.click(combo());
  await waitFor(() => expect(live()).toHaveTextContent("Nothing found. Type a value."));
  expect(screen.getAllByText("Nothing found. Type a value.").length).toBeGreaterThan(0);
  expect(combo()).toHaveAttribute("aria-expanded", "true");
  await userEvent.type(combo(), "rg-x");
  expect(screen.getByTestId("value")).toHaveTextContent("rg-x");
});

test("refresh reloads past the cache", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  await userEvent.click(screen.getByRole("button", { name: "Refresh Resource group list" }));
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("resource-group", "az group delete", true));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(combo()).toHaveFocus();
});

test("a context switch drops the loaded list", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  act(() => useBridge.setState({ activeContext: ctx("c2") }));
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await userEvent.click(combo());
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
});

test("an answer that arrives after a context switch is dropped, and the next open reloads", async () => {
  let release: (r: ResolveResult) => void = () => {};
  resolve.mockImplementationOnce(() => new Promise<ResolveResult>((r) => { release = r; }));
  render(<Harness />);
  await userEvent.click(combo());
  expect(await screen.findByText("Loading options")).toBeInTheDocument();
  // The switch and the old context's answer land together, before React re-renders.
  await act(async () => {
    useBridge.setState({ activeContext: ctx("c2") });
    release({ options: [{ value: "rg-old-tenant" }] });
  });
  expect(screen.queryByRole("option", { name: /rg-old-tenant/ })).not.toBeInTheDocument();
  result = { options: [{ value: "rg-new-tenant" }] };
  await userEvent.click(combo());
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("option", { name: /rg-new-tenant/ })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: /rg-old-tenant/ })).not.toBeInTheDocument();
});

test("a pre-filled value still lists every option when you open the field", async () => {
  render(<Harness initial="rg-b" />);
  await userEvent.click(combo());
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
});

test("a pre-filled value that matches nothing still lists every option on open", async () => {
  render(<Harness initial="rg-from-another-tenant" />);
  await userEvent.click(combo());
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
});

test("after a pick, reopening lists every option, and typing then filters", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await userEvent.click(await screen.findByRole("option", { name: /rg-c/ }));
  expect(screen.getByTestId("value")).toHaveTextContent("rg-c");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
  await userEvent.keyboard("{Backspace}{Backspace}{Backspace}{Backspace}a");
  expect(screen.getByTestId("value")).toHaveTextContent("a");
  // "a" matches rg-a and Bravo (rg-b), not rg-c.
  expect(screen.getAllByRole("option")).toHaveLength(2);
});

test("each refresh button is named for its field", async () => {
  render(<Harness />);
  expect(screen.getByRole("button", { name: "Refresh Resource group list" })).toBeInTheDocument();
});
