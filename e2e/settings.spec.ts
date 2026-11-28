import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("switching to the light theme needs no restart", async () => {
  const page = app();
  await page.keyboard.press("Control+,");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Default shell")).toHaveValue("");
  await expect(dialog.getByLabel("Check for updates from")).toHaveValue("");
  await dialog.getByRole("radio", { name: "Light" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(247, 247, 248)");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: "test-results/screens/20-light.png", animations: "disabled" });
  await page.keyboard.press("Control+,");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("radio", { name: "Dark" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
