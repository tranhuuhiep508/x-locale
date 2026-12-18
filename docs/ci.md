# CI and merge checks

Every PR starts all three workflows. Each calls the same change selector. The
selector reads both sides of renames and all deletions from the merge-base diff.
The workflows load the selector and suppression policy from the PR base when
available. Keep ownership protection enabled for workflows and policy files.

| Changes | Suites |
| --- | --- |
| Root README and Markdown under docs | Policy only |
| frontend | Typecheck, lint, Vitest, build, API contract, browser |
| backend | Four PostgreSQL locales, import benchmark, API contract, CLI against the API, browser |
| cli-js | Linux and macOS on Node 18 and 24, CLI against the API, browser |
| e2e | Browser and database guard |
| Other paths, empty or uncertain diffs | All suites |

Mixed PRs use the union. Dependency changes also trigger GitHub dependency review.
Master runs every application suite. CLI dispatch runs all CLI checks and keeps
the existing master-only release behavior. Set the repository variable
`FORCE_FULL_CI=true` to disable selection on subsequent runs.

## Reviewing an agent PR

Open the CI run summary. Check sensitive paths and removed or edited tests first.
Review the coverage of changed executable lines and inspect any validation failures.
The path and diff checks are heuristics. They cannot assess whether assertions
match the intended behavior. Browser failures include a seven-day Playwright artifact.

- `frontend-quality` verifies frontend checks, generated API declarations and
  the policy job, including Gitleaks, new high or critical dependency findings,
  branch ancestry at event time and newly introduced test suppressions.
- `backend-quality` verifies all four locales and the 20k-key import statement and timing budgets.
- `cli-unit` verifies the actual offline-installed package on every platform.
  `cli-e2e` verifies the CLI against a live API.
- `e2e` verifies all four isolated shards. Each required summary accepts a skip
  only when the selector succeeded and excluded that suite.

Regenerate the tracked API declarations from the repository root with
`npm run gen:api --prefix frontend` after installing frontend dependencies.
The script imports FastAPI locally using the frozen backend lockfile.

## Activation and monitoring

1. Keep the existing five required check names. Once this change is merged,
   use an administrator credential to run `python3 .github/ci/protect.py` to
   preview the current rules with strict freshness enabled. Add `--apply` to
   update the ruleset. Only GitHub can invalidate a green run when master moves.
2. Add a second eligible maintainer to every rule in `.github/CODEOWNERS`.
   After that file is on master, preview with `python3 .github/ci/protect.py --owners`
   and apply with `--owners --apply`. This requires review on owned files,
   dismisses stale approvals, and leaves ordinary product changes without a
   new general approval requirement. The script refuses to enable ownership
   when a maintainer would have to approve their own work.
3. Coverage starts in reporting mode. Review representative backend and frontend
   changes, including uncovered new files, before setting the repository variable
   `ENFORCE_COVERAGE=true` to require at least 80% per affected component.
4. Compare 20 completed PR heads before and after rollout. Group by head SHA,
   count runner seconds across jobs, and measure elapsed time to the final
   required check. Compare median and p95 elapsed times, queue delays, reruns
   and failure rates. Track cancelled runs separately. Investigate any new
   master-only failures before widening the paths that skip tests.

## Browser timing

Playwright lists tests first. CI assigns the longest estimated files first to
the least-loaded of four shards. New specs are included automatically.
Initial weights use recent shard medians, file and test counts, and local
timings for the previous first shard. Refresh `.github/ci/durations.json`
with median per-file milliseconds from the four job summaries after several
successful runs. Keep each file intact so serial suites and database resets work.

Run `python3 -m unittest discover -s .github/ci`,
`backend/.venv/bin/python .github/ci/verify_gates.py` and `actionlint` when editing
the workflows. Check the union of the four Playwright test lists against the
unfiltered list, including duplicate counts.
