import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const css = readFileSync(resolve(__dirname, "tokens.css"), "utf8");
function token(name: string): string {
  const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!m?.[1]) throw new Error(`token --${name} not found`);
  return m[1];
}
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
];

test.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (fg, bg) => {
  expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(4.5);
});
