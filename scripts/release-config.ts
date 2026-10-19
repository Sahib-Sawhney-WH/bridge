export type SignMode = "none" | "signtool" | "trusted-signing";
export type ReleasePlan = {
  signMode: SignMode;
  overlay: Record<string, unknown>;
  warnings: string[];
  updaterArtifacts: boolean;
};

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;

const DEFAULT_TIMESTAMP_URL = "http://timestamp.digicert.com";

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

function signingOverlay(mode: SignMode, env: Env): Obj {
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

/** Throws an Error with a plain-English message when the variables are inconsistent. Never copies a secret into the overlay. */
export function releasePlan(env: Env): ReleasePlan {
  const warnings: string[] = [];
  const rawMode = get(env, "BRIDGE_SIGN_MODE");
  if (rawMode !== "" && rawMode !== "signtool" && rawMode !== "trusted-signing") {
    throw new Error("BRIDGE_SIGN_MODE must be signtool or trusted-signing.");
  }
  const signMode: SignMode = rawMode === "" ? "none" : rawMode;
  if (signMode === "none") warnings.push("Unsigned build: set BRIDGE_SIGN_MODE to sign it.");

  let overlay = signingOverlay(signMode, env);
  if (signMode !== "none" && get(env, "BRIDGE_MSIX_PUBLISHER") === "") {
    throw new Error("Set BRIDGE_MSIX_PUBLISHER to the signing certificate's subject, or the MSIX won't install.");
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
