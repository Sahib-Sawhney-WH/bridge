import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const css = readFileSync(resolve(__dirname, "tokens.css"), "utf8");
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const pairs: [string, string][] = [
  ["text", "bg"], ["text-muted", "bg"], ["text-faint", "bg"],
  ["text-faint", "bg-raised"], ["text-muted", "bg-raised"], ["text", "bg-sunken"],
  ["accent-text", "bg-sunken"], ["on-accent", "accent"], ["danger", "danger-bg"], ["on-danger", "danger"],
  ["warn", "chrome"], ["text-muted", "chrome"],
  // The resolver popup: options on bg-raised, a highlighted option on bg-line (--border), the inline error and Retry.
  ["text", "bg-raised"], ["text", "border"], ["text-muted", "border"], ["danger", "bg"], ["accent-text", "bg"],
  // The results table and output tabs: counts, hints and headers on bg-sunken, the 5,000-row notice.
  ["text-muted", "bg-sunken"], ["text-faint", "bg-sunken"], ["warn", "bg-sunken"],
  // The Add to runbook dialog: the inline error and the "New runbook" link on bg-raised.
  ["danger", "bg-raised"], ["accent-text", "bg-raised"],
  // The runbook view: load warnings and risk tags on the pane background.
  ["warn", "bg"],
  // The export dialog: cmd warnings on bg-raised.
  ["warn", "bg-raised"],
  // The Settings button and the update notice sit on the context bar.
  ["text-faint", "chrome"], ["accent-text", "chrome"],
  // The context bar's error line and run text, and the danger text on the terminal pane.
  ["danger", "chrome"], ["danger", "bg-sunken"], ["text", "chrome"],
  // The Use this in later steps dialog on bg-raised: hints, the JSON warning and the inline errors; the toolbar button on bg-sunken.
  ["text-muted", "bg-raised"], ["warn", "bg-raised"], ["danger", "bg-raised"], ["text", "bg-sunken"], ["text-muted", "bg-sunken"],
];

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`${selector} block not found`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const dark = block(":root");
const lightOnly = block(':root[data-theme="light"]');
const light = { ...dark, ...lightOnly };
const hex = (theme: Record<string, string>, name: string) => {
  const v = theme[name];
  if (!v || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new Error(`--${name} is not a hex colour: ${v}`);
  return v;
};

describe.each([["dark", dark], ["light", light]] as const)("%s theme", (_name, theme) => {
  test.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (fg, bg) => {
    expect(contrast(hex(theme, fg), hex(theme, bg))).toBeGreaterThanOrEqual(4.5);
  });
});

test("the light theme redefines every token", () => {
  expect(Object.keys(lightOnly).sort()).toEqual(Object.keys(dark).sort());
});

const ansi = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]
  .flatMap((c) => [`ansi-${c}`, `ansi-bright-${c}`])
  .filter((n) => n !== "ansi-bright-white");
test.each(ansi)("light %s is readable on the terminal", (name) => {
  expect(contrast(hex(light, name), hex(light, "bg-sunken"))).toBeGreaterThanOrEqual(4.5);
});
