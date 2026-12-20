#!/usr/bin/env bash
# Checks the boundaries in ARCHITECTURE.md. CI runs it on every push (npm run check:architecture).
# It prints the rule, the file and the line of each crossing, and then exits with 1.
#
# It also fails when it cannot do its job: a folder is missing, a search breaks, or a file that a
# rule allows no longer exists. A check that could not look must never say that all is well.
#
# WHAT IT CANNOT CATCH. It searches text, one line at a time, and does not understand code:
#   - a driver or a helper that is reached under another name, through a re-export, or with an
#     import() whose path is put together at run time
#   - a statement that is spread over several lines, where one line alone looks harmless
#   - wrong code inside a file that a rule allows: db.ts may open transactions, and nothing here
#     sees whether it does so correctly. The tests do (test/rls.spec.ts, test/tenancy/)
#   - whether a query names the company: test/rls.spec.ts ("the query check") does that
#   - code after the end of a comment on the same line, because such a line counts as a comment
#   - packages under node_modules
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

for folder in src widgets scripts test; do
  if [ ! -d "$folder" ]; then
    echo "CANNOT CHECK: the folder $folder is missing"
    exit 2
  fi
done

crossings=0

# rule "<number and rule>" "<extended regex>" "<folder>" <files that may contain it...>
rule() {
  local name="$1" pattern="$2" folder="$3"
  shift 3
  local found status line allowed file problems=""
  found="$(grep -rnE --include='*.ts' --include='*.tsx' -e "$pattern" "$folder")"
  status=$?
  # grep: 0 found something, 1 found nothing, anything else is a failed search.
  if [ "$status" -gt 1 ]; then
    echo "CANNOT CHECK: the search for rule $name failed"
    exit 2
  fi
  for file in "$@"; do
    if [ ! -f "$file" ]; then
      echo "CANNOT CHECK: rule $name allows $file, which does not exist"
      exit 2
    fi
  done
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    # A comment may name the thing. Lines that start with * or // are comments here.
    [[ "${line#*:*:}" =~ ^[[:space:]]*(\*|//|/\*) ]] && continue
    for allowed in "$@"; do
      [ "${line%%:*}" = "$allowed" ] && continue 2
    done
    problems+="    $line"$'\n'
    crossings=$((crossings + 1))
  done <<< "$found"
  if [ -n "$problems" ]; then
    printf 'CROSSED  %s\n%s' "$name" "$problems"
  else
    printf 'ok       %s\n' "$name"
  fi
}

rule "1. Only src/db.ts uses the database driver" \
  "(from|import|require)[ (]*[\"']pg([-/][^\"']*)?[\"']" src src/db.ts

rule "2. Only src/tenant.ts calls forTenant (opens a transaction)" \
  "\bforTenant[ ]*(<[^>]*>)?\(" src src/db.ts src/tenant.ts

rule "3. Only src/db.ts sets the company of a transaction" \
  "set_config[ ]*\(|app\.tenant_id" src src/db.ts

rule "4. Only the tenant helpers build org:... names" \
  "[\"'\`]org:" src src/tenant.ts src/identity.ts

rule "5. Only src/user-state.ts and src/usage.ts open a Durable Object" \
  "\.(idFromName|idFromString|getByName|newUniqueId)[ ]*\(" src src/user-state.ts src/usage.ts

rule "6. Only src/app.ts reads a secret" \
  "\.(BETTER_AUTH_SECRET|CONFIRMATION_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|BREVO_API_KEY)\b" src src/app.ts

rule "7. No tool takes a company or a user ID as input" \
  "\b(org|organization|company|tenant|user|member)_?id[\"']?[ ]*:[ ]*(z\.|[A-Z][A-Za-z]*Schema)" src

# src/pages.ts is the script of the sign-in pages: its fetch runs in the browser, to this server.
rule "8. Only src/cimd-fetch.ts, src/webhook.ts, src/stripe.ts and src/email.ts call other servers" \
  "(await|return|=>|[=(,?:])[ ]*(globalThis\.)?fetch\(" src src/cimd-fetch.ts src/webhook.ts src/stripe.ts src/email.ts src/pages.ts

rule "9. Widgets import nothing from the server" \
  "from [\"']\.\./src/" widgets

rule "10. Widgets never insert HTML" \
  "dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write" widgets

if [ "$crossings" -gt 0 ]; then
  echo
  echo "$crossings line(s) cross a boundary. Change the code, or change ARCHITECTURE.md and this script in a commit of their own."
  exit 1
fi
echo
echo "All boundaries hold."
