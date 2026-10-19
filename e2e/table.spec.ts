import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

// The file fake-cli prints for `group list -o json` (src-tauri/src/bin/fake_cli.rs). Expectations
// come from it, so the test holds whatever the fixture contains.
const FIXTURE = resolve("tests", "fixtures", "resolvers", "az-group-list.json");
const groups = JSON.parse(readFileSync(FIXTURE, "utf8")) as { name: string; location: string }[];

test("a JSON run with the table switch shows a sortable, filterable table", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group list");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group list");
  await page.keyboard.press("Enter");

  // The switch is off by default; turning it on puts the exact -o json in the preview.
  const toggle = page.getByRole("switch", { name: "Show results as a table" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByLabel("Command preview")).toHaveText("az group list");
  const knobInsideTrack = async () => {
    const [track, knob] = [await toggle.boundingBox(), await toggle.locator("span").boundingBox()];
    expect(track && knob).toBeTruthy();
    expect(knob!.x).toBeGreaterThanOrEqual(track!.x);
    expect(knob!.x + knob!.width).toBeLessThanOrEqual(track!.x + track!.width);
  };
  await knobInsideTrack();
  await page.screenshot({ path: "test-results/screens/10a-switch-off.png", animations: "disabled" });
  await toggle.click();
  await expect(page.getByLabel("Command preview")).toHaveText("az group list -o json");
  await knobInsideTrack();

  await page.keyboard.press("Control+Enter");
  const tableTab = page.getByRole("tab", { name: `Table, ${groups.length} rows` });
  await expect(tableTab).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  await expect(page.getByRole("status")).toContainText("Done in");

  const grid = page.getByRole("grid", { name: "Results" });
  await expect(grid.getByRole("columnheader", { name: "name", exact: true })).toBeVisible();
  await expect(grid.getByRole("columnheader", { name: "properties.provisioningState", exact: true })).toBeVisible();
  await page.screenshot({ path: "test-results/screens/10-table.png", animations: "disabled" });

  await grid.getByRole("button", { name: "name", exact: true }).click();
  await expect(grid.getByRole("columnheader", { name: "name", exact: true })).toHaveAttribute("aria-sort", "ascending");
  const first = groups.map((g) => g.name).sort((a, b) => a.localeCompare(b))[0]!;
  await expect(grid.getByRole("row").nth(1)).toContainText(first);

  const matching = groups.filter((g) => g.location.includes("northeurope"));
  await page.getByRole("searchbox", { name: "Filter rows" }).fill("northeurope");
  await expect(grid.getByRole("row")).toHaveCount(matching.length + 1);

  // The terminal is one click (or Ctrl+backtick) away, and kept its output.
  await page.keyboard.press("Control+`");
  await expect(page.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".xterm-rows")).toContainText(groups.at(-1)!.name);
});
