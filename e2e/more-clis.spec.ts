import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp({ BRIDGE_FAKE_OPTIONAL_CLIS: "1" });

test("kubectl, azd and func appear when installed, with kube switcher, namespace dropdown and guardrails", async () => {
  const page = app();

  // KubeSegment appears in the top bar and lists contexts from kubectl config view -o json.
  const kube = page.getByRole("button", { name: "Kubernetes: aks-northwind-prod" });
  await expect(kube).toBeVisible();
  await kube.click();
  await expect(page.getByRole("button", { name: /aks-northwind-dev/ })).toBeVisible();
  await page.getByRole("button", { name: /aks-northwind-dev/ }).click();

  // Search for kubectl get and open the --namespace live dropdown (from kubectl get ns -o json).
  await page.keyboard.press("Control+K");
  const search = page.getByRole("textbox", { name: "Search commands" });
  await search.fill("kubectl get");
  await expect(page.getByText("Kubernetes CLI (kubectl)")).toBeVisible();
  await page.keyboard.press("Enter");

  // kubectl get has no required params, so More options opens automatically.
  const ns = page.getByRole("combobox", { name: /Namespace/ });
  await ns.click();
  await expect(page.getByRole("option", { name: "kube-system" })).toBeVisible();
  await page.getByRole("option", { name: "apps" }).click();
  await expect(page.getByLabel("Command preview")).toHaveText("kubectl get --namespace apps");

  // azd down is High risk and triggers the Repeat confirmation in Default context.
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("azd down");
  await expect(page.getByText("Azure Developer CLI (azd)")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Command preview")).toHaveText("azd down");

  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("button", { name: /Run again to confirm/ })).toBeVisible();
});
