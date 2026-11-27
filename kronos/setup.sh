#!/usr/bin/env bash
# One-off setup for the Kronos shadow sidecar (Linux VPS, CPU only).
set -euo pipefail
cd "$(dirname "$0")"

KRONOS_COMMIT="${KRONOS_COMMIT:-67b630e67f6a18c9e9be918d9b4337c960db1e9a}"

# Upstream isn't pip-installable, so vendor a pinned checkout.
if [ ! -d vendor/Kronos/.git ]; then
  git clone --filter=blob:none https://github.com/shiyu-coder/Kronos.git vendor/Kronos
fi
git -C vendor/Kronos fetch --quiet origin
git -C vendor/Kronos checkout --quiet "$KRONOS_COMMIT"

python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/bin/pip install -r requirements.txt

echo "Done. Start with: .venv/bin/python server.py  (or install kronos-shadow.service)"
