import { act, fireEvent, render, screen } from "@testing-library/react";
import { useBridge } from "../../lib/store";
import { StatusStrip } from "./StatusStrip";

const cancel = vi.fn((_runId: string) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({ ipc: { cancelRun: (id: string) => cancel(id) } }));

const base = { runId: "r1", display: "az group list", commandId: "az group list", startedAt: Date.now() };

beforeEach(() => cancel.mockClear());

test("idle shows the active shell label and platform shortcut", () => {
  useBridge.setState({ run: null, shellLabel: "Windows PowerShell" });
  render(<StatusStrip />);
  expect(screen.getByText("Windows PowerShell")).toBeInTheDocument();
  expect(screen.getByText("Type here, or press Ctrl K to find a command")).toBeInTheDocument();
  act(() => useBridge.setState({ shellLabel: "zsh" }));
  expect(screen.getByText("zsh")).toBeInTheDocument();
});

test("running shows Stop", () => {
  useBridge.setState({ run: { ...base, status: "running" } });
  render(<StatusStrip />);
  expect(screen.getByText(/Running/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(cancel).toHaveBeenCalledWith("r1");
});

test("success and failure", () => {
  useBridge.setState({ run: { ...base, status: "done", exitCode: 0, durationMs: 1830 } });
  render(<StatusStrip />);
  expect(screen.getByText("Done in 1.8 s")).toBeInTheDocument();
  act(() => useBridge.setState({ run: { ...base, status: "done", exitCode: 3, durationMs: 400 } }));
  expect(screen.getByText("Exited with code 3 after 400 ms")).toBeInTheDocument();
});

test("spawn failure", () => {
  useBridge.setState({ run: { ...base, status: "failed", error: "az is not installed" } });
  render(<StatusStrip />);
  expect(screen.getByText("az is not installed")).toBeInTheDocument();
});

test("the ticking timer is hidden from the live region", () => {
  useBridge.setState({ run: { ...base, status: "running" } });
  render(<StatusStrip />);
  expect(screen.getByRole("status")).toContainElement(screen.getByTestId("elapsed"));
  expect(screen.getByTestId("elapsed")).toHaveAttribute("aria-hidden", "true");
});
