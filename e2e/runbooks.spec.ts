import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

const GOLDEN = resolve("tests", "fixtures", "runbooks", "e2e-two-steps.sh");
const lf = (s: string) => s.replace(/\r\n/g, "\n");

/** Every file under `dir`, found recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

test("capture two steps, run them one at a time, export to all four targets, and no secret is saved anywhere", async () => {
  const page = app();
  const search = page.getByRole("textbox", { name: "Search commands" });

  // 1. Step 1 comes from a new runbook created in the Add dialog.
  await page.keyboard.press("Control+K");
  await search.fill("az group list");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group list");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Add to runbook" }).click();
  const add = page.getByRole("dialog", { name: "Add to runbook" });
  await add.getByRole("button", { name: "New runbook…" }).click();
  await add.getByLabel("Name", { exact: true }).fill("E2E steps");
  await add.getByRole("button", { name: "Create" }).click();
  await expect(add).toContainText("Added to E2E steps as step 1.");
  await add.getByRole("button", { name: "Done" }).click();
  await expect(add).toBeHidden();

  // 2. Step 2 is a secret set. The secret value becomes a variable, so hunter2 is never saved.
  await page.keyboard.press("Control+K");
  await search.fill("az keyvault secret set");
  await expect(page.getByRole("option", { selected: true })).toContainText("az keyvault secret set");
  await page.keyboard.press("Enter");
  await page.getByLabel("Name", { exact: true }).fill("n");
  await page.getByLabel("Vault name").first().fill("kv");
  await page.getByRole("button", { name: /More options/ }).click();
  await page.getByLabel("Value", { exact: true }).fill("hunter2");
  await page.getByRole("button", { name: "Add to runbook" }).click();
  await add.getByRole("button", { name: "E2E steps" }).click();
  await expect(add).toContainText("Added to E2E steps as step 2.");
  await add.getByRole("button", { name: "Done" }).click();
  await expect(add).toBeHidden();

  // 3. Open it from the Runbooks tab.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.getByRole("option", { name: /E2E steps/ }).click();
  const step1 = page.getByRole("listitem", { name: "Step 1" });
  const step2 = page.getByRole("listitem", { name: "Step 2" });
  await expect(step1).toBeVisible();
  await expect(step2).toBeVisible();
  const value = page.getByLabel("Value", { exact: true });
  await expect(value).toHaveAttribute("type", "password");
  await expect(page.getByText("${value}", { exact: true }).first()).toBeVisible();

  // 4. A value typed now is masked in the preview.
  await value.fill("s3cret");
  await expect(step2.getByLabel("Command preview")).toContainText("••••");
  await expect(step2.getByLabel("Command preview")).not.toContainText("s3cret");

  // 5. Run each step on its own. The fake CLI echoes its argv; history is the real check.
  const terminal = page.locator(".xterm-rows");
  await step1.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  await expect(terminal).toContainText("fake-run group list");
  await step2.getByRole("button", { name: "Run", exact: true }).click();
  await expect(terminal).toContainText("fake-run keyvault secret set --name n --vault-name kv --value s3cret", { timeout: 15_000 });
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });

  // 6. History tags the step and redacts the secret.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  const first = page.getByRole("option").first();
  await expect(first).toContainText("E2E steps · step 2");
  await expect(first).toContainText("***");
  await expect(first).not.toContainText("s3cret");
  await page.keyboard.press("Escape");

  // 7. Export to bash and compare with the golden.
  await page.getByRole("button", { name: "Export…" }).click();
  const exportDialog = page.getByRole("dialog", { name: /Export/ });
  await exportDialog.getByRole("radio", { name: "bash (.sh)" }).check();
  await expect(exportDialog.getByLabel("Script preview")).toContainText("az keyvault secret set");
  await exportDialog.getByRole("button", { name: "Save…" }).click();
  await expect(exportDialog).toContainText("Saved to");
  const exported = readFileSync(join(app.home, "exports", "e2e-steps.sh"), "utf8");
  expect(lf(exported)).toBe(lf(readFileSync(GOLDEN, "utf8")));

  // Acceptance 3: save the other three exports too, so the scan below covers every target.
  const others = [
    { radio: "PowerShell (.ps1)", file: "e2e-steps.ps1", reads: "$env:RB_VALUE" },
    { radio: "GitHub Actions (.yml)", file: "e2e-steps.github.yml", reads: "${{ secrets.RB_VALUE }}" },
    { radio: "Azure DevOps (.yml)", file: "e2e-steps.azure-pipelines.yml", reads: "RB_VALUE: $(RB_VALUE)" },
  ];
  for (const o of others) {
    await exportDialog.getByRole("radio", { name: o.radio }).check();
    await expect(exportDialog.getByLabel("Script preview")).toContainText(o.reads);
    await exportDialog.getByRole("button", { name: "Save…" }).click();
    await expect(exportDialog).toContainText(`${o.file}.`);
    expect(readFileSync(join(app.home, "exports", o.file), "utf8")).toContain(o.reads);
  }
  // Back to bash, so the screenshot below shows the same preview as before.
  await exportDialog.getByRole("radio", { name: "bash (.sh)" }).check();
  await expect(exportDialog.getByLabel("Script preview")).toContainText("RB_VALUE");

  // No file under BRIDGE_HOME holds a secret, history.db and all four exports included.
  const files = filesUnder(app.home);
  expect(files.some((f) => f.endsWith("e2e-steps.yaml"))).toBe(true);
  for (const ext of ["sh", "ps1", "github.yml", "azure-pipelines.yml"]) {
    expect(files.some((f) => f.endsWith(`e2e-steps.${ext}`)), ext).toBe(true);
  }
  let scanned = 0;
  for (const f of files) {
    const bytes = readFileSync(f);
    scanned++;
    for (const secret of ["s3cret", "hunter2"]) {
      expect(bytes.includes(secret), `${f} contains ${secret}`).toBe(false);
    }
  }

  expect(files.some((f) => /history\.db/.test(f))).toBe(true);
  expect(scanned).toBe(files.length);

  // 8.
  await page.screenshot({ path: "test-results/screens/11-runbook.png", animations: "disabled" });
});
