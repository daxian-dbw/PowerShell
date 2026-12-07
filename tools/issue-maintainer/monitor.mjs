// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { api, attribution, context, pages, postOnce, safeItem } from './github.mjs';
import { sendTeams } from './teams.mjs';

const day = 86400000;
const maxTeamsPayloadBytes = 24 * 1024;
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const digestText = issue => `${issue.title}\n${issue.body ?? ''}`;
const keptOpen = issue => issue.labels.some(label => ['KeepOpen', 'Keep Open'].includes(label.name ?? label));
const duplicateLabel = issue => issue.labels.some(label => (label.name ?? label) === 'Resolution-Duplicate');
const checkNames = ['spam', 'duplicate', 'regression'];

export function completedLedger(repository, value, now = Date.now()) {
    const empty = { schemaVersion: 1, repository, completed: {} };
    if (value === undefined) {
        return empty;
    }

    try {
        const ledger = JSON.parse(value);
        assert.equal(ledger.schemaVersion, 1);
        assert.equal(ledger.repository, repository);
        assert.ok(ledger.completed && typeof ledger.completed === 'object' && !Array.isArray(ledger.completed));
        for (const [number, created] of Object.entries(ledger.completed)) {
            assert.match(number, /^[1-9]\d*$/);
            assert.ok(typeof created === 'string' && Number.isFinite(Date.parse(created))
                && Date.parse(created) <= now);
            if (Date.parse(created) >= now - 30 * day) {
                empty.completed[number] = created;
            }
        }

        return empty;
    } catch (error) {
        console.warn(`Completed-issue ledger is invalid; repeating checks instead: ${error.message}`);
        return { schemaVersion: 1, repository, completed: {} };
    }
}

function text(value, maximum = 1000) {
    assert.ok(typeof value === 'string' && value.trim().length >= 12 && value.length <= maximum,
        'Expected a bounded, specific explanation or evidence quote');
    return value;
}

function quote(value, source) {
    text(value);
    assert.ok(source.includes(value), 'Evidence must be an exact quote from the issue discussion');
}

export function sweepWindow(since = '', until = '', now = Date.now()) {
    const parse = value => {
        assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/, 'Use a UTC ISO timestamp');
        const time = Date.parse(value);
        assert.ok(Number.isFinite(time), 'Invalid sweep timestamp');
        assert.equal(new Date(time).toISOString(), value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z'),
            'Invalid sweep calendar date');
        return time;
    };
    const end = until ? parse(until) : now;
    const start = since ? parse(since) : end - 2 * day;
    assert.ok(start <= end && end <= now, 'Sweep range must be ordered and cannot end in the future');
    return { since: new Date(start).toISOString(), until: new Date(end).toISOString() };
}

export function selectIssues(issues, window, completed = {}, ignoreCompleted = false) {
    return issues.filter(issue => !issue.pull_request && issue.state === 'open'
        && (ignoreCompleted || !Object.hasOwn(completed, issue.number))
        && Date.parse(issue.created_at) >= Date.parse(window.since)
        && Date.parse(issue.created_at) <= Date.parse(window.until))
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.number - b.number);
}

export function validateDecisions(decisions, snapshot) {
    assert.ok(Array.isArray(decisions) && decisions.length === snapshot.issues.length,
        'Assess every issue exactly once, including no-action decisions');
    const seen = new Set();
    for (const decision of decisions) {
        const issue = snapshot.issues.find(item => item.number === decision.issue);
        assert.ok(issue && !seen.has(decision.issue), 'Unknown or repeated issue');
        seen.add(decision.issue);
        if (decision.existingDuplicate) {
            assert.equal(decision.checks?.duplicate, 'complete', 'An existing duplicate requires a completed duplicate check');
            assert.ok(!decision.spam && !decision.duplicate && !decision.regression,
                'Existing duplicates cannot request new actions');
            const existing = decision.existingDuplicate;
            if (existing.label !== undefined) {
                assert.equal(existing.label, 'Resolution-Duplicate');
                assert.equal(existing.commentId, undefined);
            } else {
                assert.ok(Number.isSafeInteger(existing.commentId) && existing.commentId > 0,
                    'An existing duplicate requires a label or comment ID');
                text(existing.evidence);
            }
        }
        let stopped = false;
        for (const name of checkNames) {
            const status = decision.checks?.[name];
            assert.ok(stopped ? status === 'skipped' : ['complete', 'incomplete'].includes(status),
                `Check ${name} must follow spam -> duplicate -> regression; skip only after a finding or incomplete check`);
            assert.ok(!decision[name] || status === 'complete',
                'An incomplete or skipped check cannot request its action');
            stopped ||= status === 'incomplete' || Boolean(decision[name])
                || (name === 'duplicate' && Boolean(decision.existingDuplicate));
        }

        if (checkNames.some(name => decision.checks[name] === 'incomplete')) {
            text(decision.incompleteReason);
        }

        const source = `${digestText(issue)}\n${issue.discussion}`;
        if (decision.spam) {
            assert.ok(!decision.duplicate && !decision.regression, 'Spam cannot also request other actions');
            assert.equal(decision.spam.category, 'unrelated-promotion-or-scam');
            text(decision.spam.reason);
            quote(decision.spam.evidence, source);
        }

        if (decision.duplicate) {
            const duplicate = decision.duplicate;
            assert.equal(duplicate.noContradiction, true);
            text(duplicate.behavior);
            assert.ok(Array.isArray(duplicate.matches) && duplicate.matches.length >= 1 && duplicate.matches.length <= 3);
            const targets = new Set();
            for (const match of duplicate.matches) {
                assert.ok(Number.isInteger(match.issue) && match.issue < issue.number && !targets.has(match.issue),
                    'Duplicate candidates must be distinct older issues');
                targets.add(match.issue);
                text(match.detail);
                quote(match.issueEvidence, source);
                text(match.targetEvidence);
            }
        }

        if (decision.regression) {
            text(decision.regression.summary);
            quote(decision.regression.evidence, source);
            assert.ok(Array.isArray(decision.regression.versions)
                && decision.regression.versions.length <= 2
                && new Set(decision.regression.versions).size === decision.regression.versions.length);
            for (const version of decision.regression.versions) {
                assert.ok(['7.6', '7.7'].includes(version));
                assert.ok(new RegExp(`\\b${version.replace('.', '\\.')}\\b`).test(source),
                    'An affected version must occur in the reported discussion');
            }
        }
    }

    return decisions;
}

export async function prepare(window, request = api, ledger = completedLedger(context().repository), ignoreCompleted = false) {
    const { repository } = context();
    const now = Date.now();
    const recent = [];
    let complete = false;
    for (let page = 1; page <= 100; page++) {
        const batch = await request(`/repos/${repository}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`);
        recent.push(...batch);
        if (batch.length < 100 || batch.some(issue => Date.parse(issue.created_at) < Date.parse(window.since))) {
            complete = true;
            break;
        }
    }

    assert.ok(complete, 'Issue intake exceeded 10,000 entries; use a narrower manual date range');
    const issues = [];
    const intakeErrors = [];
    for (const issue of selectIssues(recent, window, ledger.completed, ignoreCompleted)) {
        try {
            const previous = issue.comments > 50
                ? await request(`/repos/${repository}/issues/${issue.number}/comments?per_page=50&page=${Math.ceil(issue.comments / 50) - 1}`)
                : [];
            const last = await request(`/repos/${repository}/issues/${issue.number}/comments?per_page=50&page=${Math.max(1, Math.ceil(issue.comments / 50))}`);
            issue.discussion = [...previous, ...last].slice(-50).map(comment => comment.body).join('\n\n');
            issue.discussionTruncated = issue.comments > 50;
            issues.push(issue);
        } catch (error) {
            const message = `Could not fetch issue discussion: ${error.message}`;
            console.warn(`Issue ${issue.number}: ${message}`);
            intakeErrors.push({ issue: issue.number, message });
        }
    }

    return { repository, startedAt: new Date(now).toISOString(), window,
        duplicateSince: new Date(now - 21 * day).toISOString(), issues, intakeErrors };
}

export async function apply(snapshot, decisions, request = api, ledger = completedLedger(snapshot.repository)) {
    // Reject malformed batch identity before performing any writes; action errors are isolated per issue.
    assert.ok(Array.isArray(decisions) && decisions.length === snapshot.issues.length,
        'Assess every issue exactly once, including no-action decisions');
    assert.deepEqual(decisions.map(item => item.issue).sort((a, b) => a - b),
        snapshot.issues.map(item => item.number).sort((a, b) => a - b), 'Unknown or repeated issue');
    const { repository } = snapshot;
    const result = { repository, runUrl: context().runUrl, window: snapshot.window,
        actions: [], errors: [...(snapshot.intakeErrors ?? [])] };
    for (const error of result.errors) {
        delete ledger.completed[error.issue];
    }

    for (const decision of decisions) {
        delete ledger.completed[decision.issue];
        try {
            const original = snapshot.issues.find(issue => issue.number === decision.issue);
            validateDecisions([decision], { ...snapshot, issues: [original] });
            const path = `/repos/${repository}/issues/${decision.issue}`;
            const current = await request(path);
            assert.ok(!current.pull_request, 'Refusing to modify a pull request');
            if (current.state !== 'open') {
                continue;
            }

            assert.ok(digestText(current) === digestText(original) && current.updated_at === original.updated_at,
                'Issue changed during assessment; the next sweep must reassess it');
            if (decision.existingDuplicate) {
                const existing = decision.existingDuplicate;
                if (existing.label) {
                    assert.ok(duplicateLabel(current), 'The duplicate resolution label is no longer present');
                } else {
                    const comment = await request(`/repos/${repository}/issues/comments/${existing.commentId}`);
                    assert.equal(comment.issue_url, `https://api.github.com/repos/${repository}/issues/${current.number}`,
                        'Duplicate evidence must belong to this issue');
                    quote(existing.evidence, comment.body ?? '');
                    const botMarker = comment.user?.login === 'github-actions[bot]'
                        && comment.body.includes('<!-- issue-monitor:duplicate:v1 -->');
                    if (!botMarker) {
                        assert.equal(comment.user?.type, 'User', 'Duplicate confirmation must come from a maintainer');
                        const permission = await request(`/repos/${repository}/collaborators/${encodeURIComponent(comment.user.login)}/permission`);
                        assert.ok(['admin', 'maintain', 'write'].includes(permission.permission),
                            'Duplicate confirmation requires repository write permission');
                    }
                }
            }
            const publishDuplicate = decision.duplicate && !duplicateLabel(current);
            const links = [];
            if (publishDuplicate) {
                for (const match of decision.duplicate.matches) {
                    const target = await request(`/repos/${repository}/issues/${match.issue}`);
                    assert.ok(!target.pull_request && target.number < current.number
                        && Date.parse(target.created_at) >= Date.parse(snapshot.duplicateSince),
                    'Duplicate target is outside the three-week window');
                    const comments = await pages(`/repos/${repository}/issues/${match.issue}/comments`, request);
                    quote(match.targetEvidence, `${digestText(target)}\n${comments.map(item => item.body).join('\n')}`);
                    links.push(`- https://github.com/${repository}/issues/${match.issue}: ${match.detail}`);
                }
            }

            const labels = decision.regression?.versions.map(version => `${version}-regression`)
                .filter(name => !current.labels.some(label => (label.name ?? label) === name)) ?? [];
            for (const label of labels) {
                await request(`/repos/${repository}/labels/${encodeURIComponent(label)}`);
            }

            if (decision.spam) {
                assert.ok(!keptOpen(current), 'A human keep-open label prevents automated spam closure');
            }

            if (publishDuplicate) {
                const posted = await postOnce(repository, current.number, '<!-- issue-monitor:duplicate:v1 -->',
                    `Potential duplicate: ${decision.duplicate.behavior}\n\n${links.join('\n')}\n\n`
                    + 'These reports appear to describe the same specific behavior. Maintainers should confirm before closing.'
                    + attribution('issue-monitor', result.runUrl), request);
                if (posted) {
                    result.actions.push({ issue: current.number, duplicate: decision.duplicate });
                }
            }

            if (labels.length) {
                await request(`${path}/labels`, 'POST', { labels });
                result.actions.push({ issue: current.number, regression: { ...decision.regression,
                    versions: labels.map(label => label.replace('-regression', '')) } });
            } else if (decision.regression && !decision.regression.versions.length) {
                result.actions.push({ issue: current.number, regression: decision.regression, reportOnly: true });
            }

            if (decision.spam) {
                await postOnce(repository, current.number, '<!-- issue-monitor:spam:v1 -->',
                    'Closing because this issue contains unrelated promotional or scam content rather than a PowerShell report. '
                    + 'If this was a mistake, please contact the maintainers.'
                    + attribution('issue-monitor', result.runUrl), request);
                await request(path, 'PATCH', { state: 'closed', state_reason: 'not_planned' });
                result.actions.push({ issue: current.number, spam: true });
            }

            if (checkNames.every(name => decision.checks[name] !== 'incomplete')) {
                ledger.completed[decision.issue] = original.created_at;
            } else {
                result.errors.push({ issue: decision.issue, message: `Checks incomplete: ${decision.incompleteReason}` });
            }
        } catch (error) {
            result.errors.push({ issue: decision.issue, message: error.message });
        }
    }

    return result;
}

export function digest(result) {
    const lines = [`PowerShell issue monitor: ${result.runUrl}`];
    for (const action of result.actions) {
        lines.push(`Issue: https://github.com/${result.repository}/issues/${action.issue}`);
        if (action.duplicate) {
            lines.push(`Potential duplicate of ${action.duplicate.matches.map(match =>
                `https://github.com/${result.repository}/issues/${match.issue}`).join(', ')}: ${action.duplicate.behavior}`);
        }

        if (action.regression) {
            lines.push(`Reported regression (${action.regression.versions.join(', ') || 'version unclear/outside 7.6/7.7'}): `
                + `${action.regression.summary}. Not independently reproduced.`);
        }

        if (action.spam) {
            lines.push('Closed as unmistakably unrelated promotion/scam.');
        }
    }

    if (result.errors.length) {
        lines.push(`${result.errors.length} issue(s) failed; inspect the run summary.`);
    }

    return lines.join('\n\n').replace(/@/g, '(at)');
}

export async function notify(result, webhook, send = sendTeams, wait = delay) {
    assert.equal(result.repository, context().repository);
    if (!result.actions.length) {
        return;
    }

    const payload = { text: digest(result) };
    let included = result.actions.length;
    while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxTeamsPayloadBytes) {
        assert.ok(included > 0, 'Teams digest metadata exceeds the payload limit');
        included--;
        payload.text = `${digest({ ...result, actions: result.actions.slice(0, included) })}\n\n`
            + `${result.actions.length - included} additional finding(s) omitted. `
            + "See monitor-digest.md in this run's issue-monitor-results artifact for the full digest.";
    }

    for (let attempt = 1; ; attempt++) {
        try {
            await send(payload, webhook);
            return;
        } catch (error) {
            if (attempt === 3) {
                throw error;
            }

            console.error(`Teams delivery attempt ${attempt} failed; retrying.`);
            await wait(attempt * 2000);
        }
    }
}

async function main() {
    if (process.argv[2] === 'prepare') {
        const ledger = completedLedger(context().repository,
            existsSync('monitor-completed.json') ? readFileSync('monitor-completed.json', 'utf8') : undefined);
        writeFileSync('monitor-completed.json', JSON.stringify(ledger, null, 2));
        const snapshot = await prepare(sweepWindow(process.env.SWEEP_SINCE, process.env.SWEEP_UNTIL),
            api, ledger, process.env.IGNORE_COMPLETED === 'true');
        writeFileSync('monitor-input.json', JSON.stringify(snapshot, null, 2));
    } else if (process.argv[2] === 'apply') {
        const snapshot = read('monitor-input.json');
        assert.equal(snapshot.repository, context().repository);
        const ledger = completedLedger(snapshot.repository,
            existsSync('monitor-completed.json') ? readFileSync('monitor-completed.json', 'utf8') : undefined);
        const result = await apply(snapshot, JSON.parse(safeItem('apply_monitor').decisions), api, ledger);
        writeFileSync('monitor-completed.json', JSON.stringify(ledger, null, 2));
        writeFileSync('monitor-results.json', JSON.stringify(result, null, 2));
        writeFileSync('monitor-digest.md', digest(result));
        const summary = `${digest(result)}\n\n${result.errors.map(error =>
            `Issue ${error.issue}: ${error.message}`).join('\n\n')}\n`;
        if (process.env.GITHUB_STEP_SUMMARY) {
            appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
        }

        console.log(summary);
        process.exitCode = result.errors.length ? 1 : 0;
    } else if (process.argv[2] === 'notify') {
        await notify(read('monitor-results.json'), process.env.TEAMS_WEBHOOK_URL);
    } else {
        throw new Error('Usage: node monitor.mjs prepare|apply|notify');
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await main();
}
