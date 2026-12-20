#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "[1/4] Checking source files for sorry or custom axiom declarations..."
if grep -rnE '(^|[^[:alnum:]_])(sorry|axiom)([^[:alnum:]_]|$)' XpScapes/ XpScapes.lean CheckVectors.lean; then
  echo "ERROR: Found forbidden 'sorry' or 'axiom' token in Lean sources." >&2
  exit 1
fi
echo "OK: zero sorry / axiom declarations."

echo "[2/4] Building Lean 4 verification suite with lake build..."
lake build

echo "[3/4] Auditing theorem axiom dependencies..."
AXIOM_OUT="$(lake env lean VerifyAxioms.lean 2>&1)"
printf '%s\n' "$AXIOM_OUT"

if printf '%s\n' "$AXIOM_OUT" | grep -q 'sorryAx'; then
  echo "ERROR: sorryAx detected in axiom audit!" >&2
  exit 1
fi

if printf '%s\n' "$AXIOM_OUT" | grep -qE '(^|: )(error|warning):'; then
  echo "ERROR: Lean diagnostic error/warning detected during axiom audit!" >&2
  exit 1
fi

# Collapse wrapped axiom lists onto one line per theorem and verify every axiom is in Lean 4 core.
BAD_AXIOMS="$(
  printf '%s\n' "$AXIOM_OUT" \
    | awk '/^'\''/ { if (buf != "") print buf; buf = $0; next } { buf = buf " " $0 } END { if (buf != "") print buf }' \
    | grep 'depends on axioms:' \
    | sed 's/.*depends on axioms: \[\(.*\)\]/\1/' \
    | tr ',' '\n' \
    | sed 's/^ *//;s/ *$//' \
    | grep -vE '^(propext|Classical\.choice|Quot\.sound)$' \
    || true
)"
if [ -n "$BAD_AXIOMS" ]; then
  echo "ERROR: Non-standard axiom(s) detected:" >&2
  printf '%s\n' "$BAD_AXIOMS" >&2
  exit 1
fi

THEOREM_COUNT="$(printf '%s\n' "$AXIOM_OUT" | grep -c 'depends on axioms:')"

echo "[4/4] Cross-checking XpScapes.Scope against packages/protocol/test-vectors/scope-walk-v1.json..."
node extract-vectors.mjs | lake env lean --run CheckVectors.lean

echo "PASS: All ${THEOREM_COUNT} theorems built cleanly with zero sorry, zero custom axioms, and 100% vector cross-check agreement."
