import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import pacFixture from "../../../tests/fixtures/catalog/pac-env-list.json";
import type { CommandSchema, Gate } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { useRunbook } from "../runbooks/store";
import { CommandForm, runCurrentCommand } from "./CommandForm";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

let gate: Gate = { kind: "none" };
let blockedReason: string | null = null;
const runGate = vi.fn((_id: string | null, _argv: string[]) => Promise.resolve(gate));
const resolve = vi.fn((..._a: unknown[]) => Promise.resolve({ options: [] }));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    runGate: (id: string | null, argv: string[]) => runGate(id, argv),
    resolve: (...a: unknown[]) => resolve(...a),
    commandBlock: () => Promise.resolve(blockedReason),
  },
}));

const schema = fixture as CommandSchema;
const filled = { "--name": "s", "--vault-name": "kv" };
const argv = ["az", "keyvault", "secret", "set", "--name", "s", "--vault-name", "kv"];

beforeEach(() => {
  run.mockClear();
  runGate.mockClear();
  resolve.mockClear();
  gate = { kind: "none" };
  blockedReason = null;
  useBridge.setState({ command: schema, values: {}, asTable: false, run: null, confirm: null, paletteOpen: false, modalOpen: false });
});

afterEach(() => {
  vi.useRealTimers();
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
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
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

test("picking a command focuses its first field without loading its dropdown", async () => {
  const withResolver: CommandSchema = {
    ...schema,
    params: schema.params.map((p) => (p.name === "--name" ? { ...p, resolver: "secret-name" } : p)),
  };
  useBridge.setState({ command: withResolver });
  render(<CommandForm />);
  const name = screen.getByRole("combobox", { name: "Name" });
  await waitFor(() => expect(name).toHaveFocus());
  expect(resolve).not.toHaveBeenCalled();
});

test("runCurrentCommand does nothing while the palette is open", async () => {
  act(() => {
    useBridge.setState({ values: filled, paletteOpen: true });
  });
  await runCurrentCommand();
  expect(run).not.toHaveBeenCalled();
  expect(runGate).not.toHaveBeenCalled();
  act(() => useBridge.setState({ paletteOpen: false }));
  await runCurrentCommand();
  expect(run).toHaveBeenCalledTimes(1);
});

test("a none gate runs at once", async () => {
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  expect(runGate).toHaveBeenCalledWith("az keyvault secret set", argv);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(argv, "az keyvault secret set --name s --vault-name kv", { commandId: "az keyvault secret set" });
});

test("a repeat gate needs a second Run within 5 seconds", async () => {
  vi.useFakeTimers();
  gate = { kind: "repeat" };
  useBridge.setState({ command: { ...schema, risk: "high" }, values: filled });
  render(<CommandForm />);
  const button = screen.getByRole("button", { name: /^Run/ });
  await act(async () => fireEvent.click(button));
  expect(run).not.toHaveBeenCalled();
  expect(button).toHaveTextContent("Run again to confirm");
  expect(screen.getByText("This is a high-risk command. Press Run again within 5 seconds to run it.")).toBeInTheDocument();
  // Same element: focus is not lost by a remount.
  expect(screen.getByRole("button", { name: /Run again to confirm/ })).toBe(button);

  await act(async () => fireEvent.click(button));
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(argv, "az keyvault secret set --name s --vault-name kv", { commandId: "az keyvault secret set" });
  expect(runGate).toHaveBeenCalledTimes(1);
  expect(button).not.toHaveTextContent("Run again to confirm");
});

test("a repeat gate expires after 5 seconds and asks the gate again", async () => {
  vi.useFakeTimers();
  gate = { kind: "repeat" };
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  const button = screen.getByRole("button", { name: /^Run/ });
  await act(async () => fireEvent.click(button));
  expect(button).toHaveTextContent("Run again to confirm");
  // The copy follows the command's own risk (the fixture is medium).
  expect(screen.getByText("This is a medium-risk command. Press Run again within 5 seconds to run it.")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(5001));
  expect(button).not.toHaveTextContent("Run again to confirm");
  expect(button).toHaveTextContent(/^Run/);
  await act(async () => fireEvent.click(button));
  expect(runGate).toHaveBeenCalledTimes(2);
  expect(run).not.toHaveBeenCalled();
  expect(button).toHaveTextContent("Run again to confirm");
});

test("changing a value cancels a pending repeat", async () => {
  gate = { kind: "repeat" };
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  const button = screen.getByRole("button", { name: /^Run/ });
  await act(async () => fireEvent.click(button));
  expect(button).toHaveTextContent("Run again to confirm");
  act(() => useBridge.getState().setValue("--name", "t"));
  expect(useBridge.getState().confirm).toBeNull();
  expect(button).not.toHaveTextContent("Run again to confirm");
  await act(async () => fireEvent.click(button));
  expect(run).not.toHaveBeenCalled();
  expect(runGate).toHaveBeenCalledTimes(2);
});

test("a failed gate check shows the error inline and runs nothing", async () => {
  runGate.mockImplementationOnce(() => Promise.reject(new Error("catalog is not ready")));
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  expect(run).not.toHaveBeenCalled();
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("catalog is not ready");
  expect(alert).toHaveClass("text-danger");
  act(() => useBridge.getState().setValue("--name", "t"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

function deferredGate() {
  let resolve: (g: Gate) => void = () => {};
  runGate.mockImplementationOnce(() => new Promise<Gate>((r) => (resolve = r)));
  return (g: Gate) => resolve(g);
}

test("nothing runs if the palette opened while the gate was being checked", async () => {
  const resolve = deferredGate();
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  act(() => useBridge.setState({ paletteOpen: true }));
  await act(async () => resolve({ kind: "none" }));
  expect(run).not.toHaveBeenCalled();
});

test("Ctrl+Enter starts nothing while a context menu or dialog is open", async () => {
  useBridge.setState({ values: filled, modalOpen: true });
  await act(() => runCurrentCommand());
  expect(runGate).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test("Ctrl+Enter starts nothing while a runbook covers the form", async () => {
  useBridge.setState({ values: filled });
  useRunbook.setState({ open: { slug: "r", text: "", runbook: { name: "R", variables: {}, steps: [] }, steps: [], warnings: [], modified: 1 } });
  await act(() => runCurrentCommand());
  useRunbook.getState().closeRunbook();
  expect(runGate).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test("nothing runs if a context dialog opened while the gate was being checked", async () => {
  const resolve = deferredGate();
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  act(() => useBridge.setState({ modalOpen: true }));
  await act(async () => resolve({ kind: "none" }));
  expect(run).not.toHaveBeenCalled();
});

test("nothing runs if the command changed while the gate was being checked", async () => {
  const resolve = deferredGate();
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Run/ })));
  act(() => useBridge.getState().setValue("--name", "other"));
  await act(async () => resolve({ kind: "none" }));
  expect(run).not.toHaveBeenCalled();
  expect(useBridge.getState().confirm).toBeNull();
});

const deployment: CommandSchema = {
  id: "az deployment group create",
  cli: "az",
  path: ["deployment", "group", "create"],
  summary: "Start a deployment at resource group.",
  examples: [],
  risk: "medium",
  supportsJsonOutput: true,
  params: [
    { name: "--resource-group", aliases: ["-g"], type: "string", required: true, help: "" },
    { name: "--template-file", aliases: ["-f"], type: "string", required: false, help: "" },
  ],
  source: { generatedFrom: "knack", cliVersion: "2.81.0" },
};

test("Preview changes appears only for deployments and runs what-if", async () => {
  useBridge.setState({ values: filled });
  const { unmount } = render(<CommandForm />);
  expect(screen.queryByRole("button", { name: /Preview changes/ })).not.toBeInTheDocument();
  unmount();

  useBridge.setState({ command: deployment, values: { "--resource-group": "rg-x", "--template-file": "main.bicep" } });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /Preview changes/ })));
  expect(runGate).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(
    ["az", "deployment", "group", "what-if", "--resource-group", "rg-x", "--template-file", "main.bicep"],
    "az deployment group what-if --resource-group rg-x --template-file main.bicep",
    { commandId: "az deployment group what-if" },
  );
});

test("with the table switch on, Preview changes runs the what-if without -o json", async () => {
  useBridge.setState({ command: deployment, asTable: true, values: { "--resource-group": "rg-x", "--template-file": "main.bicep" } });
  render(<CommandForm />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /Preview changes/ })));
  expect(run).toHaveBeenCalledTimes(1);
  const argvRun = run.mock.calls[0]![0] as string[];
  expect(argvRun).toEqual(["az", "deployment", "group", "what-if", "--resource-group", "rg-x", "--template-file", "main.bicep"]);
  expect(argvRun).not.toContain("-o");
});

test("the table switch adds -o json to the preview and to the run", async () => {
  render(<CommandForm />);
  const toggle = screen.getByRole("switch", { name: "Show results as a table" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(screen.getByText("-o json")).toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Name"), "s");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv");
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(screen.getByLabelText("Command preview")).toHaveTextContent("az keyvault secret set --name s --vault-name kv -o json");
  await act(() => runCurrentCommand());
  expect(run.mock.calls[0]![0]).toEqual([...argv, "-o", "json"]);
  expect(runGate).toHaveBeenCalledWith(schema.id, [...argv, "-o", "json"]);
});

test("the table switch shows --json for pac and adds it to the run", async () => {
  const pacEnvList = pacFixture as CommandSchema;
  useBridge.setState({ command: pacEnvList });
  render(<CommandForm />);
  const toggle = screen.getByRole("switch", { name: "Show results as a table" });
  // Field.tsx also renders <code>--json</code>, so look only inside the switch's row.
  const row = toggle.parentElement as HTMLElement;
  expect(within(row).getByText("--json", { selector: "code" })).toBeInTheDocument();
  await userEvent.click(toggle);
  expect(screen.getByLabelText("Command preview")).toHaveTextContent("pac env list --json");
  await act(() => runCurrentCommand());
  expect((run.mock.calls[0]![0] as string[]).at(-1)).toBe("--json");
});

test("the table switch is hidden when the CLI can't print JSON", () => {
  useBridge.setState({ command: { ...schema, supportsJsonOutput: false } });
  render(<CommandForm />);
  expect(screen.queryByRole("switch", { name: "Show results as a table" })).not.toBeInTheDocument();
});

test("the table switch is hidden when the command has its own --output", () => {
  useBridge.setState({
    command: { ...schema, params: [...schema.params, { name: "--output", aliases: ["-o"], type: "string", required: false, help: "" }] },
  });
  render(<CommandForm />);
  expect(screen.queryByRole("switch", { name: "Show results as a table" })).not.toBeInTheDocument();
});

test("Add to runbook captures the form without its secret", async () => {
  useRunbook.setState({ pending: null });
  useBridge.setState({ values: { ...filled, "--value": "hunter2" } });
  render(<CommandForm />);
  await userEvent.click(screen.getByRole("button", { name: "Add to runbook" }));
  const pending = useRunbook.getState().pending;
  expect(pending?.argv.slice(-2)).toEqual(["--value", "${value}"]);
  expect(JSON.stringify(pending)).not.toContain("hunter2");
  expect(run).not.toHaveBeenCalled();
});

test("Add to runbook is disabled while a required non-secret field is empty", () => {
  useBridge.setState({ values: { "--vault-name": "kv" } });
  render(<CommandForm />);
  expect(screen.getByRole("button", { name: "Add to runbook" })).toBeDisabled();
});

test("Add to runbook is disabled while a command is running", () => {
  useBridge.setState({
    values: filled,
    run: { runId: "r", display: "", commandId: null, startedAt: 0, status: "running" },
  });
  render(<CommandForm />);
  expect(screen.getByRole("button", { name: "Add to runbook" })).toBeDisabled();
});

test("a policy-blocked command shows the reason and disables Run", async () => {
  blockedReason = "Blocked by IT policy.";
  useBridge.setState({ values: filled });
  render(<CommandForm />);
  expect(await screen.findByText("Blocked by policy")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Blocked by IT policy.");
  expect(screen.getByRole("button", { name: /^Run/ })).toBeDisabled();
});
