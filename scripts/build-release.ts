import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releasePlan } from "./release-config.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let plan;
try {
  plan = releasePlan(process.env);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
for (const w of plan.warnings) console.warn(w);

const dir = mkdtempSync(join(tmpdir(), "bridge-release-"));
const overlayPath = join(dir, "overlay.json");
writeFileSync(overlayPath, JSON.stringify(plan.overlay));

// Node runs the Tauri CLI directly (no shell), so paths with spaces are safe.
const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const build = spawnSync(process.execPath, [tauriCli, "build", "--config", overlayPath], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

if (process.platform === "win32") {
  const msix = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "package-msix.ps1"), "-SignMode", plan.signMode],
    { cwd: root, stdio: "inherit" },
  );
  if (msix.status !== 0) process.exit(msix.status ?? 1);
}
