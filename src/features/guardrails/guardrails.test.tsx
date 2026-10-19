import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { BuiltCommand } from "../../lib/argv";
import type { CommandSchema, Context, Gate } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CommandForm } from "../form/CommandForm";
import { ConfirmDialog } from "./ConfirmDialog";
import { RiskTag } from "./RiskTag";

// Spied, and optionally passed through to the real runInTerminal so the failRun path runs.
let realRun = false;
const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../terminal/runInTerminal")>();
  return {
    runInTerminal: (...a: Parameters<typeof actual.runInTerminal>) => {
      void run(...a);
      return realRun ? actual.runInTerminal(...a) : Promise.resolve();
    },
  };
});

let gate: Gate = { kind: "none" };
const runGate = vi.fn((_id: string | null, _argv: string[]) => Promise.resolve(gate));
const runCommand = vi.fn((..._a: unknown[]) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({
  ipc: {
    runGate: (id: string | null, argv: string[]) => runGate(id, argv),
    runCommand: (...a: unknown[]) => runCommand(...a),
  },
}));

const schema = fixture as CommandSchema;
const contoso: Context = {
  id: "c1", name: "Contoso", production: true, azConfigDir: "C:/x", pacProfile: null, pacEnvironment: null, createdAt: 1,
};
const argv = ["az", "keyvault", "secret", "set", "--name", "rg-x", "--vault-name", "kv", "--value", "hunter2"];

beforeEach(() => {
  run.mockClear();
  runGate.mockClear();
  runCommand.mockReset();
  runCommand.mockImplementation(() => Promise.resolve());
  realRun = false;
  gate = { kind: "none" };
  useBridge.setState({
    command: schema,
    values: { "--name": "rg-x", "--vault-name": "kv", "--value": "hunter2" },
    run: null,
    confirm: null,
    paletteOpen: false,
    activeContext: contoso,
  });
});

test("RiskTag shows nothing for low, and a text label for medium and high", () => {
  const { container, rerender } = render(<RiskTag risk="low" />);
  expect(container).toBeEmptyDOMElement();
  rerender(<RiskTag risk="medium" />);
  expect(screen.getByText("Medium risk")).toBeInTheDocument();
  rerender(<RiskTag risk="high" />);
  expect(screen.getByText("High risk")).toBeInTheDocument();
});

async function openDialog(hint = "--name") {
  gate = { kind: "typeName", expected: "rg-x", hint };
  render(
    <>
      <CommandForm />
      <ConfirmDialog />
    </>,
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  return screen.getByRole("dialog");
}

test("a typeName gate opens the PROD dialog with a masked preview", async () => {
  const dialog = await openDialog();
  expect(run).not.toHaveBeenCalled();
  expect(dialog).toHaveTextContent("PROD · Contoso");
  const previews = screen.getAllByLabelText("Command preview");
  const inDialog = previews.find((p) => dialog.contains(p));
  expect(inDialog).toHaveTextContent("az keyvault secret set --name rg-x --vault-name kv --value ••••");
  expect(dialog).not.toHaveTextContent("hunter2");
});

test("Run in the dialog is enabled only for the exact value, and sends it as confirmation", async () => {
  const user = userEvent.setup();
  await openDialog();
  const input = screen.getByLabelText("Type rg-x (--name) to confirm");
  const confirmRun = screen.getByRole("button", { name: "Run" });
  expect(confirmRun).toBeDisabled();
  await user.type(input, "rg-X");
  expect(confirmRun).toBeDisabled();
  await user.clear(input);
  await user.type(input, "rg-x ");
  expect(confirmRun).toBeDisabled();
  await user.clear(input);
  await user.type(input, "rg-x");
  expect(confirmRun).toBeEnabled();
  expect(run).not.toHaveBeenCalled();
  await user.type(input, "{Enter}");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(argv, "az keyvault secret set --name rg-x --vault-name kv --value ••••", {
    commandId: "az keyvault secret set",
    confirmation: "rg-x",
  });
  expect(useBridge.getState().confirm).toBeNull();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("the dialog's Run button submits too", async () => {
  const user = userEvent.setup();
  await openDialog();
  await user.type(screen.getByLabelText("Type rg-x (--name) to confirm"), "rg-x");
  await user.click(screen.getByRole("button", { name: "Run" }));
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[2]).toEqual({ commandId: "az keyvault secret set", confirmation: "rg-x" });
});

test("Esc closes the dialog without running", async () => {
  const user = userEvent.setup();
  await openDialog();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(useBridge.getState().confirm).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

test("Cancel closes the dialog without running", async () => {
  const user = userEvent.setup();
  await openDialog();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(useBridge.getState().confirm).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

test("the dialog names the context when the value is the context name", async () => {
  await openDialog("context name");
  expect(screen.getByLabelText("Type rg-x (the context name) to confirm")).toBeInTheDocument();
});

test("a backend refusal after the dialog shows inline in the form and starts nothing", async () => {
  const user = userEvent.setup();
  realRun = true;
  const refusal = "This is a high-risk command in a production context. Type the --name to confirm.";
  runCommand.mockImplementation(() => Promise.reject(refusal));
  await openDialog();
  await user.type(screen.getByLabelText("Type rg-x (--name) to confirm"), "rg-x{Enter}");
  expect(runCommand).toHaveBeenCalledTimes(1);
  expect(runCommand.mock.calls[0]?.[5]).toBe("rg-x");
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(refusal);
  expect(alert).toHaveClass("text-danger");
  expect(useBridge.getState().run?.status).toBe("failed");
  // Editing a value clears it.
  act(() => useBridge.getState().setValue("--vault-name", "kv2"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("the PROD dialog previews the confirm's own argv, not the form's", () => {
  const built = { argv: ["az", "group", "delete", "--name", "rg-x"], kinds: ["bin", "path", "path", "flag", "value"] } as unknown as BuiltCommand;
  useBridge.setState({
    confirm: { kind: "typeName", argv: built.argv, display: "az group delete --name rg-x", built, commandId: "az group delete", expected: "rg-x", hint: "--name" },
  });
  render(<ConfirmDialog />);
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("az group delete --name rg-x");
  expect(dialog).not.toHaveTextContent("keyvault");
});
