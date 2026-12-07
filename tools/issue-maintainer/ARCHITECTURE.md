# Issue maintenance architecture

This document describes the implemented system. Use the [operating guide](README.md)
for setup and maintainer commands.

## 1. Design and scope

Both hosted paths use GitHub Agentic Workflows (`gh-aw`) with Copilot as the
engine. Trusted Actions jobs and Node.js helpers perform deterministic operations;
the agent supplies semantic judgments.

| Path | Trigger | Agent work | External effects |
| --- | --- | --- | --- |
| Monitor | Twice-daily schedule or manual date-range sweep | Shallow reading of issue reports/discussion and recent duplicate searches | Potential-duplicate comments, reported-regression labels, unmistakable-spam closure, one Teams digest |
| Investigator | Authorized `/issue-investigate` issue comment | Static source/history/documentation investigation | One investigation comment per command comment ID |

The paths do not dispatch each other. Neither executes reported reproductions,
tests, builds, or bug-reproduction containers, even when requested by a maintainer.
There is no execution permission option, automatic fix, branch creation, or PR
creation. gh-aw still runs infrastructure commands and engine/MCP containers;
"no reproduction execution" does not mean "no infrastructure code."

### Overlap and a completed-issue ledger, not execution recovery

Monitor runs every 12 hours and normally reads the preceding **48 hours** of
new open issues. It excludes issues already recorded as fully completed, avoiding
repeated duplicate searches and regression/spam assessment. Unfinished issues
are assessed from scratch in the overlap. Existing bot comments, labels, and
closed state prevent repeating normal GitHub actions on retries.

The best-effort ledger holds only completed issue IDs and creation timestamps.
There is **no creation-time checkpoint, saved model decision, execution journal,
or notification outbox**. Each assessment starts from GitHub's current issue state.
The design prioritizes avoiding incorrect actions over guaranteeing delivery of
every alert. Recovery is a later sweep, a bounded notification retry, or a manual
date-range run, not resuming a saved model decision.

This accepts missed alerts after failures, possible duplicate alerts after an
ambiguous HTTP response, and missed intake during outages longer than the overlap.
Those are explicit operational limits, not exactly-once guarantees.

## 2. Components

Paths are relative to the repository root.

| Component | Purpose |
| --- | --- |
| [`.github/agents/issue-maintainer.agent.md`](../../.github/agents/issue-maintainer.agent.md) | Shared role and evidence/behavior restrictions; not executable authorization |
| [`.github/skills/issue-monitor/SKILL.md`](../../.github/skills/issue-monitor/SKILL.md) | Shallow monitor procedure and structured intake decision contract |
| [`.github/skills/issue-investigation/SKILL.md`](../../.github/skills/issue-investigation/SKILL.md) | Interactive questions, clarification, routing, and requested static investigation; context-specific reporting |
| [`.github/workflows/issue-monitor.md`](../../.github/workflows/issue-monitor.md) | Monitor configuration, custom jobs, safe output, and prompt |
| [`.github/workflows/issue-maintainer.md`](../../.github/workflows/issue-maintainer.md) | Investigator configuration, authorization, Learn MCP, and publication |
| [`.github/workflows/issue-monitor.lock.yml`](../../.github/workflows/issue-monitor.lock.yml) | Generated executable monitor |
| [`.github/workflows/issue-maintainer.lock.yml`](../../.github/workflows/issue-maintainer.lock.yml) | Generated executable investigator |
| [`.github/aw/actions-lock.json`](../../.github/aw/actions-lock.json) | Compiler action-resolution bookkeeping |
| [`github.mjs`](github.mjs) | Repository context, REST/pagination, output approval, provenance, comment replay checks, and maintainer authorization |
| [`monitor.mjs`](monitor.mjs) | Date-window intake, completion ledger validation/pruning, independent issue actions, per-run results/digest, and bounded Teams delivery |
| [`investigate.mjs`](investigate.mjs) | Investigation authorization and report publication entry points |
| [`teams.mjs`](teams.mjs) | Restricted Teams Workflows HTTPS transport |
| [`automation.test.mjs`](automation.test.mjs) | Helper tests and generated-workflow capability checks |
| [`.gitattributes`](../../.gitattributes) | Marks lock workflows as generated for GitHub presentation |

GitHub executes the `.lock.yml` files, not Markdown. Edit the authored definitions
or shared instructions and recompile with **gh-aw v1.2.2**. Do not hand-edit locks.

Both workflows retain the shared `issue-maintainer` agent for common trust,
no-execution, and authorization boundaries. It explicitly routes scheduled and
manual monitor sweeps only to `issue-monitor`; interactive assistance and requested
investigation use `issue-investigation`. Each workflow runtime-imports its own
skill. Monitor guidance contains no broader interactive investigation procedure.
The investigation skill answers questions and routing requests at the needed
depth rather than automatically requiring source analysis. Interactive responses
remain proposals; the hosted investigator still publishes only its specific
plain-language report, without labeling, closure, or Teams permissions.

## 3. Monitor flow

```mermaid
flowchart TD
    A["Schedule / manual date range"] --> B["Activation"]
    B --> C["Intake: restore best-effort ledger; exclude completed issues"]
    C --> D["Agent: shallow issue assessment"]
    D --> E{"Detection explicitly approves?"}
    E -->|No| F["No publication or notification"]
    E -->|Yes| G["Publisher: validate scope, then handle each issue independently"]
    G --> H["Record confirmed actions and issue errors"]
    H --> I["Save completed IDs; upload results + digest, including partial success"]
    I --> J["Teams: one digest, at most three delivery attempts"]
```

Compiler-owned jobs also handle prompt preparation, accounting, redaction,
detection, and conclusion reporting. The diagram shows the application path.

### Scheduling and intake

- Cron is `17 5,17 * * *`: 05:17 and 17:17 UTC; GitHub may delay execution.
- Intake runs only on the hosting repository's default branch.
- Workflow concurrency group `issue-monitor` serializes runs without cancelling
  the current run. It is not an unlimited pending-run queue.
- Operations use `GITHUB_REPOSITORY`. Forks operate on their own issues/events,
  not upstream issues.
- Optional manual `since` and `until` inputs are inclusive UTC ISO timestamps.
  `until` defaults to now; `since` defaults to 48 hours before `until`.
  Invalid calendar dates, reversed ranges, and future end times are rejected.
- `ignore_completed: true` bypasses the ledger for the selected range. Later
  edits do not automatically invalidate a recorded completion.
- The REST reader lists issues with `state=all`, descending creation time, and
  excludes PRs and closed issues from assessment. It stops after reaching older
  entries or the final page. Incomplete retrieval after 100 pages of 100 fails.
- All uncompleted open issues in the selected range are included, ordered by
  creation time and issue number. There is no 25-issue cap that starves later issues.
  Very busy windows may exceed the agent's time/output budget; use smaller manual
  ranges rather than silently dropping issues.
- Initially the latest 50 comment bodies are supplied; truncation is flagged.
  The agent must abstain if missing context could change the decision.
- A comment-fetch failure skips only that issue. Intake logs the error and
  includes it in `intakeErrors`, not the agent's `issues` assessment array.
  The publisher carries these failures into its results and removes any prior
  completion for those failed forced reassessments, leaving them eligible for retry.
  Failure to retrieve the issue list itself still fails intake.

Intake writes `monitor-input.json`. The agent gets a copy under
`/tmp/gh-aw/agent/intake`; the publisher downloads the original independently.
The snapshot contains repository, intake time, selected window, duplicate cutoff,
issues, and per-issue intake errors. It contains no historical ledger or execution state. A separate
`issue-monitor-ledger-input` artifact transfers the normalized starting ledger
to the trusted publisher only. An unfinished issue edited while in the overlap
is reconsidered on the next sweep; completed issues are skipped even after edits.

### Semantic assessment

Monitor has read-only GitHub issue/label tools, with shell and CLI proxy disabled.
It must not inspect source, execute snippets, or investigate root causes.
Duplicate search uses up to four targeted searches and five candidate reads per
issue as prompt-level limits, not a deterministic similarity index.

Checks run in order: **spam -> duplicate -> regression**. A confident spam
finding stops assessment before duplicate search or regression work. A strong
duplicate finding stops assessment before regression work. An incomplete check
also stops the sequence; later checks are skipped rather than treating missing
evidence as a negative. Ambiguous spam is not a positive finding and may still
allow duplicate assessment when the spam check was adequately performed.

An already-known duplicate also stops before regression, without new publication
or duplicate searches. The agent uses `existingDuplicate` with either
`{ "label": "Resolution-Duplicate" }` or a positive `commentId` and exact
`evidence` quote. The publisher checks the live label, or fetches the comment,
checks its issue URL and quote, and requires the human author's current
write/maintain/admin permission. This monitor's own marked `github-actions[bot]`
comment is also accepted; reporter claims and arbitrary bot comments are not.
Known resolutions need not satisfy the recent-candidate window for new searches.

Duplicate candidates can be open or closed and must be older than the assessed
issue, created within the preceding **21 days at sweep start**. A historical
manual intake does not move that candidate cutoff back in time.

### Decision and action contract

The agent calls `apply-monitor` once with a complete JSON decision array encoded
in a string, capped at 150,000 characters. Each entry has `issue`, explicit
`checks` statuses, and optional `duplicate`, `regression`, and `spam` objects.
`existingDuplicate` is a separate finding without an action request and cannot
coexist with any of those action objects.
For example, a completed negative assessment is:

```json
{
  "issue": 42,
  "checks": { "spam": "complete", "duplicate": "complete", "regression": "complete" }
}
```

Every check status must be `complete`, `incomplete`, or `skipped`. A positive
spam finding requires duplicate/regression to be `skipped`; a positive duplicate
finding requires regression to be `skipped`. An `existingDuplicate` finding
likewise requires a complete duplicate check and skipped regression.
Failed search/tool access, unavailable essential discussion, or execution limits require `incomplete`, a
specific `incompleteReason`, and all later checks to be `skipped`. An incomplete
or skipped check cannot request an action. Unjustified skips, out-of-order
statuses, and multiple action types are rejected before that issue's GitHub reads.
Adequate assessment finding no strong match, no established regression, or no
unmistakable spam is complete, not a reason to retry indefinitely. These are
agent attestations validated structurally, not proof of semantic correctness.
See the [monitor skill](../../.github/skills/issue-monitor/SKILL.md) for the schema.

Before any writes, the helper verifies complete batch identity: exactly one
entry for every selected issue, no repeated or foreign IDs. Other validation
and execution run independently per issue. Invalid evidence, a stale issue, or
an API failure on one issue is recorded without stopping later issues.

| Action | Required judgment | Deterministic boundary |
| --- | --- | --- |
| Duplicate | Same specific behavior plus distinguishing details, without material contradiction | One to three older targets; date/non-PR checks; exact source and target quotes; potential-duplicate comment only |
| Existing duplicate | Already resolved by duplicate label or trusted duplicate confirmation | Live evidence/author verification; no comment, label, or Teams action; regression skipped |
| Regression | Reported previously working behavior fails; distinguish affected versions from baseline | Only missing `7.6-regression` / `7.7-regression` labels; family must occur in discussion; labels must already exist |
| Spam | Unmistakably unrelated promotion/scam | Exclusive of other actions; exact quote and reason; respect `KeepOpen` / `Keep Open`; fixed explanation and close as `not_planned` |
| No finding | No useful permitted action | No mutation or alert; ledger completion requires three completed negative checks |

At most one of spam, duplicate, or regression can be recommended per issue.
Explanations and evidence
quotes must be 12-1,000 characters. Quotes are checked against supplied source
discussion and live duplicate-target title/body/comments. These checks do not
prove semantic correctness.

For each decision, including negative assessments, the publisher fetches the live issue, rejects PRs,
skips already closed issues, and requires title/body and `updated_at` to match
intake. All preflight checks for that issue complete before its first mutation.
This is an optimistic check, not an atomic lock against concurrent human edits.

## 4. Replay prevention and per-run results

Normal overlapping sweeps avoid repeated GitHub effects using existing state:

| Effect | Replay prevention |
| --- | --- |
| Duplicate comment | Existing `github-actions[bot]` comment with `<!-- issue-monitor:duplicate:v1 -->` |
| Spam explanation | Existing `github-actions[bot]` comment with `<!-- issue-monitor:spam:v1 -->` |
| Regression label | Add only labels absent from the live issue |
| Spam closure | Closed issues are not selected; a newly closed live issue is skipped |
| Investigation report | Bot comment with `<!-- issue-investigation:<command-comment-id> -->` |

Reporter-copied markers do not suppress publication. If the issue is reassessed,
deleting a bot comment or removing a regression label allows the action again.
Concurrent changes
after preflight and accepted-write/lost-response failures can still cause repeats.
`postOnce()` returns whether it created a comment so the monitor only records
newly posted duplicate comments for notification.

An existing `Resolution-Duplicate` label also suppresses a new duplicate comment,
even if the agent mistakenly requests publication instead of `existingDuplicate`.
Confirmed existing duplicates complete without a new action or Teams alert.

The publisher records each confirmed action immediately in its in-memory run
result. If a later action or another issue fails, earlier successes remain in the
digest. It does not roll back completed GitHub effects.

`monitor-results.json` contains `repository`, `runUrl`, `window`, `actions`, and
per-issue `errors`, including comment-fetch failures from intake.
`monitor-digest.md` is the full digest; the Teams message may be shortened.
The job summary also includes per-issue errors. Any issue error makes the apply
step fail **after** it processes the remaining issues and writes the result files.

Results are not a recovery journal. There is no per-action durable save or saved
model plan. The only cross-run bookkeeping is the completed-issue ledger below.

### Completed-issue ledger

The trusted helper maintains `monitor-completed.json`:

```json
{
  "schemaVersion": 1,
  "repository": "owner/repo",
  "completed": { "42": "2026-12-03T10:00:00Z" }
}
```

Values are issue **creation timestamps**, for pruning, not cached judgments.
Intake validates schema, repository, positive issue IDs, and timestamps, dropping
entries older than 30 days. Invalid contents emit a warning and start empty.
The ledger contains no issue body, check details, actions, or notification status.

An issue is added only when the sequential assessment finishes without an
incomplete check, live issue freshness checks pass, and required GitHub actions
succeed. Valid skips after a positive spam/duplicate finding count as finished;
they do not require unnecessary checks. No-action and report-only assessments
can qualify. Invalid/incomplete assessments and failed
actions leave the issue unrecorded. The helper accumulates successful IDs even
when another issue fails, writes the ledger before exiting with an issue-error
status, and the cache save step runs after partial failure. Closed live issues
are skipped rather than recorded.

With `ignore_completed`, each selected issue's old entry is removed before
reassessment and added again only on full success. A stale/failed forced
reassessment therefore leaves it eligible for another sweep.
Completion is saved **before and independently of Teams delivery**; notification
failure never causes expensive reassessment.

Persistence uses pinned `actions/cache/restore` and `actions/cache/save`, with
unique keys `issue-monitor-completed-v1-<run_id>-<run_attempt>` and a common
`issue-monitor-completed-v1-` restore prefix. GitHub selects the most recently
created matching cache available to the default branch. The workflow serializes
runs; no database lock, merge protocol, or action replay is needed.
Only trusted jobs handle the ledger, not the agent. Notification also downloads
its artifact copy alongside the digest but does not read or modify the ledger.

Restore/save operations are best-effort (`continue-on-error`); cache misses,
eviction, unavailability, or lost updates cause repeated checks, not blocked
monitoring or skipped unfinished work. Cache action diagnostics and validation
warnings expose fallback. Saves are immutable, so retries use new attempt keys.
The cache is an optimization, not authoritative recovery state or a guarantee
that a completed issue will never be assessed again. Deleting these cache keys
also deliberately forgets completions.

## 5. Teams delivery and artifacts

The publisher's upload step runs after failure only if `monitor-results.json`
was actually written. It preserves partial successes, but does not publish an
input ledger alone as a results artifact when batch parsing/validation failed.
Its `url` job output is the upload action's confirmed artifact URL.
`notify` uses `always()` and checks that this output exists, as well as explicit
detection approval. Therefore a failed publisher with partial successes can
still send its digest. No result artifact means no notification job.

The notification job has no issue-write token or Copilot inference credential.
Its protected environment owns `TEAMS_WEBHOOK_URL`. It sends one digest covering
all confirmed new duplicate comments, added regression labels, and spam closures.
No actions means no HTTP request. A regression with an empty affected-version
array is included as a **report-only finding** without a label or extra public
comment. A completed report-only assessment enters the ledger; if the issue
remains incomplete or the cache is unavailable, the finding can recur.

Teams delivery tries at most three times, waiting two and then four seconds
between failures. Final failure fails the job. The digest artifact remains for
manual delivery; no later sweep automatically retries that digest.

The serialized `{ "text": "..." }` payload is capped at **24 KiB**, leaving
headroom below Teams' approximately 28 KB message limit. The calculation includes
UTF-8 bytes and JSON escaping, not character count alone. Oversized messages
omit whole findings from the end and include their count and directions to the
full `monitor-digest.md` in `issue-monitor-results`. The run link and issue-error
count remain in the message. Artifact content is never truncated, and all
delivery attempts use the same bounded payload.

| Artifact | Files | Default retention |
| --- | --- | --- |
| `issue-monitor-input` | `monitor-input.json` | 14 days |
| `issue-monitor-ledger-input` | Starting `monitor-completed.json`, not given to the agent | 14 days |
| `issue-monitor-results` | `monitor-results.json`, `monitor-digest.md`, updated `monitor-completed.json` | 14 days |

These are per-run artifacts; later sweeps restore the cache, not artifact history.
Names are stable within the
run, with overwrite enabled when their producer reruns. Consumers do not append
their own `run_attempt`, so rerunning only a failed job can reuse a successful
prerequisite's artifact. gh-aw/repository retention settings can override defaults.

Retrying notification can resend a digest if an earlier HTTP acceptance was
ambiguous. Rerunning publication rebuilds results from current GitHub state and
can replace an earlier digest; download any needed failed-run digest first.
For stale snapshots, prefer a fresh manual sweep to repeatedly rerunning old
publication output.

`sendTeams()` requires HTTPS without URL credentials under `.logic.azure.com`
or `.api.powerplatform.com`, refuses redirects, uses a 15-second request timeout,
and reports failures without exposing the secret URL. Payload is `{ "text": "..." }`.
Spam text is fixed; duplicate/regression summaries are bounded model-written
fields. The formatter replaces `@` with `(at)`. HTTP 2xx proves endpoint acceptance,
not channel delivery; inspect the Teams/Power Automate flow history.
A notification environment awaiting approval holds the serialized workflow run.

## 6. Failure policy and operational limits

| Failure | Behavior |
| --- | --- |
| Issue-list API unavailable or pagination incomplete | Fail visibly; a later sweep reads the current overlap |
| One issue's comments cannot be fetched | Log and skip that issue; continue others; carry the error into results and leave the issue uncompleted |
| Inference unavailable, incomplete batch, or detection not approved | No new publication or digest |
| Invalid action evidence, missing label, or stale issue | Record an issue error; continue other issues; fail the apply step at the end |
| Later action fails after an earlier success | Include the confirmed earlier success in this run's digest |
| GitHub accepts a write but its response is lost | Report an error; the effect/alert may be missing from the digest; no attempt to reconstruct it |
| Job killed before results upload | Effects may exist without a digest; inspect GitHub and the failed run manually |
| Teams delivery fails three times | Fail notification; retained digest can be sent manually |
| Outage longer than 48 hours | Some issues age out; run an explicit historical `since`/`until` sweep |
| Large window exceeds inference/output limits | No partial invented batch; use smaller manual date ranges |
| A check cannot adequately finish | Explicit incomplete status; skip later checks; do not record completion; start again at spam next sweep |
| Completion cache missing, invalid, or unavailable | Warn/log and repeat checks; normal action replay safeguards still apply |

No artifact history is required for the next sweep. Old checkpoint/action/state
artifacts from the earlier execution-recovery design are ignored; no migration is needed. There is
no exactly-once delivery promise, no automatic repair of old effects, and no
indefinite monitoring of older issue discussions.

Helpers require Node.js 20+ and built-in modules; they no longer invoke `gh`
to restore artifacts. Application REST calls require github.com, have 30-second
timeouts, and do not retry writes automatically. Array pagination is limited to
100 pages of 100. Input comment count is bounded, not total text size.

## 7. Investigation and authorization

The investigator retains the same authorization and publication path:

```mermaid
flowchart TD
    A["/issue-investigate issue comment"] --> B["Compiler command / role / non-PR filters"]
    B --> C["Live maintainer permission and command checks"]
    C --> D["Read-only assistance; source and documentation analysis as needed"]
    D --> E["Detection"]
    E -->|Explicit approval| F["Reauthorize and publish once per command comment"]
```

The command must be the first line without options; later lines narrow the
question. Human repository writers, maintainers, and admins are admitted.
Created and edited comment events can trigger analysis. Both authorization and
publication require the live body, author, and `updated_at` to match the event.
Edited/deleted commands or revoked permission prevent publication.
One marker per comment ID means an already-served edit does not produce a new
report; submit a new command comment for another investigation.

GitHub MCP exposes read-only repos/issues/labels tools. Microsoft Learn MCP at
`https://learn.microsoft.com/api/mcp` exposes only `microsoft_docs_search` and
`microsoft_docs_fetch`. Questions and routing requests do not require source
investigation by default. When needed, the skill bounds source work to six code
searches and initially four documentation searches; related-issue searches are
bounded separately. External queries use public product/concept terms,
not issue bodies, private code, logs, or credentials.

Reports use plain language, evidence links, uncertainty, and a concrete next step,
and explicitly state that only static analysis was performed. No shell, repro,
workflow dispatch, code edit, spam closure, label, or Teams action is granted.

## 8. Trust, credentials, and deployment

Both publishers require `needs.detection.outputs.detection_success == 'true'`
and pass that verdict as `GH_AW_DETECTION_SUCCESS`. `safeItem()` checks the exact
string before reading agent output, refuses staged mode, and requires exactly
one matching safe-output item. A successful detection job alone is insufficient.

| Application job | GitHub permissions | Extra credential |
| --- | --- | --- |
| Monitor intake | Contents/issues read | None |
| Monitor agent | Contents/issues read | Copilot inference credential |
| Monitor publisher | Contents/actions read, issues write | None |
| Monitor notification | Contents/actions read; no issue write | Environment-scoped Teams webhook |
| Investigator authorization/agent | Contents/issues read | Agent only: Copilot inference credential |
| Investigator publisher | Contents read, issues write | None |

Generated jobs declare permissions explicitly with no top-level grants.
`COPILOT_GITHUB_TOKEN` is required by the current PAT-based compiled inference
configuration. Organization-billed `copilot-requests: write` would be a separate
reviewed configuration change and recompile, not an already enabled feature.
Leave broad optional gh-aw credential overrides unset unless deliberately reviewed.

The model is not pinned; generated configuration uses the Copilot model variables,
falling back to `auto`. Authored agent execution limits are 20 minutes for monitor
and 25 for investigator; the generated outer agent job is 60 minutes and detection
10 minutes. Configure inference billing and budgets explicitly. Framework
agent/daily credit defaults (1,000/5,000, detection 400) are not deployment approval
or a promise of a hard currency ceiling.

Issue text, source, logs, and docs are untrusted evidence. Read-only MCP/token
capabilities and absence of execution tools bound analysis, but the engine can
still write local scratch/output files. Publishers run separately checked-out
trusted helpers, not an agent-modified checkout. Detection and exact evidence
checks do not prove semantic correctness or eliminate prompt injection.

## 9. Validation and acceptance

```powershell
node --test tools\issue-maintainer\automation.test.mjs
gh aw compile issue-monitor issue-maintainer --strict --no-check-update --no-emit
gh aw lint .github\workflows\issue-monitor.md .github\workflows\issue-maintainer.md .github\workflows\issue-monitor.lock.yml .github\workflows\issue-maintainer.lock.yml --rules=
gh aw mcp list-tools issue-maintainer --server microsoftdocs
git --no-pager diff --check
```

Omit `--no-emit` to regenerate locks intentionally. Tests cover overlap/date
validation, completion filtering/pruning/fallback, explicit incomplete checks,
forced reassessment, command-level completion persistence, replay prevention, independent issue failures, partial-success
digests, bounded Teams retries, authorization, and generated permission/cache/artifact
boundaries. GitHub/Teams interactions are mocked; local validation does not
establish live Actions execution, delivery, or model judgment quality.

Before upstream enablement, exercise controlled fork issues covering duplicate,
regression, spam, no-action, stale reports, missing labels, partial failure, and
failed-job reruns. Inspect false positives, inference cost, notification
acceptance versus delivery, and command authorization. Required deployment
labels remain `7.6-regression` and `7.7-regression`.
