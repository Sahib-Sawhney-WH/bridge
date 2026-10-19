#!/usr/bin/env bash
# Tricky quoting
# Every hard case.
# Second line.
# Exported from Bridge. Sign in first (az login / pac auth create).
set -euo pipefail

# Variables. Set them in the environment to override the defaults.
RG=${RG:-'rg with spaces'}
[ -n "${ENV:-}" ] || { echo 'Set ENV (Environment `whoami` $HOME }).' >&2; exit 1; }
[ -n "${PW:-}" ] || { echo 'Set PW (Admin password). It is a secret, so it has no default.' >&2; exit 1; }

# Step 1: Spaces, quotes and dollars
az group show --name "${RG}" --query '[?name=='\''it'\'''\''s'\'']."id"' --tags '$HOME' '`whoami`' 100%

# Step 2: Newline, smart quotes and a leading dash
az tag create --tag-name 'line1
line2' --value '‘smart’ “dq”' --x -leading --tags=env="${ENV}" --empty '' || true

# Step 3: Set the admin's password
az vm user update --password "${PW}"
