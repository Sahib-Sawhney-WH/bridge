import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CommandForm, runCurrentCommand } from "./CommandForm";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

const schema = fixture as CommandSchema;

beforeEach(() => {
  run.mockClear();
  useBridge.setState({ command: schema, values: {}, run: null });
});

test("shows plain-English labels next to flag names", () => {
  render(<CommandForm />);
  expect(screen.getByLabelText("Vault name")).toBeInTheDocument();
  expect(screen.getByText("--vault-name")).toBeInTheDocument();
});

test("optional params sit under More options", async () => {
  render(<CommandForm />);
  expect(screen.queryByLabelText("Tags")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /More options/ }));
  expect(screen.getByLabelText("Tags")).toBeInTheDocument();
});

test("preview updates live and masks secrets", async () => {
  render(<CommandForm />);
  await userEvent.type(screen.getByLabelText("Name"), "sql-conn");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv-prod");
  await userEvent.click(screen.getByRole("button", { name: /More options/ }));
  await userEvent.type(screen.getByLabelText("Value"), "hunter2");
  const preview = screen.getByLabelText("Command preview");
  expect(preview).toHaveTextContent("az keyvault secret set --name sql-conn --vault-name kv-prod --value ••••");
  expect(preview).not.toHaveTextContent("hunter2");
});

test("Run is blocked with a reason until required fields are filled", async () => {
  render(<CommandForm />);
  const runButton = screen.getByRole("button", { name: /Run/ });
  expect(runButton).toBeDisabled();
  expect(screen.getByText("Name: Enter a value for Name.")).toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Name"), "s");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv");
  expect(runButton).toBeEnabled();
  await userEvent.click(runButton);
  expect(run).toHaveBeenCalledWith(
    ["az", "keyvault", "secret", "set", "--name", "s", "--vault-name", "kv"],
    "az keyvault secret set --name s --vault-name kv",
    { commandId: "az keyvault secret set" },
  );
});

test("an example fills the form but does not run it", async () => {
  render(<CommandForm />);
  await userEvent.click(screen.getByRole("button", { name: /Examples/ }));
  await userEvent.click(screen.getByRole("button", { name: "Use this example" }));
  expect(screen.getByLabelText("Vault name")).toHaveValue("Contoso");
  expect(run).not.toHaveBeenCalled();
});

test("Copy leaves the secret out of the clipboard", async () => {
  const user = userEvent.setup();
  render(<CommandForm />);
  act(() => {
    useBridge.getState().setValue("--name", "n");
    useBridge.getState().setValue("--vault-name", "kv");
    useBridge.getState().setValue("--value", "hunter2");
  });
  await user.click(screen.getByRole("button", { name: /Copy/ }));
  const text = await navigator.clipboard.readText();
  expect(text).toContain("'<secret>'");
  expect(text).not.toContain("hunter2");
  expect(run).not.toHaveBeenCalled();
});

test("selecting a command focuses its first field", async () => {
  useBridge.setState({ command: null, values: {} });
  render(<CommandForm />);
  act(() => useBridge.getState().selectCommand(schema));
  await waitFor(() => expect(screen.getByLabelText("Name")).toHaveFocus());
  expect(run).not.toHaveBeenCalled();
});

test("runCurrentCommand does nothing while the palette is open", () => {
  act(() => {
    useBridge.setState({ values: { "--name": "s", "--vault-name": "kv" }, paletteOpen: true });
  });
  runCurrentCommand();
  expect(run).not.toHaveBeenCalled();
  act(() => useBridge.setState({ paletteOpen: false }));
  runCurrentCommand();
  expect(run).toHaveBeenCalledTimes(1);
});
