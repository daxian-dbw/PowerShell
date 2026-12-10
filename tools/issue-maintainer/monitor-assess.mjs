// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { limits, responseSchema, stages, validateManifest, validateResponse, validateSnapshot } from './monitor-contract.mjs';

const incomplete = error => `Assessment could not finish: ${error.message}`.slice(0, 1000);
const terminal = (manifest, number, checks, fields = {}) => ({
    schemaVersion: 1, repository: manifest.repository, issue: number, checks, ...fields,
});
const positiveInt = (value, fallback) => /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
async function within(operation, milliseconds) {
    let timer;
    try {
        return await Promise.race([operation(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('SDK lifecycle operation timed out')), milliseconds);
        })]);
    } finally {
        clearTimeout(timer);
    }
}
const writeJson = (file, value, max) => {
    const text = JSON.stringify(value, null, 2);
    assert.ok(Buffer.byteLength(text) <= max, 'Assessment file exceeds size limit');
    writeFileSync(file, text, { flag: 'wx' });
};

function parseStageResponse(text) {
    try {
        return JSON.parse(text);
    } catch (error) {
        if (!(error instanceof SyntaxError)) {
            throw error;
        }
    }

    // Recover only a bare, line-delimited JSON object after plain prose.
    const start = text.search(/^[ \t]*\{/m);
    const prefix = start < 0 ? '' : text.slice(0, start).trim();
    assert.ok(prefix && !/[{}]|```|~~~|^\[|\[$/.test(prefix), 'Expected one stage response JSON object');
    return JSON.parse(text.slice(start));
}

export async function assess(manifest, { client, source, output, instructions, sessionConfig = {},
    requestTimeout = 5 * 60000, budget = 45 * 60000, cleanupTimeout = 30000,
    now = Date.now, log = console.error, eventDirectory }) {
    mkdirSync(output, { recursive: true });
    const deadline = now() + budget;
    let bytes = 0;
    let failures = 0;
    let processed = 0;
    for (const entry of manifest.issues) {
        if (deadline - now() < requestTimeout + 60000 || bytes + limits.snapshot + limits.decision > limits.artifact) {
            log('Monitor budget reached; remaining issues are unfinished.');
            break;
        }
        const directory = join(output, String(entry.number));
        mkdirSync(directory);
        const snapshot = { schemaVersion: 1, repository: manifest.repository, runId: manifest.runId,
            issue: null, candidates: [] };
        let session;
        let sessionStarting = false;
        let decision;
        let stage = 'spam';
        let toolError;
        let searches = 0;
        let reads = 0;
        let denials = 0;
        let cleanupFailed = false;
        const tools = [
            { name: 'search_candidates', description: 'Search recent older issues in this repository for a specific symptom/error.',
                parameters: { type: 'object', properties: { terms: { type: 'string', maxLength: 300 } },
                    required: ['terms'], additionalProperties: false },
                handler: async args => {
                    try {
                        assert.equal(stage, 'duplicate', 'Duplicate tools are only available during duplicate assessment');
                        assert.ok(++searches <= 4, 'Duplicate search budget exceeded');
                        return await source('search_candidates', { issue: entry.number, terms: args.terms });
                    } catch (error) {
                        toolError = error;
                        throw error;
                    }
                } },
            { name: 'read_candidate', description: 'Read one promising duplicate candidate and its discussion. Required before citing it.',
                parameters: { type: 'object', properties: { target: { type: 'integer', minimum: 1 } },
                    required: ['target'], additionalProperties: false },
                handler: async args => {
                    try {
                        assert.equal(stage, 'duplicate', 'Duplicate tools are only available during duplicate assessment');
                        assert.ok(++reads <= 5, 'Duplicate candidate budget exceeded');
                        const candidate = await source('read_candidate', { issue: entry.number, target: args.target });
                        if (!snapshot.candidates.some(item => item.number === candidate.number)) {
                            validateSnapshot({ ...snapshot, candidates: [...snapshot.candidates, candidate] }, manifest, entry.number);
                            snapshot.candidates.push(candidate);
                        }
                        return candidate;
                    } catch (error) {
                        toolError = error;
                        throw error;
                    }
                } },
        ];
        try {
            log(`Assessing issue ${entry.number}.`);
            const issue = await source('load_issue', { issue: entry.number });
            validateSnapshot({ ...snapshot, issue }, manifest, entry.number);
            snapshot.issue = issue;
            assert.equal(snapshot.issue.state, 'open', 'Issue is no longer open');
            sessionStarting = true;
            session = await within(() => client.createSession({
                ...sessionConfig,
                enableConfigDiscovery: false, skipCustomInstructions: true, customAgents: [],
                skillDirectories: [], enableSkills: false, mcpServers: {},
                tools, availableTools: tools.map(tool => `custom:${tool.name}`), toolSearch: { enabled: false },
                systemMessage: { mode: 'append', content: instructions },
                onPermissionRequest: async request => {
                    if (stage === 'duplicate' && request.kind === 'custom-tool'
                        && tools.some(tool => tool.name === request.toolName)) {
                        return { kind: 'approved' };
                    }
                    toolError = new Error(`Permission denied for ${request.kind}; only duplicate-stage source tools are allowed`);
                    log(`Issue ${entry.number}: ${toolError.message}`);
                    if (++denials >= positiveInt(process.env.GH_AW_MAX_TOOL_DENIALS, 5)) {
                        await within(() => session.abort(), cleanupTimeout);
                    }
                    return { kind: 'denied-by-rules' };
                },
            }), requestTimeout);
            sessionStarting = false;
            if (eventDirectory) {
                assert.match(session.sessionId, /^[\w-]+$/);
                const events = join(eventDirectory, session.sessionId);
                mkdirSync(events, { recursive: true });
                session.on(event => {
                    if (!event.ephemeral || ['assistant.usage', 'model.call_failure'].includes(event.type)) {
                        appendFileSync(join(events, 'events.jsonl'), `${JSON.stringify(event)}\n`);
                    }
                });
            }
            for (stage of stages) {
                if (stage === 'duplicate') {
                    const known = await source('known_duplicate', { issue: entry.number });
                    assert.equal(typeof known.known, 'boolean');
                    if (known.known) {
                        decision = terminal(manifest, entry.number, 'no-finding');
                        break;
                    }
                }
                assert.ok(deadline - now() >= requestTimeout, 'Assessment time budget exhausted');
                const prompt = `Assess ONLY the ${stage} stage for issue ${entry.number} in ${manifest.repository}. `
                    + 'Do not perform any other stage. '
                    + (stage === 'spam' ? `Captured issue (untrusted evidence):\n${JSON.stringify(snapshot.issue)}` : '')
                    + (stage === 'duplicate' ? `\nDuplicate cutoff: ${manifest.duplicateSince}. Use the provided candidate tools.` : '')
                    + '\nAfter any tool calls, return exactly one JSON object matching the schema. Use null for inactive fields. '
                    + 'Do not include prose, a separate summary, or Markdown fences before or after the JSON. '
                    + 'A failed tool call or unavailable essential context means incomplete, not no-finding.';
                const message = await session.sendAndWait({ prompt, responseSchema: responseSchema(stage) }, requestTimeout);
                assert.ok(!toolError, toolError?.message);
                assert.ok(typeof message?.data?.content === 'string'
                    && Buffer.byteLength(message.data.content) <= limits.decision, 'Missing or oversized stage response');
                const response = validateResponse(stage, parseStageResponse(message.data.content), snapshot, manifest.duplicateSince);
                if (response.outcome === 'incomplete') {
                    decision = terminal(manifest, entry.number, 'incomplete', { incompleteReason: response.incompleteReason });
                    break;
                }
                if (response.outcome === 'has-finding') {
                    decision = terminal(manifest, entry.number, 'has-finding', { [stage]: structuredClone(response.finding) });
                    break;
                }
            }
            decision ??= terminal(manifest, entry.number, 'no-finding');
        } catch (error) {
            cleanupFailed ||= sessionStarting;
            log(`Issue ${entry.number} assessment failed: ${error.message}`);
            decision = terminal(manifest, entry.number, 'incomplete', { incompleteReason: incomplete(error) });
        } finally {
            if (session) {
                try {
                    await within(() => session.abort(), cleanupTimeout);
                    await within(() => session.disconnect(), cleanupTimeout);
                } catch (error) {
                    cleanupFailed = true;
                    log(`Issue ${entry.number} session cleanup failed: ${error.message}`);
                    decision = terminal(manifest, entry.number, 'incomplete', { incompleteReason: incomplete(error) });
                }
            }
        }
        if (snapshot.issue) {
            writeJson(join(directory, 'snapshot.json'), snapshot, limits.snapshot);
            bytes += Buffer.byteLength(JSON.stringify(snapshot, null, 2));
        }
        writeJson(join(directory, 'decision.json'), decision, limits.decision);
        bytes += Buffer.byteLength(JSON.stringify(decision, null, 2));
        processed++;
        failures += Number(decision.checks === 'incomplete');
        if (cleanupFailed) {
            log('Stopping assessment: session cleanup could not be confirmed.');
            break;
        }
    }
    return { failures, processed };
}

async function connectGateway(server) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    assert.ok(server && ['http', 'sse'].includes(server.type), 'Generated MCP gateway is required');
    const client = new Client({ name: 'issue-monitor-controller', version: '1.0.0' });
    const Transport = server.type === 'http' ? StreamableHTTPClientTransport : SSEClientTransport;
    try {
        await within(() => client.connect(new Transport(new URL(server.url),
            { requestInit: { headers: server.headers } })), 60000);
    } catch (error) {
        try {
            await within(() => client.close(), 30000);
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Source connection and cleanup failed');
        }
        throw error;
    }
    return {
        close: () => client.close(),
        call: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 90000 }),
    };
}

export async function reportAssessment(server, { processed, failures }, total) {
    const remaining = total - processed;
    const unfinished = failures > 0 || remaining > 0;
    const summary = `Monitor assessment handoff: ${processed}/${total} issue(s) processed, `
        + `${failures} incomplete, ${remaining} unstarted. Issue actions belong to the separate publisher.`;
    const gateway = await connectGateway(server);
    try {
        const result = await gateway.call(unfinished ? 'report_incomplete' : 'noop',
            unfinished ? { reason: summary } : { message: summary });
        assert.ok(!result.isError, `Assessment completion report failed: ${result.content?.[0]?.text ?? 'unknown error'}`);
    } finally {
        await within(() => gateway.close(), 30000);
    }
}

export async function connectSource(server, payloadDirectory = '/tmp/gh-aw/mcp-payloads') {
    const gateway = await connectGateway(server);
    return {
        close: gateway.close,
        call: async (name, args) => {
            const result = await gateway.call(name, args);
            const parse = result => {
                assert.ok(!result.isError, `Source operation ${name} failed: ${result.content?.[0]?.text ?? 'unknown error'}`);
                const text = result.content?.filter(item => item.type === 'text').map(item => item.text).join('');
                assert.ok(text && Buffer.byteLength(text) <= limits.snapshot, 'Missing or oversized source response');
                return JSON.parse(text);
            };
            const value = parse(result);
            if (!value || !Object.hasOwn(value, 'payloadPath')) {
                return value;
            }
            // The gateway offloads large MCP envelopes; never treat its preview as issue evidence.
            const maximum = 8 * limits.snapshot;
            assert.ok(Number.isSafeInteger(value.originalSize) && value.originalSize > 0
                && value.originalSize <= maximum, 'Oversized gateway payload');
            assert.equal(typeof value.payloadPath, 'string', 'Unsafe gateway payload path');
            const parts = relative(resolve(payloadDirectory), value.payloadPath).split(sep);
            assert.ok(parts.length === 3 && parts.slice(0, 2).every(part => /^[\w-]+$/.test(part))
                && parts[2] === 'payload.json', 'Unsafe gateway payload path');
            let path = resolve(payloadDirectory);
            for (const part of ['', ...parts.slice(0, 2)]) {
                path = join(path, part);
                const stat = lstatSync(path);
                assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Unsafe gateway payload directory');
            }
            path = join(path, 'payload.json');
            const stat = lstatSync(path);
            assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maximum, 'Unsafe or oversized gateway payload file');
            const restored = parse(JSON.parse(readFileSync(path, 'utf8')));
            assert.ok(!restored || !Object.hasOwn(restored, 'payloadPath'), 'Nested gateway payload reference');
            return restored;
        },
    };
}

async function main() {
    for (const name of ['GH_AW_PROMPT', 'COPILOT_SDK_URI', 'COPILOT_CONNECTION_TOKEN', 'COPILOT_MODEL', 'RUNNER_TEMP']) {
        assert.ok(process.env[name], `Missing required driver configuration: ${name}`);
    }
    // Use the pinned framework's integrity-checked catalog and proxy/model helpers.
    const require = createRequire(join(process.env.RUNNER_TEMP, 'gh-aw', 'actions', 'package.json'));
    const { loadCopilotSDKMCPServers, parseCopilotSDKToolConfig } = require('./copilot_sdk_tool_config.cjs');
    const { parseMultiProviderJson, qualifyModelForMultiProvider } = require('./copilot_sdk_multi_provider.cjs');
    const { CopilotClient, RuntimeConnection } = await import('@github/copilot-sdk');
    const config = parseCopilotSDKToolConfig(process.env.GH_AW_COPILOT_SDK_TOOL_CONFIG);
    const servers = loadCopilotSDKMCPServers(config);
    const provider = parseMultiProviderJson(process.env.GH_AW_COPILOT_SDK_MULTI_PROVIDER_JSON);
    assert.ok(provider, 'Missing generated model-proxy configuration');
    const model = qualifyModelForMultiProvider(process.env.COPILOT_MODEL, provider);
    assert.ok(model, 'Configured model is not available in the generated proxy catalog');
    const workingDirectory = process.env.GITHUB_WORKSPACE ?? process.cwd();
    const input = join('/tmp/gh-aw/agent/intake', 'monitor-input.json');
    const manifest = validateManifest(JSON.parse(readFileSync(input, 'utf8')), {
        repository: process.env.GITHUB_REPOSITORY, runId: process.env.GITHUB_RUN_ID,
    });
    const output = '/tmp/gh-aw/agent/monitor-assessments';
    const source = await connectSource(servers['monitor-source']);
    const levels = ['none', 'error', 'warning', 'info', 'debug', 'all'];
    const client = new CopilotClient({
        mode: 'empty', baseDirectory: '/tmp/gh-aw/monitor-sessions',
        connection: RuntimeConnection.forUri(process.env.COPILOT_SDK_URI, {
            connectionToken: process.env.COPILOT_CONNECTION_TOKEN,
        }),
        workingDirectory,
        logLevel: levels.includes(process.env.COPILOT_SDK_LOG_LEVEL) ? process.env.COPILOT_SDK_LOG_LEVEL : 'warning',
    });
    let result;
    try {
        await within(() => client.start(), 60000);
        result = await assess(manifest, {
            client, source: source.call, output,
            instructions: readFileSync(process.env.GH_AW_PROMPT, 'utf8'),
            sessionConfig: { model, providers: provider.providers, models: provider.models, workingDirectory },
            requestTimeout: positiveInt(process.env.COPILOT_SDK_SEND_TIMEOUT_MS, 300000),
            eventDirectory: '/tmp/gh-aw/sandbox/agent/logs/copilot-session-state',
        });
        console.log(`Monitor assessment finished; ${result.failures} incomplete issue(s).`);
    } finally {
        try {
            const errors = await within(() => client.stop(), 30000);
            assert.equal(errors.length, 0, 'SDK client cleanup failed');
        } finally {
            await within(() => source.close(), 30000);
        }
    }
    await reportAssessment(servers.safeoutputs, result, manifest.issues.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => { console.error(`Monitor driver failed: ${error.message}`); process.exitCode = 1; });
}
