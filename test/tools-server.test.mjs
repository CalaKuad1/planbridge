// Integration tests for client tools: the real server against the fake `claude`
// CLI (test/fixtures/fake-claude.mjs). "PLAN={json}" in a user message makes the
// fake CLI return that JSON as the tool plan.
import './setup.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
Object.assign(process.env, {
  CLAUDE_BIN: path.join(here, 'fixtures', 'fake-claude.mjs'),
  CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pb-claude-')),
  PLANBRIDGE_PORT: '0',
  PLANBRIDGE_API_KEY: 'pb-test-key',
  RATE_LIMIT_PER_MIN: '1000',
  WARM_POOL: '0',
  DEFAULT_SYSTEM_PROMPT: 'DEFAULT PROMPT',
});

const { startServer } = await import('../src/server.js');
const { shutdown } = await import('../src/claude.js');
const server = await startServer({ quiet: true });
const BASE = `http://127.0.0.1:${server.address().port}`;
after(() => {
  server.closeAllConnections();
  server.close();
  shutdown();
});

const H = { Authorization: 'Bearer pb-test-key', 'Content-Type': 'application/json' };
const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
const chat = async (body) => (await post('/v1/chat/completions', { model: 'haiku', ...body })).json();
const messages = async (body) => (await post('/v1/messages', { model: 'haiku', max_tokens: 100, ...body })).json();
const sseEvents = (text) =>
  text.split('\n\n').map((b) => b.trim()).filter(Boolean).map((b) => {
    const data = /^data: (.*)$/m.exec(b)?.[1];
    return { event: /^event: (.*)$/m.exec(b)?.[1], data: data === '[DONE]' ? data : JSON.parse(data) };
  });
const plan = (p) => `Draw it. PLAN=${JSON.stringify(p)}`;

const draw = { name: 'draw', description: 'Draw text on the page.', input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
const erase = { name: 'erase', description: 'Erase the page.', input_schema: { type: 'object', properties: {} } };
const oDraw = { type: 'function', function: { name: 'draw', description: draw.description, parameters: draw.input_schema } };
const oErase = { type: 'function', function: { name: 'erase', description: erase.description, parameters: erase.input_schema } };
const one = { calls: [{ name: 'draw', input: { text: '4' } }] };
const two = { text: 'Clearing first.', calls: [{ name: 'erase', input: {} }, { name: 'draw', input: { text: '4' } }] };

// ---------------------------------------------------------------- Anthropic

test('messages: tool_choice any -> tool_use block, stop_reason tool_use', async () => {
  const j = await messages({ tools: [draw], tool_choice: { type: 'any' }, messages: [{ role: 'user', content: plan(one) }] });
  assert.equal(j.stop_reason, 'tool_use');
  assert.equal(j.content.length, 1);
  const [b] = j.content;
  assert.equal(b.type, 'tool_use');
  assert.match(b.id, /^toolu_[0-9a-f]{24}$/);
  assert.equal(b.name, 'draw');
  assert.deepEqual(b.input, { text: '4' });
});

test('messages: text and parallel calls -> text block, then tool_use blocks', async () => {
  const j = await messages({ tools: [draw, erase], messages: [{ role: 'user', content: plan(two) }] });
  assert.deepEqual(j.content.map((b) => b.type), ['text', 'tool_use', 'tool_use']);
  assert.equal(j.content[0].text, 'Clearing first.');
  assert.deepEqual(j.content.slice(1).map((b) => b.name), ['erase', 'draw']);
  assert.notEqual(j.content[1].id, j.content[2].id);
  assert.equal(j.stop_reason, 'tool_use');
});

test('messages: auto with no call -> text and end_turn (not the CLI stop_reason tool_use)', async () => {
  const j = await messages({ tools: [draw], tool_choice: { type: 'auto' }, messages: [{ role: 'user', content: 'hello' }] });
  assert.deepEqual(j.content, [{ type: 'text', text: 'echo: hello' }]);
  assert.equal(j.stop_reason, 'end_turn');
});

test('messages: the CLI gets the tool schema and prompt, and still no tools of its own', async () => {
  const j = await messages({ tools: [draw], tool_choice: { type: 'tool', name: 'draw' }, messages: [{ role: 'user', content: 'ARGS?' }] });
  const argv = JSON.parse(j.content[0].text);
  const at = (f) => argv[argv.indexOf(f) + 1];
  assert.equal(at('--tools'), '');
  const schema = JSON.parse(at('--json-schema'));
  assert.equal(schema.properties.calls.minItems, 1);
  assert.deepEqual(schema.properties.calls.items.anyOf.map((s) => s.properties.name.const), ['draw']);

  const s = await messages({ system: 'Be brief.', tools: [draw], messages: [{ role: 'user', content: 'SYSTEM?' }] });
  assert.match(s.content[0].text, /^Be brief\.\n\n/);
  assert.match(s.content[0].text, /<tool name="draw">/);
});

test('messages: streaming sends tool_use events at the end', async () => {
  const r = await post('/v1/messages', { model: 'haiku', max_tokens: 100, stream: true, tools: [draw], tool_choice: { type: 'any' }, messages: [{ role: 'user', content: plan(one) }] });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const ev = sseEvents(await r.text());
  assert.deepEqual(ev.map((e) => e.event), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
  ev.forEach((e) => assert.equal(e.data.type, e.event));
  assert.deepEqual({ ...ev[1].data.content_block, id: 'x' }, { type: 'tool_use', id: 'x', name: 'draw', input: {} });
  assert.equal(ev[2].data.delta.type, 'input_json_delta');
  assert.deepEqual(JSON.parse(ev[2].data.delta.partial_json), { text: '4' });
  assert.equal(ev[4].data.delta.stop_reason, 'tool_use');
});

test('messages: streaming with no call ends with end_turn', async () => {
  const r = await post('/v1/messages', { model: 'haiku', max_tokens: 100, stream: true, tools: [draw], messages: [{ role: 'user', content: 'hi' }] });
  const ev = sseEvents(await r.text());
  assert.equal(ev.find((e) => e.event === 'content_block_delta').data.delta.text, 'echo: hi');
  assert.equal(ev.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
});

test('messages: tool_use and tool_result round trip is replayed into the transcript', async () => {
  const j = await messages({
    tools: [draw],
    messages: [
      { role: 'user', content: 'Draw 4.' },
      { role: 'assistant', content: [{ type: 'text', text: 'Drawing.' }, { type: 'tool_use', id: 'toolu_abc', name: 'draw', input: { text: '4' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: [{ type: 'text', text: 'drawn on page 3' }] }] },
    ],
  });
  const t = j.content[0].text;
  assert.match(t, /<assistant>\nDrawing\.\n<tool_call id="toolu_abc" name="draw">\{"text":"4"\}<\/tool_call>\n<\/assistant>/);
  assert.match(t, /<tool_result tool_use_id="toolu_abc">\ndrawn on page 3\n<\/tool_result>/);
  assert.equal(j.stop_reason, 'end_turn');
});

test('messages: unsupported tool type -> 400 in Anthropic error shape', async () => {
  const r = await post('/v1/messages', { model: 'haiku', max_tokens: 100, tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.type, 'error');
  assert.equal(j.error.type, 'invalid_request_error');
});

// ---------------------------------------------------------------- OpenAI

test('chat: tool_choice required -> tool_calls with JSON string arguments', async () => {
  const j = await chat({ tools: [oDraw], tool_choice: 'required', messages: [{ role: 'user', content: plan(one) }] });
  const c = j.choices[0];
  assert.equal(c.finish_reason, 'tool_calls');
  assert.equal(c.message.role, 'assistant');
  assert.equal(c.message.content, null);
  assert.equal(c.message.tool_calls.length, 1);
  const tc = c.message.tool_calls[0];
  assert.match(tc.id, /^call_[0-9a-f]{24}$/);
  assert.equal(tc.type, 'function');
  assert.equal(tc.function.name, 'draw');
  assert.equal(typeof tc.function.arguments, 'string');
  assert.deepEqual(JSON.parse(tc.function.arguments), { text: '4' });
  assert.equal(j.parsed, undefined, 'the tool plan is not returned as `parsed`');
});

test('chat: a named function and parallel calls', async () => {
  let j = await chat({ tools: [oDraw, oErase], tool_choice: { type: 'function', function: { name: 'erase' } }, messages: [{ role: 'user', content: 'ARGS?' }] });
  const argv = JSON.parse(j.choices[0].message.content);
  const schema = JSON.parse(argv[argv.indexOf('--json-schema') + 1]);
  assert.deepEqual(schema.properties.calls.items.anyOf.map((s) => s.properties.name.const), ['erase']);

  j = await chat({ tools: [oDraw, oErase], messages: [{ role: 'user', content: plan(two) }] });
  assert.equal(j.choices[0].message.content, 'Clearing first.');
  assert.deepEqual(j.choices[0].message.tool_calls.map((t) => t.function.name), ['erase', 'draw']);
});

test('chat: auto with no call -> content, finish_reason stop', async () => {
  const j = await chat({ tools: [oDraw], tool_choice: 'auto', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.equal(j.choices[0].message.content, 'echo: hello');
  assert.equal(j.choices[0].message.tool_calls, undefined);
});

test('chat: streaming sends tool_calls deltas and finish_reason tool_calls', async () => {
  const r = await post('/v1/chat/completions', { model: 'haiku', stream: true, stream_options: { include_usage: true }, tools: [oDraw, oErase], tool_choice: 'required', messages: [{ role: 'user', content: plan(two) }] });
  assert.equal(r.status, 200);
  const ev = sseEvents(await r.text());
  assert.equal(ev.at(-1).data, '[DONE]');
  const chunks = ev.slice(0, -1).map((e) => e.data);
  chunks.forEach((c) => assert.equal(c.object, 'chat.completion.chunk'));
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content || '').join(''), 'Clearing first.');
  const calls = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.map((t) => [t.index, t.function.name]), [[0, 'erase'], [1, 'draw']]);
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { text: '4' });
  calls.forEach((t) => assert.match(t.id, /^call_/));
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason, 'tool_calls');
  assert.ok(chunks.at(-1).usage, 'usage chunk with include_usage');
});

test('chat: tool_calls and role tool round trip is replayed into the transcript', async () => {
  const j = await chat({
    tools: [oDraw],
    messages: [
      { role: 'user', content: 'Draw 4.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'draw', arguments: '{"text":"4"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'drawn on page 3' },
    ],
  });
  const t = j.choices[0].message.content;
  assert.match(t, /<assistant>\n<tool_call id="call_1" name="draw">\{"text":"4"\}<\/tool_call>\n<\/assistant>/);
  assert.match(t, /<tool_result tool_use_id="call_1">\ndrawn on page 3\n<\/tool_result>/);
});

test('chat: tool_choice none -> the plain path, tools not offered', async () => {
  const j = await chat({ tools: [oDraw], tool_choice: 'none', messages: [{ role: 'user', content: 'ARGS?' }] });
  const argv = JSON.parse(j.choices[0].message.content);
  assert.ok(!argv.includes('--json-schema'));
  assert.equal(j.choices[0].finish_reason, 'stop');
});

test('chat: invalid tool_choice -> 400', async () => {
  const r = await post('/v1/chat/completions', { model: 'haiku', tools: [oDraw], tool_choice: { type: 'function', function: { name: 'nope' } }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.type, 'invalid_request_error');
});

// ---------------------------------------------------------------- no tools: unchanged

test('no tools: text, streaming and json_schema behave as before', async () => {
  let j = await chat({ messages: [{ role: 'user', content: 'ARGS?' }] });
  assert.ok(!JSON.parse(j.choices[0].message.content).includes('--json-schema'));
  j = await chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(j.choices[0].message.content, 'echo: hi');
  assert.equal(j.choices[0].message.tool_calls, undefined);

  const m = await messages({ messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(m.content, [{ type: 'text', text: 'echo: hi' }]);
  assert.equal(m.stop_reason, 'end_turn');

  j = await chat({ messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } } });
  assert.deepEqual(j.parsed, { echo: 'x' });

  const r = await post('/v1/chat/completions', { model: 'haiku', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const text = sseEvents(await r.text()).slice(0, -1).map((e) => e.data.choices[0]?.delta?.content || '').join('');
  assert.equal(text, 'echo: hi');
});
