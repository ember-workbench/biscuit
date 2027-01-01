#!/bin/sh
# The Ruby gate. It needs `bundle install` in each gem directory. The contract spec reads
# packages/server/openapi.json, so run `pnpm build` first when the routes changed.
set -eu
root="$(cd "$(dirname "$0")" && pwd)"
for gem in biscuit-ts-rails; do
  echo "== ruby/$gem"
  (cd "$root/$gem" && bundle exec rubocop && bundle exec steep check && bundle exec rspec)
done
# The sample of the guide, which is not in a gem (.rubocop.yml). It uses the RuboCop of the gem.
echo "== docs-app/samples"
cd "$root/.."
BUNDLE_GEMFILE="$root/biscuit-ts-rails/Gemfile" bundle exec rubocop docs-app/samples
