import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

// Saves a full-window screenshot of every UI state to test-results/screens/ for the design audit.
const app = launchApp();

// animations: "disabled" finishes the palette's open animation, so a shot never catches it half-faded.
const shot = (name: string) => app().screenshot({ path: `test-results/screens/${name}.png`, animations: "disabled" });

async function openSecretForm() {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("save secret");
  await page.keyboard.press("Enter");
}

test("capture every state", async () => {
  const page = app();
  await shot("01-empty");
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("group");
  await expect(page.getByRole("option").first()).toBeVisible();
  await shot("02-palette-results");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Search history" })).toBeVisible();
  await shot("03-palette-history");
  await page.keyboard.press("Escape");

  await openSecretForm();
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("x");
  await name.fill("");
  await shot("04-form-error");

  await name.fill("slow");
  await page.getByLabel("Vault name", { exact: true }).fill("kv-northwind-prod");
  await shot("05-form-filled");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Running");
  await shot("06-running");
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  await shot("07-success");

  await name.fill("fail");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Exited with code 1", { timeout: 15_000 });
  await shot("08-failure");

  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option").first()).toBeVisible();
  await shot("09-palette-history-filled");
  await page.keyboard.press("Escape");
});
