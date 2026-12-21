#!/usr/bin/env bash
# Run at the repository root with CI_SOURCE_SHA set to the commit under test.
set -euo pipefail
[[ $(git rev-parse HEAD) == "${CI_SOURCE_SHA:?}" ]]
[[ $(uname -sm) == "Linux x86_64" ]]
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
cd "$tools"
curl -fsSL --retry 3 https://nodejs.org/dist/v26.14.0/node-v26.14.0-linux-x64.tar.xz -o node.tar.xz
curl -fsSL --retry 3 https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.26.0.tgz -o pnpm.tgz
sha256sum -c - <<'SUMS'
9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1  node.tar.xz
672f6842cc67f2141b1d452f456d8dcb262d091e4671afaa3c612667806e54ce  pnpm.tgz
SUMS
tar -xJf node.tar.xz --strip-components=1
tar -xzf pnpm.tgz --strip-components=1 -C bin package/pnpm
export PATH="$tools/bin:$PATH"
cd - >/dev/null
[[ $(node -v) == v26.14.0 && $(pnpm -v) == 12.26.0 ]]
export GOMAXPROCS=4 GOMEMLIMIT=16GiB RAYON_NUM_THREADS=4
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
cd apps/server
tests=(
  src/provider/ClaudeModelCatalog.test.ts
  src/provider/CodexChatGptModels.test.ts
)
# Older revisions lack quota routing. Once present, require the whole group.
routing=(
  src/provider/QuotaSnapshotAssembler
  src/provider/RolePicker
  src/orchestration-v2/IdleRoutePolicy
)
for module in "${routing[@]}"; do
  if [[ -f "$module.ts" || -f "$module.test.ts" ]]; then
    tests+=("${routing[@]/%/.test.ts}")
    break
  fi
done
# Vitest accepts a partial match when some of the requested files are absent.
for file in "${tests[@]}"; do
  [[ -f "$file" ]] || { echo "Missing baseline suite $file" >&2; exit 1; }
done
pnpm exec vp test run --maxWorkers=2 "${tests[@]}"
