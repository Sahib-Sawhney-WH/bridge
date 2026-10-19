#!/usr/bin/env bash
# E2E steps
# Exported from Bridge. Sign in first (az login / pac auth create).
set -euo pipefail

# Variables. Set them in the environment to override the defaults.
[ -n "${VALUE:-}" ] || { echo 'Set VALUE (Value). It is a secret, so it has no default.' >&2; exit 1; }

# Step 1: List resource groups.
az group list

# Step 2: Save a secret to a key vault, or add a new version if it exists.
az keyvault secret set --name n --vault-name kv --value "${VALUE}"
