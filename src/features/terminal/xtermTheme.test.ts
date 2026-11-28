import { xtermTheme } from "./xtermTheme";

test("maps every token to the xterm theme", () => {
  const t = xtermTheme((name) => `v(${name})`);
  expect(t.background).toBe("v(--bg-sunken)");
  expect(t.foreground).toBe("v(--text)");
  expect(t.cursor).toBe("v(--accent)");
  expect(t.selectionBackground).toBe("v(--selection)");
  expect(t.brightMagenta).toBe("v(--ansi-bright-magenta)");
  expect(Object.keys(t)).toHaveLength(21);
});
