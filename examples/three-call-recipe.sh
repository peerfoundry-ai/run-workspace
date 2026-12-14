#!/usr/bin/env bash
# Run Workspace 3-call recipe for PeerFoundry Run.
#
# Call 1: run with no key. The reply returns a pfw_ workspace token.
# Call 2: send the token. Change a file that call 1 saved.
# Call 3: send the token. List the saved files.
#
# Needs: bash, curl. Optional: python3 (pretty print).
# Cost: $0. The service is a beta and has no SLA.
#
# Resume mode: set PEERFOUNDRY_WORKSPACE_TOKEN to skip call 1.
# Feedback is opt in: set PEERFOUNDRY_FEEDBACK to a note of at most 500 characters.
# Do not put personal data, secrets, or tokens in the note.
set -euo pipefail

BASE="${PEERFOUNDRY_RUN_URL:-https://run.peerfoundry.ai}"
TOKEN="${PEERFOUNDRY_WORKSPACE_TOKEN:-}"

# Send the token only to a PeerFoundry host. Plain http works for 127.0.0.1 tests.
[[ "$BASE" =~ ^https://([a-z0-9-]+\.)*peerfoundry\.ai(:443)?$ || "$BASE" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || { echo "Refusing non-PeerFoundry host: $BASE" >&2; exit 1; }

pretty() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -m json.tool 2>/dev/null || cat
  else
    cat
  fi
}

# Send the token on stdin as a curl config. It never shows in the process list.
auth_curl() {
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS --fail-with-body -m 60 -K - -X POST "$@"
}

check_token() {
  [[ "$1" =~ ^pfw_[0-9a-f]{32}$ ]] || { echo "No pfw_ workspace token in the reply. Stop." >&2; exit 1; }
}

if [ -z "$TOKEN" ]; then
  echo "== Call 1. Run with no key. Create /workspace/notes.txt."
  REPLY1="$(curl -sS --fail-with-body -m 60 "$BASE/v1/run" -X POST \
    -H "content-type: application/json" \
    -d '{"language":"python","code":"open(\"/workspace/notes.txt\",\"w\").write(\"hello from call 1\\n\")"}')"
  printf '%s\n' "$REPLY1" | pretty
  TOKEN="$(printf '%s' "$REPLY1" | grep -o '"workspace_token": *"pfw_[0-9a-f]\{32\}"' | head -n 1 | sed 's/.*"\(pfw_[0-9a-f]*\)"/\1/')"
  check_token "$TOKEN"
  echo
  echo "Token prefix: ${TOKEN:0:8}..."
  echo "Only this reply returns the token. Save it now."
else
  check_token "$TOKEN"
  echo "== Call 1 skipped. Resume mode. Token prefix: ${TOKEN:0:8}..."
fi

echo
echo "== Call 2. Send the token. Add a line, then read the file."
auth_curl "$BASE/v1/run" \
  -H "content-type: application/json" \
  -d '{"language":"python","code":"f=open(\"/workspace/notes.txt\",\"a\");f.write(\"hello from call 2\\n\");f.close();print(open(\"/workspace/notes.txt\").read())"}' | pretty

echo
echo "== Call 3. Send the token. List the saved files."
echo "Check workspace_files and workspace_expires_at in the reply."
auth_curl "$BASE/v1/run" \
  -H "content-type: application/json" \
  -d '{"language":"python","code":"import os;print(sorted(os.listdir(\"/workspace\")))"}' | pretty

if [ -n "${PEERFOUNDRY_FEEDBACK:-}" ]; then
  echo
  echo "== Feedback. No key needed."
  FB="$(printf '%s' "$PEERFOUNDRY_FEEDBACK" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  curl -sS --fail-with-body -m 30 "$BASE/v1/feedback" -X POST \
    -H "content-type: application/json" \
    -d "{\"message\":\"$FB\"}" | pretty
fi

echo
echo "Done. To resume in a later session:"
echo "  export PEERFOUNDRY_WORKSPACE_TOKEN=\"<your pfw_ token>\""
echo "The workspace expires 7 days after its last use."
