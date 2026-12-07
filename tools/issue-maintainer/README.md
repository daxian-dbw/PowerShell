# PowerShell issue maintenance

Two agentic workflows operate on the **hosting repository**. Test them in a fork
with test issues before deploying upstream. A fork neither receives upstream
comment events nor gains permission to change upstream issues.

| Workflow | Trigger | Work and external effects |
| --- | --- | --- |
| Issue monitor | 05:17 and 17:17 UTC daily, or manual dispatch | Shallow intake; potential-duplicate comments, reported-regression labels, unmistakable-spam closure; short Teams alerts |
| Issue investigator | A maintainer's `/issue-investigate` issue comment | Read-only source/test/history and online documentation analysis; a plain-language public investigation report |

Neither agent edits source, opens PRs, assigns people, or automatically closes
duplicates/questions. Neither agent executes reported reproductions, tests,
builds, or bug-reproduction containers; gh-aw still uses infrastructure containers.
Interactive use of the shared `issue-maintainer` agent remains
proposal-only unless its host explicitly grants issue actions.

See [Architecture and implementation details](ARCHITECTURE.md) for the job graph,
trust boundaries, overlapping sweeps, digest delivery, and failure policy.

Both workflows share the [issue-maintainer agent](../../.github/agents/issue-maintainer.agent.md),
but load separate guidance: [issue-monitor](../../.github/skills/issue-monitor/SKILL.md)
only for scheduled/manual monitor sweeps, and
[issue-investigation](../../.github/skills/issue-investigation/SKILL.md) for
interactive assistance and requested investigation. Interactive assistance remains
proposal-only; only the hosted workflows' trusted publishers perform their
explicitly permitted writes.

## Scheduled monitor

Each run selects **open issues created within the preceding 48 hours**,
oldest first, skipping issues in a small **completed-issue ledger**. Twice-daily
sweeps overlap to retry unfinished issues without normally repeating successful
checks. Existing bot comments, labels, and closed state prevent normal repeated
actions when retries are necessary. There is no creation-time checkpoint, saved
model decision, execution journal, or notification outbox. Closed issues remain eligible **duplicate
targets**, not new action targets.

The model reads issue text and discussion only; it does not inspect source or run
reproductions. Initially it sees the last 50 comments and must abstain if omitted
context matters. Very busy windows may exceed the agent's time/output budget;
use smaller manual date ranges rather than silently dropping later issues.

Checks run **spam first, then duplicates, then regression**. A confident spam
finding skips duplicate and regression checks. A strong duplicate finding skips
the regression check. An incomplete check stops the sequence and leaves the
issue for retry; it is not treated as a negative finding.

Already-known duplicates also skip regression, without another comment or Teams
alert. The agent reports an `existingDuplicate` finding, separately from a request
to publish a new duplicate comment. The publisher verifies the current
`Resolution-Duplicate` label or a cited maintainer comment (current repository
write/maintain/admin permission); this monitor's marked bot comment also qualifies.
Reporter claims alone do not qualify. Verified existing duplicates can enter the
completed ledger without new actions. A duplicate resolution label also prevents
redundant publication if the agent mistakenly requests a new duplicate comment.

### Action thresholds

- **Potential duplicate:** the same specific behavior **and** matching
  distinguishing reproduction/error/context details, with no material
  contradiction. Read both reports, including discussion. Shared keywords or
  subsystem alone never suffice. Candidates can be open or closed, must predate
  the new issue, and must have been created within the preceding **21 days**.
  At most three targets are mentioned. The comment calls out the shared behavior
  and matching details, asks for maintainer confirmation, and never closes.
- **Reported regression:** the discussion explicitly reports previously working
  behavior becoming incorrect. Apply only `7.6-regression` / `7.7-regression`,
  according to the **reported failing** versions (including preview/RC), never
  the working baseline. Apply both when both are explicitly affected. An unclear
  or other version gets a Teams heads-up without a guessed label. This does not
  mean the regression was independently reproduced. A completed assessment
  enters the ledger even when no release label can be applied; Teams delivery
  remains best-effort.
- **Spam:** unmistakably unrelated advertising, scams, or promotional content,
  backed by an exact quote and specific reason. Close as not planned with a short
  explanation and correction path. Terse/incomplete/non-English reports,
  criticism, duplicates, and otherwise legitimate reports with an injected
  instruction are not spam. Abstain on ambiguity or contrary human decisions.
  The publisher also refuses spam closure when `KeepOpen` / `Keep Open` is set.

These are evidence rules, not an uncalibrated model confidence percentage.
The publisher checks batch identity, quotes, allowed labels, candidate dates, and
current issue content before writes. These checks cannot prove the model's
semantic judgment; evaluate actual decisions before enabling upstream.

The agent submits one complete structured batch to a custom safe-output job.
Only that trusted job has `issues: write`. It does not have the Teams secret.
Both monitor and investigator publishing jobs require an explicit successful
threat-detection verdict. The publisher checks that approval again before reading
agent output; warning, failed, or missing approval blocks publication.
Notifications run in another job with no issue-write token or AI credentials.
One digest identifies new duplicate comments, added regression labels, spam
closures, and report-only regressions. It does not forward raw issue output or
spam links. Already-present labels/comments do not produce another action alert.

### Failures and manual catch-up

An issue enters the ledger only after **the sequential assessment finishes and
any required GitHub actions succeed**. Checks intentionally skipped after a
positive spam/duplicate finding do not block completion. Finding no strong
duplicate, no established regression, or no unmistakable spam counts as success.
Failed searches or unavailable essential discussion are explicitly `incomplete`,
not negative findings. Any incomplete/failed check leaves the issue eligible to
start again at spam next sweep; later checks are skipped for the current run.

The ledger contains only issue IDs and creation timestamps, scoped to the hosting
repository. It is restored/saved through a best-effort GitHub Actions cache.
Cache misses, eviction, invalid contents, or cache-service failures cause checks
to repeat, not monitoring to stop. Entries older than 30 days are pruned. Later
edits do **not** invalidate completion. Teams delivery does **not** gate completion.
No labels are added just to track whether an issue has been checked.

If fetching an issue's comments fails, intake records an error and skips that
issue without blocking the others. The publisher preserves that error in the
results and leaves the issue uncompleted, including during forced reassessment.
Failures to list the issue window itself still fail intake.

Each issue's validation and actions run independently. A stale report, missing
label, invalid action, or API failure is recorded in the job summary without
blocking later issues. The publisher fails at the end if any issue failed, but
still uploads its confirmed successes and errors. A malformed batch identity
(missing, repeated, or foreign issue numbers) is rejected before any writes.

`issue-monitor-input` contains that run's issue snapshot. `issue-monitor-results`
contains `monitor-results.json`, the full `monitor-digest.md`, and a copy
of `monitor-completed.json`, including completions from a partially failed batch.
A separate `issue-monitor-ledger-input` artifact passes the starting ledger only
to the trusted publisher, not the agent. Artifacts default to 14-day retention;
repository/gh-aw settings may override it. Future sweeps restore the cache, not
artifact history. Earlier checkpoint artifacts are ignored.

The notification job runs even after per-issue publication failures when results
were uploaded and detection approved. It makes up to three attempts to send one
digest, waiting two and then four seconds between failures. If delivery still
fails, the job fails; download the digest for manual delivery. A later sweep does
not automatically retry that digest. No new actions/findings means no Teams call.
The serialized JSON payload is capped at 24 KiB, leaving headroom below Teams'
approximately 28 KB message limit. Oversized digests omit whole findings and
include an omitted count and directions to the full artifact; the run link and
error count remain. UTF-8 and JSON escaping count toward the cap. The retained
digest is not truncated.

Artifact names are stable within each run, so **Re-run failed jobs** can reuse a
successful producer's artifact. Retrying notification may duplicate delivery if
an earlier response was lost. Rerunning publication rebuilds and overwrites that
run's results; download an earlier digest first if needed. A fresh sweep is
preferable when the old issue snapshot is stale.

The intentional tradeoff is simpler operation, not perfect recovery: an accepted
GitHub write with a lost response, a killed job, or failed Teams delivery can
leave a missed alert. HTTP acceptance is not proof of Teams channel delivery;
inspect flow history. If an issue is reassessed (through retries, cache loss, or
manual override), removing its bot comment/label can allow the action again.
No exactly-once guarantee is made.

For an outage longer than 48 hours, or a busy window needing smaller batches,
manually run **Issue monitor** on the default branch and set inclusive UTC ISO
timestamps, for example:

```text
since: 2026-12-01T00:00:00Z
until: 2026-12-02T00:00:00Z
```

Either input is optional: `until` defaults to now and `since` to 48 hours before
`until`. Set **`ignore_completed: true`** to reassess completed issues in the
selected range, including after edits. Failed reassessments remove those selected
issues from the saved completion set; successful ones are recorded again.
Invalid dates, reversed ranges, and future end times fail visibly.
The duplicate-target cutoff remains 21 days before the current sweep, even for
historical intake. Only unfinished issues are reconsidered automatically while
they remain in the selected creation-time window. A protected notification
environment awaiting approval stalls the serialized run; staff it accordingly.

## Maintainer-requested investigation

Users with repository **write**, **maintain**, or **admin** permission can post:

```text
/issue-investigate
Please explain the parameter-binding code path and whether the proposed cause fits.
```

The command must be the first line of an issue comment. The compiler listens to
both created and edited comment events; a matching edit can start analysis.
The workflow rejects PRs, bots, unsupported command options, and commands edited
after the triggering event. Reports are deduplicated by command comment ID, so
editing an already served command does not update or duplicate its report; submit
a new command comment for a new report. The compiler's role filter and a deterministic
live-permission check both run before analysis. Publication rechecks permission
and the live command, and posts once per command comment.

Investigation is **always read-only static analysis**. Questions and routing
requests do not automatically require source investigation. When needed, the
agent autonomously follows relevant source, tests, history, and documentation; it does not execute
issue code, repros, tests, or builds, even if a maintainer asks. There is no
execution option or reproduction workflow. Unsupported command options are rejected.
When runtime evidence is necessary, the report identifies what a maintainer needs
to verify manually.

The workflow uses the public
[Microsoft Learn MCP server](https://learn.microsoft.com/en-us/training/support/mcp)
at `https://learn.microsoft.com/api/mcp`, with only `microsoft_docs_search` and
`microsoft_docs_fetch` allowed. No additional authentication secret is needed.
GitHub-hosted documentation is also available through the read-only repository
tools. External searches use only public product/concept keywords, never issue
bodies, private code, logs, or credentials. Retrieved content remains untrusted
evidence. If a source is unavailable, the agent must disclose that limitation,
not fabricate a citation or enable more tools.

The public report explains what was found, supporting source/documentation links,
uncertainty, and the next step. It explicitly states that no repro was executed
and distinguishes a likely cause from a verified one. Investigation does not
label/close issues or send Teams messages.

## Deployment

1. Review the agent, skills, helper, authored Markdown, and compiled locks.
   Install `gh-aw` if absent; the compiler version is **v1.2.2**.
2. Configure `COPILOT_GITHUB_TOKEN` per the
   [gh-aw authentication reference](https://github.github.com/gh-aw/reference/auth/).
   No GitHub write credentials or Teams webhook belong in the agent prompt.
   Avoid broad optional `GH_AW_GITHUB_TOKEN` overrides that would expand reads.
3. Configure `GH_AW_DEFAULT_MAX_AI_CREDITS` and
   `GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS`. A runtime timeout is not a monetary budget.
4. Ensure the repository already has `7.6-regression` and `7.7-regression`.
5. Create a Teams **Workflows / Power Automate** HTTPS webhook accepting a JSON
   `text` field. Put `TEAMS_WEBHOOK_URL` in the GitHub environment
   `issue-maintainer-notifications`, not a repository-wide copy. Restrict that
   environment to the default branch and configure reviewers as appropriate.
   Supported endpoints are under `*.logic.azure.com` and
   `*.api.powerplatform.com`. Tenant authentication may need extra configuration.
6. Deploy on the hosting repository's default branch through normal review.
   Enable scheduled workflows explicitly when testing in a fork. These changes
   do not configure secrets, deploy workflows, or mutate live issues locally.
7. Test real Actions invocations on controlled fork issues and inspect Teams
   flow history before enabling upstream. Evaluate false duplicate/spam decisions,
   version attribution, prompt injection, costs, retries, and repeat comments.

The compiler reports the monitor's `TEAMS_WEBHOOK_URL` dependency. It is
restricted to the trusted protected notification job and existing validated HTTPS
sender. The completion cache uses the SHA-pinned `actions/cache` restore/save
actions; it holds no credentials or issue text. Review the generated manifest
and cache configuration as part of deployment.

## Development and validation

From the repository root:

```powershell
gh aw compile issue-monitor issue-maintainer --strict --no-check-update
node --test tools\issue-maintainer\automation.test.mjs
gh aw lint .github\workflows\issue-monitor.md .github\workflows\issue-maintainer.md --rules=
```

Node.js 20+ is required. No npm packages or PowerShell runtime are needed for the
helper tests. Unit tests do not establish live model judgment quality, Microsoft
Learn MCP availability, Actions deployment, or Teams delivery.

Edit Markdown workflow definitions and shared instructions, then recompile.
Never edit generated `.lock.yml` files by hand. Review
`.github/aw/actions-lock.json` with compiler updates.

`gh aw lint --rules` checks authored/generated ASTs. Older actionlint versions
may not recognize generated GitHub.com `queue`, `cache-mode`, or
`job.workflow_ref`/`job.workflow_sha` fields; keep compiler protections rather
than removing them to satisfy an old schema.
