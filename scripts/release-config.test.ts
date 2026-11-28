import { releasePlan } from "./release-config.ts";

test("Windows: no sign mode produces unsigned MSI with one warning line", () => {
  const p = releasePlan({}, "win32");
  expect(p.signMode).toBe("none");
  expect(p.warnings).toEqual(["Unsigned build: set BRIDGE_SIGN_MODE to sign it."]);
  expect(p.overlay).toEqual({ bundle: { targets: ["msi"] } });
  expect(p.updaterArtifacts).toBe(false);
});

test("Windows: signtool uses the thumbprint, sha256 and RFC 3161 timestamps", () => {
  const p = releasePlan(
    { BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" },
    "win32",
  );
  expect(p.overlay).toEqual({
    bundle: {
      targets: ["msi"],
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

test("Windows: signtool honours a custom timestamp address", () => {
  const p = releasePlan(
    {
      BRIDGE_SIGN_MODE: "signtool",
      BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0",
      BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
      BRIDGE_TIMESTAMP_URL: " http://ts.example.com ",
    },
    "win32",
  );
  expect(JSON.stringify(p.overlay)).toContain('"timestampUrl":"http://ts.example.com"');
});

test("Windows: signtool without a valid thumbprint fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool" }, "win32")).toThrow("Set BRIDGE_CERT_THUMBPRINT to the certificate's 40-character thumbprint.");
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "xyz" }, "win32")).toThrow("40-character");
});

test("Windows: trusted-signing uses artifact-signing-cli in object form", () => {
  const p = releasePlan(
    { BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://wus2.codesigning.azure.net", BRIDGE_TS_ACCOUNT: "contoso", BRIDGE_TS_PROFILE: "bridge", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" },
    "win32",
  );
  expect(p.overlay).toEqual({
    bundle: {
      targets: ["msi"],
      windows: { signCommand: { cmd: "artifact-signing-cli", args: ["-e", "https://wus2.codesigning.azure.net", "-a", "contoso", "-c", "bridge", "-d", "Bridge", "%1"] } },
    },
  });
});

test("Windows: trusted-signing names the missing variable", () => {
  expect(() =>
    releasePlan({ BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://x", BRIDGE_TS_ACCOUNT: "a", BRIDGE_MSIX_PUBLISHER: "CN=Contoso" }, "win32"),
  ).toThrow("Set BRIDGE_TS_PROFILE for trusted-signing.");
});

test("Windows: a signed build needs the MSIX publisher", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0" }, "win32")).toThrow(
    "BRIDGE_MSIX_PUBLISHER",
  );
});

test("Windows: an unknown mode fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "yes" }, "win32")).toThrow("BRIDGE_SIGN_MODE must be signtool or trusted-signing.");
});

test("macOS: unsigned build targets dmg and app with one warning line", () => {
  const p = releasePlan({}, "darwin");
  expect(p.signMode).toBe("none");
  expect(p.overlay).toEqual({ bundle: { targets: ["dmg", "app"] } });
  expect(p.warnings).toEqual(["Unsigned build: set APPLE_SIGNING_IDENTITY to sign it."]);
});

test("macOS: signing identity validates notarization credentials and keeps secrets out of the overlay", () => {
  const signedOnly = releasePlan({ APPLE_SIGNING_IDENTITY: "Developer ID Application: Contoso (TEAM)" }, "darwin");
  expect(signedOnly.signMode).toBe("apple");
  expect(signedOnly.warnings).toEqual(["Notarization skipped: set APPLE_API_KEY or APPLE_ID credentials to notarize."]);

  const apiKey = releasePlan(
    {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Contoso (TEAM)",
      APPLE_API_KEY: "KEYID",
      APPLE_API_ISSUER: "ISSUER",
      APPLE_API_KEY_PATH: "/tmp/AuthKey.p8",
      APPLE_CERTIFICATE: "S3CRET-CERT",
      APPLE_CERTIFICATE_PASSWORD: "S3CRET-PASS",
    },
    "darwin",
  );
  expect(apiKey.signMode).toBe("apple");
  expect(apiKey.warnings).toEqual([]);
  expect(JSON.stringify(apiKey.overlay)).not.toMatch(/S3CRET|KEYID|ISSUER|AuthKey/);

  const appleId = releasePlan(
    {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Contoso (TEAM)",
      APPLE_ID: "rel@contoso.com",
      APPLE_PASSWORD: "S3CRET-APP-PASSWORD",
      APPLE_TEAM_ID: "TEAM123456",
    },
    "darwin",
  );
  expect(appleId.signMode).toBe("apple");
  expect(appleId.warnings).toEqual([]);
  expect(JSON.stringify(appleId.overlay)).not.toMatch(/S3CRET|contoso\.com|TEAM123456/);

  expect(() => releasePlan({ APPLE_API_KEY: "KEYID" }, "darwin")).toThrow("Set APPLE_SIGNING_IDENTITY");
  expect(() => releasePlan({ APPLE_SIGNING_IDENTITY: "ID", APPLE_API_KEY: "K" }, "darwin")).toThrow("Set APPLE_API_ISSUER for Apple notarization.");
  expect(() => releasePlan({ APPLE_SIGNING_IDENTITY: "ID", APPLE_ID: "a@b.com" }, "darwin")).toThrow("Set APPLE_PASSWORD for Apple notarization.");
  expect(() =>
    releasePlan({ APPLE_SIGNING_IDENTITY: "ID", APPLE_API_KEY: "K", APPLE_ID: "a@b.com" }, "darwin"),
  ).toThrow("Use either APPLE_API_KEY or APPLE_ID for notarization, not both.");
});

test("Linux: targets appimage and deb without signing warnings", () => {
  const p = releasePlan({}, "linux");
  expect(p.signMode).toBe("none");
  expect(p.warnings).toEqual([]);
  expect(p.overlay).toEqual({ bundle: { targets: ["appimage", "deb"] } });
  expect(p.updaterArtifacts).toBe(false);
});

test("update artifacts need both keys on every platform", () => {
  const both = releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE", BRIDGE_UPDATER_PUBKEY: "PUBLIC" }, "linux");
  expect(both.updaterArtifacts).toBe(true);
  expect(both.overlay).toEqual({ bundle: { targets: ["appimage", "deb"], createUpdaterArtifacts: true } });
  expect(() => releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE" }, "darwin")).toThrow(
    "Set BRIDGE_UPDATER_PUBKEY with TAURI_SIGNING_PRIVATE_KEY, or the app can't verify the updates you sign.",
  );
  expect(releasePlan({ BRIDGE_UPDATER_PUBKEY: "PUBLIC" }, "win32").warnings).toContain(
    "BRIDGE_UPDATER_PUBKEY is set but TAURI_SIGNING_PRIVATE_KEY isn't, so no update files are made.",
  );
});

test("signing and update overlays merge under bundle", () => {
  const p = releasePlan(
    {
      BRIDGE_SIGN_MODE: "signtool",
      BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0",
      BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
      TAURI_SIGNING_PRIVATE_KEY: "PRIVATE",
      BRIDGE_UPDATER_PUBKEY: "PUBLIC",
    },
    "win32",
  );
  const bundle = p.overlay.bundle as Record<string, unknown>;
  expect(bundle.targets).toEqual(["msi"]);
  expect(bundle.createUpdaterArtifacts).toBe(true);
  expect(bundle.windows).toBeDefined();
});

test("blank values count as unset", () => {
  expect(releasePlan({ BRIDGE_SIGN_MODE: "  ", TAURI_SIGNING_PRIVATE_KEY: "" }, "win32").signMode).toBe("none");
});

test("no secret ever reaches the overlay", () => {
  const env = {
    BRIDGE_SIGN_MODE: "trusted-signing",
    BRIDGE_TS_ENDPOINT: "https://x",
    BRIDGE_TS_ACCOUNT: "a",
    BRIDGE_TS_PROFILE: "p",
    BRIDGE_MSIX_PUBLISHER: "CN=Contoso",
    AZURE_CLIENT_SECRET: "S3CRET-1",
    TAURI_SIGNING_PRIVATE_KEY: "S3CRET-2",
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "S3CRET-3",
    BRIDGE_UPDATER_PUBKEY: "PUBLIC",
  };
  expect(JSON.stringify(releasePlan(env, "win32").overlay)).not.toMatch(/S3CRET/);
});
