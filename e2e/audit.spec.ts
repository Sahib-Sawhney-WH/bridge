import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("audit export filters redacted history and writes CSV, JSON, and JSONL without secrets", async () => {
  const page = app();
  const search = page.getByRole("textbox", { name: "Search commands" });

  // 1. Run a secret-setting command so history has a redacted row.
  await page.keyboard.press("Control+K");
  await search.fill("az keyvault secret set");
  await expect(page.getByRole("option", { selected: true })).toContainText("az keyvault secret set");
  await page.keyboard.press("Enter");
  await page.getByLabel("Name", { exact: true }).fill("audit-secret");
  await page.getByLabel("Vault name").first().fill("kv-audit");
  await page.getByRole("button", { name: /More options/ }).click();
  await page.getByLabel("Value", { exact: true }).fill("super-secret-value");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });

  // 2. Open Export audit from the Palette's History tab.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await page.getByRole("button", { name: "Export audit…" }).click();

  const dialog = page.getByRole("dialog", { name: "Export audit log" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("1 matching entry");
  await expect(dialog).toContainText("az keyvault secret set");
  await expect(dialog).not.toContainText("super-secret-value");

  // 3. Export CSV, JSON, and JSONL and verify zero secret leakage.
  for (const [radio, file] of [
    ["CSV (.csv)", "bridge-audit.csv"],
    ["JSON (.json)", "bridge-audit.json"],
    ["JSON Lines (.jsonl)", "bridge-audit.jsonl"],
  ] as const) {
    await dialog.getByRole("radio", { name: new RegExp(radio.replace(/[().]/g, "\\$&")) }).check();
    await dialog.getByRole("button", { name: "Export…" }).click();
    await expect(dialog).toContainText(`Exported 1 entry to`);
    const content = readFileSync(join(app.home, "exports", file), "utf8");
    expect(content).toContain("audit-secret");
    expect(content).toContain("***");
    expect(content).not.toContain("super-secret-value");
  }

  const parsedJson = JSON.parse(readFileSync(join(app.home, "exports", "bridge-audit.json"), "utf8"));
  expect(parsedJson.count).toBe(1);
  expect(parsedJson.entries[0].cli).toBe("az");
  expect(parsedJson.entries[0].exitCode).toBe(0);

  const jsonlLines = readFileSync(join(app.home, "exports", "bridge-audit.jsonl"), "utf8").trim().split("\n");
  expect(jsonlLines).toHaveLength(1);
  expect(JSON.parse(jsonlLines[0]!).commandId).toBe("az keyvault secret set");
});
