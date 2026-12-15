// The bundled adapter serves model catalogs for profiles routed through it, using the same
// upstream credentials and ChatGPT subscription auth as inference.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from '../runtime/proxy/server.mjs';

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const upstream = http.createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer profile-key');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-model', name: 'Mock Model' }] }));
});
const upstreamPort = await listen(upstream);
const proxy = createServer({ port: 0, upstreams: { mock: { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, protocol: 'chat' } } });
const proxyPort = await listen(proxy);
try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/mock/models`, {
        headers: { authorization: 'Bearer profile-key' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { available: true, models: [{ id: 'mock-model', name: 'Mock Model' }] });
    const unknown = await fetch(`http://127.0.0.1:${proxyPort}/missing/models`);
    assert.equal(unknown.status, 404);
    console.log('model proxy catalog tests passed');
} finally {
    proxy.close();
    upstream.close();
}
