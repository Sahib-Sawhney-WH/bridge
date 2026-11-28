import type { ITheme } from "@xterm/xterm";

/** Maps the design tokens to an xterm theme. `read` returns a CSS variable's current value. */
export function xtermTheme(read: (cssVar: string) => string): ITheme {
  return {
    background: read("--bg-sunken"),
    foreground: read("--text"),
    cursor: read("--accent"),
    cursorAccent: read("--bg-sunken"),
    selectionBackground: read("--selection"),
    black: read("--ansi-black"), brightBlack: read("--ansi-bright-black"),
    red: read("--ansi-red"), brightRed: read("--ansi-bright-red"),
    green: read("--ansi-green"), brightGreen: read("--ansi-bright-green"),
    yellow: read("--ansi-yellow"), brightYellow: read("--ansi-bright-yellow"),
    blue: read("--ansi-blue"), brightBlue: read("--ansi-bright-blue"),
    magenta: read("--ansi-magenta"), brightMagenta: read("--ansi-bright-magenta"),
    cyan: read("--ansi-cyan"), brightCyan: read("--ansi-bright-cyan"),
    white: read("--ansi-white"), brightWhite: read("--ansi-bright-white"),
  };
}
