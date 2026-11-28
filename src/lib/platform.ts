/** Host platform helpers for keyboard shortcuts, CLI install hints and default shell labels. */
export type Platform = "windows" | "macos" | "linux";

export function detectPlatform(nav?: { platform?: string; userAgent?: string }): Platform {
  const source = nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  const platform = source?.platform ?? "";
  const ua = source?.userAgent ?? "";
  if (/mac/i.test(platform) || /mac os x|macintosh/i.test(ua)) return "macos";
  if ((/linux|x11/i.test(platform) || /linux/i.test(ua)) && !/android/i.test(ua)) return "linux";
  return "windows";
}

export function isMac(platform: Platform = detectPlatform()): boolean {
  return platform === "macos";
}

/**
 * Primary shortcut modifier: Cmd (`metaKey`) on macOS, Ctrl (`ctrlKey`) elsewhere.
 * Requiring `!ctrlKey` on macOS keeps Unix terminal chords like Ctrl+C and Ctrl+K intact in xterm.
 */
export function hasPrimaryMod(
  e: { ctrlKey: boolean; metaKey: boolean; altKey?: boolean },
  platform: Platform = detectPlatform(),
): boolean {
  if (e.altKey) return false;
  return platform === "macos" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

export function modLabel(platform: Platform = detectPlatform()): "Cmd" | "Ctrl" {
  return platform === "macos" ? "Cmd" : "Ctrl";
}

export function ariaMod(platform: Platform = detectPlatform()): "Meta" | "Control" {
  return platform === "macos" ? "Meta" : "Control";
}

export function defaultShellLabel(platform: Platform = detectPlatform()): string {
  if (platform === "macos") return "zsh";
  if (platform === "linux") return "bash";
  return "Windows PowerShell";
}
