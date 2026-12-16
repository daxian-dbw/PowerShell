// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { authorize, postOnce, safeItem } from './github.mjs';
import { assess, connectSource, reportAssessment } from './monitor-assess.mjs';
import { limits, responseSchema, sourceText, validateDecision, validateManifest, validateResponse } from './monitor-contract.mjs';
import { captureIssue, knownDuplicate, sourceService } from './monitor-source.mjs';
import { apply, assessmentReader, completedLedger, digest, notify, prepare, selectIssues, sweepWindow } from './monitor.mjs';

Object.assign(process.env, {
    GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '123', GITHUB_SERVER_URL: 'https://github.com',
});
const created = '2026-12-03T10:00:00Z';
const issue = {
    number: 42, title: 'Parameter binding changed', body: 'This worked in 7.5 but fails in 7.6 with ParameterBindingException.',
    created_at: created, updated_at: created, state: 'open', labels: [], comments: [], discussionTruncated: false,
};
const manifest = (numbers = [42]) => ({
    schemaVersion: 1, repository: 'owner/repo', runId: '123', startedAt: '2026-12-03T12:00:00Z',
    duplicateSince: '2026-11-19T12:00:00Z',
    window: sweepWindow('', '', Date.parse('2026-12-03T12:00:00Z')),
    issues: numbers.map(number => ({ number, created_at: created })),
});
const snapshot = (number = 42) => ({ schemaVersion: 1, repository: 'owner/repo', runId: '123',
    issue: { ...structuredClone(issue), number },
    candidates: [{ ...structuredClone(issue), number: 40, created_at: '2026-12-02T10:00:00Z' }],
});
const decision = (checks = 'no-finding', fields = {}, number = 42) => ({
    schemaVersion: 1, repository: 'owner/repo', issue: number, checks, ...fields,
});
const regression = () => ({ summary: 'Parameter binding fails in 7.6 after working in 7.5', evidence: issue.body, versions: ['7.6'] });
const spam = () => ({ reason: 'Unrelated product advertising content', evidence: issue.body });
const duplicate = () => ({ summary: 'Parameter binding throws the same exception',
    matches: [{ issue: 40, reason: 'The same parameter input throws ParameterBindingException',
        issueEvidence: issue.body, targetEvidence: issue.body }] });
const response = (outcome = 'no-finding', finding = null, incompleteReason = null) => ({ outcome, finding, incompleteReason });
const load = decisions => number => ({ decision: decisions.find(item => item.issue === number), snapshot: snapshot(number) });
const noWrites = async (path, method) => {
    assert.ok(!method, 'Unexpected write');
    return { ...structuredClone(issue), number: Number(path.split('/').at(-1)) };
};
function workspace(t) {
    const root = mkdtempSync(join(tmpdir(), 'issue-monitor-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}
function save(root, number, value, captured = snapshot(number)) {
    const folder = join(root, String(number));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'decision.json'), JSON.stringify(value));
    if (captured) {
        writeFileSync(join(folder, 'snapshot.json'), JSON.stringify(captured));
    }
}

test('investigator safe output still requires explicit approval and refuses staged mode', t => {
    const output = join(workspace(t), 'agent-output.json');
    for (const success of [undefined, '', 'false', 'warning', 'TRUE']) {
        assert.throws(() => safeItem('publish_investigation', {
            GH_AW_AGENT_OUTPUT: output, GH_AW_DETECTION_SUCCESS: success,
        }), /Threat detection must explicitly approve/);
    }
    const item = { type: 'publish_investigation', report: 'Static investigation findings and the next step.' };
    writeFileSync(output, JSON.stringify({ items: [item] }));
    const env = { GH_AW_AGENT_OUTPUT: output, GH_AW_DETECTION_SUCCESS: 'true' };
    assert.deepEqual(safeItem(item.type, env), item);
    assert.throws(() => safeItem(item.type, { ...env, GH_AW_SAFE_OUTPUTS_STAGED: 'true' }), /staged mode/);
});

test('sweep windows and newest-first intake preserve overlap, filtering, and forced reassessment', async () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    assert.deepEqual(sweepWindow('', '', now), {
        since: '2026-12-01T12:00:00.000Z', until: '2026-12-03T12:00:00.000Z',
    });
    for (const [since, until] of [['yesterday', ''], ['2026-02-30T00:00:00Z', ''],
        ['', '2026-12-04T00:00:00Z'], ['2026-12-03T12:00:00Z', '2026-12-02T00:00:00Z']]) {
        assert.throws(() => sweepWindow(since, until, now));
    }
    const issues = Array.from({ length: 30 }, (_, index) => ({ ...issue, number: 100 + index }));
    issues.push({ ...issue, number: 500, pull_request: {} }, { ...issue, number: 501, state: 'closed' },
        { ...issue, number: 502, created_at: '2026-12-01T11:59:59Z' },
        { ...issue, number: 503, created_at: '2026-12-03T12:00:01Z' });
    assert.deepEqual(selectIssues(issues, manifest().window).map(item => item.number),
        Array.from({ length: 30 }, (_, n) => 129 - n));
    const request = async path => {
        assert.ok(path.includes('/issues?'), 'Intake must not fetch issue bodies/discussion individually');
        return issues;
    };
    const input = await prepare(manifest().window, request, { completed: { 129: created } });
    assert.equal(Date.parse(input.startedAt) - Date.parse(input.duplicateSince), 14 * 24 * 60 * 60 * 1000);
    assert.equal(input.issues.length, 29);
    assert.deepEqual(Object.keys(input.issues[0]).sort(), ['created_at', 'number']);
    assert.equal((await prepare(manifest().window, request, { completed: { 129: created } }, true)).issues.length, 30);
    const withoutAlerts = await prepare(manifest().window, request, { completed: {} }, true, '129');
    assert.equal(withoutAlerts.issues.length, 29);
    assert.ok(!withoutAlerts.issues.some(entry => entry.number === 129));
});

test('intake deduplicates overlapping API pages before manifest validation', async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({ ...issue, number: 200 - index }));
    const overlap = { ...first.at(-1), title: 'Repeated page boundary entry' };
    const second = [overlap, { ...issue, number: 100 }];
    const requests = [];
    const input = await prepare(manifest().window, async path => {
        requests.push(path);
        return path.endsWith('page=1') ? first : second;
    });
    validateManifest(input, { repository: 'owner/repo', runId: '123' });
    assert.equal(requests.length, 2);
    assert.deepEqual(input.issues.map(item => item.number),
        Array.from({ length: 101 }, (_, index) => 200 - index));
});

test('source capture preserves latest 50 comments and raw evidence without truncation mutation', async () => {
    const raw = '@reporter: worked in 7.5, fails in 7.6.\n<!-- original evidence -->\n\u{1f600} https://example.invalid/path';
    const captured = await captureIssue('owner/repo', 42, async path => {
        if (!path.includes('/comments?')) {
            return { ...issue, body: raw, comments: 51 };
        }
        return path.endsWith('page=1')
            ? Array.from({ length: 50 }, (_, index) => ({ id: index + 1, body: `Comment ${index + 1}` }))
            : [{ id: 51, body: raw }];
    });
    assert.equal(captured.comments.length, 50);
    assert.equal(captured.comments[0].id, 2);
    assert.equal(captured.discussionTruncated, true);
    assert.equal(captured.comments.at(-1).body, raw);
    assert.ok(sourceText(captured).includes(raw));
});

test('known duplicates require a resolution label, trusted bot marker, or explicit maintainer confirmation', async () => {
    assert.equal(await knownDuplicate('owner/repo', { ...issue, labels: ['Resolution-Duplicate'] }), true);
    for (const [body, user, permission, expected] of [
        ['Duplicate of #40', { login: 'maintainer', type: 'User' }, 'write', true],
        ['This issue is a duplicate of #40.', { login: 'maintainer', type: 'User' }, 'maintain', true],
        ['Duplicate of #40', { login: 'reporter', type: 'User' }, 'read', false],
        ['This is not a duplicate of #40', { login: 'maintainer', type: 'User' }, 'admin', false],
        ['Potential duplicate? #40', { login: 'maintainer', type: 'User' }, 'admin', false],
        ['Example resolution:\nDuplicate of #40', { login: 'maintainer', type: 'User' }, 'admin', false],
        ['```\nDuplicate of #40\n```', { login: 'maintainer', type: 'User' }, 'admin', false],
        ['> Duplicate of #40', { login: 'maintainer', type: 'User' }, 'admin', false],
        ['<!-- issue-monitor:duplicate:v1 -->', { login: 'github-actions[bot]', type: 'Bot' }, '', true],
        ['<!-- issue-monitor:duplicate:v1 -->', { login: 'reporter', type: 'User' }, 'read', false],
    ]) {
        assert.equal(await knownDuplicate('owner/repo', { ...issue, comments: [{ id: 1, body, user }] },
            async () => ({ permission })), expected, body);
    }
});

test('read-only source service binds repository/window and enforces search/read budgets', async () => {
    let queries = 0;
    const service = sourceService(manifest(), async path => {
        if (path.startsWith('/search/issues?')) {
            queries++;
            assert.ok(decodeURIComponent(path).includes('repo:owner/repo is:issue created:>=2026-11-19'));
            return { total_count: 4, incomplete_results: false, items: [
                { ...issue, number: 40, repository_url: 'https://api.github.com/repos/owner/repo', created_at: '2026-12-02T10:00:00Z' },
                { ...issue, number: 39, repository_url: 'https://api.github.com/repos/other/repo' },
                { ...issue, number: 38, repository_url: 'https://api.github.com/repos/owner/repo', created_at: '2026-11-19T12:00:00Z' },
                { ...issue, number: 37, repository_url: 'https://api.github.com/repos/owner/repo', created_at: '2026-11-19T11:59:59Z' },
            ] };
        }
        const number = Number(path.match(/\/issues\/(\d+)/)?.[1]);
        return path.includes('/comments?') ? [] : { ...issue, number, comments: 0,
            created_at: number === 42 ? created : '2026-12-02T10:00:00Z' };
    });
    await assert.rejects(service('load_issue', { issue: 99 }), /outside intake/);
    await service('load_issue', { issue: 42 });
    for (let count = 0; count < 4; count++) {
        assert.deepEqual((await service('search_candidates', { issue: 42, terms: '"ParameterBindingException"' }))
            .map(item => item.number), [40, 38]);
    }
    await assert.rejects(service('search_candidates', { issue: 42, terms: 'binding' }), /budget exceeded/);
    assert.equal(queries, 4);
    for (let count = 0; count < 5; count++) {
        assert.equal((await service('read_candidate', { issue: 42, target: 40 })).number, 40);
    }
    await assert.rejects(service('read_candidate', { issue: 42, target: 40 }), /budget exceeded/);
    await assert.rejects(service('delete_issue', { issue: 42 }), /Unknown source operation/);
});

test('final and stage contracts reject invalid fields, statuses, quotations and duplicate windows', () => {
    for (const [kind, finding] of [['spam', spam()], ['duplicate', duplicate()], ['regression', regression()]]) {
        validateResponse(kind, response('has-finding', finding), snapshot(), manifest().duplicateSince);
        validateDecision(decision('has-finding', { [kind]: finding }), manifest(), snapshot());
    }
    validateDecision(decision('incomplete', { incompleteReason: 'Essential context was unavailable' }), manifest());
    validateDecision(decision(), manifest(), snapshot());
    for (const bad of [
        decision('complete'), decision('has-finding'), decision('no-finding', { spam: spam() }),
        decision('incomplete'), decision('incomplete', { incompleteReason: 'Essential context unavailable', spam: spam() }),
        decision('has-finding', { spam: { ...spam(), category: 'unrelated-promotion-or-scam' } }),
        decision('has-finding', { spam: spam(), regression: regression() }),
        decision('has-finding', { regression: { ...regression(), versions: ['7.8'] } }),
        decision('has-finding', { regression: { ...regression(), evidence: 'Invented regression evidence' } }),
        decision('has-finding', { duplicate: { ...duplicate(), noContradiction: true } }),
        decision('has-finding', { duplicate: { ...duplicate(), matches: [{ ...duplicate().matches[0], issue: 43 }] } }),
        { ...decision(), repository: 'other/repo' }, { ...decision(), issue: 99 },
    ]) {
        assert.throws(() => validateDecision(bad, manifest(), snapshot()));
    }
    for (const bad of [response('no-finding', spam()), response('incomplete'), { outcome: 'no-finding' },
        response('has-finding', null), { ...response(), ignored: true }]) {
        assert.throws(() => validateResponse('spam', bad, snapshot(), manifest().duplicateSince));
    }
    const old = snapshot();
    old.candidates[0].created_at = '2026-10-01T00:00:00Z';
    assert.throws(() => validateDecision(decision('has-finding', { duplicate: duplicate() }), manifest(), old), /window/);
    assert.throws(() => validateManifest(manifest([42, 43]), { repository: 'owner/repo', runId: '123' }), /newest first/);
});

test('regression evidence accepts v-prefixed release families without matching different numeric families', () => {
    for (const [reported, family] of [['v7.6.0', '7.6'], ['V7.7.0-rc.1', '7.7'], ['7.6.0-preview.2', '7.6']]) {
        const evidence = `This behavior stopped working in ${reported} after working in 7.5.4.`;
        const captured = snapshot();
        captured.issue.title = 'Reported release regression';
        captured.issue.body = evidence;
        captured.issue.comments = [];
        const finding = { summary: 'The report identifies a regression in the new release.', evidence, versions: [family] };
        validateResponse('regression', response('has-finding', finding), captured, manifest().duplicateSince);
        validateDecision(decision('has-finding', { regression: finding }), manifest(), captured);
        for (const other of ['v17.6.0', 'v7.60.0', 'v17.7.0', 'v7.70.0']) {
            const unrelated = structuredClone(captured);
            unrelated.issue.body = evidence.replace(reported, other);
            assert.throws(() => validateResponse('regression',
                response('has-finding', { ...finding, evidence: unrelated.issue.body }),
                unrelated, manifest().duplicateSince), /affected version must occur/);
        }
    }
});

function fakeClient(handler) {
    const calls = [];
    let active = false;
    return {
        calls,
        createSession: async config => {
            assert.equal(active, false, 'Sessions must not overlap');
            active = true;
            const prompts = [];
            calls.push({ config, prompts });
            return {
                abort: async () => {},
                disconnect: async () => { active = false; },
                sendAndWait: async options => {
                    prompts.push(options);
                    const reply = await handler(options, config, calls.length);
                    return { data: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } };
                },
            };
        },
    };
}
const defaultSource = async (name, args) => {
    if (name === 'load_issue') {
        return snapshot(args.issue).issue;
    }
    assert.equal(name, 'known_duplicate');
    return { known: false };
};

test('source gateway transport preserves raw JSON, authentication headers, and explicit source failures', { timeout: 10000 }, async t => {
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const comments = Array.from({ length: 9 }, (_, index) => ({
        id: index + 1, body: '<'.repeat(60000), user: null, created_at: created, updated_at: created,
    }));
    const service = sourceService(manifest(), async path => path.includes('/comments?')
        ? comments : { ...issue, comments: comments.length });
    const root = workspace(t);
    const payloadPath = join(root, 'session', 'query', 'payload.json');
    mkdirSync(join(root, 'session', 'query'), { recursive: true });
    let payloadReference;
    const server = new Server({ name: 'fixture-source', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, async request => {
        try {
            if (request.params.name === 'payload_fixture') {
                return { content: [{ type: 'text', text: JSON.stringify(payloadReference) }] };
            }
            const result = { content: [{ type: 'text', text: JSON.stringify(await service(request.params.name, request.params.arguments)) }] };
            const threshold = 512 * 1024;
            const textBytes = Buffer.byteLength(result.content[0].text);
            if (request.params.name === 'load_issue') {
                assert.ok(textBytes > threshold, 'Fixture must exceed the gateway inline fast-path limit');
            }
            if (textBytes <= threshold - 4096) {
                return result;
            }
            const wire = JSON.stringify(result).replace(/</g, '\\u003c');
            const bytes = Buffer.byteLength(wire);
            if (bytes <= threshold) {
                return result;
            }
            writeFileSync(payloadPath, wire);
            payloadReference = { payloadPath, originalSize: bytes, payloadPreview: 'Not source evidence' };
            return { content: [{ type: 'text', text: JSON.stringify(payloadReference) }] };
        } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'fixture-session' });
    await server.connect(transport);
    const http = createServer(async (request, response) => {
        assert.equal(request.headers['x-monitor-fixture'], 'required');
        let body = '';
        for await (const chunk of request) {
            body += chunk;
        }
        await transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    });
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await server.close();
        http.closeAllConnections();
        await new Promise(resolve => http.close(resolve));
    });
    const source = await connectSource({ type: 'http', url: `http://127.0.0.1:${http.address().port}/mcp`,
        headers: { 'X-Monitor-Fixture': 'required' } }, root);
    t.after(() => source.close());
    const captured = await source.call('load_issue', { issue: 42 });
    assert.equal(captured.body, issue.body);
    assert.deepEqual(captured.comments, comments);
    assert.deepEqual(await source.call('known_duplicate', { issue: 42 }), { known: false });
    await assert.rejects(source.call('read_candidate', { issue: 42, target: 99 }), /Source operation read_candidate failed/);
    payloadReference = { payloadPath: join(root, 'outside.json'), originalSize: 1 };
    await assert.rejects(source.call('payload_fixture', {}), /Unsafe gateway payload path/);
    payloadReference = { payloadPath, originalSize: 8 * limits.snapshot + 1 };
    await assert.rejects(source.call('payload_fixture', {}), /Oversized gateway payload/);
    payloadReference = { payloadPath, originalSize: 100 };
    writeFileSync(payloadPath, JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Stored source failure' }] }));
    await assert.rejects(source.call('payload_fixture', {}), /Stored source failure/);
});

test('assessment handoff emits a terminal safe output and surfaces reporting failures', { timeout: 15000 }, async t => {
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    for (const fixture of [
        { name: 'no finding', type: 'noop', response: response(), processed: 1, failures: 0 },
        { name: 'finding', type: 'noop', response: response('has-finding', spam()), processed: 1, failures: 0 },
        { name: 'empty intake', type: 'noop', numbers: [], processed: 0, failures: 0 },
        { name: 'incomplete', type: 'report_incomplete',
            response: response('incomplete', null, 'Essential context is unavailable'), processed: 1, failures: 1 },
        { name: 'unstarted', type: 'report_incomplete', budget: 1, processed: 0, failures: 0 },
        { name: 'reporting failure', response: response(), processed: 1, failures: 0, reject: true },
    ]) {
        await t.test(fixture.name, async t => {
            const root = workspace(t);
            const safeOutputs = join(root, 'safe-outputs.jsonl');
            const server = new Server({ name: 'fixture-safeoutputs', version: '1.0.0' }, { capabilities: { tools: {} } });
            let calls = 0;
            server.setRequestHandler(CallToolRequestSchema, async request => {
                calls++;
                if (fixture.reject) {
                    return { isError: true, content: [{ type: 'text', text: 'Cannot record terminal output' }] };
                }
                assert.equal(request.params.name, fixture.type);
                assert.deepEqual(Object.keys(request.params.arguments), [fixture.type === 'noop' ? 'message' : 'reason']);
                writeFileSync(safeOutputs, `${JSON.stringify({ type: request.params.name, ...request.params.arguments })}\n`,
                    { flag: 'wx' });
                return { content: [{ type: 'text', text: 'Terminal output recorded' }] };
            });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'completion-fixture' });
            await server.connect(transport);
            const http = createServer(async (request, response) => {
                assert.equal(request.headers.authorization, 'Bearer fixture-token');
                let body = '';
                for await (const chunk of request) {
                    body += chunk;
                }
                await transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
            });
            await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
            t.after(async () => {
                await server.close();
                http.closeAllConnections();
                await new Promise(resolve => http.close(resolve));
            });
            const input = manifest(fixture.numbers);
            const result = await assess(input, {
                client: fakeClient(async () => fixture.response), source: defaultSource,
                output: join(root, 'assessments'), instructions: '', log: () => {},
                ...(fixture.budget ? { budget: fixture.budget } : {}),
            });
            assert.deepEqual(result, { processed: fixture.processed, failures: fixture.failures });
            const report = () => reportAssessment({
                type: 'http', url: `http://127.0.0.1:${http.address().port}/mcp`,
                headers: { Authorization: 'Bearer fixture-token' },
            }, result, input.issues.length);
            if (fixture.reject) {
                await assert.rejects(report(), /Assessment completion report failed: Cannot record terminal output/);
                assert.ok(!existsSync(safeOutputs));
            } else {
                await report();
                const item = JSON.parse(readFileSync(safeOutputs, 'utf8'));
                assert.equal(item.type, fixture.type);
                const text = item.message ?? item.reason;
                assert.ok(text.includes(`${fixture.processed}/${input.issues.length} issue(s) processed`));
                assert.ok(text.includes(`${fixture.failures} incomplete, ${input.issues.length - fixture.processed} unstarted`));
            }
            assert.equal(calls, 1, 'Only one terminal signal is allowed');
        });
    }
});

test('controller uses isolated sequential sessions, focused schemas, and early stops for each stage', async t => {
    const root = workspace(t);
    const raw = '@reporter: worked in 7.5, fails in 7.6.\n<!-- original evidence -->\n\u{1f600} https://example.invalid/path';
    const client = fakeClient(async (options, config, session) => {
        if (session === 1) {
            return response('has-finding', { reason: 'Unrelated advertising content', evidence: raw });
        }
        if (session === 2 && options.prompt.includes('ONLY the duplicate')) {
            const tool = config.tools.find(item => item.name === 'read_candidate');
            await tool.handler({ target: 40 });
            return response('has-finding', duplicate());
        }
        if (session === 3 && options.prompt.includes('ONLY the regression')) {
            return response('has-finding', regression());
        }
        return response();
    });
    const source = async (name, args) => {
        if (name === 'read_candidate') {
            return snapshot().candidates[0];
        }
        if (name === 'load_issue' && args.issue === 45) {
            return { ...issue, number: 45, body: raw };
        }
        return defaultSource(name, args);
    };
    const input = manifest([45, 44, 43, 42]);
    await assess(input, { client, source, output: root, instructions: 'Monitor instructions', log: () => {} });
    assert.deepEqual(client.calls.map(call => call.prompts.length), [1, 2, 3, 3]);
    const reader = assessmentReader(root, input);
    assert.equal(reader(45).decision.spam.evidence, raw);
    assert.equal(reader(44).decision.duplicate.summary, duplicate().summary);
    assert.equal(reader(43).decision.regression.summary, regression().summary);
    assert.equal(reader(42).decision.checks, 'no-finding');
    for (const [index, call] of client.calls.entries()) {
        assert.ok(call.prompts[0].prompt.includes(`issue ${45 - index} `));
        assert.ok(!call.prompts[0].prompt.includes(`issue ${44 - index} `), 'Other issues must not enter this context');
        assert.equal(call.config.enableConfigDiscovery, false);
        assert.deepEqual(call.config.mcpServers, {});
        assert.deepEqual(call.config.availableTools, ['custom:search_candidates', 'custom:read_candidate']);
        for (const [stage, options] of call.prompts.entries()) {
            assert.deepEqual(options.responseSchema, responseSchema(['spam', 'duplicate', 'regression'][stage]));
        }
    }
    assert.deepEqual(readdirSync(join(root, '45')).sort(), ['decision.json', 'snapshot.json']);
});

test('known-duplicate shortcut returns no-finding after spam without duplicate or regression inference', async t => {
    const root = workspace(t);
    const client = fakeClient(async () => response());
    await assess(manifest(), { client, source: async (name, args) => name === 'known_duplicate'
        ? { known: true } : defaultSource(name, args), output: root, instructions: '', log: () => {} });
    assert.equal(client.calls[0].prompts.length, 1);
    assert.deepEqual(assessmentReader(root, manifest())(42).decision, decision());
});

test('duplicate assessment recovers one trailing JSON result without accepting ambiguous or invalid replies', async t => {
    const json = '{"outcome":"no-finding","finding":null,"incompleteReason":null}';
    const first = 'Searches returned no candidates, and all four searches succeeded without errors, so no duplicate was found.';
    const second = 'Four searches returned no candidates; the searches completed successfully with no matches.';
    for (const [name, reply, expected] of [
        ['issue 128 reply', `${first}\n\n${json}`, 'has-finding'],
        ['issue 124 reply', `${second}\n\n${json}`, 'has-finding'],
        ['prose only', first, 'incomplete'],
        ['multiple objects', `${first}\n${json}\n${json}`, 'incomplete'],
        ['truncated JSON array', `${first}\n[\n${json}`, 'incomplete'],
        ['truncated JSON array with an earlier element', `Summary:\n[null,\n${json}`, 'incomplete'],
        ['fenced object', `${first}\n\`\`\`json\n${json}\n\`\`\``, 'incomplete'],
        ['trailing prose', `${first}\n${json}\nDone.`, 'incomplete'],
        ['invalid schema', `${first}\n{"outcome":"no-finding"}`, 'incomplete'],
        ['unverified duplicate evidence', `${first}\n${JSON.stringify(response('has-finding', duplicate()))}`, 'incomplete'],
    ]) {
        await t.test(name, async t => {
            const output = workspace(t);
            const input = manifest();
            const client = fakeClient(async (options, config) => {
                if (options.prompt.includes('ONLY the duplicate')) {
                    await config.tools[0].handler({ terms: 'matching symptom' });
                    return reply;
                }
                return options.prompt.includes('ONLY the regression') ? response('has-finding', regression()) : response();
            });
            await assess(input, { client, source: (name, args) => name === 'search_candidates' ? [] : defaultSource(name, args),
                output, instructions: '', log: () => {} });
            const { decision } = assessmentReader(output, input)(42);
            assert.equal(decision.checks, expected);
            assert.equal(client.calls[0].prompts.length, expected === 'incomplete' ? 2 : 3);
            if (expected === 'has-finding') {
                assert.deepEqual(decision.regression, regression());
            }
        });
    }
});

test('malformed output, failed source/tools, SDK errors, and explicit incomplete stop only that issue', async t => {
    for (const failure of ['source', 'invalid', 'tool', 'sdk', 'incomplete']) {
        const output = join(workspace(t), 'assessments');
        const client = fakeClient(async (options, config, session) => {
            if (session === 1 && failure !== 'source') {
                if (failure === 'invalid') {
                    return { unexpected: 'invalid output' };
                }
                if (failure === 'sdk') {
                    throw new Error('SDK unavailable');
                }
                if (failure === 'tool') {
                    await assert.rejects(config.tools[0].handler({ terms: 'anything' }), /only available/);
                    return `No finding.\n${JSON.stringify(response())}`;
                }
                return response('incomplete', null, 'Essential context is unavailable');
            }
            return response();
        });
        await assess(manifest([43, 42]), { client, source: async (name, args) => {
            if (args.issue === 43 && failure === 'source') {
                throw new Error('Discussion unavailable');
            }
            return defaultSource(name, args);
        }, output, instructions: '', log: () => {} });
        const reader = assessmentReader(output, manifest([43, 42]));
        assert.equal(reader(43).decision.checks, 'incomplete', failure);
        assert.ok(reader(43).decision.incompleteReason.length >= 12);
        if (failure === 'tool') {
            assert.match(reader(43).decision.incompleteReason, /only available during duplicate assessment/);
        }
        assert.equal(reader(42).decision.checks, 'no-finding');
        if (failure !== 'source') {
            assert.equal(client.calls[0].prompts.length, 1);
        }
    }
});

test('controller leaves unstarted issues unfinished at the time budget', async t => {
    const root = workspace(t);
    let clock = 0;
    const client = fakeClient(async () => {
        clock += 90000;
        return response('has-finding', spam());
    });
    const result = await assess(manifest([43, 42]), { client, source: defaultSource, output: root, instructions: '',
        requestTimeout: 1000, budget: 120000, now: () => clock, log: () => {} });
    assert.deepEqual(result, { processed: 1, failures: 0 });
    assert.equal(client.calls.length, 1);
    assert.ok(!existsSync(join(root, '42', 'decision.json')));
});

test('uncertain session creation or cleanup stops the loop instead of overlapping sessions', async t => {
    for (const phase of ['creation', 'cleanup']) {
        const output = join(workspace(t), 'assessments');
        let started = 0;
        const client = {
            createSession: async () => {
                started++;
                if (phase === 'creation') {
                    throw new Error('Session creation failed');
                }
                return {
                    sendAndWait: async () => ({ data: { content: JSON.stringify(response('has-finding', spam())) } }),
                    abort: () => new Promise(() => {}),
                    disconnect: async () => {},
                };
            },
        };
        await assess(manifest([43, 42]), { client, source: defaultSource, output, instructions: '',
            cleanupTimeout: 5, log: () => {} });
        assert.equal(started, 1);
        assert.equal(assessmentReader(output, manifest([43, 42]))(43).decision.checks, 'incomplete');
        assert.ok(!existsSync(join(output, '42')));
    }
});

test('publisher uses captured evidence, ignores concurrent content edits, and preserves replay safeguards', async () => {
    const labels = [];
    const request = async (path, method, body) => {
        if (method) {
            labels.push(...body.labels);
        }
        return { ...issue, body: 'Edited during assessment', updated_at: '2026-12-04T00:00:00Z', labels };
    };
    const selected = decision('has-finding', { regression: regression() });
    const ledger = completedLedger('owner/repo');
    assert.equal((await apply(manifest(), load([selected]), request, ledger)).actions.length, 1);
    assert.equal((await apply(manifest(), load([selected]), request, ledger)).actions.length, 0);
    assert.deepEqual(labels, ['7.6-regression']);
    assert.deepEqual(ledger.completed, { 42: created });
});

test('publisher isolates missing/malformed/incomplete decisions and clears failed forced completions', async () => {
    const input = manifest([46, 45, 44, 43, 42]);
    const ledger = { schemaVersion: 1, repository: 'owner/repo', completed: { 45: created, 44: created, 43: created } };
    const decisions = [decision('no-finding', {}, 46), decision('has-finding', { regression: regression() }, 45),
        decision('incomplete', { incompleteReason: 'Search could not finish' }, 43), decision()];
    const request = async (path, method) => {
        if (method) {
            throw new Error('GitHub write failed');
        }
        return noWrites(path);
    };
    const result = await apply(input, load(decisions), request, ledger);
    assert.deepEqual(result.errors.map(error => error.issue), [45, 44, 43]);
    assert.deepEqual(ledger.completed, { 46: created, 42: created });
    assert.throws(() => validateManifest({ ...input, runId: '999' }, { repository: 'owner/repo', runId: '123' }));
});

test('artifact reader rejects oversized, conflicting, or unsafe per-issue files without blocking valid peers', async t => {
    const root = workspace(t);
    const input = manifest([45, 44, 43, 42]);
    save(root, 45, { ...decision('no-finding', {}, 45), issue: 99 });
    save(root, 44, decision('no-finding', {}, 44));
    writeFileSync(join(root, '44', 'decision.json'), ' '.repeat(limits.decision + 1));
    save(root, 43, decision('no-finding', {}, 43));
    writeFileSync(join(root, '43', 'extra.json'), '{}');
    save(root, 42, decision());
    const ledger = completedLedger('owner/repo');
    const result = await apply(input, assessmentReader(root, input), noWrites, ledger);
    assert.deepEqual(result.errors.map(error => error.issue), [45, 44, 43]);
    assert.deepEqual(ledger.completed, { 42: created });
    const linkRoot = workspace(t);
    const external = workspace(t);
    save(external, 42, decision());
    symlinkSync(join(external, '42'), join(linkRoot, '42'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assessmentReader(linkRoot, manifest())(42), /Unsafe issue directory/);
});

test('duplicate and spam publication use narrow actions, captured targets, and human keep-open checks', async () => {
    for (const kind of ['duplicate', 'spam']) {
        const writes = [];
        const selected = decision('has-finding', { [kind]: kind === 'spam' ? spam() : duplicate() });
        const result = await apply(manifest(), load([selected]), async (path, method, body) => {
            if (method) {
                writes.push({ method, body });
                return {};
            }
            assert.ok(!path.endsWith('/40'), 'Do not refetch captured duplicate evidence');
            return path.includes('/comments') ? [] : structuredClone(issue);
        });
        assert.deepEqual(result.errors, []);
        assert.equal(result.actions.length, 1);
        assert.deepEqual(writes.map(item => item.method), kind === 'spam' ? ['POST', 'PATCH'] : ['POST']);
        if (kind === 'spam') {
            assert.deepEqual(writes[1].body, { state: 'closed', state_reason: 'not_planned' });
        }
        const skipped = await apply(manifest(), load([selected]), async () => ({ ...issue, state: 'closed' }));
        assert.deepEqual(skipped.actions, []);
    }
    const protectedResult = await apply(manifest(), load([decision('has-finding', { spam: spam() })]),
        async () => ({ ...issue, labels: ['KeepOpen'] }));
    assert.match(protectedResult.errors[0].message, /keep-open/);
});

test('only missing affected labels are alerted; unclear versions are report-only', async () => {
    const captured = snapshot();
    captured.issue.body += ' Also affects 7.7.0-preview.1.';
    const selected = decision('has-finding', { regression: { ...regression(), evidence: captured.issue.body, versions: ['7.6', '7.7'] } });
    const writes = [];
    const result = await apply(manifest(), () => ({ decision: selected, snapshot: captured }), async (path, method, body) => {
        if (method) {
            writes.push(body);
        }
        return { ...issue, labels: ['7.6-regression'] };
    });
    assert.deepEqual(writes, [{ labels: ['7.7-regression'] }]);
    assert.deepEqual(result.actions[0].regression.versions, ['7.7']);
    const report = await apply(manifest(), load([decision('has-finding', { regression: { ...regression(), versions: [] } })]), noWrites);
    assert.equal(report.actions[0].reportOnly, true);
});

test('ledger pruning and invalid-cache fallback remain repository bound', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const value = { schemaVersion: 1, repository: 'owner/repo', completed: { 42: created, 43: '2026-10-01T00:00:00Z' } };
    assert.deepEqual(completedLedger('owner/repo', JSON.stringify(value), now).completed, { 42: created });
    const warn = console.warn;
    const warnings = [];
    try {
        console.warn = message => warnings.push(message);
        assert.deepEqual(completedLedger('other/repo', JSON.stringify(value), now).completed, {});
        assert.deepEqual(completedLedger('owner/repo', 'broken JSON', now).completed, {});
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 2);
});

test('file-based apply command saves partial completions before failing, without screening or SDK dependencies', t => {
    const root = workspace(t);
    const input = manifest([43, 42]);
    writeFileSync(join(root, 'monitor-input.json'), JSON.stringify(input));
    save(join(root, 'monitor-assessments'), 43,
        decision('incomplete', { incompleteReason: 'Essential discussion unavailable' }, 43), null);
    save(join(root, 'monitor-assessments'), 42, decision());
    const url = new URL('./monitor.mjs', import.meta.url);
    const bootstrap = `
        process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(url))}, 'apply'];
        globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => (${JSON.stringify(issue)}) });
        await import(${JSON.stringify(url.href)});
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
        cwd: root, env: { ...process.env, GH_AW_DETECTION_SUCCESS: 'false' }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'monitor-completed.json'))).completed, { 42: created });
    assert.equal(JSON.parse(readFileSync(join(root, 'monitor-results.json'))).errors[0].issue, 43);
    assert.ok(existsSync(join(root, 'monitor-digest.md')));
});

test('digest groups findings into one linked bullet per issue with single-newline list separators', () => {
    const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
        actions: [
            { issue: 42, duplicate: duplicate() },
            { issue: 42, regression: regression() },
            { issue: 43, spam: true },
        ], errors: [] };
    assert.equal(digest(result), [
        '## PowerShell issue monitor',
        '',
        `[View workflow run](${result.runUrl})`,
        '',
        '- [#42](https://github.com/owner/repo/issues/42): Potential duplicate of '
            + '[#40](https://github.com/owner/repo/issues/40): Parameter binding throws the same exception '
            + 'Reported regression (7.6): Parameter binding fails in 7.6 after working in 7.5. Not independently reproduced.',
        '- [#43](https://github.com/owner/repo/issues/43): Closed as unmistakably unrelated promotion/scam.',
    ].join('\n'));
});

test('digest publication preserves partial successes, bounds comment bytes, and retries at most three times', async () => {
    const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
        actions: Array.from({ length: 40 }, (_, index) => ({ issue: 100 + index,
            regression: { ...regression(), summary: '\u56de\u5f52"\\\n'.repeat(200) } })),
        errors: [{ issue: 44, message: 'Temporary API failure' }] };
    const bodies = [];
    const waits = [];
    await notify(result, '9', async (path, method, value) => {
        if (method === 'POST') {
            assert.equal(path, '/repos/owner/repo/issues/9/comments');
            bodies.push(value.body);
            if (bodies.length < 3) {
                throw new Error('GitHub unavailable');
            }
            return {};
        }
        if (path === '/repos/owner/repo/issues/9') {
            return { number: 9, locked: true, state: 'closed' };
        }
        assert.fail(`Unexpected API request: ${path}`);
    }, async milliseconds => waits.push(milliseconds));
    assert.equal(bodies.length, 3);
    assert.deepEqual(waits, [2000, 4000]);
    assert.equal(bodies[0], bodies[2]);
    assert.ok(Buffer.byteLength(bodies[0]) <= 60 * 1024);
    assert.ok(Buffer.byteLength(digest(result)) > 60 * 1024);
    assert.match(bodies[0], /additional finding\(s\) omitted/);
    assert.ok(bodies[0].includes('1 issue(s) failed'));
    assert.ok(bodies[0].includes(result.runUrl));
    assert.ok(!bodies[0].includes('<!--'));
    assert.ok(!digest(result).includes('additional finding(s) omitted'));
});

test('digest publication validates destination and run, skips empty notifications, and surfaces failures', async () => {
    const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
        actions: [{ issue: 42, spam: true }], errors: [] };
    const unexpected = async () => assert.fail('Unexpected API request');
    await notify({ ...result, actions: [] }, undefined, unexpected);
    for (const target of [undefined, '', '0', '-1', '9/path', 'other/repo#9', '9007199254740992']) {
        await assert.rejects(notify(result, target, unexpected), /issue number|ISSUE_MONITOR_ALERTS_ISSUE/);
    }
    await assert.rejects(notify({ ...result, repository: 'other/repo' }, '9', unexpected));
    await assert.rejects(notify({ ...result, runUrl: result.runUrl + '4' }, '9', unexpected));
    await assert.rejects(notify(result, '9', async () => ({ number: 9, pull_request: {} })), /must be an issue/);
    await assert.rejects(notify(result, '9', async () => ({ number: 10 })), /must be an issue/);
    await assert.rejects(notify(result, '9', async () => { throw new Error('Cannot read destination'); }),
        /Cannot read destination/);
    let attempts = 0;
    await assert.rejects(notify(result, '9', async (path, method) => {
        if (path === '/repos/owner/repo/issues/9') {
            return { number: 9 };
        }
        if (method === 'POST') {
            attempts++;
            throw new Error('Comment failed');
        }
        return [];
    }, async () => {}), /Comment failed/);
    assert.equal(attempts, 3);
});

test('digest publication posts directly without reading comment history, including on reruns', async () => {
    const result = { repository: 'owner/repo', runUrl: 'https://github.com/owner/repo/actions/runs/123',
        actions: [{ issue: 42, spam: true }], errors: [] };
    let writes = 0;
    const request = async (path, method, value) => {
        if (path === '/repos/owner/repo/issues/9') {
            return { number: 9, locked: true };
        }
        if (method === 'POST') {
            writes++;
            assert.equal(path, '/repos/owner/repo/issues/9/comments');
            assert.equal(value.body, digest(result));
            return {};
        }
        assert.fail(`Unexpected API request: ${path}`);
    };
    await notify(result, '9', request, async () => {});
    await notify(result, '9', request);
    assert.equal(writes, 2);
});

const commandEvent = (line = '/issue-investigate') => ({
    repository: { full_name: 'owner/repo' }, issue: { number: 42 }, sender: { type: 'User', login: 'maintainer' },
    comment: { id: 5, user: { login: 'maintainer' }, body: line, updated_at: created },
});
const authApi = (event, permission = 'write') => async path =>
    path.endsWith('/permission') ? { permission } : structuredClone(event.comment);

test('investigation authorization still requires an unchanged human maintainer command', async () => {
    const event = commandEvent('/issue-investigate\nPlease check parameter binding.');
    for (const permission of ['write', 'maintain', 'admin']) {
        assert.equal(await authorize(event, 'owner/repo', authApi(event, permission)), 42);
    }
    for (const permission of ['read', 'triage', 'none']) {
        await assert.rejects(authorize(event, 'owner/repo', authApi(event, permission)), /write permission/);
    }
    for (const changed of [commandEvent('/issue-investigate --allow-repro'), commandEvent('> /issue-investigate'),
        { ...event, sender: { ...event.sender, type: 'Bot' } }, { ...event, issue: { ...event.issue, pull_request: {} } }]) {
        await assert.rejects(authorize(changed, 'owner/repo', authApi(changed)));
    }
    await assert.rejects(authorize(event, 'different/repo', authApi(event)));
    await assert.rejects(authorize(event, 'owner/repo', async path => path.endsWith('/permission')
        ? { permission: 'admin' } : { ...event.comment, body: '/issue-investigate edited' }), /edited/);
});

test('publication replay only recognizes trusted bot markers', async () => {
    for (const login of ['reporter', 'github-actions[bot]']) {
        let posts = 0;
        const posted = await postOnce('owner/repo', 42, '<!-- recorded -->', 'report', async (path, method) => {
            if (method === 'POST') {
                posts++;
            }
            return [{ user: { login }, body: '<!-- recorded -->' }];
        });
        assert.equal(posted, login === 'reporter');
        assert.equal(posts, login === 'reporter' ? 1 : 0);
    }
});

const workflow = name => readFileSync(new URL(`../../.github/workflows/${name}.lock.yml`, import.meta.url), 'utf8');
const job = (lock, name) => lock.slice(lock.indexOf(`\n  ${name}:`) + 1).split(/\n  [\w-]+:\r?\n/)[0];
test('compiled source container uses entrypoint arguments after the image', () => {
    const agent = job(workflow('issue-monitor'), 'agent');
    const source = JSON.parse(agent.match(/"monitor-source": (\{[\s\S]*?\}),\s*"safeoutputs":/)[1]
        .replace(/\\\$/g, '$'));
    assert.equal(source.entrypoint, 'node');
    assert.ok(!source.args?.length, 'Source script arguments must not be Docker runtime arguments');
    assert.equal(source.entrypointArgs.length, 2);
    assert.match(source.entrypointArgs[0], /\/tools\/issue-maintainer\/monitor-source\.mjs$/);
    assert.equal(source.entrypointArgs[1], '/tmp/gh-aw/agent/intake/monitor-input.json');
});

test('compiled source mounts stay read-only without restricting the safeoutputs workspace mount', () => {
    const agent = job(workflow('issue-monitor'), 'agent');
    const source = JSON.parse(agent.match(/"monitor-source": (\{[\s\S]*?\}),\s*"safeoutputs":/)[1]
        .replace(/\\\$/g, '$'));
    const [codeMount, intakeMount] = source.mounts;
    const [hostCode, containerCode, mode] = codeMount.split(':');
    assert.equal(mode, 'ro');
    assert.equal(hostCode, containerCode);
    assert.match(hostCode, /\/tools\/issue-maintainer$/);
    assert.equal(source.entrypointArgs[0], `${containerCode}/monitor-source.mjs`);
    assert.equal(intakeMount, '/tmp/gh-aw/agent/intake:/tmp/gh-aw/agent/intake:ro');
    const allowlist = agent.match(/export MCP_GATEWAY_ALLOWED_MOUNT_ROOTS="([^"]+)"/)[1];
    assert.ok(allowlist.includes(`${hostCode}:ro`));
    const workspace = hostCode.slice(0, -'/tools/issue-maintainer'.length);
    assert.ok(!allowlist.includes(`${workspace}:ro`), 'Source policy must not make the entire workspace read-only');
    assert.ok(allowlist.includes('${GITHUB_WORKSPACE}:rw'));
});

test('source service starts over stdio and registers its read-only tools', async t => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const input = join(workspace(t), 'monitor-input.json');
    writeFileSync(input, JSON.stringify(manifest()));
    const client = new Client({ name: 'monitor-startup-test', version: '1.0.0' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('./monitor-source.mjs', import.meta.url)), input],
        env: {
            GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '123', GITHUB_SERVER_URL: 'https://github.com',
        },
    }), { timeout: 10000 });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(),
        ['known_duplicate', 'load_issue', 'read_candidate', 'search_candidates']);
});

test('compiled monitor pins the SDK driver, disables screening, and publishes only once after assessment', () => {
    const lock = workflow('issue-monitor');
    const metadata = JSON.parse(lock.match(/^# gh-aw-metadata: (.+)$/m)[1]);
    const graph = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)[1]);
    assert.equal(metadata.engine_versions.copilot, '1.0.105');
    assert.equal(graph.threat_detection.mode, 'disabled');
    assert.ok(!graph.mcp_servers.some(server => server.name === 'github'));
    assert.ok(!graph.mcp_servers.some(server => server.tools.includes('apply_monitor')));
    const agent = job(lock, 'agent');
    assert.match(agent, /monitor-assess\.mjs/);
    assert.match(agent, /COPILOT_SDK_SEND_TIMEOUT_MS: "?300000"?/);
    assert.match(agent, /name: issue-monitor-assessments/);
    assert.match(agent, /if: always\(\)/);
    assert.doesNotMatch(agent, /^\s+(?:issues|contents|pull-requests|actions|discussions): write\b/m);
    const publisher = job(lock, 'publish');
    assert.match(publisher, /needs:\s+- agent\s+- intake/);
    assert.match(publisher, /name: issue-monitor-assessments\s+path: monitor-assessments/);
    assert.match(publisher, /issues: write/);
    assert.doesNotMatch(publisher, /COPILOT_GITHUB_TOKEN|secrets\.|GH_AW_DETECTION_SUCCESS/);
    assert.match(publisher, /if: always\(\) && hashFiles\('monitor-results.json'\) != ''/);
    const notification = job(lock, 'notify');
    assert.match(notification, /needs.publish.outputs.url != ''/);
    assert.match(notification, /issues: write/);
    assert.match(notification, /GH_TOKEN: \$\{\{ github.token \}\}/);
    assert.match(notification, /ISSUE_MONITOR_ALERTS_ISSUE: \$\{\{ vars.ISSUE_MONITOR_ALERTS_ISSUE \}\}/);
    assert.doesNotMatch(notification, /environment:|secrets\.|COPILOT_GITHUB_TOKEN|webhook/i);
    assert.match(lock, /^      reassess_completed:\r?\n        default: false\r?\n        description: [^\r\n]+\r?\n        type: boolean$/m);
    assert.match(job(lock, 'intake'), /REASSESS_COMPLETED: \$\{\{ inputs.reassess_completed \}\}/);
});

test('compiled investigator only triggers on new comments and filters noncommands before runner allocation', () => {
    const lock = workflow('issue-investigator');
    assert.match(lock, /^on:\r?\n  issue_comment:\r?\n    types:\r?\n      - created\r?\n\S/m);
    const preActivation = job(lock, 'pre_activation').split(/\r?\n    runs-on:/)[0];
    assert.match(preActivation, /github\.event\.comment\.author_association/);
    assert.match(preActivation, /!github\.event\.issue\.pull_request &&/);
    assert.match(preActivation, /github\.event\.comment\.body == '\/issue-investigate'/);
    for (const newline of ['\\n', '\\r\\n']) {
        assert.ok(preActivation.includes(`startsWith(github.event.comment.body, format('/issue-investigate{0}', fromJSON('"${newline}"')))`));
    }
    assert.doesNotMatch(job(lock, 'activation'), /check_daily_aic_workflow_guardrail\.cjs/);
    assert.match(job(lock, 'agent'), /GH_AW_MAX_AI_CREDITS:.*GH_AW_DEFAULT_MAX_AI_CREDITS/);
});

test('compiled investigator retains read-only tools and its explicit detection-gated publisher', () => {
    const lock = workflow('issue-investigator');
    const graph = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)[1]);
    assert.deepEqual(graph.mcp_servers.find(server => server.name === 'microsoftdocs').tools.sort(),
        ['microsoft_docs_fetch', 'microsoft_docs_search']);
    const outputs = graph.mcp_servers.find(server => server.name === 'safeoutputs');
    assert.ok(outputs.tools.includes('publish_investigation'));
    assert.ok(!outputs.tools.some(tool => /^(call_|dispatch_)/.test(tool)));
    assert.match(job(lock, 'publish_investigation'), /needs.detection.outputs.detection_success == 'true'/);
    assert.match(job(lock, 'publish_investigation'), /GH_AW_DETECTION_SUCCESS: \$\{\{ needs.detection.outputs.detection_success \}\}/);
    assert.doesNotMatch(job(lock, 'agent'), /^\s+(?:issues|contents|pull-requests|actions|discussions): write\b/m);
    assert.doesNotMatch(job(lock, 'agent'), /--allow-tool\s+['"]?write\b/);
    assert.doesNotMatch(job(lock, 'agent'), /--allow-all-paths\b/);
});

test('pinned real SDK and CLI forward per-request strict schemas to a local fixture provider',
    { skip: !process.env.MONITOR_TEST_CLI, timeout: 90000 }, async t => {
        const { CopilotClient, RuntimeConnection } = await import('@github/copilot-sdk');
        const root = workspace(t);
        const requests = [];
        let exerciseTools = false;
        const exactEvidence = 'Same failure with @person, https://example.test/a_(b), **Markdown**, <tag>, and Unicode \u4e2d\u6587.';
        const runtimeDuplicate = { ...duplicate(), matches: duplicate().matches.map(match =>
            ({ ...match, issueEvidence: exactEvidence })) };
        const version = spawnSync(process.env.MONITOR_TEST_CLI, ['--no-auto-update', '--version'], {
            encoding: 'utf8', env: { ...process.env, COPILOT_CONFIG_DIR: root, COPILOT_HOME: root },
        });
        assert.equal(version.status, 0, version.stderr);
        assert.match(version.stdout, /\b1\.0\.105\b/, 'Runtime test requires the pinned CLI version');
        const server = createServer(async (req, res) => {
            let body = '';
            for await (const chunk of req) {
                body += chunk;
            }
            const value = JSON.parse(body);
            requests.push(value);
            const duplicateStage = exerciseTools && value.messages.some(message =>
                typeof message.content === 'string' && message.content.includes('ONLY the duplicate'));
            const toolFinished = value.messages.some(message => message.role === 'tool');
            const invokeTool = duplicateStage && !toolFinished;
            const content = invokeTool ? null : JSON.stringify(duplicateStage ? response('has-finding', runtimeDuplicate) : response());
            const toolCalls = invokeTool ? [{ index: 0, id: 'candidate-call', type: 'function',
                function: { name: 'read_candidate', arguments: JSON.stringify({ target: 40 }) } }] : undefined;
            if (value.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                for (const choice of [
                    { delta: { role: 'assistant', ...(content === null ? { tool_calls: toolCalls } : { content }) }, finish_reason: null },
                    { delta: {}, finish_reason: invokeTool ? 'tool_calls' : 'stop' },
                ]) {
                    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
                        created: 1, model: 'gpt-4.1', choices: [{ index: 0, ...choice }] })}\n\n`);
                }
                res.end('data: [DONE]\n\n');
            } else {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', created: 1, model: 'gpt-4.1',
                    choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
                        finish_reason: invokeTool ? 'tool_calls' : 'stop' }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const client = new CopilotClient({
            mode: 'empty', baseDirectory: root, workingDirectory: root,
            connection: RuntimeConnection.forStdio({ path: process.env.MONITOR_TEST_CLI, args: ['--no-auto-update'],
                env: { COPILOT_CONFIG_DIR: root, COPILOT_HOME: root, GITHUB_TOKEN: '', GH_TOKEN: '', COPILOT_GITHUB_TOKEN: '' } }),
        });
        t.after(() => client.forceStop());
        await client.start();
        const sessionConfig = {
            model: 'fixture/gpt-4.1',
            providers: [{ name: 'fixture', type: 'openai', wireApi: 'completions',
                baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture-not-a-secret' }],
            models: [{ id: 'gpt-4.1', provider: 'fixture', modelId: 'gpt-4.1' }],
        };
        const session = await client.createSession({
            ...sessionConfig, availableTools: [], enableConfigDiscovery: false, skipCustomInstructions: true,
            onPermissionRequest: async () => ({ kind: 'denied-by-rules' }),
        });
        try {
            for (const stage of ['spam', 'duplicate', 'regression']) {
                const message = await session.sendAndWait({ prompt: `Assess ${stage}.`, responseSchema: responseSchema(stage) }, 20000);
                assert.deepEqual(JSON.parse(message.data.content), response());
                const format = requests.at(-1).response_format;
                assert.equal(format.type, 'json_schema');
                assert.equal(format.json_schema.strict, true);
                assert.deepEqual(format.json_schema.schema, responseSchema(stage));
            }
        } finally {
            await session.abort();
            await session.disconnect();
        }
        exerciseTools = true;
        const output = join(root, 'assessments');
        await assess(manifest(), { client, source: async (name, args) => name === 'read_candidate'
            ? snapshot().candidates[0] : name === 'load_issue' ? { ...issue, body: `${issue.body}\n${exactEvidence}` }
                : defaultSource(name, args), output,
        instructions: 'Assess only the requested stage using captured evidence.', sessionConfig, log: () => {} });
        const finding = assessmentReader(output, manifest())(42).decision;
        assert.equal(finding.checks, 'has-finding');
        assert.deepEqual(finding.duplicate, runtimeDuplicate);
        const toolRequest = requests.find(value => value.tools?.some(tool => tool.function?.name === 'read_candidate'));
        assert.ok(toolRequest, 'Runtime must expose only our explicit read-only tools');
        assert.deepEqual(toolRequest.tools.map(tool => tool.function.name).sort(), ['read_candidate', 'search_candidates']);
        await client.stop();
    });
