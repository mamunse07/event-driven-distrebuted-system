import { describe, it, expect } from 'vitest';
import express from 'express';
import { initProcessMetrics, registry, startMetricsServer } from '../src/index.js';
import { requestContext } from '../../service-kit/src/http/request-context.js';

const quiet = { child() { return quiet; }, info() {}, warn() {}, error() {} };

describe('Part 29.3 metrics', () => {
  it('build_info, Node runtime metrics, and HTTP durations by route TEMPLATE on a separate /metrics port', async () => {
    initProcessMetrics({ service: 'order-service', version: '0.29.0' });
    const app = express();
    app.use(requestContext({ logger: quiet }));
    app.get('/orders/:id', (req, res) => res.json({ id: req.params.id }));
    const api = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    for (const id of ['ord_1', 'ord_2', 'ord_3']) await fetch(`http://127.0.0.1:${api.address().port}/orders/${id}`);
    await fetch(`http://127.0.0.1:${api.address().port}/nope`);
    const m = startMetricsServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => { m.once('listening', r); });
    const text = await (await fetch(`http://127.0.0.1:${m.address().port}/metrics`)).text();
    api.close(); m.close();
    expect(text).toContain('shopflow_build_info{version="0.29.0"');
    expect(text).toContain('service="order-service"');
    expect(text).toMatch(/nodejs_eventloop_lag_p99_seconds/);
    const count = text.split('\n').find((l) => l.startsWith('http_server_request_duration_seconds_count{') && l.includes('route="/orders/:id"'));
    expect(count).toContain('status_class="2xx"');
    expect(count).toContain('service="order-service"');
    expect(count.endsWith(' 3')).toBe(true);
    expect(text).toMatch(/route="unmatched",status_class="4xx"/);
    expect(text).not.toContain('ord_1');                          // ids never become label values
    expect(registry.contentType).toMatch(/text\/plain/);
  });
});
