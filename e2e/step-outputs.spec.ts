import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

// Every value here is fictional. The CLI outputs come from tests/fixtures/runbooks/outputs, served by fake-cli.
const ENV_ID = "6a2f1c0e-0000-4000-8000-00000000c2e1";
const MEMBERS = ["avery@fabrikam.example", "casey@fail.example", "rowan@fabrikam.example"];
const SECRET = "Fake-Pw-c2e2e-NotReal";

const runbooks = join(app.home, "runbooks");
mkdirSync(runbooks, { recursive: true });
const seed = (file: string, text: string) => writeFileSync(join(runbooks, file), text);
const read = (file: string) => readFileSync(join(runbooks, file), "utf8");

seed(
  "team-setup.yaml",
  `name: Team setup
variables:
  name: { label: Environment name, default: c2-sandbox }
  group: { label: Group, default: team-c2 }
  env: { label: Environment }
  members: { label: Team members, list: true }
steps:
  - title: Create the environment
    argv: ["pac", "admin", "create", "--name", "\${name}", "--type", "Sandbox", "--json"]
  - title: List the group's members
    argv: ["az", "ad", "group", "member", "list", "--group", "\${group}", "-o", "json"]
    keep:
      members: userPrincipalName
  - title: Add each team member
    argv: ["pac", "admin", "assign-user", "--environment", "\${env}", "--user", "\${members}", "--role", "Basic User"]
    forEach: members
    stopOnFailure: false
`,
);
seed(
  "ambiguous.yaml",
  `name: Ambiguous result
variables:
  rg: { label: Resource group }
steps:
  - title: List resource groups
    argv: ["az", "group", "list", "-o", "json"]
    keep:
      rg: name
  - title: Show the group
    argv: ["az", "group", "show", "--name", "\${rg}"]
`,
);
seed(
  "nothing.yaml",
  `name: Nothing found
variables:
  kv: { label: Key vault }
steps:
  - title: List key vaults
    argv: ["az", "keyvault", "list", "-o", "json"]
    keep:
      kv: name
  - title: Show the vault
    argv: ["az", "keyvault", "show", "--name", "\${kv}"]
`,
);
seed(
  "sp.yaml",
  `name: Service principal
variables:
  sp_password: { label: Service principal password, secret: true }
  app_id: { label: App ID }
steps:
  - title: Create the service principal
    argv: ["az", "ad", "sp", "create-for-rbac", "--name", "bridge-e2e", "-o", "json"]
    keep:
      app_id: appId
  - title: Sign in as the service principal
    argv: ["az", "login", "--service-principal", "--username", "\${app_id}", "--password", "\${sp_password}", "--tenant", "contoso.example"]
`,
);

/** Every file under `dir`, found recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

/** Opens a runbook from the palette's Runbooks tab, closing any runbook that is open first. */
async function openRunbook(page: Page, name: RegExp) {
  const close = page.getByRole("button", { name: "Close runbook" });
  if (await close.isVisible()) await close.click();
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.getByRole("option", { name }).click();
  await expect(page.getByRole("listitem", { name: "Step 1" })).toBeVisible();
}

const step = (page: Page, n: number) => page.getByRole("listitem", { name: `Step ${n}`, exact: true });
const runButton = (page: Page, n: number) => step(page, n).getByRole("button", { name: "Run", exact: true });
const runAllMessage = (page: Page) => page.getByText(/^Run all (finished|stopped)/);

/** Runs Run all… from the dialog's Run button. */
async function runAll(page: Page) {
  await page.getByRole("button", { name: "Run all…" }).click();
  await page.getByRole("dialog", { name: /Run all steps of/ }).getByRole("button", { name: "Run", exact: true }).click();
}

test("acceptance 1: keep, list and for each, step by step and with Run all", async () => {
  const page = app();
  await openRunbook(page, /Team setup/);
  const terminal = page.locator(".xterm-rows");

  // Step 1: run it, then keep the environment id from its Table.
  await runButton(page, 1).click();
  await expect(page.getByRole("tab", { name: /^Table,/ })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  const grid = page.getByRole("grid", { name: "Results" });
  await grid.getByRole("gridcell", { name: ENV_ID }).click();
  await page.getByRole("button", { name: "Use this in later steps" }).click();
  const keep = page.getByRole("dialog", { name: "Use this in later steps" });
  await keep.getByLabel("Variable name").fill("env");
  await keep.getByRole("button", { name: "Keep", exact: true }).click();
  await expect(keep).toBeHidden();

  // The file says where the value comes from, but never the value. The panel and the next preview show it.
  await expect.poll(() => read("team-setup.yaml")).toContain("env: EnvironmentId");
  expect(read("team-setup.yaml")).toContain("keep:");
  await expect(page.getByLabel("Environment", { exact: true })).toHaveValue(ENV_ID);
  await expect(step(page, 3).getByLabel("Command preview")).toContainText(ENV_ID);

  // Step 2 keeps a list: three addresses, one per line.
  await runButton(page, 2).click();
  const members = page.getByLabel("Team members");
  await expect(members).toHaveValue(MEMBERS.join("\n"), { timeout: 15_000 });

  // Step 3 loops over them. The second item fails; the others run.
  await runButton(page, 3).click();
  await expect(step(page, 3)).toContainText("1 of 3 failed", { timeout: 20_000 });
  await expect(step(page, 3).getByRole("list", { name: "Failed items" })).toContainText("casey@fail.example");
  // The loop went on past the failed item: item 3 ran and is Done, and only casey is in the failed list.
  await expect(terminal).toContainText(`--user rowan@fabrikam.example`);
  await step(page, 3).getByText("1 of 3 failed").click();
  const items = step(page, 3).getByRole("list", { name: "Items", exact: true }).getByRole("listitem");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("avery@fabrikam.example");
  await expect(items.nth(0)).toContainText("Done");
  await expect(items.nth(1)).toContainText("Failed");
  await expect(items.nth(2)).toContainText("rowan@fabrikam.example");
  await expect(items.nth(2)).toContainText("Done");
  await expect(step(page, 3).getByRole("list", { name: "Failed items" }).getByRole("listitem")).toHaveCount(1);

  // History tags each item of the loop.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option", { name: /Team setup · step 3 · item 2/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Team setup · step 3 · item 3/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // Run all runs the three steps again and says what happened in the loop.
  await runAll(page);
  await expect(runAllMessage(page)).toHaveText("Run all finished. All 3 steps ran. Step 3: 1 of 3 items failed.", { timeout: 30_000 });
  await page.screenshot({ path: "test-results/screens/12-runbook-loop.png", animations: "disabled" });

  // The file holds the field names only: no environment id and no address.
  const saved = read("team-setup.yaml");
  for (const value of [ENV_ID, ...MEMBERS]) expect(saved, value).not.toContain(value);
});

test("acceptance 2: an unclear result stops Run all with a plain message", async () => {
  const page = app();
  const notRun = (n: number) => expect(step(page, n)).not.toContainText(/Running|Done|Failed|Needs attention/);

  await openRunbook(page, /Ambiguous result/);
  await runAll(page);
  await expect(runAllMessage(page)).toHaveText("Run all stopped after step 1: expected one name, found 3.", { timeout: 20_000 });
  await expect(step(page, 1)).toContainText("Needs attention");
  await notRun(2);

  await openRunbook(page, /Nothing found/);
  await runAll(page);
  await expect(runAllMessage(page)).toHaveText("Run all stopped after step 1: expected one name, found none.", { timeout: 20_000 });
  await expect(step(page, 1)).toContainText("Needs attention");
  await notRun(2);
});

test("acceptance 3: a kept secret is masked and saved nowhere", async () => {
  const page = app();
  await openRunbook(page, /Service principal/);

  await runButton(page, 1).click();
  await expect(page.getByRole("tab", { name: /^Table,/ })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  const grid = page.getByRole("grid", { name: "Results" });
  await grid.getByRole("gridcell", { name: SECRET }).click();
  await page.getByRole("button", { name: "Use this in later steps" }).click();
  const keep = page.getByRole("dialog", { name: "Use this in later steps" });

  // A new variable for a password-like field is always secret. Then keep into the existing secret variable.
  const secretBox = keep.getByRole("checkbox", { name: "Secret" });
  await expect(secretBox).toBeChecked();
  await expect(secretBox).toBeDisabled();
  await keep.getByLabel("Variable name").fill("sp_password");
  await keep.getByRole("button", { name: "Keep", exact: true }).click();
  await expect(keep).toBeHidden();
  await expect.poll(() => read("sp.yaml")).toContain("sp_password: password");

  // The value is in memory, masked everywhere it shows.
  await expect(grid.getByRole("gridcell", { name: "••••" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Service principal password" })).toHaveAttribute("type", "password");
  await expect(step(page, 2).getByLabel("Command preview")).toContainText("••••");
  await expect(step(page, 2).getByLabel("Command preview")).not.toContainText(SECRET);

  await runButton(page, 2).click();
  await expect(step(page, 2)).toContainText("Done", { timeout: 15_000 });

  // History redacts it.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  const first = page.getByRole("option").first();
  await expect(first).toContainText("Service principal · step 2");
  await expect(first).not.toContainText(SECRET);
  await page.keyboard.press("Escape");

  // Export to all four targets.
  await page.getByRole("button", { name: "Export…" }).click();
  const exportDialog = page.getByRole("dialog", { name: /Export/ });
  const targets = [
    { radio: "bash (.sh)", file: "sp.sh" },
    { radio: "PowerShell (.ps1)", file: "sp.ps1" },
    { radio: "GitHub Actions (.yml)", file: "sp.github.yml" },
    { radio: "Azure DevOps (.yml)", file: "sp.azure-pipelines.yml" },
  ];
  for (const t of targets) {
    await exportDialog.getByRole("radio", { name: t.radio }).check();
    await expect(exportDialog.getByLabel("Script preview")).not.toContainText(SECRET);
    await exportDialog.getByRole("button", { name: "Save…" }).click();
    await expect(exportDialog).toContainText(`${t.file}.`);
  }
  await exportDialog.getByRole("button", { name: /^(Close|Done)$/ }).first().click();

  // No file under BRIDGE_HOME holds the secret: runbooks, exports and history.db (with its -wal and -shm) included.
  const files = filesUnder(app.home);
  for (const t of targets) expect(files.some((f) => f.endsWith(t.file)), t.file).toBe(true);
  expect(files.some((f) => /history\.db/.test(f))).toBe(true);
  for (const f of files) {
    expect(readFileSync(f).includes(SECRET), `${f} contains the secret`).toBe(false);
  }
});
