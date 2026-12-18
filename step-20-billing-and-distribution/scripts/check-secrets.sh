#!/usr/bin/env bash
# Fails if a secret is about to be committed from this step (step 18: "Make
# sure no secret is committed"). CI runs it on every push; run it yourself
# before a commit with `npm run check:secrets`.
#
# It checks the files git would commit (tracked or new, not ignored):
#   1. no secrets FILE: .dev.vars*, .env, hyperdrive-*.json, .deploy-secrets*
#      (only .dev.vars.example may be committed, with placeholders)
#   2. no secret VALUE: connection strings with a password, API keys and
#      tokens in the shapes Neon, Anthropic, Cloudflare and GitHub use, and
#      private keys
#   3. no secret NAME given a value in a committed file, such as
#      BETTER_AUTH_SECRET=... outside .dev.vars.example
set -euo pipefail
cd "$(dirname "$0")/.."

files=$(git ls-files --cached --others --exclude-standard -- . | grep -v '^node_modules/' || true)
fail=0

bad_files=$(printf '%s\n' "$files" | grep -E '(^|/)(\.dev\.vars(\..+)?|\.env|hyperdrive-.*\.json|\.deploy-secrets.*)$' | grep -v '\.dev\.vars\.example$' || true)
if [ -n "$bad_files" ]; then
  echo "FAIL  secrets files would be committed (they belong in .gitignore):"
  printf '      %s\n' $bad_files
  fail=1
fi

# Text files only; screenshots and the lockfile hold no secrets of ours.
text=$(printf '%s\n' "$files" | grep -vE '\.(png|jpg|jpeg|gif|webp|ico|zip)$|package-lock\.json$' || true)
patterns='postgres(ql)?://[^:@/ ]+:[^@/ $]{6,}@|sk-ant-[A-Za-z0-9_-]{20,}|napi_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|(sk|rk)_(test|live)_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
if [ -n "$text" ]; then
  hits=$(printf '%s\n' "$text" | xargs -d '\n' grep -nIE "$patterns" -- 2>/dev/null | grep -v 'USER:PASSWORD@' || true)
  if [ -n "$hits" ]; then
    echo "FAIL  something that looks like a secret value (file:line, value not shown):"
    printf '%s\n' "$hits" | cut -d: -f1,2 | sed 's/^/      /'
    fail=1
  fi
  names='^(BETTER_AUTH_SECRET|CONFIRMATION_SECRET|ANTHROPIC_API_KEY|EVAL_MCP_TOKEN|WORKERS_AI_API_TOKEN|OWNER_DATABASE_URL|CLOUDFLARE_API_TOKEN|NEON_API_KEY)=[^[:space:]]+'
  hits=$(printf '%s\n' "$text" | grep -v '\.dev\.vars\.example$' | xargs -d '\n' grep -nIE "$names" -- 2>/dev/null || true)
  if [ -n "$hits" ]; then
    echo "FAIL  a secret variable is given a value in a committed file (file:line):"
    printf '%s\n' "$hits" | cut -d: -f1,2 | sed 's/^/      /'
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "Secret check FAILED. Move the value to .dev.vars (or a .dev.vars.<mode> file), or a Worker/GitHub secret."
  exit 1
fi
echo "Secret check passed: no secrets file or secret value would be committed from this step."
