#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error::[fork-guard] $*" >&2
  exit 1
}

echo "[fork-guard] Verifying Apparux/monitor invariants..."

# 1. No leftover Git conflict markers in tracked files (excluding sync helper scripts)
if git grep -nE '^(<<<<<<< |>>>>>>> |\|\|\|\|\|\|\| )' -- . ':!.github/scripts/' >/dev/null 2>&1; then
  git grep -nE '^(<<<<<<< |>>>>>>> |\|\|\|\|\|\|\| )' -- . ':!.github/scripts/' >&2
  fail "Found unresolved Git conflict markers"
fi

# 2. Cargo.toml fork metadata
grep -Fq 'repository = "https://github.com/Apparux/monitor"' Cargo.toml \
  || fail "Cargo.toml lost repository = https://github.com/Apparux/monitor"

# 3. src/main.rs fork repos & custom Ed25519 AGENT_SIGNING_KEY
grep -Fq 'pub const AGENT_REPO: &str = "Apparux/agent";' src/main.rs \
  || fail "src/main.rs lost AGENT_REPO = Apparux/agent"
grep -Fq 'pub const HUB_REPO: &str = "Apparux/monitor";' src/main.rs \
  || fail "src/main.rs lost HUB_REPO = Apparux/monitor"

python3 - <<'PY'
import re, sys
from pathlib import Path

src = Path("src/main.rs").read_text(encoding="utf-8")
m = re.search(r"const\s+AGENT_SIGNING_KEY\s*:\s*\[u8;\s*32\]\s*=\s*\[([^\]]+)\];", src, re.S)
if not m:
    print("src/main.rs missing AGENT_SIGNING_KEY", file=sys.stderr)
    sys.exit(1)
vals = [int(x, 0) for x in re.findall(r"0x[0-9a-fA-F]+|\d+", m.group(1))]
expected = [
    0x50, 0x65, 0x6a, 0xa3, 0x43, 0xbc, 0x8c, 0xb4,
    0x06, 0x3a, 0xfe, 0x9e, 0x18, 0xa0, 0xa8, 0x34,
    0xdd, 0x92, 0xd4, 0x7e, 0xc7, 0x18, 0xe0, 0x83,
    0x65, 0xfe, 0xfa, 0x24, 0xf8, 0x1e, 0x6e, 0x55,
]
if vals != expected:
    print(f"AGENT_SIGNING_KEY bytes mismatch! got {vals!r}", file=sys.stderr)
    sys.exit(1)
PY

# 4. install-hub.sh fork REPO
grep -Fq 'REPO="Apparux/monitor"' install-hub.sh \
  || fail "install-hub.sh lost REPO=\"Apparux/monitor\""

# 5. CI fork E2E gates intact
grep -Fq 'repository: Apparux/agent' .github/workflows/ci.yml \
  || fail ".github/workflows/ci.yml lost Apparux/agent E2E checkout"
grep -Fq 'ROUTE_E2E=1' .github/workflows/ci.yml \
  || fail ".github/workflows/ci.yml lost ROUTE_E2E=1 check"

# 6. Core fork feature files still present
for required in \
  src/route.rs \
  web-admin/src/pages/NodeRouteDialog.tsx \
  web-admin/scripts/route-browser.mjs; do
  [[ -f "$required" ]] || fail "Required fork file missing: $required"
done

echo "[fork-guard] All Apparux/monitor invariants verified."
