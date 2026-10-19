/** Commands with a native preview. A fixed list: only az deployments have one. */
const WHAT_IF: Record<string, string> = {
  "az deployment group create": "az deployment group what-if",
  "az deployment sub create": "az deployment sub what-if",
  "az deployment mg create": "az deployment mg what-if",
  "az deployment tenant create": "az deployment tenant what-if",
};

export function whatIfFor(commandId: string): string | null {
  return WHAT_IF[commandId] ?? null;
}

/** The same argv with the path's `create` (index 3: az deployment <scope> create) swapped for `what-if`. */
export function whatIfArgv(argv: string[]): string[] {
  return argv.map((a, i) => (i === 3 && a === "create" ? "what-if" : a));
}
