import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const policyDir = mkdtempSync(join(tmpdir(), "bridge-policy-"));
const policyPath = join(policyDir, "policy.json");
writeFileSync(
  policyPath,
  JSON.stringify({
    version: 1,
    blockedCommands: [{ pattern: "az group list", reason: "Listing groups is restricted by org policy." }],
    requireTypedConfirm: [{ pattern: "az keyvault secret set", reason: "Always confirm secret writes." }],
    productionKubeContexts: ["aks-*-prod"],
    allowAi: false,
  }),
);

const app = launchApp({ BRIDGE_FAKE_OPTIONAL_CLIS: "1", BRIDGE_POLICY_PATH: policyPath });

test("organization policy blocks commands, escalates confirmation, elevates PROD, and shows in Settings", async () => {
  const page = app();

  // 1. Policy productionKubeContexts matches aks-northwind-prod from the fake kube fixture -> PROD badge on Default.
  const trigger = page.getByRole("button", { name: "Context: Default, production" });
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("PROD");

  // 2. Policy-blocked command shows the org's reason and disables Run.
  await page.keyboard.press("Control+K");
  const search = page.getByRole("textbox", { name: "Search commands" });
  await search.fill("az group list");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group list");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Blocked by policy")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Listing groups is restricted by org policy.");
  await expect(page.getByRole("button", { name: /^Run/ })).toBeDisabled();

  // 3. Policy requireTypedConfirm escalates a medium-risk command to typed confirmation.
  await page.keyboard.press("Control+K");
  await search.fill("az keyvault secret set");
  await expect(page.getByRole("option", { selected: true })).toContainText("az keyvault secret set");
  await page.keyboard.press("Enter");
  await page.getByLabel("Name", { exact: true }).fill("api-token");
  await page.getByLabel("Vault name").first().fill("kv-northwind");
  await page.keyboard.press("Control+Enter");
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("api-token");
  await page.keyboard.press("Escape");

  // 4. Settings shows the read-only Organization policy summary.
  await page.keyboard.press("Control+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toContainText("Organization policy");
  await expect(settings).toContainText("1 blocked command rule");
  await expect(settings).toContainText("1 typed-confirmation rule");
  await expect(settings).toContainText("1 automatic production rule");
  await expect(settings).toContainText("AI assist disabled by policy");
});
