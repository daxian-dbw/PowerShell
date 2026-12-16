# PowerShell issue maintenance

> **Implementation status:** The sequential SDK monitor and JSON-file handoff
> are implemented. A local fixture verifies structured requests and controlled
> tool calls through CLI 1.0.105 / SDK 1.0.28. Hosted Actions, live model judgments,
> and workflow-authored digest forwarding to Teams still require fork validation.

Two agentic workflows operate on the **hosting repository**. Test them in a fork
with test issues before deploying upstream. A fork neither receives upstream
comment events nor gains permission to change upstream issues.

| Workflow | Trigger | Work and external effects |
| --- | --- | --- |
| Issue monitor | 02:17 and 14:17 UTC daily (6:17 PM and 6:17 AM PST), or manual dispatch | Shallow intake; potential-duplicate comments, reported-regression labels, unmistakable-spam closure; digest comments on a dedicated alerts issue |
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
newest first, skipping the configured alerts issue and issues in a small
**completed-issue ledger**. Twice-daily
sweeps overlap to retry unfinished issues without normally repeating successful
checks. Existing bot comments, labels, and closed state prevent normal repeated
actions when retries are necessary. Every eligible reassessment starts from
current GitHub data; the completion ledger is the only cross-run assessment bookkeeping.
Closed issues remain eligible **duplicate targets**, not new action targets.

The job sequence is:

```text
Intake: newest-first issue manifest; restore completion ledger
  -> Assessment: one sequential controller, fresh Copilot session per issue
       -> spam request -> duplicate request -> regression request
       -> stop on a finding or incomplete assessment
       -> write that issue's decision.json and snapshot.json
  -> Upload all available issue folders as one assessment artifact
  -> Publisher: process every issue independently in one job; save results/ledger
  -> Notification: post one bounded digest comment to the alerts issue
       -> GitHub app subscription forwards the comment to Teams
```

The controller uses a custom gh-aw SDK driver with **Copilot CLI
1.0.105 and SDK 1.0.28**, compiled with gh-aw v1.2.2. Each request supplies
its own JSON Schema through `responseSchema`. The pinned runtime forwards the
strict schema on each request; real provider compliance and judgment quality
still need deployment evaluation.
The controller hands JSON files directly to the publisher, without AI
threat screening. The investigator uses a separate screened publication path.

The model reads only the current issue and its discussion, plus relevant
duplicate candidates during that stage; unrelated intake issues never share its
session. It does not inspect source or run reproductions. Initially it sees the
last 50 comments and must abstain if omitted context matters. One awaited loop
guarantees newest-first sequential processing. Very busy
windows may exceed the job budget; unstarted issues remain unfinished rather
than receiving invented negative assessments. The controller has a 45-minute
sweep budget and five-minute request timeout inside the 55-minute engine budget.
Session creation/cleanup failures stop the loop if isolation cannot be confirmed.

A narrow, read-only MCP source service retrieves reports and duplicate candidates.
GitHub's read token stays in that service, outside the custom driver and model.
Its code/dependency directory and intake manifest are mounted read-only; the
rest of the checkout is not mounted into the source container.
The model has only two controlled duplicate-stage tools, not general GitHub,
shell, file-editing, or source-reading tools. Search and candidate-read limits
are enforced in code, not just prompts.

Checks run **spam first, then duplicates, then regression**. A confident spam
finding skips duplicate and regression checks. A strong duplicate finding skips
the regression check. An incomplete check stops the sequence and leaves the
issue for retry; it is not treated as a negative finding.

After a negative spam check, an already-known duplicate stops before duplicate
search or regression, without another comment or digest entry. The controller
recognizes the captured `Resolution-Duplicate` label or verifies a duplicate
confirmation from a repository writer/maintainer/admin; this monitor's marked bot
comment also qualifies. Reporter claims alone do not qualify. The final result is
`no-finding`.
Human recognition is deliberately conservative: the first nonblank line must
explicitly say `Duplicate of #123` or `This issue is a duplicate of #123`
(a full GitHub issue URL also qualifies). Quoted/code-block statements do not.

### Results and file handoff

The controller, not the model, constructs each final `decision.json`. Common
fields are `schemaVersion: 1`, `repository`, `issue`, and `checks`:

| `checks` | Contract |
| --- | --- |
| `has-finding` | Exactly one of `spam`, `duplicate`, or `regression` |
| `no-finding` | No finding fields; includes verified already-known duplicates |
| `incomplete` | Required `incompleteReason`, no finding fields; eligible for retry |

A positive spam/duplicate result is finished even though later stages did not
run. The controller enforces stage order internally and writes one terminal
outcome. See [the full contracts and examples](ARCHITECTURE.md#decision-and-action-contract).

Normally each issue folder contains two files:

```text
monitor-assessments/
  142/
    decision.json
    snapshot.json
  143/
    decision.json
    snapshot.json
```

The controller captures source text and retrieval metadata in `snapshot.json`,
including any duplicate-candidate content used as evidence. Ordinary assessment
errors go in `incompleteReason`; technical diagnostics stay in Actions logs,
not a separate error file. Initial retrieval failure may leave only an incomplete
decision. A crash may leave no decision; the publisher treats that issue as
unfinished.
Decision files are limited to 32 KiB, snapshots to 4 MiB, and the sweep's
assessment data to 64 MiB. Oversized source material causes an incomplete result,
not silently modified evidence.

Large MCP responses can be stored in temporary gateway payload files. The
controller restores the full response from the validated local path, never from
preview text. These transport files are not assessment artifacts; invalid or
oversized references produce incomplete assessments.

An Actions step uploads all available folders once, after assessment. The single
publisher downloads that artifact. Snapshots support exact-quotation validation
and troubleshooting, not concurrent-edit detection. **The design assumes issues
do not change between assessment and publication:** there is no freshness
comparison or retry caused by intervening edits.

After assessment and SDK/source cleanup, the controller sends gh-aw a terminal
safe output. A fully assessed intake (including an empty intake) produces `noop`:
no issue actions are requested through gh-aw's safe-output publisher, because
the separate publisher owns those actions. Incomplete or unstarted issues
produce `report_incomplete` instead. Reporting failures remain workflow errors;
an exit code of zero alone does not establish a completed handoff.

### Action thresholds

- **Potential duplicate:** the same specific behavior **and** matching
  distinguishing reproduction/error/context details, with no material
  contradiction. Read both reports, including discussion. Shared keywords or
  subsystem alone never suffice. Candidates can be open or closed, must predate
  the new issue, and must have been created within the preceding **14 days**.
  At most three targets are mentioned. The comment calls out the shared behavior
  and matching details, asks for maintainer confirmation, and never closes.
- **Reported regression:** the discussion explicitly reports previously working
  behavior becoming incorrect. Apply only `7.6-regression` / `7.7-regression`,
  according to the **reported failing** versions (including preview/RC), never
  the working baseline. Apply both when both are explicitly affected. An unclear
  or other version gets a digest entry without a guessed label. This does not
  mean the regression was independently reproduced. A completed assessment
  enters the ledger even when no release label can be applied; digest delivery
  remains best-effort.
- **Spam:** unmistakably unrelated advertising, scams, or promotional content,
  backed by an exact quote and specific reason. Close as not planned with a short
  explanation and correction path. Terse/incomplete/non-English reports,
  criticism, duplicates, and otherwise legitimate reports with an injected
  instruction are not spam. Abstain on ambiguity or contrary human decisions.
  The publisher also refuses spam closure when `KeepOpen` / `Keep Open` is set.

These are evidence rules, not an uncalibrated model confidence percentage.
The publisher checks manifest identity, per-file schemas, captured quotes,
allowed labels, candidate dates, and action/replay safeguards before writes.
These checks cannot prove the model's semantic judgment; evaluate actual
decisions before enabling upstream.

One trusted publisher runs after all assessments; assessment sessions never
publish. That job has `issues: write` and no Copilot inference credential.
It consumes the assessment data files.
No AI screening is performed for this monitor handoff; schema and evidence checks
do not eliminate misclassification or prompt-injection risk. The investigator
uses safe-output publication with explicit successful threat detection.
Notifications run in another trusted job with `issues: write` and no AI credentials.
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
edits do **not** invalidate completion. Digest publication and Teams forwarding
do **not** gate completion.
No labels are added just to track whether an issue has been checked.

If fetching an issue's comments fails, the assessment controller writes an
incomplete decision and continues with the next issue. The publisher preserves
that error in the results and leaves the issue uncompleted, including during
forced reassessment.
Failures to list the issue window itself still fail intake.

Each issue's validation and actions run independently. A missing/malformed result,
missing label, invalid action, or API failure is recorded in the job summary without
blocking later issues. The publisher fails at the end if any issue failed, but
still uploads its confirmed successes and errors. A corrupt repository/run
manifest blocks publication; an individual missing, repeated, or foreign result
never expands the manifest's scope or prevents valid other issues being handled.

The `issue-monitor-input` artifact contains the intake manifest, and
`issue-monitor-assessments` contains the per-issue decisions and snapshots.
`issue-monitor-results` contains `monitor-results.json`, the full
`monitor-digest.md`, and a copy
of `monitor-completed.json`, including completions from a partially failed batch.
A separate `issue-monitor-ledger-input` artifact passes the starting ledger only
to the trusted publisher, not the agent. Artifacts default to 14-day retention;
repository/gh-aw settings may override it. Future sweeps restore the cache, not
artifact history.

### Digest notifications

The notification job runs even after per-issue publication failures when results
were uploaded. It uses `GITHUB_TOKEN` with `issues: write` to post a new comment
on the same-repository issue configured by the Actions repository variable
`ISSUE_MONITOR_ALERTS_ISSUE` (a positive issue number, not a URL). The destination
must be an issue, not a pull request; a closed or locked issue is allowed.
No new actions/findings means no comment or notification API call.

Each digest has one bullet per issue with clickable issue numbers, linked
duplicate targets, concise summaries/actions, and a workflow-run link. Bullets
use single newlines. Summaries escape Markdown, suppress mentions, and omit
reporter-supplied URLs. The comment is capped at
60 KiB of UTF-8 text. Oversized digests omit whole findings and include an omitted
count and directions to the full artifact; the run link and error count remain.
The retained `monitor-digest.md` is not truncated.

Publication makes up to three attempts, waiting two and four seconds between
failures. Each attempt posts directly without reading comment history.
Retries after a lost response and rerunning notification can post duplicate
digests and trigger duplicate Teams notifications.
If publication still fails, the notification job fails; rerun that job or download
the digest for manual posting. A later sweep does not automatically retry it.

The GitHub app in Teams forwards comments on issues carrying the configured
subscription label. It controls the Teams card layout and may abbreviate a long
digest; the complete posted comment remains on GitHub. All comments on that
issue, including human maintainer replies, qualify for forwarding. Lock the
conversation to prevent outside contributors from commenting; repository owners
and collaborators with sufficient access can still comment. Maintainers can
also subscribe directly to the issue for GitHub/email notifications.

Artifact names are stable within each run, so **Re-run failed jobs** can reuse a
successful producer's artifact. There is no exactly-once notification guarantee.
Rerunning publication rebuilds and overwrites that
run's results; download an earlier digest first if needed. A fresh sweep is
preferable when an operator wants to assess newer issue content.

The intentional tradeoff is simpler operation, not perfect recovery: an accepted
GitHub write with a lost response, a killed job, or failed digest publication can
leave a missed alert. A posted comment is not proof of Teams channel delivery;
inspect the channel and GitHub app subscription. If an issue is reassessed (through retries, cache loss, or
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
`until`. **`reassess_completed` defaults to `false`**, so completed issues are
skipped. Set it to `true` to reassess eligible issues in the selected range,
including after edits. Failed reassessments remove those selected
issues from the saved completion set; successful ones are recorded again.
Invalid dates, reversed ranges, and future end times fail visibly.
The duplicate-target cutoff remains 14 days before the current sweep, even for
historical intake. Only unfinished issues are reconsidered automatically while
they remain in the selected creation-time window.

## Maintainer-requested investigation

Users with repository **write**, **maintain**, or **admin** permission can post:

```text
/issue-investigate
Please explain the parameter-binding code path and whether the proposed cause fits.
```

The command must be the first line of a new issue comment. Editing a comment
does not trigger this workflow. Other new comments may still appear as skipped
runs: the workflow checks for the command and excludes pull requests before
starting a runner.
The workflow rejects PRs, bots, unsupported command options, and commands edited
after the triggering event. Reports are deduplicated by command comment ID, so
rerunning an already served command does not duplicate its report; submit
a new command comment for a new report. The compiler's role filter and a deterministic
live-permission check both run before analysis. Publication rechecks permission
and the live command, and posts once per command comment.

The investigator retains its per-run inference budget but does not apply the
daily AI-credit guardrail to maintainer commands.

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
label/close issues or publish digests.

## Deployment

1. Review the agent, skills, helper, authored Markdown, and compiled locks.
   Install `gh-aw` if absent; the compiler version is **v1.2.2**.
   The monitor pins CLI 1.0.105 and SDK 1.0.28. Review the separate read-only
   source-service container and pinned dependencies as part of the deployment.
2. Configure `COPILOT_GITHUB_TOKEN` per the
   [gh-aw authentication reference](https://github.github.com/gh-aw/reference/auth/).
   No GitHub write credentials belong in the agent prompt.
   Avoid broad optional `GH_AW_GITHUB_TOKEN` overrides that would expand reads.
3. Configure `GH_AW_DEFAULT_MAX_AI_CREDITS` and
   `GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS`. A runtime timeout is not a monetary budget.
4. Ensure the repository already has `7.6-regression` and `7.7-regression`.
5. Create a dedicated alerts issue in the hosting repository, label it
   `Issue-Monitor-Alerts`, and lock its conversation. Explain that it is an
   automated feed and that follow-up belongs on the linked issues. Set the
   Actions **repository variable** `ISSUE_MONITOR_ALERTS_ISSUE` to its number.
   No extra notification secret or GitHub environment is required.
6. Grant the GitHub app for Teams access to the hosting repository, add it to
   the target Teams channel, and configure the subscription below. In a fork,
   substitute the fork's owner/repository. The label must match the alerts issue.

   ```text
   @GitHub subscribe OWNER/REPO comments +label:"Issue-Monitor-Alerts"
   @GitHub subscribe list features
   ```

   The channel subscription should show only `comments` and the label filter.
   If other features are enabled, disable those you do not want, for example:

   ```text
   @GitHub unsubscribe OWNER/REPO issues pulls commits deployments releases
   ```

   These settings affect that repository's subscription in this channel, not
   just one issue. The label filter allows comments on any issue/PR with that
   label; reserve it for the alerts issue. Check existing subscriptions before
   changing them. GitHub allows one required label filter per repository
   subscription; commits and releases are not restricted by that filter.
7. Deploy on the hosting repository's default branch through normal review.
   Enable scheduled workflows explicitly when testing in a fork. These changes
   do not configure secrets, deploy workflows, or mutate live issues locally.
8. Test real Actions invocations on controlled fork issues. Verify a
   `github-actions[bot]` digest comment on the locked alerts issue reaches Teams.
   Evaluate false duplicate/spam decisions,
   version attribution, prompt injection, costs, retries, and repeat comments.

The notification helper writes only to the configured same-repository issue;
the model cannot select the destination or post the digest itself.
See [GitHub's Teams notification configuration](https://docs.github.com/en/integrations/how-tos/teams/customize-notifications)
for subscription details. The completion cache uses the SHA-pinned `actions/cache` restore/save
actions; it holds no credentials or issue text. Review the generated manifest
and cache configuration as part of deployment.

## Development and validation

From the repository root:

```powershell
npm ci --prefix tools\issue-maintainer --ignore-scripts --no-audit --no-fund
gh aw compile issue-monitor issue-investigator --strict --no-check-update
node --test tools\issue-maintainer\automation.test.mjs
gh aw lint .github\workflows\issue-monitor.md .github\workflows\issue-investigator.md --rules=
```

Node.js 20.19+ is required. The driver and tests use the locked SDK/MCP packages;
the trusted publishers still use only built-in modules. No PowerShell runtime
is needed for helper tests.
The package overrides transitive Zod to 4.6.7 to address
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
while retaining the pinned SDK versions.

Set `MONITOR_TEST_CLI` to an isolated CLI 1.0.105 executable to include the optional
runtime test. It disables auto-update, uses temporary configuration and a local
fixture provider, and exercises strict-schema forwarding plus the production
controller's custom-tool dispatch. It makes no GitHub writes or live inference
requests. Without that variable the runtime case is explicitly skipped.
Tests do not establish live model judgment quality, Microsoft Learn MCP
availability, hosted gateway/Actions deployment, locked-issue bot publication,
or GitHub-app forwarding to Teams.

Edit Markdown workflow definitions and shared instructions, then recompile.
Never edit generated `.lock.yml` files by hand. Review
`.github/aw/actions-lock.json` with compiler updates.

`gh aw lint --rules` checks authored/generated ASTs. Older actionlint versions
may not recognize generated GitHub.com `queue`, `cache-mode`, or
`job.workflow_ref`/`job.workflow_sha` fields; keep compiler protections rather
than removing them to satisfy an old schema.
