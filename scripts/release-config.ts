export type SignMode = "none" | "signtool" | "trusted-signing" | "apple";
export type TargetPlatform = "win32" | "darwin" | "linux";
export type ReleasePlan = {
  signMode: SignMode;
  overlay: Record<string, unknown>;
  warnings: string[];
  updaterArtifacts: boolean;
};

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;

const DEFAULT_TIMESTAMP_URL = "http://timestamp.digicert.com";
const TARGETS: Record<TargetPlatform, string[]> = {
  win32: ["msi"],
  darwin: ["dmg", "app"],
  linux: ["appimage", "deb"],
};

const APPLE_API_VARS = ["APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH"] as const;
const APPLE_ID_VARS = ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"] as const;

export function currentPlatform(raw: string = process.platform): TargetPlatform {
  if (raw === "win32" || raw === "darwin" || raw === "linux") return raw;
  throw new Error(`Unsupported release platform: ${raw}.`);
}

function get(env: Env, name: string): string {
  return (env[name] ?? "").trim();
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function merge(a: Obj, b: Obj): Obj {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const cur = out[k];
    out[k] = isObj(cur) && isObj(v) ? merge(cur, v) : v;
  }
  return out;
}

function windowsSigningOverlay(mode: "none" | "signtool" | "trusted-signing", env: Env): Obj {
  if (mode === "signtool") {
    const thumbprint = get(env, "BRIDGE_CERT_THUMBPRINT");
    if (!/^[0-9a-fA-F]{40}$/.test(thumbprint)) {
      throw new Error("Set BRIDGE_CERT_THUMBPRINT to the certificate's 40-character thumbprint.");
    }
    return {
      bundle: {
        windows: {
          certificateThumbprint: thumbprint,
          digestAlgorithm: "sha256",
          timestampUrl: get(env, "BRIDGE_TIMESTAMP_URL") || DEFAULT_TIMESTAMP_URL,
          tsp: true,
        },
      },
    };
  }
  if (mode === "trusted-signing") {
    const values: string[] = [];
    for (const name of ["BRIDGE_TS_ENDPOINT", "BRIDGE_TS_ACCOUNT", "BRIDGE_TS_PROFILE"]) {
      const v = get(env, name);
      if (!v) throw new Error(`Set ${name} for trusted-signing.`);
      values.push(v);
    }
    const [endpoint, account, profile] = values;
    return {
      bundle: {
        windows: {
          signCommand: {
            cmd: "artifact-signing-cli",
            args: ["-e", endpoint, "-a", account, "-c", profile, "-d", "Bridge", "%1"],
          },
        },
      },
    };
  }
  return {};
}

function validateAppleSigning(env: Env, warnings: string[]): SignMode {
  const identity = get(env, "APPLE_SIGNING_IDENTITY");
  const hasAnyApi = APPLE_API_VARS.some((n) => get(env, n) !== "");
  const hasAnyId = APPLE_ID_VARS.some((n) => get(env, n) !== "");

  if (!identity) {
    if (hasAnyApi || hasAnyId) {
      throw new Error("Set APPLE_SIGNING_IDENTITY when notarization credentials are set.");
    }
    warnings.push("Unsigned build: set APPLE_SIGNING_IDENTITY to sign it.");
    return "none";
  }

  if (hasAnyApi && hasAnyId) {
    throw new Error("Use either APPLE_API_KEY or APPLE_ID for notarization, not both.");
  }
  if (hasAnyApi) {
    for (const name of APPLE_API_VARS) {
      if (!get(env, name)) throw new Error(`Set ${name} for Apple notarization.`);
    }
  } else if (hasAnyId) {
    for (const name of APPLE_ID_VARS) {
      if (!get(env, name)) throw new Error(`Set ${name} for Apple notarization.`);
    }
  } else {
    warnings.push("Notarization skipped: set APPLE_API_KEY or APPLE_ID credentials to notarize.");
  }
  return "apple";
}

/** Throws an Error with a plain-English message when the variables are inconsistent. Never copies a secret into the overlay. */
export function releasePlan(env: Env, platform: TargetPlatform = currentPlatform()): ReleasePlan {
  const warnings: string[] = [];
  let signMode: SignMode = "none";
  let overlay: Obj = { bundle: { targets: TARGETS[platform] } };

  if (platform === "win32") {
    const rawMode = get(env, "BRIDGE_SIGN_MODE");
    if (rawMode !== "" && rawMode !== "signtool" && rawMode !== "trusted-signing") {
      throw new Error("BRIDGE_SIGN_MODE must be signtool or trusted-signing.");
    }
    const winMode = rawMode === "" ? "none" : rawMode;
    signMode = winMode;
    if (winMode === "none") warnings.push("Unsigned build: set BRIDGE_SIGN_MODE to sign it.");

    overlay = merge(overlay, windowsSigningOverlay(winMode, env));
    if (winMode !== "none" && get(env, "BRIDGE_MSIX_PUBLISHER") === "") {
      throw new Error("Set BRIDGE_MSIX_PUBLISHER to the signing certificate's subject, or the MSIX won't install.");
    }
  } else if (platform === "darwin") {
    // Tauri reads APPLE_* credentials directly from the environment; none are written to the overlay.
    signMode = validateAppleSigning(env, warnings);
  }

  const hasKey = get(env, "TAURI_SIGNING_PRIVATE_KEY") !== "";
  const hasPub = get(env, "BRIDGE_UPDATER_PUBKEY") !== "";
  if (hasKey && !hasPub) {
    throw new Error("Set BRIDGE_UPDATER_PUBKEY with TAURI_SIGNING_PRIVATE_KEY, or the app can't verify the updates you sign.");
  }
  if (hasPub && !hasKey) {
    warnings.push("BRIDGE_UPDATER_PUBKEY is set but TAURI_SIGNING_PRIVATE_KEY isn't, so no update files are made.");
  }
  const updaterArtifacts = hasKey && hasPub;
  if (updaterArtifacts) overlay = merge(overlay, { bundle: { createUpdaterArtifacts: true } });

  return { signMode, overlay, warnings, updaterArtifacts };
}
