import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentPlatform, releasePlan } from "./release-config.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let plan;
let platform;
try {
  platform = currentPlatform();
  plan = releasePlan(process.env, platform);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
for (const w of plan.warnings) console.warn(w);

const dir = mkdtempSync(join(tmpdir(), "bridge-release-"));
const overlayPath = join(dir, "overlay.json");
writeFileSync(overlayPath, JSON.stringify(plan.overlay));

// Strip empty signing/updater env vars (GitHub Actions passes "" for unset secrets,
// which causes Tauri's macOS bundler to try importing an empty APPLE_CERTIFICATE).
const childEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of [
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_SIGNING_IDENTITY",
  "APPLE_API_KEY",
  "APPLE_API_ISSUER",
  "APPLE_API_KEY_PATH",
  "APPLE_ID",
  "APPLE_PASSWORD",
  "APPLE_TEAM_ID",
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
  "BRIDGE_UPDATER_PUBKEY",
]) {
  if (!childEnv[key]?.trim()) delete childEnv[key];
}

// Node runs the Tauri CLI directly (no shell), so paths with spaces are safe.
const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
function finish(r: ReturnType<typeof spawnSync>): void {
  if (r.status === 0) return;
  if (r.error) console.error(r.error.message);
  rmSync(dir, { recursive: true, force: true });
  process.exit(r.status ?? 1);
}

finish(spawnSync(process.execPath, [tauriCli, "build", "--config", overlayPath], { cwd: root, stdio: "inherit", env: childEnv }));

if (platform === "win32") {
  finish(spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "package-msix.ps1"), "-SignMode", plan.signMode],
    { cwd: root, stdio: "inherit" },
  ));
}
rmSync(dir, { recursive: true, force: true });
