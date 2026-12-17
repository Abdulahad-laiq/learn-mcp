#!/usr/bin/env bash
# The architecture check: fails the build when a change crosses one of the
# boundaries in ARCHITECTURE.md (book lesson 15.10). CI runs it on every push
# (.github/workflows/step-19.yml); run it yourself with `npm run check:architecture`.
#
# How it works: each rule is a grep over the source files. A rule fails if
# the grep finds a line that breaks it. The script also fails, instead of
# passing quietly, if a folder it checks is missing (a rename would otherwise
# leave a rule checking nothing) or if grep itself errors.
#
# What it CAN'T catch, so code review and the tests still matter:
#   - an import written in another way: a re-export ("export * from 'pg'" in an
#     allowed file, then imported from there), a dynamic import with a built
#     string, or an alias set in the bundler config
#   - logic mistakes inside the allowed files: src/db.ts setting the WRONG
#     company is legal to this script; the cross-tenant tests catch that
#   - a tenant ID taken from somewhere other than a tool's input (say, parsed
#     from free text); rule 5 only reads the schemas' field names
#   - KV keys or Durable Object names built from a variable that merely looks
#     right; rule 4 only checks where they are built
#   - anything in comments that happens to match is reported too (rare; reword
#     the comment rather than weaken the rule)
# Never change a rule here and the code it governs in the same change.

set -uo pipefail
cd "$(dirname "$0")/.."

failures=0
fail() { echo "FAIL  $1"; failures=$((failures + 1)); }
ok() { echo "ok    $1"; }

# Every folder and file the rules rely on must exist.
for path in src src/db.ts src/index.ts src/tools src/widgets src/tenant/names.ts src/state/index.ts src/auth src/security/confirm.ts widgets/src; do
  [ -e "$path" ] || { echo "FAIL  missing $path: a rule would check nothing. Update ARCHITECTURE.md and this script together."; exit 1; }
done

# search PATTERN PATHS... prints matching lines (file:line:text). grep exits
# 1 for "no match", which is fine; 2 or more is an error, which fails the run.
search() {
  local pattern=$1; shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then echo "FAIL  grep error: $out"; exit 2; fi
  printf '%s' "$out"
}

# check NAME HITS: the rule passes when HITS is empty.
check() {
  if [ -z "$2" ]; then ok "$1"; else fail "$1"; printf '%s\n' "$2" | sed 's/^/      /'; fi
}

# Rule 1: only src/db.ts loads the Postgres driver, connects or sets the tenant.
check "1. only src/db.ts imports pg as a value" \
  "$(search '(from "pg"|require\("pg"\)|import\("pg"\))' src | grep -v '^src/db\.ts:' | grep -vE ':[0-9]+:import type ')"
check "1. only src/db.ts opens a connection" \
  "$(search 'new (pg\.)?(Client|Pool)\(' src | grep -v '^src/db\.ts:')"
check "1. only src/db.ts calls set_config" \
  "$(search 'set_config' src | grep -v '^src/db\.ts:')"

# Rule 2: tools and widgets reach data only through forTenant.
check "2. tools and widgets never import pg" \
  "$(search 'from "pg"' src/tools src/widgets widgets/src)"
check "2. tools import only forTenant from src/db.ts" \
  "$(search 'from "\.\./db"' src/tools | grep -vE 'import \{ forTenant \} from "\.\./db"')"

# Rule 3: the tenant is resolved once per request, in src/index.ts.
check "3. only src/index.ts calls resolveTenant" \
  "$(search 'resolveTenant\(' src | grep -v '^src/index\.ts:' | grep -v '^src/tenant/')"

# Rule 4: names that carry the company are built by the tenant helpers.
check "4. org: keys and names are built only in src/tenant/names.ts" \
  "$(search '["'"'"'`]org:' src | grep -v '^src/tenant/names\.ts:')"
check "4. only src/state/index.ts picks a Durable Object" \
  "$(search '(idFromName|getByName|idFromString|newUniqueId)\(' src | grep -v '^src/state/index\.ts:')"

# Rule 5: no tool lets the caller name a company or a user.
check "5. no tool input has an orgId, org_id, userId or user_id field" \
  "$(search '\b(orgId|org_id|userId|user_id|organizationId)\s*:\s*z\.' src/tools)"

# Rule 6: secrets are read only where they are used.
check "6. BETTER_AUTH_SECRET is read only in src/auth" \
  "$(search 'BETTER_AUTH_SECRET' src | grep -v '^src/auth/')"
check "6. CONFIRMATION_SECRET is read only in src/security/confirm.ts" \
  "$(search 'CONFIRMATION_SECRET' src | grep -v '^src/security/confirm\.ts:')"

# Rule 7: widgets are UI only.
check "7. widgets import nothing from tools, db or tenant" \
  "$(search 'from "[./]*(src/)?(tools|db|tenant)(/|")' src/widgets widgets/src)"

echo
if [ "$failures" -gt 0 ]; then
  echo "Architecture check FAILED: $failures rule(s) broken. See ARCHITECTURE.md for each rule and why it exists."
  exit 1
fi
echo "Architecture check passed: every rule in ARCHITECTURE.md holds."
