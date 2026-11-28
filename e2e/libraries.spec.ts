import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const teamDir = mkdtempSync(join(tmpdir(), "bridge-team-rb-"));
writeFileSync(
  join(teamDir, "team-check.yaml"),
  [
    "name: Team health check",
    "description: Shared ops check from the team library.",
    "steps:",
    "  - title: List groups",
    '    argv: ["az", "group", "list"]',
    "",
  ].join("\n"),
);

const policyDir = mkdtempSync(join(tmpdir(), "bridge-team-policy-"));
const policyPath = join(policyDir, "policy.json");
writeFileSync(
  policyPath,
  JSON.stringify({
    version: 1,
    runbookLibraries: [{ name: "Contoso Ops", path: teamDir }],
  }),
);

const app = launchApp({ BRIDGE_POLICY_PATH: policyPath });

test("mounted team runbooks open read-only, run, and copy to Personal for editing", async () => {
  const page = app();

  // 1. Open Palette -> Runbooks tab and pick the team runbook under Contoso Ops.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(page.getByText("Contoso Ops")).toBeVisible();
  const option = page.getByRole("option", { name: /Team health check/ });
  await expect(option).toContainText("Read-only");
  await option.click();

  // 2. Team runbook opens read-only (no Delete step button, Copy to Personal shown), and still runs.
  await expect(page.getByRole("heading", { name: "Team health check" })).toBeVisible();
  await expect(page.getByText("Read-only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete step" })).toHaveCount(0);

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });

  // 3. Copy to Personal creates an editable copy under BRIDGE_HOME/runbooks.
  await page.getByRole("button", { name: "Copy to Personal" }).click();
  await expect(page.getByRole("button", { name: "Copy to Personal" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete step" })).toBeVisible();
  expect(existsSync(join(app.home, "runbooks", "team-health-check.yaml"))).toBe(true);
});
