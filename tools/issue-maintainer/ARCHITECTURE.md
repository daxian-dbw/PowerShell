# Issue maintenance architecture

This document describes the monitor and investigator implementations.
Use the [operating guide](README.md) for setup and maintainer commands.

**Validation boundary:** Local tests cover the controller, source service,
file-consuming publisher, and workflow boundaries. A local fixture exercises
strict-schema forwarding and controlled tool calls with the real pinned SDK/CLI.
Hosted gateway wiring, real model compliance/judgment, Actions deployment, and
workflow-authored digest forwarding to Teams still need controlled fork validation.

## 1. Design and scope

Both hosted paths use GitHub Agentic Workflows (`gh-aw`) with Copilot as the
engine. Trusted Actions jobs and Node.js helpers perform deterministic operations;
the agent supplies semantic judgments.

| Path | Trigger | Agent work | External effects |
| --- | --- | --- | --- |
| Monitor | Twice-daily schedule or manual date-range sweep | Shallow reading of issue reports/discussion and recent duplicate searches | Potential-duplicate comments, reported-regression labels, unmistakable-spam closure, one alerts-issue digest comment |
| Investigator | Authorized `/issue-investigate` issue comment | Static source/history/documentation investigation | One investigation comment per command comment ID |

The paths do not dispatch each other. Neither executes reported reproductions,
tests, builds, or bug-reproduction containers, even when requested by a maintainer.
There is no execution permission option, automatic fix, branch creation, or PR
creation. gh-aw still runs infrastructure commands and engine/MCP containers;
"no reproduction execution" does not mean "no infrastructure code."

### Overlap and a completed-issue ledger

Monitor runs every 12 hours and normally reads the preceding **48 hours** of
new open issues. It excludes issues already recorded as fully completed, avoiding
repeated duplicate searches and regression/spam assessment. Unfinished issues
are assessed from scratch in the overlap. Existing bot comments, labels, and
closed state prevent repeating normal GitHub actions on retries.

The best-effort ledger holds only completed issue IDs and creation timestamps
and is the only cross-run assessment bookkeeping. Per-run decision artifacts carry
assessment results to the publisher. Each new assessment starts from GitHub's
current issue state.
The design prioritizes avoiding incorrect actions over guaranteeing delivery of
every alert. Recovery is a later sweep, a bounded notification retry, or a manual
date-range run.

This accepts missed alerts after failures, duplicate notifications after retries
or reruns, and missed intake during outages longer than the overlap.
Those are explicit operational limits, not exactly-once guarantees.

## 2. Components

Paths are relative to the repository root.

| Component | Purpose |
| --- | --- |
| [`.github/agents/issue-maintainer.agent.md`](../../.github/agents/issue-maintainer.agent.md) | Shared role and evidence/behavior restrictions; not executable authorization |
| [`.github/skills/issue-monitor/SKILL.md`](../../.github/skills/issue-monitor/SKILL.md) | Focused stage guidance and strict stage-response examples |
| [`.github/skills/issue-investigation/SKILL.md`](../../.github/skills/issue-investigation/SKILL.md) | Interactive questions, clarification, routing, and requested static investigation; context-specific reporting |
| [`.github/workflows/issue-monitor.md`](../../.github/workflows/issue-monitor.md) | Sequential SDK assessment, source-service gateway, one file-consuming publisher, and notification |
| [`.github/workflows/issue-investigator.md`](../../.github/workflows/issue-investigator.md) | Investigator configuration, authorization, Learn MCP, and publication |
| [`.github/workflows/issue-monitor.lock.yml`](../../.github/workflows/issue-monitor.lock.yml) | Generated executable monitor |
| [`.github/workflows/issue-investigator.lock.yml`](../../.github/workflows/issue-investigator.lock.yml) | Generated executable investigator |
| [`.github/aw/actions-lock.json`](../../.github/aw/actions-lock.json) | Compiler action-resolution bookkeeping |
| [`github.mjs`](github.mjs) | Repository context, REST/pagination, output approval, provenance, comment replay checks, and maintainer authorization |
| [`monitor.mjs`](monitor.mjs) | Date-window intake, completion ledger validation/pruning, independent issue actions, per-run results/digest, and bounded alerts-issue comment publication |
| [`monitor-assess.mjs`](monitor-assess.mjs) | Sequential SDK sessions, stage requests, controlled tools, captured evidence, and file output |
| [`monitor-source.mjs`](monitor-source.mjs) | Read-only MCP service: issue capture, trusted duplicate recognition, bounded candidate search/read |
| [`monitor-contract.mjs`](monitor-contract.mjs) | Shared strict schemas, identity/status checks, and exact-evidence validation |
| [`package.json`](package.json) / [`package-lock.json`](package-lock.json) | Exact SDK/MCP dependency versions |
| [`investigate.mjs`](investigate.mjs) | Investigation authorization and report publication entry points |
| [`automation.test.mjs`](automation.test.mjs) | Helper tests and generated-workflow capability checks |
| [`.gitattributes`](../../.gitattributes) | Marks lock workflows as generated for GitHub presentation |

The SDK driver is limited to session orchestration, focused requests, response
validation, controlled retrieval, and per-issue result writing. Intake,
publication, ledger persistence, and digest notification remain outside the driver.

GitHub executes the `.lock.yml` files, not Markdown. Edit the authored definitions
or shared instructions and recompile with **gh-aw v1.2.2**. Do not hand-edit locks.

Both workflows use the shared `issue-maintainer` agent for common trust,
no-execution, and authorization boundaries. It explicitly routes scheduled and
manual monitor sweeps only to `issue-monitor`; interactive assistance and requested
investigation use `issue-investigation`. Each workflow runtime-imports its own
skill. Monitor guidance contains no broader interactive investigation procedure.
The investigation skill answers questions and routing requests at the needed
depth rather than automatically requiring source analysis. Interactive responses
remain proposals; the hosted investigator publishes only its specific
plain-language report, without labeling, closure, or digest-publication permissions.

## 3. Monitor flow

```mermaid
flowchart TD
    A["Schedule / manual date range"] --> B["Activation"]
    B --> C["Intake: restore best-effort ledger; exclude completed issues"]
    C --> D["Newest-first manifest: eligible issue numbers"]
    D --> E["One assessment job: sequential loop; fresh session per issue"]
    E --> F["Upload all available decisions and snapshots once"]
    F --> G["One publisher: validate files; handle each issue independently"]
    G --> H["Record confirmed actions and issue errors"]
    H --> I["Save completed IDs; upload results + digest, including partial success"]
    I --> J["Alerts issue: one digest comment per run, at most three publication attempts"]
    J --> K["GitHub app subscription forwards comments to Teams"]
```

The monitor hands JSON files directly from assessment to publication, without
AI threat screening. Framework accounting and infrastructure remain separate
concerns. The investigator uses a detection-gated safe-output path.

### Scheduling and intake

- Cron is `17 2,14 * * *`: 02:17 and 14:17 UTC (6:17 PM and 6:17 AM PST,
  respectively); GitHub may delay execution.
- Intake runs only on the hosting repository's default branch.
- The configured alerts issue is excluded from intake, including forced reassessment.
- Workflow concurrency group `issue-monitor` serializes runs without cancelling
  the current run. It is not an unlimited pending-run queue.
- Operations use `GITHUB_REPOSITORY`. Forks operate on their own issues/events,
  not upstream issues.
- Optional manual `since` and `until` inputs are inclusive UTC ISO timestamps.
  `until` defaults to now; `since` defaults to 48 hours before `until`.
  Invalid calendar dates, reversed ranges, and future end times are rejected.
- `reassess_completed` defaults to `false`, so intake skips completed issues.
  Set it to `true` to reassess eligible issues despite recorded completions.
  Later edits do not automatically invalidate a recorded completion.
- The REST reader lists issues with `state=all`, descending creation time, and
  excludes PRs and closed issues from assessment. It stops after reaching older
  entries or the final page. Incomplete retrieval after 100 pages of 100 fails.
  Repeated issue numbers across overlapping API pages are deduplicated.
- All uncompleted open issues in the selected range are included, ordered by
  descending creation time, then descending issue number. Very busy windows may
  require smaller manual ranges.
- Intake produces a manifest with repository/run identity, intake time, selected
  window, duplicate cutoff, and eligible issue numbers/creation timestamps. It
  does not send every issue's body and discussion to a shared model session.
- Failure to retrieve the issue list itself fails intake. Per-issue retrieval
  happens during assessment and cannot prevent unrelated issues being assessed.

The `monitor-input.json` file is this manifest. The controller uses it to
select work, but each model session sees only its issue. The publisher downloads
the trusted manifest independently. A separate `issue-monitor-ledger-input`
artifact transfers the starting ledger only to the publisher, not the model.
Completed issues are skipped even after edits unless explicitly reassessed.

### Semantic assessment

One assessment job runs an awaited loop over the newest-first manifest. It
creates a **fresh Copilot session per issue** and closes it before starting the
next issue. The controller's awaited loop guarantees newest-first sequential
processing.

The controller captures the current issue and initially the latest 50 comments.
Truncation is explicit; unavailable essential context means incomplete.
Monitor has read-only GitHub issue/label capabilities, no source investigation,
shell, CLI proxy, or reproduction execution. The controller's infrastructure
execution does not grant those tools to the model. Duplicate search uses up to
four targeted searches and five candidate reads per issue, enforced by the
controller and source service. Candidate retrieval happens during the duplicate
stage.

The driver uses the pinned framework's integrity-checked MCP catalog and reflected
model-proxy configuration. gh-aw strips GitHub platform tokens from custom
drivers, so a separate pinned Node container owns the read-only GitHub token.
The service mounts only `tools/issue-maintainer` (including its installed
dependencies) and the intake manifest read-only, exposing only
`load_issue`, `known_duplicate`, `search_candidates`, and `read_candidate`.
The narrower code mount leaves the framework's `safeoutputs` workspace mount
writable without making the source-service files writable in its own container.
The Node script and manifest are `entrypointArgs` after the container image;
`args` is reserved for Docker runtime options before the image.
The controller calls the first two itself and exposes only the latter two as
custom SDK tools during duplicate assessment. Ambient configuration, skills,
agents, shell, edit tools, and general GitHub MCP are disabled for model sessions.
When the MCP gateway offloads a large response, the controller reads the full
MCP envelope from its fixed payload directory, never from preview text. It
validates the session/query path, regular files, and a 32 MiB envelope limit
(allowing JSON/HTML escaping). The decoded source-response limit remains 4 MiB,
with smaller per-issue source budgets. Invalid references become incomplete
assessments, not negative findings.

Checks run in order: **spam -> duplicate -> regression**. A confident spam
finding stops assessment before duplicate search or regression work. A strong
duplicate finding stops assessment before regression work. An incomplete check
also stops the sequence; later checks are skipped rather than treating missing
evidence as a negative. Ambiguous spam is not a positive finding and may still
allow duplicate assessment when the spam check was adequately performed.
The controller, not a final model summary, enforces these branches.

The controller counts saved decisions and incomplete outcomes. After SDK and
source connections close successfully, it reports one terminal status directly
to the generated `safeoutputs` gateway, never exposing that gateway to the
model. All issues assessed without incompletes (or an empty intake) produce
`noop`; incomplete or unstarted issues produce `report_incomplete`. This status
acknowledges the assessment handoff, not publication success. The separate
publisher remains responsible for issue actions and its own failure status.
Missing or failed terminal reporting is not treated as successful completion.

After a negative spam check, the controller recognizes an already-known
duplicate from the captured `Resolution-Duplicate` label or verifies a duplicate
confirmation and the human author's repository write/maintain/admin permission.
This monitor's own marked `github-actions[bot]` duplicate comment also qualifies;
reporter claims and arbitrary bot comments do not. This stops before duplicate
search or regression and produces **`no-finding`**.
Known resolutions need not satisfy the recent-candidate window.
The final no-finding decision does not carry a separate known-duplicate proof;
recognition is a controller responsibility, with source material in the snapshot.
Human confirmations must begin with an explicit `Duplicate of #123` or
`This issue is a duplicate of #123` line (an issue URL is also accepted);
quoted/code-block statements are not recognized. This conservative recognizer
can miss differently worded confirmations.

Duplicate candidates can be open or closed and must be older than the assessed
issue, created within the preceding **14 days at sweep start**. A historical
manual intake does not move that candidate cutoff back in time.

### SDK driver and stage responses

The implementation pins **gh-aw v1.2.2**, **Copilot CLI 1.0.105**, and
**SDK 1.0.28**. The workflow uses `engine.driver` for a small custom SDK
controller that orchestrates Copilot sessions.

SDK v1.0.28 accepts raw JSON Schema through `responseSchema` on each
`sendAndWait` request and forwards a strict `json_schema` response format:

```javascript
const response = await session.sendAndWait({
  prompt: spamPrompt,
  responseSchema: spamResponseSchema,
});
```

Each issue reuses its own session for up to three focused requests, supplying
the appropriate schema on **every request**; schema settings are not inherited
by independent sends. Later stages retain earlier conversation context from
that issue. Session isolation, not structured output, excludes unrelated issues.
Authentication, MCP, permission/proxy controls, and schema enforcement with the
hosted runtime/model must be verified; local fixture coverage does not establish
hosted integration.

The sweep budget is 45 minutes, each model request is limited to five minutes,
and the authored engine budget is 55 minutes. The controller reserves time before
starting another issue, bounds startup/cleanup, and stops if session creation or
cleanup cannot be confirmed. Unstarted issues receive no invented result.

The common stage-response contract is:

| `outcome` | Other fields | Controller action |
| --- | --- | --- |
| `no-finding` | `finding: null`, `incompleteReason: null` | Request the next stage; after regression, finish with no finding |
| `has-finding` | Required `finding` object matching that stage; `incompleteReason: null` | Validate, write final finding, stop |
| `incomplete` | Required `incompleteReason`; `finding: null` | Write incomplete result, stop |

For example:

```json
{
  "outcome": "has-finding",
  "finding": {
    "reason": "Unrelated product advertising",
    "evidence": "Exact quotation from the issue"
  },
  "incompleteReason": null
}
```

This is a spam-stage response. Duplicate and regression responses use the
respective finding object documented below. Negative and incomplete responses:

```json
{ "outcome": "no-finding", "finding": null, "incompleteReason": null }
```

```json
{
  "outcome": "incomplete",
  "finding": null,
  "incompleteReason": "Could not retrieve essential candidate discussion."
}
```

All three root fields are required for provider-compatible strict JSON Schema;
inactive fields use null. Final decision files omit inactive fields.
Express the permitted variants using provider-supported strict JSON Schema and
validate their conditional requirements again in the controller. Each prompt
asks for one JSON object with no surrounding prose or fences. The controller
tries the full reply first, then accepts a single bare JSON object starting on
its own line if it consumes the rest of the reply and the prose prefix contains
no braces, square brackets, or Markdown fences. The recovered object must pass
the same schema and evidence checks, and recovery never overrides a tool failure.
An invalid or missing response, timeout, failed tool/search, or SDK error is
never a negative finding: write an incomplete decision with a specific controller-generated
reason and continue to the next issue. Technical diagnostics remain in Actions
logs. No separate assessment-error file is needed.

SDK responses go directly to the controller, which validates them and constructs
the final decision without another model request. Native schema enforcement
reduces formatting errors, not classification errors; exact evidence and semantic
action rules still apply.

References: [SDK response schema API](https://github.com/github/copilot-sdk/blob/v1.0.28/nodejs/src/types.ts),
[strict-schema forwarding](https://github.com/github/copilot-sdk/blob/v1.0.28/nodejs/src/session.ts),
[SDK runtime metadata](https://github.com/github/copilot-sdk/blob/v1.0.28/nodejs/package.json),
and [gh-aw custom driver configuration](https://github.com/github/gh-aw/blob/v1.2.2/docs/src/content/docs/reference/engines/copilot.md).

### Decision and action contract

The controller constructs one final object per issue and serializes it to
`decision.json` with `JSON.stringify`. It supplies repository/issue identity and
status from the manifest and control flow, and copies only validated finding
fields under the current stage's key. Never merge arbitrary model output into
the final object or concatenate strings to construct JSON.

Common fields are `schemaVersion: 1`, `repository`, `issue`, and scalar `checks`:

| `checks` | Required/allowed content |
| --- | --- |
| `has-finding` | Exactly one of `spam`, `duplicate`, or `regression`; no `incompleteReason` |
| `no-finding` | No finding fields or `incompleteReason`; includes verified already-known duplicates |
| `incomplete` | Required nonempty `incompleteReason`; no finding fields |

Finished means a valid terminal outcome, including an early stop after a
spam finding, duplicate finding, or verified known duplicate.

**No finding, including already-known duplicates:**

```json
{
  "schemaVersion": 1,
  "repository": "daxian-dbw/PowerShell",
  "issue": 42,
  "checks": "no-finding"
}
```

**Spam:** only `reason` and `evidence` inside `spam`.

```json
{
  "schemaVersion": 1,
  "repository": "daxian-dbw/PowerShell",
  "issue": 43,
  "checks": "has-finding",
  "spam": {
    "reason": "Unrelated product advertising",
    "evidence": "Exact quotation from the promotional content"
  }
}
```

**Potential duplicate:** `summary` and one to three `matches`; each match has
`issue`, `reason`, `issueEvidence`, and `targetEvidence`.

```json
{
  "schemaVersion": 1,
  "repository": "daxian-dbw/PowerShell",
  "issue": 44,
  "checks": "has-finding",
  "duplicate": {
    "summary": "Parameter binding fails for a particular input combination",
    "matches": [
      {
        "issue": 40,
        "reason": "The same input combination produces the same exception",
        "issueEvidence": "Exact quotation from the current issue discussion",
        "targetEvidence": "Exact quotation from the candidate issue discussion"
      }
    ]
  }
}
```

**Reported regression:** `summary`, `evidence`, and `versions`.
`versions` contains distinct affected families `7.6`, `7.7`, both, or neither
(an empty array for report-only handling, without a guessed label).

```json
{
  "schemaVersion": 1,
  "repository": "daxian-dbw/PowerShell",
  "issue": 45,
  "checks": "has-finding",
  "regression": {
    "summary": "Binding reportedly fails in 7.6 after working in 7.5",
    "evidence": "Exact quotation describing working and failing behavior",
    "versions": ["7.6"]
  }
}
```

**Incomplete:**

```json
{
  "schemaVersion": 1,
  "repository": "daxian-dbw/PowerShell",
  "issue": 46,
  "checks": "incomplete",
  "incompleteReason": "GitHub search failed during duplicate assessment."
}
```

The publisher independently validates each file's identity and schema against
the trusted manifest. A missing or malformed individual result leaves that issue
unfinished, without rejecting valid results from other issues. Foreign/repeated
results cannot authorize actions outside the manifest; an untrustworthy
repository/run manifest blocks the entire publication pass.

| Action | Required judgment | Deterministic boundary |
| --- | --- | --- |
| Duplicate | Same specific behavior plus distinguishing details, without material contradiction | One to three older targets; date/non-PR checks; exact source and target quotes; potential-duplicate comment only |
| Existing duplicate | Already resolved by duplicate label or trusted duplicate confirmation | Recognized by controller; final `no-finding`; no comment, label, or digest entry |
| Regression | Reported previously working behavior fails; distinguish affected versions from baseline | Only missing `7.6-regression` / `7.7-regression` labels; family must occur in discussion; labels must already exist |
| Spam | Unmistakably unrelated promotion/scam | Exclusive of other actions; exact quote and reason; respect `KeepOpen` / `Keep Open`; fixed explanation and close as `not_planned` |
| No finding | No useful new permitted action | No mutation or alert; three negative checks or verified known-duplicate early stop |

At most one of spam, duplicate, or regression can be recommended per issue.
Explanations and evidence quotes must contain 12-1,000 characters. Quotes are checked against
captured source and candidate title/body/comments, without Markdown sanitization
or other modification of the stored evidence. These checks do not
prove semantic correctness.

### Snapshots, upload, and one publisher

The normal per-issue output is:

```text
monitor-assessments/
  42/
    decision.json
    snapshot.json
  43/
    decision.json
    snapshot.json
```

`snapshot.json` is controller-captured source material, not model-authored prose:
repository/issue identity, title/body/labels, retrieved comments and their
identities, retrieval/truncation metadata, and relevant duplicate-candidate
content used as evidence. Its exact storage schema is an implementation detail;
it must preserve original quotations and bind source versus candidate evidence
to the right issue. It does not contain unrelated intake discussions.

An ordinary assessment error goes in `incompleteReason`; initial retrieval
failure may leave only an incomplete decision. Hard runner loss may leave no
decision. Neither condition permits actions or ledger completion.

After the loop, one Actions upload step collects all available issue folders as
`issue-monitor-assessments`, including partial output after recoverable failure.
The controller produces the files; Actions uploads them. A hard runner loss
can prevent upload entirely.

One separate publisher job runs after assessment and consumes that artifact.
Use a trusted checkout and a separate data-only download directory. Validate
regular-file/path boundaries, sizes, schemas, and manifest membership; never
execute downloaded content or load helpers from it. Decision files are limited
to 32 KiB, snapshots to 4 MiB, and consumed assessment data to 64 MiB. Source
objects have smaller budgets so the issue plus five candidates fit one snapshot.
Oversized source material is incomplete, not truncated into misleading evidence.
All preflight action checks for one issue precede its first mutation.

**Concurrent edits are intentionally out of scope.** Assume issues remain
unchanged between assessment and publication. Do not compare snapshots with
live title/body/`updated_at`, or schedule retries merely because content changed.
Snapshots exist for evidence checks and diagnostics, not freshness detection.
Normal action/replay safeguards remain: reject PR targets, skip closed issues,
respect `KeepOpen` / `Keep Open`, and avoid existing comments/labels. This is not
an atomic-action or concurrent-edit protection guarantee.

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
Concurrent changes are outside the monitor's assumptions, and
accepted-write/lost-response failures can still cause repeats.
`postOnce()` returns whether it created a comment so the monitor only records
newly posted duplicate comments for notification.

An existing `Resolution-Duplicate` label also suppresses a new duplicate comment,
even if assessment mistakenly requests a new duplicate finding.
Confirmed existing duplicates complete without a new action or digest entry.

The publisher records each confirmed action immediately in its in-memory run
result. If a later action or another issue fails, earlier successes remain in the
digest. It does not roll back completed GitHub effects.

`monitor-results.json` contains `repository`, `runUrl`, `window`, `actions`, and
per-issue `errors`, including incomplete assessments, retrieval failures, and
missing/malformed decisions.
`monitor-digest.md` is the full digest; the alerts-issue comment may be shortened.
The job summary also includes per-issue errors. Any issue error makes the publisher
step fail **after** it processes the remaining issues and writes the result files.

Run results are written after the publication pass. Subsequent sweeps use the
completed-issue ledger below and assess eligible unfinished issues from scratch.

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
incomplete check and required GitHub actions succeed. `has-finding` and
`no-finding` are terminal assessment states; positive early stops and verified
known duplicates do not require unnecessary checks. No-action and report-only
assessments can qualify. Invalid/incomplete assessments and failed actions leave
the issue unrecorded. The helper accumulates successful IDs even
when another issue fails, writes the ledger before exiting with an issue-error
status, and the cache save step runs after partial failure. Closed live issues
are skipped rather than recorded.

With `reassess_completed: true`, each selected issue's old entry is removed before
reassessment and added again only on full success. An incomplete/failed forced
reassessment therefore leaves it eligible for another sweep.
Completion is saved **before and independently of digest publication**; notification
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

## 5. Digest publication, Teams forwarding, and artifacts

The publisher's upload step runs after failure only if `monitor-results.json`
was actually written. It preserves partial successes, but does not publish an
input ledger alone as a results artifact when manifest validation failed.
Its `url` job output is the upload action's confirmed artifact URL.
`notify` uses `always()` and checks that this output exists; it does not depend
on a monitor detection verdict. Therefore a failed publisher with partial
successes can still send its digest. No result artifact means no notification job.

The separate trusted notification job uses `GITHUB_TOKEN` with `issues: write`
and no Copilot inference credential. The Actions repository variable
`ISSUE_MONITOR_ALERTS_ISSUE` supplies a positive issue number in the hosting
repository, not a model-selected destination. The helper validates the result's
repository/run URL, the configured number, and that the destination is an issue,
not a pull request. Closed and locked issues are allowed.

It posts one digest comment covering all confirmed new duplicate comments,
added regression labels, and spam closures. No actions means no API request.
A regression with an empty affected-version array is included as a **report-only
finding** without a label or comment on the reported issue.
A completed report-only assessment enters the ledger; if the issue
remains incomplete or the cache is unavailable, the finding can recur.

The Markdown digest contains a workflow-run link and one bullet per issue with
clickable issue numbers, duplicate-target links, and summaries/actions. Bullets
are separated by single newlines. The complete comment body
is capped at **60 KiB of UTF-8 text**. Oversized comments omit whole
findings from the end and include their count and directions to the full
`monitor-digest.md` in `issue-monitor-results`. The run link and issue-error count
remain. Artifact content is never truncated.

After destination validation, publication tries at most three times, waiting two
and four seconds between failures. Each attempt directly creates a comment
without reading comment history or adding a replay marker. If GitHub accepts
a comment but its response is lost, a retry can post it again. Rerunning
notification also posts a new comment and can trigger another Teams notification.
Final publication failure fails the job; the artifact
remains for manual posting. No later sweep automatically retries that digest.

The GitHub app for Teams forwards comment events under a channel subscription
with only `comments` and a dedicated `Issue-Monitor-Alerts` label filter.
The label is applied to the alerts issue and reserved for that issue.
Subscription setup and app repository access are external deployment steps,
documented in the [operating guide](README.md#deployment). The app controls card
layout and may abbreviate long comments; the posted digest remains on GitHub.
All comments on labeled issues/PRs qualify, not just workflow-authored comments.
Lock the alerts issue to prevent outside contributors from commenting;
repository owners and collaborators with sufficient access retain comment access.
No extra notification credential or GitHub environment is needed.

| Artifact | Files | Default retention |
| --- | --- | --- |
| `issue-monitor-input` | Trusted `monitor-input.json` intake manifest | 14 days |
| `issue-monitor-ledger-input` | Starting `monitor-completed.json`, not given to the agent | 14 days |
| `issue-monitor-assessments` | Per-issue `decision.json` and `snapshot.json`, where available | 14 days |
| `issue-monitor-results` | `monitor-results.json`, `monitor-digest.md`, updated `monitor-completed.json` | 14 days |

These are per-run artifacts; later sweeps restore the cache, not artifact history.
Names are stable within the
run, with overwrite enabled when their producer reruns. Consumers do not append
their own `run_attempt`, so rerunning only a failed job can reuse a successful
prerequisite's artifact. gh-aw/repository retention settings can override defaults.

There is no exactly-once notification guarantee.
Rerunning publication rebuilds results from current GitHub state and
can replace an earlier digest; download any needed failed-run digest first.
A fresh manual sweep is needed if an operator wants newer issue content
assessed; there is no automatic snapshot-freshness check.

Spam text is fixed; duplicate/regression summaries are bounded model-written
fields. The formatter escapes their Markdown, omits supplied URLs, and replaces
`@` with `(at)`. A posted comment proves GitHub publication, not Teams delivery;
inspect the channel and GitHub app subscription separately.

## 6. Failure policy and operational limits

| Failure | Behavior |
| --- | --- |
| Issue-list API unavailable or pagination incomplete | Fail visibly; a later sweep reads the current overlap |
| One issue's comments cannot be fetched | Write incomplete decision with reason; continue others; leave the issue uncompleted |
| One SDK request fails or returns invalid/missing output | Write incomplete decision; do not treat as negative or run later stages; continue other issues |
| Session creation/cleanup cannot be confirmed | Write incomplete decision; stop starting sessions to preserve isolation |
| A decision, or a finished decision's required snapshot, is missing/malformed | Leave that issue unfinished; publish valid other decisions independently |
| Manifest identity is invalid or assessment artifact is unavailable | Fail publication visibly; do not infer missing decisions |
| Invalid action evidence or missing label | Record an issue error; continue other issues; fail the publisher step at the end |
| Later action fails after an earlier success | Include the confirmed earlier success in this run's digest |
| GitHub accepts a write but its response is lost | Report an error; the effect/alert may be missing from the digest; no attempt to reconstruct it |
| Assessment runner lost before upload | Decisions may be lost; missing issues remain unfinished; assessment sessions have not published actions |
| Publisher killed before results upload | Effects may exist without a digest; inspect GitHub and the failed run manually |
| Digest destination is invalid/unavailable or publication fails three times | Fail notification; rerun the job or post the retained digest manually |
| GitHub app does not forward the posted comment to Teams | GitHub publication remains successful; inspect the channel subscription and app access |
| Outage longer than 48 hours | Some issues age out; run an explicit historical `since`/`until` sweep |
| Large window approaches job budget | Stop launching issues; preserve available decisions; leave unstarted issues unfinished; use smaller manual ranges |
| A check cannot adequately finish | Explicit incomplete status; skip later checks; do not record completion; start again at spam next sweep |
| Completion cache missing, invalid, or unavailable | Warn/log and repeat checks; normal action replay safeguards still apply |

No artifact history is required for the next sweep. There is
no exactly-once delivery promise, no automatic repair of prior effects, and no
indefinite monitoring of older issue discussions.

Publisher/transport helpers use built-in modules. The driver/tests require
Node.js 20.19+ and locked SDK 1.0.28 / MCP dependencies. Helpers do not invoke `gh`
to restore artifacts. Application REST calls require github.com, have 30-second
timeouts, and do not retry writes automatically. Array pagination is limited to
100 pages of 100. Source comment count and serialized text size are bounded.

## 7. Investigation and authorization

The investigator uses the following authorization and publication path:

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
Only new comment events trigger the workflow; comment edits do not create a
run. The pre-activation job condition filters ordinary comments and pull
requests before allocating a runner. Both authorization and
publication require the live body, author, and `updated_at` to match the event.
Edited/deleted commands or revoked permission prevent publication.
One marker per comment ID prevents a rerun from duplicating a report; submit
a new command comment for another investigation.

GitHub MCP exposes read-only repos/issues/labels tools. Microsoft Learn MCP at
`https://learn.microsoft.com/api/mcp` exposes only `microsoft_docs_search` and
`microsoft_docs_fetch`. Questions and routing requests do not require source
investigation by default. When needed, the skill bounds source work to six code
searches and initially four documentation searches; related-issue searches are
bounded separately. External queries use public product/concept terms,
not issue bodies, private code, logs, or credentials.

Reports use plain language, evidence links, uncertainty, and a concrete next step,
and explicitly state that only static analysis was performed. No shell, repro,
workflow dispatch, code edit, spam closure, label, or digest-publication action is granted.

## 8. Trust, credentials, and deployment

The monitor uses direct SDK responses and a JSON-file handoff, without AI threat
screening. Source quotations are preserved literally through response validation,
serialization, and publication checks.

The investigator's publisher requires
`needs.detection.outputs.detection_success == 'true'` and passes that verdict as
`GH_AW_DETECTION_SUCCESS`. `safeItem()` checks the exact string before reading
agent output, refuses staged mode, and requires exactly one matching safe-output
item. A successful detection job alone is insufficient.

| Application job | GitHub permissions | Extra credential |
| --- | --- | --- |
| Monitor intake | Contents/issues read | None |
| Monitor assessment/controller | Contents/issues read; no issue writes | Copilot inference credential |
| Monitor publisher | Contents/actions read, issues write | None |
| Monitor notification | Contents/actions read, issues write | None |
| Investigator authorization/agent | Contents/issues read | Agent only: Copilot inference credential |
| Investigator publisher | Contents read, issues write | None |

Generated jobs declare permissions explicitly with no top-level grants.
`COPILOT_GITHUB_TOKEN` is required by the current PAT-based compiled inference
configuration. Organization-billed `copilot-requests: write` would be a separate
reviewed configuration change and recompile, not an already enabled feature.
Leave broad optional gh-aw credential overrides unset unless deliberately reviewed.

The model is not pinned; Copilot model variables fall back to `auto`.
The monitor uses a 45-minute sweep budget, five-minute request timeout,
55-minute engine timeout, and generated 60-minute outer job, allowing time to
save/upload partial results and leaving unstarted issues unfinished.
The investigator has a 25-minute authored limit and generated
outer/detection limits. Configure inference billing and budgets explicitly. Framework
agent/daily credit defaults (1,000/5,000, detection 400) are not deployment approval
or a promise of a hard currency ceiling.

Issue text, source, logs, and docs are untrusted evidence. Read-only MCP/token
capabilities and absence of execution tools bound analysis, but the engine can
still write local scratch/output files. Publishers run separately checked-out
trusted helpers, not an agent-modified checkout. Direct file handoff without
screening retains prompt-injection and classification risks. Schema, identity,
exact-evidence, and action checks do not prove semantic correctness or replace
screening; this is an explicit design tradeoff. Store source/quotes unmodified,
but escape/control their presentation in public comments and notifications.

## 9. Validation and acceptance

```powershell
npm ci --prefix tools\issue-maintainer --ignore-scripts --no-audit --no-fund
node --test tools\issue-maintainer\automation.test.mjs
gh aw compile issue-monitor issue-investigator --strict --no-check-update --no-emit
gh aw lint .github\workflows\issue-monitor.md .github\workflows\issue-investigator.md .github\workflows\issue-monitor.lock.yml .github\workflows\issue-investigator.lock.yml --rules=
gh aw mcp list-tools issue-maintainer --server microsoftdocs
git --no-pager diff --check
```

Omit `--no-emit` to regenerate locks intentionally. Tests cover overlap/date
validation, completion filtering/pruning/fallback, explicit incomplete checks,
forced reassessment, command-level completion persistence, replay prevention, independent issue failures, partial-success
digests, bounded direct comment retries, authorization, and generated permission/cache/artifact
boundaries. GitHub interactions are mocked; Teams forwarding is external. Set `MONITOR_TEST_CLI` to an
isolated CLI 1.0.105 executable to enable the real SDK/CLI fixture test; it uses
temporary configuration, disables auto-update, and performs no live inference
or GitHub writes. It exercises strict per-request schema forwarding and the
production controller's custom-tool dispatch, not a real provider's constrained
generation. Local validation does not establish hosted gateway/Actions execution,
delivery, or model judgment quality.

Focused coverage includes:

- Newest-first order and strictly sequential execution; fresh sessions per issue,
  no unrelated issue context, and at most three focused requests per session.
- Native `responseSchema` forwarding with CLI 1.0.105 / SDK 1.0.28 through a local
  fixture provider; explicit tool visibility and custom-tool dispatch.
- Every stage's positive/negative/incomplete outcome; spam/duplicate early stops,
  verified known-duplicate `no-finding`, and no later request after invalid output.
- All final contract variants, rejecting conflicting fields, foreign/repeated
  identities, malformed or missing files, unsafe paths, and oversized inputs.
- Exact quote preservation, including mentions, URLs, Markdown, HTML-like text,
  and Unicode, through SDK response, serialization, artifact, and publisher.
- One aggregate upload and one publisher; per-issue failure isolation,
  runner-loss/missing-output handling, partial successes, and forced ledger clearing.
- Snapshot-based evidence validation without title/body/`updated_at` freshness
  comparisons; retained closed-state, KeepOpen, label, and comment replay safeguards.
- Direct monitor SDK responses and file handoff without AI screening; separate
  investigator authorization, screening, report publication, and permissions.
- Completion independent of notifications, direct comment publication without history scans, comment bounds/retries, and no new alert
  for known duplicates or already-present effects.

Before upstream enablement, exercise controlled fork issues covering duplicate,
regression, spam, no-action, incomplete results, missing labels, partial failure,
and failed-job reruns. Verify real provider schema compliance, proxy authentication,
MCP gateway mounts/headers, and source-token isolation. Inspect false positives, inference cost, notification
publication versus Teams forwarding, and command authorization. Verify a
workflow-authored comment on the locked alerts issue reaches the channel.
Required deployment
labels are `7.6-regression`, `7.7-regression`, and the dedicated subscription label.
