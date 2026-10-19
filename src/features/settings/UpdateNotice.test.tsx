import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ipc } from "../../lib/ipc";
import type { UpdateInfo } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { useRunbook } from "../runbooks/store";
import { UpdateNotice } from "./UpdateNotice";

const status = vi.hoisted(() => ({ current: null as UpdateInfo | null }));

vi.mock("../../lib/ipc", () => ({
  ipc: {
    updateStatus: vi.fn(() => Promise.resolve(status.current)),
    installUpdate: vi.fn(() => Promise.resolve()),
  },
}));

const mocked = ipc as unknown as {
  updateStatus: ReturnType<typeof vi.fn>;
  installUpdate: ReturnType<typeof vi.fn>;
};

function Notice() {
  return <UpdateNotice />;
}
function render(ui: React.ReactElement) {
  return rtlRender(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  mocked.installUpdate.mockReset();
  mocked.installUpdate.mockResolvedValue(undefined);
  useBridge.setState({ run: null });
  useRunbook.setState({ runAllState: null });
});

test("hidden without an update", async () => {
  status.current = null;
  render(<Notice />);
  await waitFor(() => expect(ipc.updateStatus).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: /Update available/ })).toBeNull();
});

test("installs only on click, never during a run", async () => {
  status.current = { version: "0.2.0", notes: null };
  useBridge.setState({ run: { runId: "r", status: "running", display: "az group list", startedAt: Date.now() } as never });
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeDisabled();
  expect(screen.getByText("Wait for the current run to finish, then install.")).toBeInTheDocument();
  expect(ipc.installUpdate).not.toHaveBeenCalled();
  act(() => useBridge.setState({ run: null }));
  await userEvent.click(screen.getByRole("button", { name: "Install and restart" }));
  expect(ipc.installUpdate).toHaveBeenCalledTimes(1);
});

test("a runbook Run all blocks the install between steps too", async () => {
  status.current = { version: "0.2.0", notes: null };
  // Between steps no single run is active, but Run all is still going.
  useRunbook.setState({ runAllState: { step: 2, stopping: false, message: null } });
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeDisabled();
  expect(screen.getByText("Wait for the current run to finish, then install.")).toBeInTheDocument();
  // A finished Run all keeps its message and no longer blocks.
  act(() => useRunbook.setState({ runAllState: { step: 3, stopping: false, message: "All 3 steps finished." } }));
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();
});

test("says the terminal session closes too", async () => {
  status.current = { version: "0.2.0", notes: null };
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  expect(screen.getByText("Bridge 0.2.0 is ready. Installing it closes Bridge, including the terminal session, and opens the new version.")).toBeInTheDocument();
});

test("a refused install re-reads the status, so an update that no longer applies goes away", async () => {
  status.current = { version: "0.2.0", notes: null };
  // The backend refuses and forgets the update (policy turned updates off after the check).
  mocked.installUpdate.mockImplementationOnce(() => {
    status.current = null;
    return Promise.reject("Updates are turned off.");
  });
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  await userEvent.click(screen.getByRole("button", { name: "Install and restart" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Update available: 0.2.0" })).toBeNull());
});

test("an install error shows inline", async () => {
  status.current = { version: "0.2.0", notes: null };
  mocked.installUpdate.mockRejectedValueOnce("Wait for the current run to finish, then install.");
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  await userEvent.click(screen.getByRole("button", { name: "Install and restart" }));
  expect(await screen.findByText("Wait for the current run to finish, then install.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();
});
