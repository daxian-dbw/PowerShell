// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { api, context } from './github.mjs';
import { duplicateLabel, limits, validateManifest } from './monitor-contract.mjs';

async function sourceApi(path) {
    if (path.startsWith('/repos/')) {
        return api(path);
    }
    assert.ok(path.startsWith('/search/issues?'), 'Unsupported source API');
    const response = await fetch(`https://api.github.com${path}`, {
        redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28' },
    });
    assert.ok(response.ok, `GitHub search failed (HTTP ${response.status})`);
    return response.json();
}

export async function captureIssue(repository, number, request = api) {
    const path = `/repos/${repository}/issues/${number}`;
    const issue = await request(path);
    assert.ok(issue.number === number && !issue.pull_request, 'Expected an issue, not a PR');
    const lastPage = Math.max(1, Math.ceil(issue.comments / 50));
    const previous = lastPage > 1 ? await request(`${path}/comments?per_page=50&page=${lastPage - 1}`) : [];
    const last = await request(`${path}/comments?per_page=50&page=${lastPage}`);
    const captured = {
        number, title: issue.title, body: issue.body ?? null, state: issue.state,
        created_at: issue.created_at, updated_at: issue.updated_at,
        labels: issue.labels.map(label => ({ name: label.name ?? label })),
        comments: [...previous, ...last].slice(-50).map(comment => ({
            id: comment.id, body: comment.body ?? '', user: comment.user,
            created_at: comment.created_at, updated_at: comment.updated_at,
        })),
        discussionTruncated: issue.comments > 50,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(captured, null, 2)) <= (limits.snapshot - 32768) / 6,
        'Issue discussion exceeds source-size limit');
    return captured;
}

export async function knownDuplicate(repository, issue, request = api) {
    if (duplicateLabel(issue)) {
        return true;
    }
    for (const comment of issue.comments) {
        if (comment.user?.login === 'github-actions[bot]'
            && comment.body.includes('<!-- issue-monitor:duplicate:v1 -->')) {
            return true;
        }
        // Only explicit resolution statements qualify, not speculation or reporter claims.
        const confirmation = /^(?:this (?:issue|report) is (?:a )?)?duplicate of (?:#[1-9]\d*|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*)[.!]?\s*$/i;
        if (comment.user?.type === 'User' && confirmation.test(comment.body.trim().split(/\r?\n/, 1)[0])) {
            const permission = await request(`/repos/${repository}/collaborators/${encodeURIComponent(comment.user.login)}/permission`);
            if (['admin', 'maintain', 'write'].includes(permission.permission)) {
                return true;
            }
        }
    }
    return false;
}

export function sourceService(manifest, request = sourceApi) {
    const loaded = new Map();
    const budgets = new Map();
    return async (name, args) => {
        assert.ok(args && Number.isSafeInteger(args.issue), 'Issue identity is required');
        const entry = manifest.issues.find(item => item.number === args.issue);
        assert.ok(entry, 'Issue outside intake manifest');
        const repository = manifest.repository;
        if (name === 'load_issue') {
            assert.deepEqual(Object.keys(args).sort(), ['issue']);
            assert.ok(!loaded.has(args.issue), 'Issue already loaded');
            const issue = await captureIssue(repository, args.issue, request);
            assert.equal(issue.created_at, entry.created_at);
            loaded.clear();
            budgets.clear();
            loaded.set(args.issue, issue);
            budgets.set(args.issue, { searches: 0, reads: 0 });
            return issue;
        }
        const issue = loaded.get(args.issue);
        assert.ok(issue, 'Load the current issue first');
        if (name === 'known_duplicate') {
            assert.deepEqual(Object.keys(args).sort(), ['issue']);
            return { known: await knownDuplicate(repository, issue, request) };
        }
        if (name === 'search_candidates') {
            assert.deepEqual(Object.keys(args).sort(), ['issue', 'terms']);
            assert.ok(typeof args.terms === 'string' && args.terms.trim() && args.terms.length <= 300);
            assert.ok(++budgets.get(args.issue).searches <= 4, 'Duplicate search budget exceeded');
            const query = `repo:${repository} is:issue created:>=${manifest.duplicateSince.slice(0, 10)} `
                + `created:<=${entry.created_at.slice(0, 10)} ${args.terms}`;
            const result = await request(`/search/issues?q=${encodeURIComponent(query)}&per_page=20&sort=created&order=desc`);
            assert.ok(Array.isArray(result.items) && !result.incomplete_results && result.total_count <= 20,
                'Duplicate search is incomplete; narrow the search before concluding no match');
            return result.items.filter(item => !item.pull_request
                && item.repository_url === `https://api.github.com/repos/${repository}`
                && item.number < args.issue && Date.parse(item.created_at) >= Date.parse(manifest.duplicateSince)
                && Date.parse(item.created_at) < Date.parse(entry.created_at))
                .map(item => ({ number: item.number, title: item.title, body: item.body, created_at: item.created_at }));
        }
        assert.equal(name, 'read_candidate', 'Unknown source operation');
        assert.deepEqual(Object.keys(args).sort(), ['issue', 'target']);
        assert.ok(Number.isSafeInteger(args.target) && args.target > 0 && args.target < args.issue);
        assert.ok(++budgets.get(args.issue).reads <= 5, 'Duplicate candidate read budget exceeded');
        const candidate = await captureIssue(repository, args.target, request);
        assert.ok(Date.parse(candidate.created_at) >= Date.parse(manifest.duplicateSince)
            && Date.parse(candidate.created_at) < Date.parse(entry.created_at), 'Candidate outside duplicate window');
        return candidate;
    };
}

async function main() {
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const expected = { ...context(), runId: process.env.GITHUB_RUN_ID };
    const manifest = validateManifest(JSON.parse(readFileSync(process.argv[2], 'utf8')), expected);
    const service = sourceService(manifest);
    const server = new Server({ name: 'issue-monitor-source', version: '1.0.0' }, { capabilities: { tools: {} } });
    const issue = { type: 'integer', minimum: 1 };
    const definitions = {
        load_issue: { issue },
        known_duplicate: { issue },
        search_candidates: { issue, terms: { type: 'string', maxLength: 300 } },
        read_candidate: { issue, target: issue },
    };
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Object.entries(definitions).map(([name, properties]) => ({
        name, description: `Read-only monitor source operation: ${name}`,
        inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    })) }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        try {
            const value = await service(request.params.name, request.params.arguments);
            return { content: [{ type: 'text', text: JSON.stringify(value) }] };
        } catch (error) {
            console.error(`Monitor source operation failed: ${error.message}`);
            return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
    });
    await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
