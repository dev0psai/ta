#!/usr/bin/env bash
# GitHub settings for the public source repo. Run once right after it is made public: on the
# org's free plan these are only available for public repos (403/422 while private).
#   scripts/public-repo-settings.sh [owner/repo]     (default dev0psai/ta; needs gh, admin)
set -euo pipefail
R=${1:-dev0psai/ta}
[ "$(gh api "repos/$R" -q .visibility)" = public ] || { echo "$R is not public yet" >&2; exit 1; }

# 1. CI on pull requests from outside contributors waits for a maintainer's approval.
gh api -X PUT "repos/$R/actions/permissions/fork-pr-contributor-approval" -f approval_policy=all_external_contributors

# 2. main: changes through pull requests with green CI; no force push, no deletion, linear history.
#    macOS is not a required check: GitHub's hosted macOS runners queue for 15+ minutes at busy
#    hours (the job is then cancelled before it starts); it still runs and macos-retry reruns it.
gh api -X POST "repos/$R/rulesets" --input - <<'JSON'
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [{ "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": true } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": true, "required_status_checks": [
      { "context": "secret-scan" },
      { "context": "build (linux, 22)" }, { "context": "build (linux, 24)" },
      { "context": "build (windows, 22)" }, { "context": "build (windows, 24)" } ] } }
  ]
}
JSON

# 3. Tags v*: only maintainers create them (a tag publishes a release).
gh api -X POST "repos/$R/rulesets" --input - <<'JSON'
{
  "name": "release tags",
  "target": "tag",
  "enforcement": "active",
  "bypass_actors": [{ "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }],
  "conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
  "rules": [{ "type": "creation" }, { "type": "update" }, { "type": "deletion" }]
}
JSON

# 4. Secret scanning with push protection, private vulnerability reporting.
# (JSON body: the -F 'a[b][c]=x' form is accepted but changes nothing here.)
gh api -X PATCH "repos/$R" --input - >/dev/null <<'JSON'
{"security_and_analysis": {"secret_scanning": {"status": "enabled"}, "secret_scanning_push_protection": {"status": "enabled"}}}
JSON
gh api -X PUT "repos/$R/private-vulnerability-reporting" >/dev/null

gh api "repos/$R" -q '.security_and_analysis'
gh api "repos/$R/rulesets" -q '.[] | "ruleset: \(.name) (\(.enforcement))"'
echo "done: $R"
