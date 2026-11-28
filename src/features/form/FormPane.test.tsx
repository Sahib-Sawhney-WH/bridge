import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { LoadedRunbook } from "../../lib/schema";
import { useRunbook } from "../runbooks/store";
import { FormPane } from "./FormPane";

vi.mock("../../lib/ipc", () => ({
  ipc: { searchIndex: () => Promise.resolve([]), listHistory: () => Promise.resolve([]) },
}));

const loaded: LoadedRunbook = {
  slug: "r",
  text: "name: R\nsteps: []\n",
  runbook: { name: "R", variables: {}, steps: [] },
  steps: [],
  warnings: ["Step 1: az foo bar isn't in the az catalog."],
  modified: 1,
};

test("an open runbook replaces the form until it is closed", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FormPane />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("region", { name: "Command form" })).toBeInTheDocument();
  act(() => useRunbook.setState({ open: loaded }));
  expect(screen.getByRole("region", { name: "Runbook" })).toBeInTheDocument();
  expect(screen.getByText("Step 1: az foo bar isn't in the az catalog.")).toBeInTheDocument();
  act(() => useRunbook.getState().closeRunbook());
  expect(screen.getByRole("region", { name: "Command form" })).toBeInTheDocument();
});
