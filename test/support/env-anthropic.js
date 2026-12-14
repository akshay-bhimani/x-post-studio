// Starts a local fake Anthropic Messages API and points the SDK at it (import right after ./env.js).
import http from 'node:http';
import { config } from '../../src/config.js';

export const fake = { requests: [], responses: [] };
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    fake.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    const next = fake.responses.shift() || { stop_reason: 'end_turn', text: '{}' };
    res.writeHead(next.status || 200, { 'content-type': 'application/json', 'request-id': 'req_test' });
    res.end(JSON.stringify(next.status && next.status !== 200 ? { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } : {
      id: 'msg_test', type: 'message', role: 'assistant', model: req.headers['x-model'] || 'claude-opus-5-5',
      content: [{ type: 'text', text: next.text }], stop_reason: next.stop_reason, stop_details: next.stop_details || null,
      usage: { input_tokens: 1200, output_tokens: 400 },
    }));
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
export const closeFake = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
Object.assign(process.env, {
  PLANNER_MODE: 'anthropic',
  ANTHROPIC_API_KEY: 'sk-ant-test-00000000000000000000',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${srv.address().port}`,
  ANTHROPIC_MODEL: 'claude-opus-5-5',
  MAX_MODEL_CALLS_PER_RUN: '3',
});
// Modules loaded alongside this one may already have read config; set it directly too.
Object.assign(config, { plannerMode: 'anthropic', anthropicApiKey: process.env.ANTHROPIC_API_KEY, anthropicModel: 'claude-opus-5-5', maxModelCallsPerRun: 3 });
