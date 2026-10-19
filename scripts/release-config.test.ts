import { releasePlan } from "./release-config.ts";

test("no sign mode: unsigned, one warning line, empty overlay", () => {
  const p = releasePlan({});
  expect(p.signMode).toBe("none");
  expect(p.warnings).toEqual(["Unsigned build: set BRIDGE_SIGN_MODE to sign it."]);
  expect(p.overlay).toEqual({});
  expect(p.updaterArtifacts).toBe(false);
});

test("signtool uses the thumbprint, sha256 and RFC 3161 timestamps", () => {
  const p = releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" });
  expect(p.overlay).toEqual({
    bundle: {
      windows: {
        certificateThumbprint: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0",
        digestAlgorithm: "sha256",
        timestampUrl: "http://timestamp.digicert.com",
        tsp: true,
      },
    },
  });
  expect(p.warnings).toEqual([]);
});

test("signtool honours a custom timestamp address", () => {
  const p = releasePlan({
    BRIDGE_SIGN_MODE: "signtool",
    BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0", BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
    BRIDGE_TIMESTAMP_URL: " http://ts.example.com ",
  });
  expect(JSON.stringify(p.overlay)).toContain('"timestampUrl":"http://ts.example.com"');
});

test("signtool without a valid thumbprint fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool" })).toThrow("Set BRIDGE_CERT_THUMBPRINT to the certificate's 40-character thumbprint.");
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "xyz" })).toThrow("40-character");
});

test("trusted-signing uses artifact-signing-cli in object form", () => {
  const p = releasePlan({ BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://wus2.codesigning.azure.net", BRIDGE_TS_ACCOUNT: "contoso", BRIDGE_TS_PROFILE: "bridge", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" });
  expect(p.overlay).toEqual({ bundle: { windows: { signCommand: { cmd: "artifact-signing-cli", args: ["-e", "https://wus2.codesigning.azure.net", "-a", "contoso", "-c", "bridge", "-d", "Bridge", "%1"] } } } });
});

test("trusted-signing names the missing variable", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://x", BRIDGE_TS_ACCOUNT: "a", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" })).toThrow("Set BRIDGE_TS_PROFILE for trusted-signing.");
});

test("a signed build needs the MSIX publisher", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0" })).toThrow("BRIDGE_MSIX_PUBLISHER");
});

test("an unknown mode fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "yes" })).toThrow("BRIDGE_SIGN_MODE must be signtool or trusted-signing.");
});

test("update artifacts need both keys", () => {
  const both = releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE", BRIDGE_UPDATER_PUBKEY: "PUBLIC" });
  expect(both.updaterArtifacts).toBe(true);
  expect(both.overlay).toEqual({ bundle: { createUpdaterArtifacts: true } });
  expect(() => releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE" })).toThrow(
    "Set BRIDGE_UPDATER_PUBKEY with TAURI_SIGNING_PRIVATE_KEY, or the app can't verify the updates you sign.",
  );
  expect(releasePlan({ BRIDGE_UPDATER_PUBKEY: "PUBLIC" }).warnings).toContain(
    "BRIDGE_UPDATER_PUBKEY is set but TAURI_SIGNING_PRIVATE_KEY isn't, so no update files are made.",
  );
});

test("signing and update overlays merge under bundle", () => {
  const p = releasePlan({
    BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0", BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
    TAURI_SIGNING_PRIVATE_KEY: "PRIVATE", BRIDGE_UPDATER_PUBKEY: "PUBLIC",
  });
  const bundle = p.overlay.bundle as Record<string, unknown>;
  expect(bundle.createUpdaterArtifacts).toBe(true);
  expect(bundle.windows).toBeDefined();
});

test("blank values count as unset", () => {
  expect(releasePlan({ BRIDGE_SIGN_MODE: "  ", TAURI_SIGNING_PRIVATE_KEY: "" }).signMode).toBe("none");
});

test("no secret ever reaches the overlay", () => {
  const env = {
    BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://x", BRIDGE_TS_ACCOUNT: "a", BRIDGE_TS_PROFILE: "p", BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
    AZURE_CLIENT_SECRET: "S3CRET-1", TAURI_SIGNING_PRIVATE_KEY: "S3CRET-2", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "S3CRET-3", BRIDGE_UPDATER_PUBKEY: "PUBLIC",
  };
  expect(JSON.stringify(releasePlan(env).overlay)).not.toMatch(/S3CRET/);
});
