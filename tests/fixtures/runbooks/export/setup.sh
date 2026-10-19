#!/usr/bin/env bash
# Set up a team environment
# Creates a sandbox, finds the group's members and adds each one.
# Exported from Bridge. Sign in first (az login / pac auth create).
set -euo pipefail
{ command -v jq >/dev/null && jq -n '"" | halt_error(0)' >/dev/null 2>&1; } || { echo 'This script needs jq 1.6 or newer to read command results. Install it (for example: sudo apt-get install jq, or winget install jqlang.jq) and run it again.' >&2; exit 1; }
# rb_one prints one field of a command's JSON result; rb_list prints the field of every row, one per line.
rb_one() {
  sed -n '/^[[:space:]]*[[{]/,$p' | jq -js --arg at "$1" --argjson p "$2" --arg nf "${3:-}" '
    ($p | join(".")) as $f | (if length == 0 then [] else .[0] end) as $d
    | (if ($d | type) == "array" then $d else [$d] end) as $r
    | if ($r | length) > 1 then "\($at): expected one \($f), found \($r | length).\n" | halt_error(1) else . end
    | [$r[] | (try getpath($p) catch null) | select(. != null and . != "")] as $v
    | if ($v | length) == 0 then "\($at): expected one \($f), found none.\n" | halt_error(1)
      elif ($v[0] | type) == "object" or ($v[0] | type) == "array" then "\($at): \($f) is not a single value.\n" | halt_error(1)
      else ($v[0] | tostring) as $s
        | if $nf != "" and ($s | startswith("-")) and ($s | test("^-[0-9]+(\\.[0-9]+)?$") | not)
          then "\($at): a value for \($f) starts with '\''-'\'' and would read as a flag.\n" | halt_error(1)
          else $s end end'
}
rb_list() {
  sed -n '/^[[:space:]]*[[{]/,$p' | jq -js --arg at "$1" --argjson p "$2" --arg nf "${3:-}" '
    ($p | join(".")) as $f | (if length == 0 then [] else .[0] end) as $d
    | (if ($d | type) == "array" then $d else [$d] end) as $r
    | [$r[] | (try getpath($p) catch null) | select(. != null and . != "")] as $v
    | if any($v[]; type == "object" or type == "array") then "\($at): \($f) is not a single value.\n" | halt_error(1) else . end
    | [$v[] | tostring | split("\n")[] | sub("^\\s+"; "") | sub("\\s+$"; "") | select(. != "")] as $items
    | if ($items | length) == 0 then "\($at): found no \($f) values.\n" | halt_error(1)
      elif $nf != "" and any($items[]; startswith("-") and (test("^-[0-9]+(\\.[0-9]+)?$") | not))
      then "\($at): a value for \($f) starts with '\''-'\'' and would read as a flag.\n" | halt_error(1)
      else $items[] + "\n" end'
}
rb_status=0

# Variables. Set each one as RB_ plus its name in capitals, for example RB_NAME.
[ -n "${RB_NAME:-}" ] || { echo 'Set RB_NAME (Environment name).' >&2; exit 1; }
[ -n "${RB_GROUP:-}" ] || { echo 'Set RB_GROUP (Group).' >&2; exit 1; }
# Kept from step results below, never read from the environment.
unset RB_ENV RB_MEMBERS

# Step 1: Create the environment
rb_out=$( pac admin create --name "${RB_NAME}" --type Sandbox --json )
printf '%s\n' "$rb_out"
RB_ENV=$( printf '%s\n' "$rb_out" | rb_one 'Step 1' '["EnvironmentId"]' noflag )

# Step 2: List the group's members
rb_out=$( az ad group member list --group "${RB_GROUP}" -o json )
printf '%s\n' "$rb_out"
RB_MEMBERS=$( printf '%s\n' "$rb_out" | rb_list 'Step 2' '["userPrincipalName"]' noflag )

# Step 3: Add each team member
while IFS=$' \t\r' read -r rb_item <&3; do
  if [[ "$rb_item" == -* && ! "$rb_item" =~ ^-[0-9]+(\.[0-9]+)?$ ]]; then echo "Step 3: a value for members starts with '-' and would read as a flag." >&2; exit 1; fi
done 3<<< "${RB_MEMBERS//$'\r'/}"
rb_failed=(); rb_total=0
while IFS=$' \t\r' read -r rb_item <&3; do
  [ -n "$rb_item" ] || continue
  rb_total=$((rb_total + 1))
  pac admin assign-user --environment "${RB_ENV}" --user "${rb_item}" --role 'Basic User' || rb_failed+=("$rb_item")
done 3<<< "${RB_MEMBERS//$'\r'/}"
if [ "${#rb_failed[@]}" -gt 0 ]; then
  echo "Step 3: ${#rb_failed[@]} of ${rb_total} items failed:" >&2
  printf '%s\n' "${rb_failed[@]}" >&2
  rb_status=1
fi

exit "$rb_status"
