import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("a high-risk command in a PROD context needs the typed name", async () => {
  const page = app();

  // Create a production context, then switch to it.
  await page.getByRole("button", { name: /^Context: Default/ }).click();
  await page.getByRole("menuitem", { name: "New context…" }).click();
  const newContext = page.getByRole("dialog");
  await newContext.getByLabel("Name", { exact: true }).fill("Contoso PROD");
  await newContext.getByLabel(/^Production/).check();
  await newContext.getByRole("button", { name: "Create" }).click();
  await expect(newContext).toBeHidden();

  await page.getByRole("button", { name: /^Context: Default/ }).click();
  await page.getByRole("menuitemradio", { name: /Contoso PROD/ }).click();
  await expect(page.getByRole("button", { name: "Context: Contoso PROD, production" })).toBeVisible();

  // Open az group delete and fill it.
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("High risk");
  await page.keyboard.press("Enter");
  await page.getByLabel("Resource group").first().fill("rg-x");

  // Run asks for the name; a wrong value keeps Run disabled.
  await page.keyboard.press("Control+Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("PROD · Contoso PROD");
  await expect(dialog).toContainText("rg-x");
  const input = dialog.getByRole("textbox", { name: /Type rg-x/ });
  await input.fill("rg-X");
  await expect(dialog.getByRole("button", { name: "Run" })).toBeDisabled();
  await input.fill("rg-x");
  await dialog.getByRole("button", { name: "Run" }).click();

  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  await expect(page.locator(".xterm-rows")).toContainText("fake-run group delete --resource-group rg-x");

  // History shows the context the run happened in.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option").first()).toContainText("Contoso PROD");
  await page.keyboard.press("Escape");
});
