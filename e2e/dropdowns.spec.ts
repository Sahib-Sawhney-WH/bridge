import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("a resolver-backed field lists resource groups, filters, picks, and still takes any value", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group delete");
  await page.keyboard.press("Enter");

  const rg = page.getByRole("combobox", { name: "Resource group" });
  // Picking the command focuses the field but loads nothing.
  await expect(rg).toBeFocused();
  await expect(page.getByRole("listbox")).toHaveCount(0);

  // Opening the field runs `az group list -o json`; the fake CLI answers with fixture JSON.
  await page.keyboard.press("ArrowDown");
  const list = page.getByRole("listbox");
  await expect(list.getByRole("option")).toHaveCount(3);
  await expect(list).toContainText("rg-northwind-prod");
  await expect(list).toContainText("rg-contoso-shared");

  // Typing filters; Down then Enter picks; the preview shows exactly what will run.
  await page.keyboard.type("dev");
  await expect(list.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(rg).toHaveValue("rg-northwind-dev");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByLabel("Command preview")).toHaveText("az group delete --resource-group rg-northwind-dev");

  // Reopening after a pick lists every option, not just the picked one.
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);

  // Free typing always works, even for a value the list doesn't have.
  await rg.fill("rg-not-in-the-list");
  await expect(page.getByLabel("Command preview")).toHaveText("az group delete --resource-group rg-not-in-the-list");

  // Refresh reloads the same list.
  await page.getByRole("button", { name: "Refresh Resource group list" }).click();
  await rg.fill("");
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(3);
});
