import { ariaMod, defaultShellLabel, detectPlatform, hasPrimaryMod, isMac, modLabel } from "./platform";

test("detects macOS, Linux and Windows", () => {
  expect(detectPlatform({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" })).toBe("macos");
  expect(detectPlatform({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe("linux");
  expect(detectPlatform({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).toBe("windows");
  expect(detectPlatform({ platform: "", userAgent: "" })).toBe("windows");
});

test("uses Cmd and metaKey on macOS, Ctrl and ctrlKey elsewhere", () => {
  expect(isMac("macos")).toBe(true);
  expect(isMac("windows")).toBe(false);
  expect(isMac("linux")).toBe(false);

  expect(modLabel("macos")).toBe("Cmd");
  expect(modLabel("windows")).toBe("Ctrl");
  expect(modLabel("linux")).toBe("Ctrl");

  expect(ariaMod("macos")).toBe("Meta");
  expect(ariaMod("windows")).toBe("Control");
  expect(ariaMod("linux")).toBe("Control");

  const meta = { ctrlKey: false, metaKey: true, altKey: false };
  const ctrl = { ctrlKey: true, metaKey: false, altKey: false };
  const both = { ctrlKey: true, metaKey: true, altKey: false };
  const withAlt = { ctrlKey: false, metaKey: true, altKey: true };

  expect(hasPrimaryMod(meta, "macos")).toBe(true);
  expect(hasPrimaryMod(ctrl, "macos")).toBe(false);
  expect(hasPrimaryMod(both, "macos")).toBe(false);
  expect(hasPrimaryMod(withAlt, "macos")).toBe(false);

  expect(hasPrimaryMod(ctrl, "windows")).toBe(true);
  expect(hasPrimaryMod(meta, "windows")).toBe(false);
  expect(hasPrimaryMod(ctrl, "linux")).toBe(true);
  expect(hasPrimaryMod(meta, "linux")).toBe(false);
});

test("default shell labels match each platform", () => {
  expect(defaultShellLabel("windows")).toBe("Windows PowerShell");
  expect(defaultShellLabel("macos")).toBe("zsh");
  expect(defaultShellLabel("linux")).toBe("bash");
});
