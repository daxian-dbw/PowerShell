// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';

export async function sendTeams(payload, webhook, send = fetch) {
    const body = JSON.stringify(payload);
    let url;
    try {
        url = new URL(webhook);
    } catch {
        throw new Error('TEAMS_WEBHOOK_URL is not a valid Teams Workflows URL');
    }

    assert.ok(url.protocol === 'https:' && !url.username && !url.password
        && (url.hostname.endsWith('.logic.azure.com') || url.hostname.endsWith('.api.powerplatform.com')),
    'Expected a Teams Workflows HTTPS endpoint');
    let response;
    try {
        response = await send(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(15000),
            headers: { 'Content-Type': 'application/json' },
            body,
        });
    } catch {
        // Do not surface the secret webhook URL in a fetch exception.
        throw new Error('Teams delivery failed; inspect the Teams workflow and network configuration');
    }

    assert.ok(response.ok, `Teams delivery failed (HTTP ${response.status})`);
}
