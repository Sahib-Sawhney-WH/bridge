#!/usr/bin/env bash
# Tricky quoting
# Every hard case.
# Second line.
# Exported from Bridge. Sign in first (az login / pac auth create).
set -euo pipefail

# Variables. Set each one as RB_ plus its name in capitals, for example RB_RG.
RB_RG=${RB_RG:-'rg with spaces'}
[ -n "${RB_ENV:-}" ] || { echo 'Set RB_ENV (Environment `whoami` $HOME }).' >&2; exit 1; }
[ -n "${RB_PW:-}" ] || { echo 'Set RB_PW (Admin password). It is a secret, so it has no default.' >&2; exit 1; }

# Step 1: Spaces, quotes and dollars
az group show --name "${RB_RG}" --query '[?name=='\''it'\'''\''s'\'']."id"' --tags '$HOME' '`whoami`' 100%

# Step 2: Newline, smart quotes and a leading dash
az tag create --tag-name 'line1
line2' --value '‘smart’ “dq”' --x -leading --tags=env="${RB_ENV}" --empty '' || true

# Step 3: Set the admin's password
az vm user update --password "${RB_PW}"
