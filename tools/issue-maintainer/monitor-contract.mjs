// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';

export const stages = ['spam', 'duplicate', 'regression'];
export const limits = { decision: 32 * 1024, snapshot: 4 * 1024 * 1024, artifact: 64 * 1024 * 1024 };
export const sourceText = issue => [issue.title, issue.body ?? '', ...issue.comments.map(comment => comment.body ?? '')].join('\n\n');
export const duplicateLabel = issue => issue.labels.some(label => (label.name ?? label) === 'Resolution-Duplicate');

export function exactKeys(value, required, optional = []) {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Expected an object');
    assert.ok(required.every(key => Object.hasOwn(value, key)), `Required fields: ${required.join(', ')}`);
    assert.ok(Object.keys(value).every(key => [...required, ...optional].includes(key)), 'Unexpected fields');
}

export function boundedText(value) {
    assert.ok(typeof value === 'string' && value.trim().length >= 12 && value.length <= 1000,
        'Expected 12-1000 characters of explanation or evidence');
}

export function quote(value, source) {
    boundedText(value);
    assert.ok(source.includes(value), 'Evidence must be an exact quote from captured discussion');
}

const stringSchema = { type: 'string', minLength: 12, maxLength: 1000 };
const objectSchema = properties => ({ type: 'object', properties,
    required: Object.keys(properties), additionalProperties: false });
const findingSchemas = {
    spam: objectSchema({ reason: stringSchema, evidence: stringSchema }),
    duplicate: objectSchema({ summary: stringSchema, matches: { type: 'array', minItems: 1, maxItems: 3,
        items: objectSchema({ issue: { type: 'integer', minimum: 1 }, reason: stringSchema,
            issueEvidence: stringSchema, targetEvidence: stringSchema }) } }),
    regression: objectSchema({ summary: stringSchema, evidence: stringSchema,
        versions: { type: 'array', maxItems: 2, items: { type: 'string', enum: ['7.6', '7.7'] } } }),
};

// Strict providers require all root properties; inactive stage fields are null.
export function responseSchema(stage) {
    assert.ok(stages.includes(stage), 'Unknown assessment stage');
    return objectSchema({
        outcome: { type: 'string', enum: ['has-finding', 'no-finding', 'incomplete'] },
        finding: { anyOf: [findingSchemas[stage], { type: 'null' }] },
        incompleteReason: { anyOf: [stringSchema, { type: 'null' }] },
    });
}

export function validateFinding(stage, finding, snapshot, duplicateSince) {
    const source = sourceText(snapshot.issue);
    if (stage === 'spam') {
        exactKeys(finding, ['reason', 'evidence']);
        boundedText(finding.reason);
        quote(finding.evidence, source);
    } else if (stage === 'duplicate') {
        exactKeys(finding, ['summary', 'matches']);
        boundedText(finding.summary);
        assert.ok(Array.isArray(finding.matches) && finding.matches.length >= 1 && finding.matches.length <= 3,
            'Expected one to three duplicate matches');
        const seen = new Set();
        for (const match of finding.matches) {
            exactKeys(match, ['issue', 'reason', 'issueEvidence', 'targetEvidence']);
            assert.ok(Number.isSafeInteger(match.issue) && match.issue < snapshot.issue.number && !seen.has(match.issue),
                'Duplicate candidates must be distinct older issues');
            seen.add(match.issue);
            boundedText(match.reason);
            quote(match.issueEvidence, source);
            const target = snapshot.candidates.find(item => item.number === match.issue);
            assert.ok(target && !target.pull_request && Date.parse(target.created_at) >= Date.parse(duplicateSince)
                && Date.parse(target.created_at) < Date.parse(snapshot.issue.created_at),
            'Duplicate target is outside the duplicate search window or was not captured');
            quote(match.targetEvidence, sourceText(target));
        }
    } else {
        assert.equal(stage, 'regression');
        exactKeys(finding, ['summary', 'evidence', 'versions']);
        boundedText(finding.summary);
        quote(finding.evidence, source);
        assert.ok(Array.isArray(finding.versions) && finding.versions.length <= 2
            && new Set(finding.versions).size === finding.versions.length, 'Invalid regression families');
        for (const version of finding.versions) {
            assert.ok(['7.6', '7.7'].includes(version), 'Unsupported regression family');
            assert.ok(new RegExp(`\\bv?${version.replace('.', '\\.')}\\b`, 'i').test(source),
                'An affected version must occur in the reported discussion');
        }
    }
}

export function validateResponse(stage, response, snapshot, duplicateSince) {
    exactKeys(response, ['outcome', 'finding', 'incompleteReason']);
    assert.ok(['has-finding', 'no-finding', 'incomplete'].includes(response.outcome), 'Invalid stage outcome');
    if (response.outcome === 'has-finding') {
        assert.equal(response.incompleteReason, null);
        validateFinding(stage, response.finding, snapshot, duplicateSince);
    } else {
        assert.equal(response.finding, null);
        if (response.outcome === 'incomplete') {
            boundedText(response.incompleteReason);
        } else {
            assert.equal(response.incompleteReason, null);
        }
    }
    return response;
}

export function validateManifest(manifest, expected) {
    exactKeys(manifest, ['schemaVersion', 'repository', 'runId', 'startedAt', 'window', 'duplicateSince', 'issues']);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.repository, expected.repository, 'Manifest repository mismatch');
    assert.equal(manifest.runId, expected.runId, 'Manifest run mismatch');
    assert.ok(Number.isFinite(Date.parse(manifest.startedAt)) && Number.isFinite(Date.parse(manifest.duplicateSince)));
    exactKeys(manifest.window, ['since', 'until']);
    assert.ok(Date.parse(manifest.window.since) <= Date.parse(manifest.window.until), 'Invalid manifest window');
    assert.ok(Array.isArray(manifest.issues));
    const seen = new Set();
    for (const issue of manifest.issues) {
        exactKeys(issue, ['number', 'created_at']);
        assert.ok(Number.isSafeInteger(issue.number) && issue.number > 0 && !seen.has(issue.number),
            'Unknown or repeated manifest issue');
        seen.add(issue.number);
        assert.ok(Date.parse(issue.created_at) >= Date.parse(manifest.window.since)
            && Date.parse(issue.created_at) <= Date.parse(manifest.window.until), 'Issue outside manifest window');
    }
    const ordered = [...manifest.issues].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.number - a.number);
    assert.deepEqual(manifest.issues, ordered, 'Manifest must be newest first');
    return manifest;
}

export function validateSnapshot(snapshot, manifest, number) {
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot, null, 2)) <= limits.snapshot, 'Snapshot exceeds 4 MiB');
    exactKeys(snapshot, ['schemaVersion', 'repository', 'runId', 'issue', 'candidates']);
    assert.equal(snapshot.schemaVersion, 1);
    assert.equal(snapshot.repository, manifest.repository);
    assert.equal(snapshot.runId, manifest.runId);
    assert.equal(snapshot.issue.number, number);
    const entry = manifest.issues.find(item => item.number === number);
    assert.ok(entry, 'Issue outside manifest');
    assert.equal(snapshot.issue.created_at, entry.created_at);
    assert.ok(Array.isArray(snapshot.candidates) && snapshot.candidates.length <= 5);
    for (const issue of [snapshot.issue, ...snapshot.candidates]) {
        assert.ok(Number.isSafeInteger(issue.number) && issue.number > 0 && !issue.pull_request);
        assert.ok(typeof issue.title === 'string' && (issue.body === null || typeof issue.body === 'string'));
        assert.ok(Array.isArray(issue.labels) && Array.isArray(issue.comments) && issue.comments.length <= 50);
        assert.equal(typeof issue.discussionTruncated, 'boolean');
        for (const comment of issue.comments) {
            assert.ok(Number.isSafeInteger(comment.id) && typeof comment.body === 'string');
        }
    }
    assert.equal(new Set(snapshot.candidates.map(item => item.number)).size, snapshot.candidates.length);
    return snapshot;
}

export function validateDecision(decision, manifest, snapshot) {
    exactKeys(decision, ['schemaVersion', 'repository', 'issue', 'checks'],
        ['incompleteReason', ...stages]);
    assert.equal(decision.schemaVersion, 1);
    assert.equal(decision.repository, manifest.repository);
    assert.ok(manifest.issues.some(item => item.number === decision.issue), 'Issue outside manifest');
    assert.ok(['has-finding', 'no-finding', 'incomplete'].includes(decision.checks), 'Invalid checks status');
    const findings = stages.filter(stage => Object.hasOwn(decision, stage));
    if (decision.checks === 'incomplete') {
        boundedText(decision.incompleteReason);
        assert.equal(findings.length, 0, 'Incomplete decisions cannot contain findings');
    } else {
        assert.ok(!Object.hasOwn(decision, 'incompleteReason'));
        assert.equal(findings.length, decision.checks === 'has-finding' ? 1 : 0, 'Finding/status mismatch');
        validateSnapshot(snapshot, manifest, decision.issue);
        if (findings.length) {
            validateFinding(findings[0], decision[findings[0]], snapshot, manifest.duplicateSince);
        }
    }
    return decision;
}
