// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { authorize, postOnce, safeItem } from './github.mjs';
import { apply, completedLedger, digest, notify, prepare, selectIssues, sweepWindow, validateDecisions } from './monitor.mjs';
import { sendTeams } from './teams.mjs';

Object.assign(process.env, {
    GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '123', GITHUB_SERVER_URL: 'https://github.com',
});

const created = '2026-12-03T10:00:00Z';
const issue = {
    number: 42, title: 'Parameter binding changed', body: 'This worked in 7.5 but fails in 7.6 with ParameterBindingException.',
    discussion: '', created_at: created, updated_at: created, state: 'open', labels: [], comments: 0,
};
const snapshot = () => ({
    repository: 'owner/repo', startedAt: '2026-12-03T12:00:00Z', duplicateSince: '2026-11-12T12:00:00Z',
    window: sweepWindow('', '', Date.parse('2026-12-03T12:00:00Z')), issues: [structuredClone(issue)],
});
const checks = (overrides = {}) => ({ spam: 'complete', duplicate: 'complete', regression: 'complete', ...overrides });
const regression = () => ({
    issue: 42, checks: checks(),
    regression: { summary: 'Parameter binding fails in 7.6 after working in 7.5',
        evidence: issue.body, versions: ['7.6'] },
});
const duplicate = () => ({
    issue: 42, checks: checks({ regression: 'skipped' }), duplicate: {
        behavior: 'Parameter binding throws the same exception',
        noContradiction: true,
        matches: [{ issue: 40, detail: 'The same parameter input throws ParameterBindingException',
            issueEvidence: issue.body, targetEvidence: 'The same input throws ParameterBindingException.' }],
    },
});

test('both publishers require explicit detection approval before reading agent output', () => {
    const directory = mkdtempSync(join(tmpdir(), 'issue-maintainer-test-'));
    const output = join(directory, 'agent-output.json');
    const items = [
        { type: 'apply_monitor', decisions: JSON.stringify([regression()]) },
        { type: 'publish_investigation', report: 'Static investigation findings and the next step.' },
    ];
    try {
        for (const item of items) {
            for (const success of [undefined, '', 'false', 'warning', 'TRUE']) {
                assert.throws(() => safeItem(item.type, {
                    GH_AW_AGENT_OUTPUT: output, GH_AW_DETECTION_SUCCESS: success,
                }), /Threat detection must explicitly approve/);
            }
        }

        writeFileSync(output, JSON.stringify({ items }));
        for (const item of items) {
            const env = { GH_AW_AGENT_OUTPUT: output, GH_AW_DETECTION_SUCCESS: 'true' };
            assert.deepEqual(safeItem(item.type, env), item);
            assert.throws(() => safeItem(item.type, { ...env, GH_AW_SAFE_OUTPUTS_STAGED: 'true' }), /staged mode/);
        }
    } finally {
        unlinkSync(output);
        rmdirSync(directory);
    }
});

test('sweeps default to 48 hours and accept explicit historical UTC date ranges', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    assert.deepEqual(sweepWindow('', '', now), {
        since: '2026-12-01T12:00:00.000Z', until: '2026-12-03T12:00:00.000Z',
    });
    assert.deepEqual(sweepWindow('2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', now), {
        since: '2026-11-01T00:00:00.000Z', until: '2026-11-02T00:00:00.000Z',
    });
    assert.equal(sweepWindow('', '2026-11-02T00:00:00Z', now).since, '2026-10-31T00:00:00.000Z');
    for (const [since, until] of [
        ['yesterday', ''], ['2026-02-30T00:00:00Z', ''], ['', '2026-12-04T00:00:00Z'],
        ['2026-12-03T12:00:00Z', '2026-12-02T00:00:00Z'], ['2026-12-01', ''],
    ]) {
        assert.throws(() => sweepWindow(since, until, now));
    }
});

test('overlapping sweeps select open issues without a starving 25-issue cap', () => {
    const window = snapshot().window;
    const issues = Array.from({ length: 30 }, (_, index) => ({ ...issue, number: 100 + index }));
    issues.push({ ...issue, number: 500, pull_request: {} }, { ...issue, number: 501, state: 'closed' },
        { ...issue, number: 502, created_at: '2026-12-01T11:59:59Z' },
        { ...issue, number: 503, created_at: '2026-12-03T12:00:01Z' },
        { ...issue, number: 504, created_at: window.since }, { ...issue, number: 505, created_at: window.until });
    const selected = selectIssues(issues.reverse(), window);
    assert.deepEqual(selected.map(item => item.number), [504, ...Array.from({ length: 30 }, (_, n) => 100 + n), 505]);
    assert.deepEqual(selectIssues(issues, window), selected);
    const completed = { 100: created, 101: created };
    assert.equal(selectIssues(issues, window, completed).length, selected.length - 2);
    assert.deepEqual(selectIssues(issues, window, completed, true), selected);
});

test('intake reads latest discussion and excludes completed issues before fetching comments', async () => {
    const requests = [];
    const input = await prepare(snapshot().window, async path => {
        requests.push(path);
        if (path.includes('/issues?')) {
            return [{ ...issue, comments: 51 }, { ...issue, number: 41, state: 'closed' }];
        }

        return path.endsWith('page=1')
            ? Array.from({ length: 50 }, (_, index) => ({ body: `Comment ${index + 1}` }))
            : [{ body: 'Latest comment 51' }];
    });
    assert.equal(input.issues.length, 1);
    assert.equal(input.issues[0].discussionTruncated, true);
    assert.ok(input.issues[0].discussion.startsWith('Comment 2\n'));
    assert.ok(input.issues[0].discussion.endsWith('Latest comment 51'));
    assert.equal(input.state, undefined);
    assert.ok(requests.every(path => !path.includes('/actions/')));
    const skipped = await prepare(snapshot().window, async path => {
        assert.ok(path.includes('/issues?'), 'Completed issues must not incur comment reads');
        return [structuredClone(issue)];
    }, { completed: { 42: created } });
    assert.deepEqual(skipped.issues, []);
});

test('intake isolates failures on either comment page and keeps failed forced reassessments eligible', async () => {
    for (const failingPage of [1, 2]) {
        const ledger = completedLedger('owner/repo');
        ledger.completed[42] = created;
        const candidates = [{ ...issue, comments: 51 }, { ...issue, number: 43 }];
        const warnings = [];
        const warn = console.warn;
        let input;
        try {
            console.warn = message => warnings.push(message);
            input = await prepare(snapshot().window, async path => {
                if (path.includes('/issues?')) {
                    return candidates;
                }
                if (path.includes('/42/comments') && path.endsWith(`page=${failingPage}`)) {
                    throw new Error('Comments temporarily unavailable');
                }
                return [{ body: 'Available discussion context' }];
            }, ledger, true);
        } finally {
            console.warn = warn;
        }

        assert.deepEqual(input.issues.map(item => item.number), [43]);
        assert.deepEqual(input.intakeErrors.map(error => error.issue), [42]);
        assert.match(input.intakeErrors[0].message, /Comments temporarily unavailable/);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /Issue 42: Could not fetch issue discussion/);
        const result = await apply(input, [{ issue: 43, checks: checks() }], async (path, method) => {
            assert.ok(path.endsWith('/43') && !method, 'Only assess the issue with available context');
            return { ...issue, number: 43 };
        }, ledger);
        assert.deepEqual(result.errors, input.intakeErrors);
        assert.deepEqual(ledger.completed, { 43: created });
        assert.deepEqual(selectIssues(candidates, input.window, ledger.completed).map(item => item.number), [42]);
    }
});

test('intake failures remain visible even when there are no issues available to assess', async () => {
    const input = { ...snapshot(), issues: [],
        intakeErrors: [{ issue: 42, message: 'Could not fetch issue discussion: Comments unavailable' }] };
    const ledger = completedLedger('owner/repo');
    ledger.completed[42] = created;
    const result = await apply(input, [], async () => assert.fail('Unexpected GitHub request'), ledger);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.errors, input.intakeErrors);
    assert.deepEqual(ledger.completed, {});
});

test('batch scope rejects missing, repeated, and foreign decisions before making any calls', async () => {
    for (const decisions of [[], [{ issue: 99 }], [{ issue: 42 }, { issue: 42 }]]) {
        await assert.rejects(apply(snapshot(), decisions, async () => assert.fail('Unexpected GitHub request')));
    }
    const input = snapshot();
    input.issues.push({ ...issue, number: 43 });
    await assert.rejects(apply(input, [{ issue: 42 }, { issue: 42 }],
        async () => assert.fail('Unexpected GitHub request')), /Unknown or repeated/);
});

test('publisher rejects unsupported versions, missing quotes, and weak/foreign duplicate targets', () => {
    for (const decisions of [
        [{ ...regression(), regression: { ...regression().regression, versions: ['7.8'] } }],
        [{ ...regression(), regression: { ...regression().regression, evidence: 'Invented regression evidence' } }],
        [{ ...duplicate(), duplicate: { ...duplicate().duplicate, noContradiction: false } }],
        [{ ...duplicate(), duplicate: { ...duplicate().duplicate, matches: [{ ...duplicate().duplicate.matches[0], issue: 43 }] } }],
    ]) {
        assert.throws(() => validateDecisions(decisions, snapshot()));
    }
});

test('spam and duplicate findings skip downstream work and still complete the ledger', async () => {
    for (const kind of ['spam', 'duplicate']) {
        const decision = kind === 'spam'
            ? { issue: 42, checks: checks({ duplicate: 'skipped', regression: 'skipped' }),
                spam: { category: 'unrelated-promotion-or-scam', reason: 'Unrelated product advertising content',
                    evidence: issue.body } }
            : duplicate();
        const ledger = completedLedger('owner/repo');
        const writes = [];
        const result = await apply(snapshot(), [decision], async (path, method, body) => {
            assert.ok(!path.includes('/labels'), 'Short-circuited issues must not perform regression label work');
            if (method) {
                writes.push({ path, method, body });
                return {};
            }
            if (path.endsWith('/40')) {
                assert.equal(kind, 'duplicate', 'Spam must not trigger duplicate-target reads');
                return { ...issue, number: 40, body: duplicate().duplicate.matches[0].targetEvidence };
            }
            return path.includes('/comments') ? [] : structuredClone(issue);
        }, ledger);
        assert.deepEqual(result.errors, []);
        assert.equal(result.actions.length, 1);
        assert.ok(result.actions[0][kind]);
        assert.deepEqual(ledger.completed, { 42: created });
        assert.deepEqual(writes.map(write => write.method), kind === 'spam' ? ['POST', 'PATCH'] : ['POST']);
    }
});

test('publisher rejects out-of-order checks, unjustified skips, and multiple findings before GitHub reads', async () => {
    const spam = { category: 'unrelated-promotion-or-scam', reason: 'Unrelated product advertising content',
        evidence: issue.body };
    for (const decision of [
        { issue: 42, checks: checks({ spam: 'skipped' }) },
        { issue: 42, checks: checks({ duplicate: 'skipped', regression: 'skipped' }) },
        { issue: 42, checks: checks({ regression: 'skipped' }) },
        { issue: 42, checks: checks(), spam },
        { ...duplicate(), checks: checks() },
        { ...duplicate(), regression: regression().regression },
        { ...duplicate(), spam, checks: checks({ duplicate: 'skipped', regression: 'skipped' }) },
        { ...regression(), checks: checks({ duplicate: 'incomplete' }),
            incompleteReason: 'GitHub duplicate search was unavailable' },
        { issue: 42, checks: checks({ spam: 'incomplete' }),
            incompleteReason: 'Essential context was unavailable' },
    ]) {
        assert.throws(() => validateDecisions([decision], snapshot()));
        const ledger = completedLedger('owner/repo');
        let requests = 0;
        const result = await apply(snapshot(), [decision], async () => { requests++; return structuredClone(issue); }, ledger);
        assert.equal(requests, 0, 'Invalid sequence must not reach GitHub');
        assert.equal(result.errors.length, 1);
        assert.deepEqual(result.actions, []);
        assert.deepEqual(ledger.completed, {});
    }
});

test('known duplicate labels and trusted comments skip regression without publication and complete the ledger', async () => {
    for (const kind of ['label', 'maintainer', 'bot']) {
        const input = snapshot();
        if (kind === 'label') {
            input.issues[0].labels = [{ name: 'Resolution-Duplicate' }];
        }
        const evidence = 'This issue is a duplicate of the earlier report #40.';
        const decision = { issue: 42, checks: checks({ regression: 'skipped' }),
            existingDuplicate: kind === 'label' ? { label: 'Resolution-Duplicate' } : { commentId: 1234, evidence } };
        const ledger = completedLedger('owner/repo');
        const requests = [];
        const result = await apply(input, [decision], async (path, method) => {
            assert.ok(!method, 'Known duplicates must not publish or label');
            requests.push(path);
            if (path.endsWith('/issues/comments/1234')) {
                return { issue_url: 'https://api.github.com/repos/owner/repo/issues/42',
                    body: evidence + (kind === 'bot' ? '\n<!-- issue-monitor:duplicate:v1 -->' : ''),
                    user: kind === 'bot' ? { login: 'github-actions[bot]', type: 'Bot' } : { login: 'maintainer', type: 'User' } };
            }
            if (path.endsWith('/permission')) {
                assert.equal(kind, 'maintainer');
                return { permission: 'write' };
            }
            assert.ok(path.endsWith('/issues/42'), 'No duplicate-target or regression-label reads needed');
            return structuredClone(input.issues[0]);
        }, ledger);
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.actions, []);
        assert.deepEqual(ledger.completed, { 42: created });
        assert.equal(requests.length, kind === 'label' ? 1 : kind === 'bot' ? 2 : 3);
    }
});

test('existing duplicate evidence cannot bypass source, identity, permission, or sequential checks', async () => {
    const evidence = 'This issue is a duplicate of the earlier report #40.';
    const decision = { issue: 42, checks: checks({ regression: 'skipped' }),
        existingDuplicate: { commentId: 1234, evidence } };
    for (const failure of ['foreign-issue', 'changed-comment', 'reporter', 'other-bot', 'missing-label']) {
        const ledger = completedLedger('owner/repo');
        let writes = 0;
        const result = await apply(snapshot(), [{
            ...decision, existingDuplicate: failure === 'missing-label' ? { label: 'Resolution-Duplicate' } : decision.existingDuplicate,
        }], async (path, method) => {
            if (method) {
                writes++;
            }
            if (path.endsWith('/issues/comments/1234')) {
                return { issue_url: `https://api.github.com/repos/owner/repo/issues/${failure === 'foreign-issue' ? 99 : 42}`,
                    body: failure === 'changed-comment' ? 'Not a duplicate after all.' : evidence,
                    user: { login: 'reporter', type: failure === 'other-bot' ? 'Bot' : 'User' } };
            }
            if (path.endsWith('/permission')) {
                return { permission: 'read' };
            }
            return structuredClone(issue);
        }, ledger);
        assert.equal(writes, 0);
        assert.equal(result.errors.length, 1, failure);
        assert.deepEqual(result.actions, []);
        assert.deepEqual(ledger.completed, {});
    }
    for (const invalid of [
        { ...decision, duplicate: duplicate().duplicate },
        { ...decision, regression: regression().regression },
        { ...decision, checks: checks() },
        { ...decision, checks: checks({ duplicate: 'incomplete', regression: 'skipped' }) },
        { ...decision, existingDuplicate: { label: 'Resolution-Other' } },
        { ...decision, existingDuplicate: { label: 'Resolution-Duplicate', commentId: 1234 } },
        { ...decision, existingDuplicate: { commentId: -1, evidence } },
        { ...decision, existingDuplicate: {} },
    ]) {
        assert.throws(() => validateDecisions([invalid], snapshot()));
    }
});

test('duplicate resolution label suppresses even a redundant new-comment recommendation', async () => {
    const input = snapshot();
    input.issues[0].labels = ['Resolution-Duplicate'];
    const ledger = completedLedger('owner/repo');
    let requests = 0;
    const result = await apply(input, [duplicate()], async (path, method) => {
        requests++;
        assert.equal(path, '/repos/owner/repo/issues/42');
        assert.ok(!method);
        return structuredClone(input.issues[0]);
    }, ledger);
    assert.equal(requests, 1);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(ledger.completed, { 42: created });
});

test('overlapping regression sweeps only write and alert for newly added labels', async () => {
    const current = structuredClone(issue);
    const calls = [];
    const request = async (path, method, body) => {
        if (method) {
            calls.push({ path, method, body });
            current.labels = body.labels.map(name => ({ name }));
            current.updated_at = '2026-12-03T11:00:00Z';
        }

        return structuredClone(current);
    };
    const first = await apply(snapshot(), [regression()], request);
    assert.equal(first.actions.length, 1);
    const next = snapshot();
    next.issues = [structuredClone(current)];
    const second = await apply(next, [regression()], request);
    assert.deepEqual(second.actions, []);
    assert.deepEqual(second.errors, []);
    assert.deepEqual(calls.map(call => call.body), [{ labels: ['7.6-regression'] }]);
});

test('only missing affected families are added and included in the alert', async () => {
    const input = snapshot();
    input.issues[0].body = 'Worked in 7.5; the same regression affects 7.6.1 and 7.7.0-preview.1.';
    input.issues[0].labels = [{ name: '7.6-regression' }];
    const decision = { issue: 42, checks: checks(), regression: { ...regression().regression,
        evidence: input.issues[0].body, versions: ['7.6', '7.7'] } };
    const writes = [];
    const result = await apply(input, [decision], async (path, method, body) => {
        if (method) {
            writes.push(body);
        }

        return structuredClone(input.issues[0]);
    });
    assert.deepEqual(writes, [{ labels: ['7.7-regression'] }]);
    assert.deepEqual(result.actions[0].regression.versions, ['7.7']);
});

test('one invalid, stale, or failed issue does not block later issues or erase earlier successful actions', async () => {
    for (const failure of ['invalid', 'stale', 'api']) {
        const input = snapshot();
        input.issues.push({ ...issue, number: 43 }, { ...issue, number: 44 });
        const failing = { ...regression(), issue: 43 };
        if (failure === 'invalid') {
            failing.regression.versions = ['7.8'];
        }
        const writes = [];
        const result = await apply(input, [regression(), failing, { ...regression(), issue: 44 }], async (path, method, body) => {
            if (method) {
                if (path.endsWith('/43/labels')) {
                    throw new Error('Temporary GitHub label failure');
                }

                writes.push({ path, body });
                return {};
            }
            const number = Number(path.split('/').at(-1));
            if (number === 43 && failure === 'stale') {
                return { ...issue, number, updated_at: '2026-12-03T11:00:00Z' };
            }
            return { ...issue, number };
        });
        assert.equal(result.errors.length, 1);
        assert.equal(result.errors[0].issue, 43);
        assert.deepEqual(result.actions.map(action => action.issue), [42, 44]);
        assert.ok(writes.some(call => call.path.endsWith('/42/labels')));
        assert.ok(writes.some(call => call.path.endsWith('/44/labels')));
        assert.ok(digest(result).includes('1 issue(s) failed'));
    }
});

test('duplicate target preflight fails without mutations; human keep-open decisions prevent closure', async () => {
    for (const failure of ['quote', 'date', 'keep-open']) {
        const input = snapshot();
        const decision = failure === 'keep-open'
            ? { issue: 42, checks: checks({ duplicate: 'skipped', regression: 'skipped' }),
                spam: { category: 'unrelated-promotion-or-scam', reason: 'Unrelated product advertising content',
                evidence: issue.body } } : duplicate();
        input.issues[0].labels = [{ name: 'KeepOpen' }];
        const result = await apply(input, [decision], async (path, method) => {
            assert.ok(!method, 'Preflight must complete before mutations');
            if (path.endsWith('/40')) {
                return { ...issue, number: 40, body: 'Unrelated different behavior',
                    created_at: failure === 'date' ? '2026-10-01T00:00:00Z' : created };
            }
            return path.includes('/comments') ? [] : structuredClone(input.issues[0]);
        });
        assert.equal(result.errors.length, 1);
        assert.deepEqual(result.actions, []);
    }
});

test('duplicate sweeps use trusted comment markers, not persisted model decisions', async () => {
    const comments = [{ user: { login: 'reporter' }, body: '<!-- issue-monitor:duplicate:v1 -->' }];
    const current = structuredClone(issue);
    const request = async (path, method, body) => {
        if (method) {
            assert.equal(method, 'POST', 'Never close duplicates');
            comments.push({ user: { login: 'github-actions[bot]' }, body: body.body });
            current.updated_at = '2026-12-03T11:00:00Z';
            return {};
        }
        if (path.endsWith('/40')) {
            return { ...issue, number: 40, body: duplicate().duplicate.matches[0].targetEvidence };
        }
        return path.includes('/comments') ? (path.includes('/42/') ? comments : []) : structuredClone(current);
    };
    assert.equal((await apply(snapshot(), [duplicate()], request)).actions.length, 1);
    const next = snapshot();
    next.issues = [structuredClone(current)];
    assert.equal((await apply(next, [duplicate()], request)).actions.length, 0);
    assert.equal(comments.length, 2);
});

test('closed issues are skipped and spam closure is explained without forwarding promotional content', async () => {
    const input = snapshot();
    input.issues[0].body = 'Buy unrelated products at https://spam.example and contact @everyone';
    const decision = { issue: 42, checks: checks({ duplicate: 'skipped', regression: 'skipped' }),
        spam: { category: 'unrelated-promotion-or-scam',
        reason: 'Unrelated product advertising, not a PowerShell issue', evidence: input.issues[0].body } };
    const writes = [];
    const result = await apply(input, [decision], async (path, method, body) => {
        if (method) {
            writes.push({ method, body });
            return {};
        }
        return path.includes('/comments') ? [] : structuredClone(input.issues[0]);
    });
    assert.deepEqual(writes.find(call => call.method === 'PATCH').body, { state: 'closed', state_reason: 'not_planned' });
    assert.ok(!digest(result).includes('spam.example') && !digest(result).includes('@everyone'));
    const skipped = await apply(input, [decision], async (path, method) => {
        assert.ok(!method);
        return { ...input.issues[0], state: 'closed' };
    });
    assert.deepEqual(skipped.actions, []);
});

test('unclear regression versions remain report-only and can still complete assessment', async () => {
    const decision = { issue: 42, checks: checks(), regression: { ...regression().regression, versions: [] } };
    const ledger = completedLedger('owner/repo');
    const result = await apply(snapshot(), [decision], async (path, method) => {
        assert.ok(!method, 'Do not post extra comments or guess a regression label');
        return structuredClone(issue);
    }, ledger);
    assert.equal(result.actions[0].reportOnly, true);
    assert.equal(ledger.completed[42], created);
    assert.ok(digest(result).includes('version unclear/outside 7.6/7.7'));
});

test('only finished assessments with successful actions enter the ledger, including negative findings', async () => {
    const input = snapshot();
    input.issues = [42, 43, 44, 45, 46].map(number => ({ ...issue, number }));
    const ledger = completedLedger('owner/repo');
    const decisions = [
        { issue: 42, checks: checks() },
        { ...regression(), issue: 43 },
        { issue: 44, checks: checks({ duplicate: 'incomplete', regression: 'skipped' }),
            incompleteReason: 'GitHub duplicate search was unavailable' },
        { ...regression(), issue: 45 },
        { issue: 46, checks: checks() },
    ];
    const result = await apply(input, decisions, async (path, method) => {
        if (method) {
            if (path.endsWith('/45/labels')) {
                throw new Error('Temporary GitHub failure');
            }
            return {};
        }
        const number = Number(path.split('/').at(-1));
        return { ...issue, number, updated_at: number === 46 ? '2026-12-03T11:00:00Z' : created };
    }, ledger);
    assert.deepEqual(ledger.completed, { 42: created, 43: created });
    assert.deepEqual(result.errors.map(error => error.issue), [44, 45, 46]);
    const restored = completedLedger('owner/repo', JSON.stringify(ledger), Date.parse(input.startedAt));
    assert.deepEqual(selectIssues(input.issues, input.window, restored.completed).map(item => item.number), [44, 45, 46]);
    await assert.rejects(notify(result, 'webhook', async () => { throw new Error('Teams unavailable'); }, async () => {}),
        /Teams unavailable/);
    assert.deepEqual(ledger.completed, { 42: created, 43: created }, 'Teams delivery cannot undo completion');
});

test('incomplete checks never become implicit negative findings or execute their own actions', async () => {
    for (const decision of [
        { issue: 42 },
        { issue: 42, checks: { ...checks(), duplicate: 'failed' } },
        { issue: 42, checks: { ...checks(), spam: 'incomplete' } },
        { ...regression(), checks: { ...checks(), regression: 'incomplete' },
            incompleteReason: 'Could not retrieve essential discussion' },
    ]) {
        assert.throws(() => validateDecisions([decision], snapshot()));
    }

    for (const statuses of [
        { spam: 'incomplete', duplicate: 'skipped', regression: 'skipped' },
        { spam: 'complete', duplicate: 'incomplete', regression: 'skipped' },
        { spam: 'complete', duplicate: 'complete', regression: 'incomplete' },
    ]) {
        const ledger = completedLedger('owner/repo');
        const result = await apply(snapshot(), [{
            issue: 42, checks: statuses, incompleteReason: 'Essential context could not be retrieved',
        }], async (path, method) => {
            assert.ok(!method, 'Incomplete sequences must not mutate issues');
            return structuredClone(issue);
        }, ledger);
        assert.deepEqual(result.actions, []);
        assert.match(result.errors[0].message, /Checks incomplete/);
        assert.deepEqual(ledger.completed, {}, 'A blocked sequence must not enter the ledger');
    }
});

test('ledger is repository-bound, prunes old entries, and falls back visibly if corrupt or missing', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const value = { schemaVersion: 1, repository: 'owner/repo', completed: {
        42: created, 43: '2026-10-01T00:00:00Z', 44: '2026-11-04T12:00:00Z',
    } };
    assert.deepEqual(completedLedger('owner/repo', JSON.stringify(value), now).completed,
        { 42: created, 44: '2026-11-04T12:00:00Z' });
    assert.deepEqual(completedLedger('owner/repo').completed, {});
    for (const invalid of ['broken JSON', JSON.stringify({ ...value, repository: 'other/repo' }),
        JSON.stringify({ ...value, completed: { 42: 'invalid date' } }),
        JSON.stringify({ ...value, completed: [] }), JSON.stringify({ ...value, schemaVersion: 2 })]) {
        const warnings = [];
        const warn = console.warn;
        try {
            console.warn = message => warnings.push(message);
            assert.deepEqual(completedLedger('owner/repo', invalid, now).completed, {});
        } finally {
            console.warn = warn;
        }
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes('repeating checks'));
    }
});

test('forced reassessment can remove a completion but never persists a failed replacement', async () => {
    const ledger = completedLedger('owner/repo');
    ledger.completed[42] = created;
    const result = await apply(snapshot(), [{ issue: 42,
        checks: checks({ spam: 'incomplete', duplicate: 'skipped', regression: 'skipped' }),
        incompleteReason: 'Essential issue discussion could not be retrieved' }], async () => structuredClone(issue), ledger);
    assert.match(result.errors[0].message, /Checks incomplete/);
    assert.deepEqual(ledger.completed, {});
});

test('apply command persists partial completions before failing and rejects invalid batches without a results artifact', () => {
    const directory = mkdtempSync(join(tmpdir(), 'issue-maintainer-command-test-'));
    const monitorUrl = new URL('./monitor.mjs', import.meta.url);
    const monitorPath = fileURLToPath(monitorUrl);
    const files = ['monitor-input.json', 'monitor-completed.json', 'agent-output.json',
        'monitor-results.json', 'monitor-digest.md', 'summary.md'];
    const env = { ...process.env, GH_AW_DETECTION_SUCCESS: 'true', GH_AW_SAFE_OUTPUTS_STAGED: 'false',
        GH_AW_AGENT_OUTPUT: join(directory, 'agent-output.json'), GITHUB_STEP_SUMMARY: join(directory, 'summary.md') };
    try {
        const input = snapshot();
        input.issues.push({ ...issue, number: 43 });
        writeFileSync(join(directory, 'monitor-input.json'), JSON.stringify(input));
        writeFileSync(join(directory, 'monitor-completed.json'), JSON.stringify(completedLedger('owner/repo')));
        writeFileSync(env.GH_AW_AGENT_OUTPUT, JSON.stringify({ items: [{
            type: 'apply_monitor', decisions: JSON.stringify([
                { issue: 42, checks: checks() },
                { issue: 43, checks: checks({ duplicate: 'incomplete', regression: 'skipped' }),
                    incompleteReason: 'GitHub duplicate search could not finish' },
            ]),
        }] }));
        const bootstrap = `
            process.argv = [process.execPath, ${JSON.stringify(monitorPath)}, 'apply'];
            globalThis.fetch = async (url, options) => {
                if (options.method !== 'GET' || !/\\/issues\\/(42|43)$/.test(url)) {
                    throw new Error('Unexpected mocked request');
                }
                return { ok: true, status: 200, json: async () => ({
                    ...${JSON.stringify(issue)}, number: Number(url.split('/').at(-1))
                }) };
            };
            await import(${JSON.stringify(monitorUrl.href)});
        `;
        const partial = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap],
            { cwd: directory, env, encoding: 'utf8', timeout: 10000 });
        assert.equal(partial.status, 1, partial.stderr);
        const saved = JSON.parse(readFileSync(join(directory, 'monitor-completed.json'), 'utf8'));
        assert.deepEqual(saved.completed, { 42: created });
        const results = JSON.parse(readFileSync(join(directory, 'monitor-results.json'), 'utf8'));
        assert.equal(results.errors.length, 1);
        assert.equal(results.errors[0].issue, 43);
        assert.ok(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8').includes('Checks incomplete'));
        assert.ok(existsSync(join(directory, 'monitor-digest.md')));
        unlinkSync(join(directory, 'monitor-results.json'));
        unlinkSync(join(directory, 'monitor-digest.md'));

        writeFileSync(env.GH_AW_AGENT_OUTPUT, JSON.stringify({ items: [{ type: 'apply_monitor', decisions: '[]' }] }));
        const invalid = spawnSync(process.execPath, [monitorPath, 'apply'],
            { cwd: directory, env, encoding: 'utf8', timeout: 10000 });
        assert.equal(invalid.status, 1);
        assert.match(invalid.stderr, /Assess every issue exactly once/);
        assert.ok(existsSync(join(directory, 'monitor-completed.json')));
        assert.ok(!existsSync(join(directory, 'monitor-results.json')));
        assert.ok(!existsSync(join(directory, 'monitor-digest.md')));
    } finally {
        for (const file of files) {
            const path = join(directory, file);
            if (existsSync(path)) {
                unlinkSync(path);
            }
        }
        rmdirSync(directory);
    }
});

test('Teams receives one digest including partial successes and retries at most three times', async () => {
    const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
        actions: [regression(), { issue: 43, spam: true }], errors: [{ issue: 44, message: 'Temporary API failure' }] };
    const payloads = [];
    const waits = [];
    await notify(result, 'webhook', async payload => {
        payloads.push(payload);
        if (payloads.length < 3) {
            throw new Error('Teams unavailable');
        }
    }, async milliseconds => waits.push(milliseconds));
    assert.equal(payloads.length, 3);
    assert.deepEqual(waits, [2000, 4000]);
    assert.deepEqual(payloads[0], payloads[2]);
    assert.equal(payloads[0].text, digest(result));
    assert.ok(payloads[0].text.includes('/issues/42') && payloads[0].text.includes('/issues/43'));
    assert.ok(payloads[0].text.includes('1 issue(s) failed'));
    let attempts = 0;
    await assert.rejects(notify(result, 'webhook', async () => {
        attempts++;
        throw new Error('Teams unavailable');
    }, async () => {}), /Teams unavailable/);
    assert.equal(attempts, 3);
    await notify({ ...result, actions: [] }, undefined, async () => assert.fail('Empty digest must not be sent'));
});

test('Teams bounds the serialized UTF-8 payload without truncating the full digest', async () => {
    for (const summary of ['x'.repeat(1000), '\u56de\u5f52"\\\n'.repeat(200)]) {
        const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
            actions: Array.from({ length: 20 }, (_, index) => [
                { issue: 100 + 2 * index, duplicate: { ...duplicate().duplicate, behavior: summary } },
                { issue: 101 + 2 * index, regression: { ...regression().regression, summary } },
            ]).flat(), errors: [{ issue: 44, message: 'Temporary API failure' }] };
        const fullDigest = digest(result);
        assert.ok(Buffer.byteLength(JSON.stringify({ text: fullDigest }), 'utf8') > 24 * 1024);
        const payloads = [];
        await notify(result, 'webhook', async payload => payloads.push(payload));
        assert.equal(payloads.length, 1);
        const payload = payloads[0];
        assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 24 * 1024);
        assert.ok(payload.text.includes(result.runUrl));
        assert.ok(payload.text.includes('monitor-digest.md') && payload.text.includes('issue-monitor-results'));
        assert.ok(payload.text.includes('1 issue(s) failed'));
        const omitted = Number(payload.text.match(/(\d+) additional finding\(s\) omitted/)[1]);
        assert.ok(omitted > 0 && omitted < result.actions.length);
        assert.equal((payload.text.match(/Issue: https:/g) ?? []).length, result.actions.length - omitted);
        assert.equal(digest(result), fullDigest);
    }
});

const commandEvent = (line = '/issue-investigate') => ({
    repository: { full_name: 'owner/repo' }, issue: { number: 42 },
    sender: { type: 'User', login: 'maintainer' },
    comment: { id: 5, user: { login: 'maintainer' }, body: line, updated_at: created },
});
const authApi = (event, permission = 'write') => async path =>
    path.endsWith('/permission') ? { permission } : structuredClone(event.comment);

test('only maintainers can invoke static investigation, with optional context on following lines', async () => {
    const event = commandEvent('/issue-investigate\nPlease check parameter binding.');
    for (const permission of ['write', 'maintain', 'admin']) {
        assert.equal(await authorize(event, 'owner/repo', authApi(event, permission)), 42);
    }
    for (const permission of ['read', 'triage', 'none']) {
        await assert.rejects(authorize(event, 'owner/repo', authApi(event, permission)), /write permission/);
    }
});

test('authorization rejects edited/quoted commands, execution options, bots, PRs, and other repositories', async () => {
    const event = commandEvent();
    await assert.rejects(authorize(event, 'owner/repo', async path => path.endsWith('/permission')
        ? { permission: 'admin' } : { ...event.comment, body: '/issue-investigate edited' }), /edited/);
    for (const changed of [
        commandEvent('/issue-investigate --allow-repro'), commandEvent('> /issue-investigate'),
        { ...event, sender: { ...event.sender, type: 'Bot' } },
        { ...event, issue: { ...event.issue, pull_request: {} } },
    ]) {
        await assert.rejects(authorize(changed, 'owner/repo', authApi(changed)));
    }
    await assert.rejects(authorize(event, 'different/repo', authApi(event)));
});

test('publication replay recognizes only trusted bot markers and reports whether a comment was posted', async () => {
    let posts = 0;
    assert.equal(await postOnce('owner/repo', 42, '<!-- recorded -->', 'report', async (path, method) => {
        if (method === 'POST') {
            posts++;
        }
        return [{ user: { login: 'github-actions[bot]' }, body: '<!-- recorded -->' }];
    }), false);
    assert.equal(posts, 0);
});

test('Teams transport preserves payload, refuses redirects, and does not expose webhook secrets', async () => {
    const payload = { text: 'Reported regression in 7.6; not independently reproduced.' };
    await sendTeams(payload, 'https://example.logic.azure.com/test?sig=secret', async (url, options) => {
        assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), payload);
        assert.ok(!options.body.includes('secret'));
        return { ok: true, status: 202 };
    });
    for (const webhook of ['https://attacker.example/test', 'https://user:secret@example.logic.azure.com/test']) {
        await assert.rejects(sendTeams(payload, webhook), /Teams Workflows/);
    }
    await assert.rejects(sendTeams(payload, 'malformed-webhook-secret'),
        error => error.message.includes('TEAMS_WEBHOOK_URL') && !String(error.stack).includes('malformed-webhook-secret'));
    await assert.rejects(sendTeams(payload, 'https://example.logic.azure.com/test',
        async () => ({ ok: false, status: 429 })), /HTTP 429/);
    await assert.rejects(sendTeams(payload, 'https://example.logic.azure.com/test?sig=secret',
        async () => { throw new Error('secret'); }),
    error => error.message.includes('Teams delivery failed') && !String(error.stack).includes('secret'));
});

test('compiled investigation exposes read-only documentation tools, not workflow execution tools', () => {
    const lock = readFileSync(new URL('../../.github/workflows/issue-maintainer.lock.yml', import.meta.url), 'utf8');
    const manifest = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)[1]);
    const docs = manifest.mcp_servers.find(server => server.name === 'microsoftdocs');
    assert.deepEqual(docs.tools.sort(), ['microsoft_docs_fetch', 'microsoft_docs_search']);
    const outputs = manifest.mcp_servers.find(server => server.name === 'safeoutputs');
    assert.ok(outputs.tools.includes('publish_investigation'));
    assert.ok(!outputs.tools.some(tool => /^(call_|dispatch_)/.test(tool)));
    const agent = lock.slice(lock.indexOf('\n  agent:') + 1).split(/\n  [\w-]+:\r?\n/)[0];
    assert.doesNotMatch(agent, /^\s+(?:issues|contents|pull-requests|actions|discussions): write\b/m);
});

test('compiled custom publishers gate and propagate explicit detection success', () => {
    for (const [workflow, job] of [['issue-monitor', 'apply_monitor'], ['issue-maintainer', 'publish_investigation']]) {
        const lock = readFileSync(new URL(`../../.github/workflows/${workflow}.lock.yml`, import.meta.url), 'utf8');
        const publisher = lock.slice(lock.indexOf(`\n  ${job}:`) + 1).split(/\n  [\w-]+:\r?\n/)[0];
        const condition = publisher.slice(publisher.indexOf('    if:'), publisher.indexOf('    runs-on:'));
        assert.ok(condition.includes("needs.detection.outputs.detection_success == 'true'"));
        assert.ok(publisher.includes('GH_AW_DETECTION_SUCCESS: ${{ needs.detection.outputs.detection_success }}'));
    }
});

test('compiled monitor supports partial-success notification and failed-job artifact reuse without checkpoints', () => {
    const lock = readFileSync(new URL('../../.github/workflows/issue-monitor.lock.yml', import.meta.url), 'utf8');
    assert.doesNotMatch(lock, /monitor-state|issue-monitor-(?:input|actions|state)-\$\{\{ github.run_attempt/);
    const notification = lock.slice(lock.indexOf('\n  notify:') + 1).split(/\n  [\w-]+:\r?\n/)[0];
    assert.match(notification, /if:.*always\(\)/);
    assert.ok(notification.includes("needs.apply_monitor.outputs.url != ''"));
    assert.ok(notification.includes('name: issue-monitor-results'));
    const publisher = lock.slice(lock.indexOf('\n  apply_monitor:') + 1).split(/\n  [\w-]+:\r?\n/)[0];
    assert.ok(publisher.includes('steps.results.outputs.artifact-url'));
    assert.match(publisher, /id: results\s+if: always\(\) && hashFiles\('monitor-results.json'\) != ''/);
    assert.match(lock, /name: issue-monitor-input\s/);
    assert.ok(publisher.includes('actions/cache/save@0057852bfaa89a56745cba8c7296529d2fc39830'));
    assert.match(publisher, /if: always\(\) && steps.apply.outcome/);
    assert.ok(publisher.includes('name: issue-monitor-ledger-input'));
    const intake = lock.slice(lock.indexOf('\n  intake:') + 1).split(/\n  [\w-]+:\r?\n/)[0];
    assert.ok(intake.includes('actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830'));
    assert.ok(intake.includes('IGNORE_COMPLETED: ${{ inputs.ignore_completed }}'));
    const agent = lock.slice(lock.indexOf('\n  agent:') + 1).split(/\n  [\w-]+:\r?\n/)[0];
    assert.ok(!agent.includes('name: issue-monitor-ledger-input'), 'Historical ledger must not enter the model prompt');
});
