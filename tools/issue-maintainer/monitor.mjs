// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { api, attribution, context, postOnce } from './github.mjs';
import { duplicateLabel, limits, validateDecision, validateManifest } from './monitor-contract.mjs';

const day = 86400000;
const maxDigestCommentBytes = 60 * 1024;
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const keptOpen = issue => issue.labels.some(label => ['KeepOpen', 'Keep Open'].includes(label.name ?? label));
const display = value => value.replace(/@/g, '(at)').replace(/https?:\/\/\S+/gi, '[link omitted]')
    .replace(/[\\`*_{}\[\]<>()!|#]/g, character => `\\${character}`).replace(/[\r\n]+/g, ' ');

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
            assert.ok(typeof created === 'string' && Number.isFinite(Date.parse(created)) && Date.parse(created) <= now);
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

export function selectIssues(issues, window, completed = {}, reassessCompleted = false) {
    return issues.filter(issue => !issue.pull_request && issue.state === 'open'
        && (reassessCompleted || !Object.hasOwn(completed, issue.number))
        && Date.parse(issue.created_at) >= Date.parse(window.since)
        && Date.parse(issue.created_at) <= Date.parse(window.until))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.number - a.number);
}

export async function prepare(window, request = api, ledger = completedLedger(context().repository),
    reassessCompleted = false, alertsIssue = '') {
    const { repository } = context();
    const now = Date.now();
    const recent = new Map();
    let complete = false;
    for (let page = 1; page <= 100; page++) {
        const batch = await request(`/repos/${repository}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`);
        assert.ok(Array.isArray(batch), 'Expected issue list');
        for (const issue of batch) {
            if (!recent.has(issue.number)) {
                recent.set(issue.number, issue);
            }
        }
        if (batch.length < 100 || batch.some(issue => Date.parse(issue.created_at) < Date.parse(window.since))) {
            complete = true;
            break;
        }
    }
    assert.ok(complete, 'Issue intake exceeded 10,000 entries; use a narrower manual date range');
    return {
        schemaVersion: 1, repository, runId: process.env.GITHUB_RUN_ID,
        startedAt: new Date(now).toISOString(), window, duplicateSince: new Date(now - 14 * day).toISOString(),
        issues: selectIssues([...recent.values()], window, ledger.completed, reassessCompleted)
            .filter(issue => String(issue.number) !== alertsIssue)
            .map(({ number, created_at }) => ({ number, created_at })),
    };
}

function readData(path, maximum) {
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maximum, 'Unsafe or oversized assessment file');
    return JSON.parse(readFileSync(path, 'utf8'));
}

export function assessmentReader(root, manifest) {
    const directory = lstatSync(root);
    assert.ok(directory.isDirectory() && !directory.isSymbolicLink(), 'Unsafe assessment directory');
    // Foreign folders never expand the trusted manifest's publication scope.
    for (const folder of readdirSync(root, { withFileTypes: true })) {
        if (!manifest.issues.some(entry => String(entry.number) === folder.name)) {
            console.warn('Ignoring an assessment path outside the trusted issue manifest.');
        }
    }
    let total = 0;
    return number => {
        const folder = join(root, String(number));
        const stat = lstatSync(folder);
        assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Unsafe issue directory');
        let size = 0;
        for (const file of readdirSync(folder, { withFileTypes: true })) {
            assert.ok(file.isFile() && !file.isSymbolicLink()
                && ['decision.json', 'snapshot.json'].includes(file.name), 'Unexpected assessment file');
            const bytes = lstatSync(join(folder, file.name)).size;
            assert.ok(bytes <= (file.name === 'decision.json' ? limits.decision : limits.snapshot),
                'Oversized assessment file');
            size += bytes;
        }
        total += size;
        assert.ok(total <= limits.artifact, 'Assessment data exceeds 64 MiB');
        const decision = readData(join(folder, 'decision.json'), limits.decision);
        assert.equal(decision.issue, number, 'Decision/folder identity mismatch');
        assert.ok(manifest.issues.some(entry => entry.number === number), 'Issue outside manifest');
        const snapshot = decision.checks === 'incomplete' ? undefined : readData(join(folder, 'snapshot.json'), limits.snapshot);
        return { decision, snapshot };
    };
}

export async function apply(manifest, load, request = api, ledger = completedLedger(manifest.repository)) {
    const { repository, runUrl } = context();
    validateManifest(manifest, { repository, runId: process.env.GITHUB_RUN_ID });
    const result = { repository, runUrl, window: manifest.window, actions: [], errors: [] };
    for (const entry of manifest.issues) {
        delete ledger.completed[entry.number];
        try {
            const { decision, snapshot } = load(entry.number);
            assert.equal(decision.issue, entry.number, 'Result identity mismatch');
            validateDecision(decision, manifest, snapshot);
            assert.notEqual(decision.checks, 'incomplete', `Assessment incomplete: ${decision.incompleteReason}`);
            const path = `/repos/${repository}/issues/${entry.number}`;
            const current = await request(path);
            assert.ok(current.number === entry.number && !current.pull_request, 'Refusing to modify a pull request or foreign issue');
            if (current.state !== 'open') {
                continue;
            }
            const publishDuplicate = decision.duplicate && !duplicateLabel(current);
            const labels = decision.regression?.versions.map(version => `${version}-regression`)
                .filter(name => !current.labels.some(label => (label.name ?? label) === name)) ?? [];
            for (const label of labels) {
                await request(`/repos/${repository}/labels/${encodeURIComponent(label)}`);
            }
            if (decision.spam) {
                assert.ok(!keptOpen(current), 'A human keep-open label prevents automated spam closure');
            }
            if (publishDuplicate) {
                const links = decision.duplicate.matches.map(match =>
                    `- https://github.com/${repository}/issues/${match.issue}: ${display(match.reason)}`);
                const posted = await postOnce(repository, current.number, '<!-- issue-monitor:duplicate:v1 -->',
                    `Potential duplicate: ${display(decision.duplicate.summary)}\n\n${links.join('\n')}\n\n`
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
            ledger.completed[entry.number] = entry.created_at;
        } catch (error) {
            result.errors.push({ issue: entry.number, message: error.message });
        }
    }
    return result;
}

export function digest(result) {
    const lines = [`## PowerShell issue monitor\n\n[View workflow run](${result.runUrl})`];
    const issues = new Map();
    const issueLink = number => `[#${number}](https://github.com/${result.repository}/issues/${number})`;
    for (const action of result.actions) {
        if (!issues.has(action.issue)) {
            issues.set(action.issue, []);
        }
        const details = issues.get(action.issue);
        if (action.duplicate) {
            details.push(`Potential duplicate of ${action.duplicate.matches.map(match =>
                issueLink(match.issue)).join(', ')}: ${display(action.duplicate.summary)}`);
        }
        if (action.regression) {
            details.push(`Reported regression (${action.regression.versions.join(', ') || 'version unclear/outside 7.6/7.7'}): `
                + `${display(action.regression.summary)}. Not independently reproduced.`);
        }
        if (action.spam) {
            details.push('Closed as unmistakably unrelated promotion/scam.');
        }
    }
    if (issues.size) {
        lines.push(Array.from(issues, ([number, details]) =>
            `- ${issueLink(number)}: ${details.join(' ')}`).join('\n'));
    }
    if (result.errors.length) {
        lines.push(`${result.errors.length} issue(s) failed; inspect the run summary.`);
    }
    return lines.join('\n\n').replace(/@/g, '(at)');
}

export async function notify(result, alertsIssue, request = api, wait = delay) {
    const { repository, runUrl } = context();
    assert.equal(result.repository, repository);
    assert.equal(result.runUrl, runUrl);
    if (!result.actions.length) {
        return;
    }
    assert.match(alertsIssue ?? '', /^[1-9]\d*$/, 'Set ISSUE_MONITOR_ALERTS_ISSUE to the dedicated issue number');
    assert.ok(Number.isSafeInteger(Number(alertsIssue)), 'Invalid alerts issue number');
    const target = await request(`/repos/${repository}/issues/${alertsIssue}`);
    assert.ok(target.number === Number(alertsIssue) && !target.pull_request, 'Digest destination must be an issue');
    let body = digest(result);
    let included = result.actions.length;
    while (Buffer.byteLength(body, 'utf8') > maxDigestCommentBytes) {
        assert.ok(included > 0, 'Digest metadata exceeds the comment limit');
        included--;
        body = `${digest({ ...result, actions: result.actions.slice(0, included) })}\n\n`
            + `${result.actions.length - included} additional finding(s) omitted. `
            + "See monitor-digest.md in this run's issue-monitor-results artifact for the full digest.";
    }
    for (let attempt = 1; ; attempt++) {
        try {
            await request(`/repos/${repository}/issues/${alertsIssue}/comments`, 'POST', { body });
            return;
        } catch (error) {
            if (attempt === 3) {
                throw error;
            }
            console.error(`Digest publication attempt ${attempt} failed; retrying.`);
            await wait(attempt * 2000);
        }
    }
}

async function main() {
    if (process.argv[2] === 'prepare') {
        const ledger = completedLedger(context().repository,
            existsSync('monitor-completed.json') ? readFileSync('monitor-completed.json', 'utf8') : undefined);
        writeFileSync('monitor-completed.json', JSON.stringify(ledger, null, 2));
        const manifest = await prepare(sweepWindow(process.env.SWEEP_SINCE, process.env.SWEEP_UNTIL),
            api, ledger, process.env.REASSESS_COMPLETED === 'true', process.env.ISSUE_MONITOR_ALERTS_ISSUE);
        writeFileSync('monitor-input.json', JSON.stringify(manifest, null, 2));
    } else if (process.argv[2] === 'apply') {
        const manifest = read('monitor-input.json');
        validateManifest(manifest, { repository: context().repository, runId: process.env.GITHUB_RUN_ID });
        const ledger = completedLedger(manifest.repository,
            existsSync('monitor-completed.json') ? readFileSync('monitor-completed.json', 'utf8') : undefined);
        let load;
        try {
            load = assessmentReader('monitor-assessments', manifest);
        } catch (error) {
            // Still clear forced completions and report every affected issue when the artifact is absent/unsafe.
            load = () => { throw error; };
        }
        const result = await apply(manifest, load, api, ledger);
        writeFileSync('monitor-completed.json', JSON.stringify(ledger, null, 2));
        writeFileSync('monitor-results.json', JSON.stringify(result, null, 2));
        writeFileSync('monitor-digest.md', digest(result));
        const summary = `${digest(result)}\n\n${result.errors.map(error =>
            `Issue ${error.issue}: ${display(error.message)}`).join('\n\n')}\n`;
        if (process.env.GITHUB_STEP_SUMMARY) {
            appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
        }
        console.log(summary);
        process.exitCode = result.errors.length ? 1 : 0;
    } else if (process.argv[2] === 'notify') {
        await notify(read('monitor-results.json'), process.env.ISSUE_MONITOR_ALERTS_ISSUE);
    } else {
        throw new Error('Expected prepare, apply, or notify');
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
