// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { attribution, authorize, context, postOnce, safeItem } from './github.mjs';

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const { repository, runUrl } = context();
const operation = process.argv[2];

if (operation === 'authorize') {
    await authorize(event, repository);
} else if (operation === 'publish') {
    const issue = await authorize(event, repository);
    const { report } = safeItem('publish_investigation');
    assert.ok(typeof report === 'string' && report.trim().length >= 40 && report.length <= 20000);
    assert.ok(!report.trimStart().startsWith('/issue-investigate'), 'Do not publish an executable bot command');
    await postOnce(repository, issue, `<!-- issue-investigation:${event.comment.id} -->`,
        report + attribution('issue-maintainer', runUrl));
} else {
    throw new Error('Usage: node investigate.mjs authorize|publish');
}
