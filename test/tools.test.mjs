// Unit tests for client tools: tool definitions and tool_choice -> the JSON
// schema and prompt that PlanBridge gives the CLI (src/tools.js).
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { planTools, normalizeTools, readToolOutput } = await import('../src/tools.js');

const draw = { name: 'draw', description: 'Draw text on the page.', input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
const erase = { name: 'erase', description: 'Erase the page.', input_schema: { type: 'object', properties: {} } };
const oDraw = { type: 'function', function: { name: 'draw', description: draw.description, parameters: draw.input_schema } };
const oErase = { type: 'function', function: { name: 'erase', description: erase.description, parameters: erase.input_schema } };
const names = (p) => p.schema.properties.calls.items.anyOf.map((s) => s.properties.name.const);
const calls = (p) => p.schema.properties.calls;

test('no tools, or tool_choice none: no plan (request runs as before)', () => {
  assert.equal(planTools({}), null);
  assert.equal(planTools({ tools: [] }), null);
  assert.equal(planTools({ tools: [draw], tool_choice: { type: 'none' } }), null);
  assert.equal(planTools({ tools: [oDraw], tool_choice: 'none' }), null);
});

test('auto (the default): calls may be empty', () => {
  for (const tool_choice of [undefined, 'auto', { type: 'auto' }]) {
    const p = planTools({ tools: [draw, erase], tool_choice });
    assert.equal(calls(p).minItems, 0);
    assert.equal(calls(p).maxItems, undefined);
    assert.deepEqual(p.schema.required, ['calls']);
    assert.deepEqual(names(p), ['draw', 'erase']);
    assert.match(p.prompt, /otherwise answer in "text"/);
  }
});

test('any / required: at least one call', () => {
  for (const [tools, tool_choice] of [[[draw], { type: 'any' }], [[oDraw], 'required'], [[oDraw], { type: 'required' }]]) {
    const p = planTools({ tools, tool_choice });
    assert.equal(calls(p).minItems, 1);
    assert.match(p.prompt, /must call at least one tool/);
  }
});

test('a named tool: only that tool, at least one call', () => {
  for (const [tools, tool_choice] of [
    [[draw, erase], { type: 'tool', name: 'erase' }],
    [[oDraw, oErase], { type: 'function', function: { name: 'erase' } }],
  ]) {
    const p = planTools({ tools, tool_choice });
    assert.equal(calls(p).minItems, 1);
    assert.deepEqual(names(p), ['erase']);
    assert.doesNotMatch(p.prompt, /"draw"|name="draw"/);
  }
});

test('OpenAI and Anthropic tool shapes give the same schema', () => {
  assert.deepEqual(planTools({ tools: [oDraw, oErase] }).schema, planTools({ tools: [draw, erase] }).schema);
  const p = planTools({ tools: [oDraw] });
  assert.deepEqual(p.schema.properties.calls.items.anyOf[0].properties.input, draw.input_schema);
  assert.match(p.prompt, /<tool name="draw">/);
  assert.match(p.prompt, /Draw text on the page\./);
  assert.match(p.prompt, /never try to call them directly/);
});

test('parallel calls off: at most one call', () => {
  assert.equal(calls(planTools({ tools: [oDraw], parallel_tool_calls: false })).maxItems, 1);
  assert.equal(calls(planTools({ tools: [draw], tool_choice: { type: 'any', disable_parallel_tool_use: true } })).maxItems, 1);
});

test('a tool without a schema accepts any object', () => {
  assert.deepEqual(normalizeTools([{ name: 'ping' }])[0].schema, { type: 'object' });
});

test('invalid tools and tool_choice are 400s', () => {
  const is400 = (e) => e.status === 400;
  assert.throws(() => normalizeTools([{ type: 'web_search_20250305', name: 'web_search' }]), is400);
  assert.throws(() => normalizeTools([{ name: 'has space' }]), is400);
  assert.throws(() => normalizeTools([draw, draw]), is400);
  assert.throws(() => normalizeTools({ name: 'x' }), is400);
  assert.throws(() => normalizeTools([{ name: 'x', input_schema: [] }]), is400);
  assert.throws(() => planTools({ tools: [draw], tool_choice: { type: 'tool', name: 'nope' } }), is400);
  assert.throws(() => planTools({ tools: [draw], tool_choice: { type: 'tool' } }), is400);
  assert.throws(() => planTools({ tools: [draw], tool_choice: { type: 'sometimes' } }), is400);
});

test('readToolOutput keeps known calls and gives each an id', () => {
  const plan = planTools({ tools: [draw, erase] });
  const out = readToolOutput({ text: 'ok', calls: [{ name: 'draw', input: { text: 'a' } }, { name: 'other', input: {} }, { name: 'erase' }] }, plan, 'toolu_');
  assert.equal(out.text, 'ok');
  assert.deepEqual(out.calls.map((c) => [c.name, c.input]), [['draw', { text: 'a' }], ['erase', {}]]);
  out.calls.forEach((c) => assert.match(c.id, /^toolu_[0-9a-f]{24}$/));
  assert.notEqual(out.calls[0].id, out.calls[1].id);
  assert.equal(readToolOutput({ echo: 'x' }, plan, 'toolu_'), null);
});
