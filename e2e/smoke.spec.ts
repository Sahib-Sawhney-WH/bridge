import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("Ctrl+K, pick, fill, Ctrl+Enter runs the exact argv", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("save secret");
  await expect(page.getByRole("option", { selected: true })).toContainText("az keyvault secret set");
  await page.keyboard.press("Enter");

  // Picking a result puts focus in the form's first field, so the keyboard flow continues.
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await page.keyboard.type("sql-conn");
  await page.getByLabel("Vault name", { exact: true }).fill("kv-northwind-prod");
  await expect(page.getByLabel("Command preview")).toHaveText(
    "az keyvault secret set --name sql-conn --vault-name kv-northwind-prod",
  );

  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  // The fake runner echoes its argv, proving the preview is what ran.
  await expect(page.locator(".xterm-rows")).toContainText("fake-run keyvault secret set --name sql-conn --vault-name kv-northwind-prod");
});

test("history shows the run with Tab in the palette", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option").first()).toContainText("az keyvault secret set --name sql-conn");
  await page.keyboard.press("Escape");
});
