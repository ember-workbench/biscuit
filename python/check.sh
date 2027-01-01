#!/bin/sh
# The Python gate. It needs uv. The contract test reads packages/server/openapi.json, so run
# `pnpm build` first when the routes changed.
set -eu
root="$(cd "$(dirname "$0")" && pwd)"
for package in biscuit-django; do
  echo "== python/$package"
  cd "$root/$package"
  uv run ruff check
  uv run ruff format --check
  uv run mypy
  uv run pytest
done
# The sample of the guide, which is not in a package (ruff.toml).
echo "== docs-app/samples"
cd "$root/.."
uv run --project python/biscuit-django ruff check docs-app/samples
uv run --project python/biscuit-django ruff format --check docs-app/samples
