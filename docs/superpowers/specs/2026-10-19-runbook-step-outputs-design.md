# Part C2: Runbook steps that pass results forward

**Date:** 2026-10-19
**Builds on:** Part C (runbooks) and Part B (results table) of `2026-10-19-bridge-v1-completion-design.md`, both on `feat/v1-dropdowns-table`.
**Status:** design, awaiting approval.

## Why

Admins use runbooks for setup work: create a Power Platform environment, add people to it, install D365 apps into it. Today every step stands alone. After "create the environment" you copy its ID by hand and paste it into every later step, and adding a team means one step per person.

C2 lets a step hand its result to later steps, and lets one step run once per item in a list. The whole setup becomes one recipe.

**The test for every decision:** it should make an admin's job easier without being complex or over-confident. Bridge never guesses. When something is unclear, it stops and says what it needs.

## Goals

1. **Keep a value from a step's result.** For example, `EnvironmentId` from `pac admin create --json` becomes `${env}` for every later step.
2. **List variables.** A variable can hold a list, filled by pasting (one item per line) or by keeping a column from a step whose result has many rows (for example the members of an Entra group).
3. **"For each" steps.** A step can run once per item of a list variable. It carries on past failures and lists the failed items at the end.
4. **Export** keeps working for runbooks that use these, to PowerShell, bash, GitHub Actions and Azure DevOps.

## Non-goals

- Loops other than "for each item in one list". No conditions, no branching, no nested loops, no retries.
- Keeping values from text output. Only JSON results count: `-o json` for az, `--json` for pac.
- Importing lists from files (CSV and so on). You can paste a column instead.
- Doing arithmetic or string manipulation on kept values.
- Running steps in parallel.

## Anti-goals (a failure even if it technically works)

- **A runbook that needs a manual to read.** A step should read as plainly as it does today.
- **Bridge guessing.** It must never pick one row of many, fill an empty value, or invent a field name.
- **A secret that leaks** into a file, history, a log or an export.
- **Anything that runs by itself,** or a command that isn't shown before it runs.

## How it works for the admin

### Keeping a value

There are two ways to choose what to keep. Both write the same thing into the runbook.

1. **After a test run.** You run the step (for example in a dev tenant), and its result shows in the Table tab. In the runbook view, you click a column header or cell and choose **"Use this in later steps"**. Bridge suggests a variable name from the column (`EnvironmentId` → `environment_id`), and you can change it.
2. **Without running.** On the step, **"Keep from the result…"** lists the fields Bridge knows this command returns. In C2 these come only from curated overlay entries for common commands (at least `pac admin create`: Environment ID and Environment URL). Reading field lists from the Power Platform API description is later work (Claude's call: it would roughly double C2).

   If Bridge doesn't know the fields, it says so plainly: "Bridge doesn't know what this command returns. Run it once, or type the field name." You can type a field name, with dots for nested fields (`properties.id`).

Before you can keep anything, the step must ask for JSON output. If it doesn't, the step offers to turn on "Show results as a table", which adds `-o json` or `--json`, visibly, as today.

### Running

- When a step that keeps a value finishes, the value appears in the variable panel straight away. Every later step's preview then shows it filled in.
- Kept values are shown and editable before you run the next step, so you can always correct one by hand.
- They live in memory only and are cleared when the runbook closes, like typed values today.
- **One value expected:**
  - Exactly one non-empty value is kept.
  - If the result has several rows, an empty value, or no such field, the step is marked as needing attention and its message says which, for example "Expected one Environment ID, found 3." Step-by-step shows that message. Run all stops there.
- **A list expected:** the column's non-empty values become the list. An empty list stops Run all with a message.

### "For each" steps

- A step can be marked **"Run once for each item in `${members}`"**. Inside it, `${members}` means the current item.
- **Step by step:**
  - Its Run button runs all items one after another.
  - Each item gets its own line with a masked preview and a result (Done or Failed).
  - Every run goes through the normal guardrails and gets its own history row: "<runbook> · step N · item k".
- **Failures:**
  - A failed item does not stop the loop.
  - At the end the step shows "3 of 20 failed", the failed items, and a **Copy failed items** button.
  - Once the loop is done, the step counts as failed if any item failed. So Run all stops after it, unless the step has `stopOnFailure: false`.
- **Risk:**
  - A high-risk "for each" step can't be part of Run all, the same rule as today.
  - Run step by step, it asks for confirmation **once for the whole loop**, and never once per item. The confirmation lists every item.
  - In a PROD context, you confirm a high-risk loop by **typing the number of items** (for example "12"), shown next to the full list (user decision). That way you can't confirm without seeing how many will be affected.
  - The gate is asked once for the loop, using the step's template and its riskiest item. Each run still goes through the per-argv gate, and the loop's single confirmation covers those runs.
- **Stop:** the existing "Stop after this step" button also stops a loop after the current item.

### Secrets

- A kept field whose name looks secret (by the existing secret-flag heuristics: secret, password, key, token…) automatically becomes a **secret variable**: masked, memory-only, never saved.
- You can also mark any kept field secret yourself.
- **What "masked" covers** (Claude's call):
  - The terminal still shows what the CLI printed, as it would anywhere you ran that command. Bridge never saves it.
  - The Table tab masks a column that is kept as a secret.
  - The variable panel and every preview mask the value.
  - It never reaches a file, history or an export.
- The existing rule still holds: a secret variable can only be the value of a secret flag.
- A list variable can't be secret.

### The file format

The runbook YAML gains two optional keys per step and one optional key per variable. Files without them behave exactly as today.

```yaml
variables:
  env:     { label: Environment, list: false }
  members: { label: Team members, list: true }
steps:
  - title: Create the environment
    argv: ["pac", "admin", "create", "--name", "${name}", "--type", "Sandbox", "--json"]
    keep:
      env: EnvironmentId          # variable ← field in the JSON result
  - title: Add each team member
    argv: ["pac", "admin", "assign-user", "--environment", "${env}", "--user", "${members}", "--role", "Basic User"]
    forEach: members
    stopOnFailure: false
```

- A kept variable must be declared under `variables`.
- `keep` and `forEach` are validated at load, like the rest of the file:
  - `keep` targets must be declared variables, not secret list variables.
  - `forEach` must name a list variable that the step's argv uses.
  - A variable can be kept by only one step.
  - A step can't keep a variable it uses itself.
- In-app edits change only these keys, preserving comments, as today.

### Export

- **All four targets are supported.**
- **PowerShell:**
  - It uses `ConvertFrom-Json` to read kept values and `foreach` for loops.
  - A loop collects the failed items, prints them at the end and exits non-zero.
- **bash, GitHub Actions and Azure DevOps:**
  - They use `jq` to read kept fields. `jq` is preinstalled on GitHub- and Microsoft-hosted Linux runners.
  - The bash script checks for `jq` at the start and says how to install it if it's missing.
  - A loop reads the list one item per line, then prints the failures and exits non-zero.
- **Kept values in scripts:**
  - A kept value is a script variable set from the previous command's output. It's never a parameter, and never a CI input.
  - Kept secrets stay in script memory and are never echoed.
- **List variables:**
  - When the list is typed in, it becomes a parameter or input. In PowerShell it's a `[string[]]` parameter. In bash it's one item per line. In GitHub and Azure DevOps it's comma-separated, because their run forms take a single line; each item is trimmed and empty items are dropped (Claude's call).
  - When the list comes from a step, it's a kept value.
- **CI layout** (Claude's call): a runbook that uses `keep` exports as **one CI step** containing the whole script. A shell variable doesn't survive between CI steps, and the alternatives would write kept values, secrets included, to the runner's files. Inside that step, stop-on-failure and the secret guards work as they do in the bash export. Runbooks without `keep` keep today's one-CI-step-per-step layout.
- **Unchanged rules:** the existing rules all still apply, including `RB_` names, the cmd-metacharacter warnings, the PS 7.3 triggers and the CI refusals.

## Constraints (from CLAUDE.md and Part C)

- **Never hide the command.**
  - Previews show kept values as they arrive. Loops show every item's preview.
  - A kept value is substituted per argv element, never joined and re-split, as with typed values today. Kept values can't change the command path or flag names, by the same placeholder rules as today.
- **Never auto-execute.** Nothing here starts a run by itself. Run all keeps its confirmation, and every stop rule still applies.
- **Never touch credentials.** Secrets and kept values are never written to a file, history, log or export.
- **Works offline.** Field suggestions come from the bundled catalog and overlays.
- **Argv arrays end to end.** Shell quoting stays only in the exporter.

## Left to the builder

- Where field suggestions come from for each CLI: OpenAPI response schemas for pac, overlays, and possibly nothing for most az commands, which is acceptable.
- Reading the JSON result inside Bridge. Reuse the Part B results parsing, which already captures output in memory.
- How to show a loop's per-item lines without flooding the view. A collapsed list with counts is fine.
- History row wording, the exact copy of messages, and the UI layout, all within the existing conventions.
- How much of this is curated: start with `pac admin create` (EnvironmentId, EnvironmentUrl) and `az ad group member list` (userPrincipalName). More can come later.

## Calls Claude made (check these)

- **Field suggestions:** curated overlays only in C2. The Power Platform API description is later work.
- **CI layout:** one CI step per runbook when it uses `keep`.
- **CI list format:** list inputs are comma-separated in CI. One item per line in bash, `[string[]]` in PowerShell.
- **What "masked" covers:**
  - The terminal shows the CLI's own output.
  - The Table tab masks a kept-secret column.
  - Nothing is ever stored.
- **Smaller rules:**
  - A list variable can only be used in its "for each" step.
  - A "for each" step can't keep values.
  - Re-running a step that keeps a value clears and refills that value.
  - Run all's readiness check ignores kept variables that are still empty, because they fill in as it runs.

## Acceptance

1. Build a three-step runbook:
   - **Step 1:** create an environment (or, in the fake CLI, return its JSON), keeping `EnvironmentId` as `${env}`.
   - **Step 2:** list a group's members, kept as a list.
   - **Step 3:** assign each member to `${env}`.

   Run it step by step and with Run all. One member failing shows up at the end and doesn't stop the loop.
2. **Ambiguous capture:** a capture that finds several rows, or nothing, stops Run all with a plain message naming the step and field.
3. **Secret captured field:** a kept field named like a secret is masked and absent from every file, history row and export.
4. **Export:** export the runbook to all four targets. The PowerShell and bash scripts run end to end against the fake CLI, reporting the failed member and exiting non-zero.
5. **Old runbooks:** runbooks without `keep` or `forEach` behave and export exactly as before.
