import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ResultsTable } from "./ResultsTable";
import { buildTable, type ResultTable } from "./table";

const groups = [
  { name: "rg-data", location: "northeurope", properties: { provisioningState: "Succeeded" }, count: 10 },
  { name: "rg-web", location: "westeurope", properties: { provisioningState: "Succeeded" }, count: 2 },
  { name: "rg-app", location: "eastus", properties: { provisioningState: "Deleting" }, count: 33, managedBy: null },
];
const table = (objects: Record<string, unknown>[] = groups): ResultTable => ({ runId: "r1", ...buildTable(objects) });

const writeText = vi.fn((_text: string) => Promise.resolve());
beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

const grid = () => screen.getByRole("grid", { name: "Results" });
const bodyRows = () => within(grid()).getAllByRole("row").slice(1);
const column = (i: number) => bodyRows().map((r) => within(r).getAllByRole("gridcell")[i]!.textContent);
const header = (name: string) => screen.getByRole("columnheader", { name });

test("renders a real table with flattened columns and a row count", () => {
  render(<ResultsTable table={table()} />);
  expect(grid().tagName).toBe("TABLE");
  expect(within(grid()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
    "name", "location", "properties.provisioningState", "count", "managedBy",
  ]);
  expect(screen.getByText("3 rows")).toBeInTheDocument();
  expect(column(4)).toEqual(["", "", ""]);
});

test("a header click cycles ascending, descending and the output order", () => {
  render(<ResultsTable table={table()} />);
  const sortName = () => fireEvent.click(within(header("name")).getByRole("button"));
  sortName();
  expect(header("name")).toHaveAttribute("aria-sort", "ascending");
  expect(column(0)).toEqual(["rg-app", "rg-data", "rg-web"]);
  sortName();
  expect(header("name")).toHaveAttribute("aria-sort", "descending");
  expect(column(0)).toEqual(["rg-web", "rg-data", "rg-app"]);
  sortName();
  expect(header("name")).not.toHaveAttribute("aria-sort");
  expect(column(0)).toEqual(["rg-data", "rg-web", "rg-app"]);
  expect(header("location")).not.toHaveAttribute("aria-sort");
});

test("numbers sort as numbers", () => {
  render(<ResultsTable table={table()} />);
  fireEvent.click(within(header("count")).getByRole("button"));
  expect(column(3)).toEqual(["2", "10", "33"]);
});

test("the filter matches any cell and says how many match", async () => {
  render(<ResultsTable table={table()} />);
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "NORTH" } });
  expect(await screen.findByText("1 of 3 rows")).toBeInTheDocument();
  expect(column(0)).toEqual(["rg-data"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "nothing-like-this" } });
  expect(await screen.findByText("No rows match “nothing-like-this”.")).toBeInTheDocument();
});

test("rendering stops at 5,000 rows with a notice", () => {
  render(<ResultsTable table={table(Array.from({ length: 5001 }, (_, i) => ({ n: i })))} />);
  expect(bodyRows()).toHaveLength(5000);
  expect(screen.getByText("Showing 5,000 of 5,001 rows. Filter to narrow them down.")).toBeInTheDocument();
}, 30_000);

test("an empty list says so", () => {
  render(<ResultsTable table={table([])} />);
  expect(screen.getByText("The command returned an empty list.")).toBeInTheDocument();
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
});

test("Copy as CSV copies every filtered, sorted row", async () => {
  render(<ResultsTable table={table()} />);
  fireEvent.click(within(header("name")).getByRole("button"));
  fireEvent.click(screen.getByRole("button", { name: "Copy as CSV" }));
  expect(writeText).toHaveBeenCalledWith(
    "name,location,properties.provisioningState,count,managedBy\r\n" +
      "rg-app,eastus,Deleting,33,\r\nrg-data,northeurope,Succeeded,10,\r\nrg-web,westeurope,Succeeded,2,",
  );
  expect(await screen.findByText("Copied 3 rows as CSV.")).toBeInTheDocument();
});

test("a copy the clipboard refuses says so instead of throwing", async () => {
  writeText.mockImplementationOnce(() => Promise.reject(new Error("denied")));
  render(<ResultsTable table={table()} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy as CSV" }));
  expect(await screen.findByText("Couldn't copy.")).toBeInTheDocument();
});

test("Copy cell says so when the clipboard refuses the cell", async () => {
  writeText.mockImplementationOnce(() => Promise.reject(new Error("denied")));
  render(<ResultsTable table={table()} />);
  expect(screen.queryByText("Couldn't copy.")).not.toBeInTheDocument();
  act(() => within(bodyRows()[0]!).getAllByRole("gridcell")[1]!.focus());
  fireEvent.click(screen.getByRole("button", { name: "Copy cell" }));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith("northeurope");
  expect(await screen.findByText("Couldn't copy.")).toBeInTheDocument();
});

test("Copy cell copies the focused cell; arrows move and Ctrl+C copies", async () => {
  render(<ResultsTable table={table()} />);
  const location = within(bodyRows()[0]!).getAllByRole("gridcell")[1]!;
  expect(location).toHaveAttribute("tabindex", "-1");
  act(() => location.focus());
  expect(location).toHaveAttribute("tabindex", "0");
  fireEvent.click(screen.getByRole("button", { name: "Copy cell" }));
  expect(writeText).toHaveBeenLastCalledWith("northeurope");
  expect(await screen.findByText("Cell copied.")).toBeInTheDocument();
  fireEvent.keyDown(location, { key: "ArrowDown" });
  expect(document.activeElement).toHaveTextContent("westeurope");
  fireEvent.keyDown(document.activeElement!, { key: "c", ctrlKey: true });
  expect(writeText).toHaveBeenLastCalledWith("westeurope");
  await act(async () => {}); // let the copy's announcement settle
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toHaveAttribute("data-cell", "1:4");
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toHaveAttribute("data-cell", "1:0");
  expect(document.activeElement).toHaveTextContent("rg-web");
});

const secrets = [
  { name: "app", password: "pw1", properties: { password: "pw2", note: "ok" } },
  { name: "web", password: "pw3", properties: { password: "pw4", note: "fine" } },
];

test("masked columns show the mask and never reach filter, copy or CSV", async () => {
  render(<ResultsTable table={table(secrets)} masked={["password", "properties.password"]} />);
  expect(document.body.textContent).not.toMatch(/pw\d/);
  expect(column(1)).toEqual(["••••", "••••"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "pw1" } });
  await waitFor(() => expect(screen.getByText(/No rows match/)).toBeInTheDocument());
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "" } });
  const cell = within(bodyRows()[0]!).getAllByRole("gridcell")[1]!;
  act(() => cell.focus());
  fireEvent.click(screen.getByRole("button", { name: /Copy cell/ }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("••••"));
  fireEvent.click(screen.getByRole("button", { name: /Copy as CSV/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
  const csv = writeText.mock.calls[1]![0];
  expect(csv).toContain("••••");
  expect(csv).not.toMatch(/pw\d/);
  expect(csv).toContain("ok");
});

test("Use this in later steps names the active column", () => {
  const onKeep = vi.fn();
  render(<ResultsTable table={table([{ EnvironmentId: "e1", Name: "dev" }])} onKeep={onKeep} />);
  const cell = within(bodyRows()[0]!).getAllByRole("gridcell")[0]!;
  act(() => cell.focus());
  fireEvent.click(screen.getByRole("button", { name: "Use this in later steps" }));
  expect(onKeep).toHaveBeenCalledWith("EnvironmentId");
});

test("there is no keep button without onKeep", () => {
  render(<ResultsTable table={table()} />);
  expect(screen.queryByRole("button", { name: "Use this in later steps" })).not.toBeInTheDocument();
});
