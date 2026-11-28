import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

function startMockAiServer(): Promise<{ server: Server; endpoint: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Test connection sends a single user message; suggest sends [system, user] with the catalog payload.
        const parsed = JSON.parse(body) as { messages?: { role: string }[] };
        const isSuggest = (parsed.messages?.length ?? 0) > 1;
        const content = isSuggest
          ? JSON.stringify({
              suggestions: [
                {
                  commandId: "az hallucinated fake",
                  explanation: "Must be dropped by catalog grounding.",
                  values: { "--bogus": "1" },
                },
                {
                  commandId: "az keyvault secret set",
                  explanation: "Creates or updates a Key Vault secret.",
                  values: {
                    "--vault-name": "kv-northwind",
                    "-n": "api-key",
                    "--value": "TOP_SECRET_MUST_BE_STRIPPED",
                    "--invented-flag": "dropme",
                  },
                },
              ],
            })
          : "OK";
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, endpoint: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

test("optional AI assist is off by default, tests local loopback provider, grounds suggestions, strips secrets, and never auto-runs", async () => {
  const page = app();
  const { server, endpoint } = await startMockAiServer();

  try {
    // 1. Off by default: Palette has no Ask AI button.
    await page.keyboard.press("Control+K");
    await page.getByRole("textbox", { name: "Search commands" }).fill("store a secret");
    await expect(page.getByRole("button", { name: /Ask AI/ })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 2. Enable Local loopback provider in Settings and verify Test connection.
    await page.keyboard.press("Control+,");
    const enable = page.getByRole("checkbox", { name: "Enable AI assist in Command Palette" });
    await expect(enable).not.toBeChecked();
    await enable.check();

    await page.getByLabel("Provider").selectOption("local");
    await page.getByLabel("Endpoint").fill(endpoint);
    await page.getByLabel("Model").fill("qwen2.5-coder");
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("Connection succeeded.")).toBeVisible();
    // Test connection alone does not persist enabled: true before the user saves.
    expect(readFileSync(join(app.home, "settings.json"), "utf8")).not.toContain('"enabled": true');

    await page.getByRole("button", { name: "Save AI settings" }).click();
    await expect(page.getByText("AI assist settings saved.")).toBeVisible();
    await page.keyboard.press("Escape");

    // settings.json persisted non-secret AI settings and zero API keys.
    const savedSettings = readFileSync(join(app.home, "settings.json"), "utf8");
    expect(savedSettings).toContain('"enabled": true');
    expect(savedSettings.toLowerCase()).not.toContain("apikey");

    // 3. Ask AI in Palette: hallucinated command & secret value are stripped; valid flags pre-fill form.
    await page.keyboard.press("Control+K");
    await page.getByRole("textbox", { name: "Search commands" }).fill("store a secret in kv-northwind");
    await page.getByRole("button", { name: /Ask AI/ }).click();

    const panel = page.getByRole("region", { name: "AI suggestions" });
    await expect(panel.getByText("Creates or updates a Key Vault secret.")).toBeVisible();
    await expect(panel.getByText("Dropped 1 unsupported flag.")).toBeVisible();
    await expect(panel.getByText("az hallucinated fake")).toHaveCount(0);
    await expect(panel.getByText("TOP_SECRET_MUST_BE_STRIPPED")).toHaveCount(0);

    // 4. Picking the suggestion opens the form pre-filled, leaves secret empty, and does NOT auto-run.
    await panel.getByRole("button", { name: /az keyvault secret set/ }).click();
    await expect(page.getByLabel("Command preview")).toHaveText(
      "az keyvault secret set --name api-key --vault-name kv-northwind",
    );
    await page.getByRole("button", { name: /More options/ }).click();
    await expect(page.getByLabel("Value", { exact: true })).toHaveValue("");
    await expect(page.getByRole("status")).not.toContainText("Done in");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
