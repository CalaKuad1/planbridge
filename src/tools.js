// Client-side tools (function calling) on top of Claude Code's structured
// output.
//
// Claude Code runs with no tools of its own. When a request carries `tools`,
// PlanBridge asks the CLI for a JSON answer (--json-schema) of the shape
//   { "text"?: string, "calls": [ { "name": <tool name>, "input": <its schema> }, ... ] }
// and turns `calls` into Anthropic `tool_use` blocks or OpenAI `tool_calls`.
// The model never runs a tool: the client runs it and sends the result back,
// which PlanBridge replays into the transcript as text.
import crypto from 'node:crypto';
import { httpError } from './params.js';

const OBJECT = { type: 'object' };

/** OpenAI or Anthropic tool definitions -> [{name, description, schema}] */
export function normalizeTools(tools) {
  if (tools == null) return [];
  if (!Array.isArray(tools)) throw httpError(400, 'tools: array required');
  const seen = new Set();
  return tools.map((t, i) => {
    let name, description, schema;
    if (t?.type === 'function' && t.function) {
      // OpenAI: {type:"function", function:{name, description, parameters}}
      ({ name, description, parameters: schema } = t.function);
    } else if (t && (t.input_schema || t.type === undefined || t.type === 'custom')) {
      // Anthropic: {name, description, input_schema}
      ({ name, description, input_schema: schema } = t);
    } else {
      throw httpError(400, `tools[${i}]: type "${t?.type}" is not supported (only custom/function tools)`);
    }
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name)) {
      throw httpError(400, `tools[${i}].name: letters, digits, _ . - only (max 128)`);
    }
    if (seen.has(name)) throw httpError(400, `tools[${i}].name: duplicate "${name}"`);
    seen.add(name);
    if (schema != null && (typeof schema !== 'object' || Array.isArray(schema))) {
      throw httpError(400, `tools[${i}]: the input schema must be a JSON Schema object`);
    }
    return { name, description: typeof description === 'string' ? description : '', schema: schema || OBJECT };
  });
}

/**
 * tool_choice (either API) -> {mode: 'none'|'auto'|'any'|'tool', name?, parallel}
 * Missing tool_choice means auto, as in both APIs.
 */
export function normalizeToolChoice(body) {
  const tc = body.tool_choice;
  let parallel = body.parallel_tool_calls !== false; // OpenAI
  let mode = 'auto';
  let name;
  if (tc == null || tc === 'auto') mode = 'auto';
  else if (tc === 'none') mode = 'none';
  else if (tc === 'required' || tc === 'any') mode = 'any';
  else if (typeof tc === 'object') {
    if (tc.disable_parallel_tool_use === true) parallel = false; // Anthropic
    if (tc.type === 'function') {
      mode = 'tool';
      name = tc.function?.name ?? tc.name;
    } else if (tc.type === 'tool') {
      mode = 'tool';
      name = tc.name;
    } else if (['auto', 'any', 'none'].includes(tc.type)) mode = tc.type;
    else if (tc.type === 'required') mode = 'any';
    else throw httpError(400, `tool_choice: unknown type "${tc.type}"`);
  } else throw httpError(400, 'tool_choice: invalid value');
  if (mode === 'tool' && typeof name !== 'string') throw httpError(400, 'tool_choice: a tool name is required');
  return { mode, name, parallel };
}

/**
 * Everything the request needs for tools, or null when tools do not apply
 * (no tools, or tool_choice none): then the request runs exactly as upstream.
 * @returns {null | {tools, choice, schema, prompt}}
 */
export function planTools(body) {
  const tools = normalizeTools(body.tools);
  if (!tools.length) return null;
  const choice = normalizeToolChoice(body);
  if (choice.mode === 'none') return null;
  const offered = choice.mode === 'tool' ? tools.filter((t) => t.name === choice.name) : tools;
  if (!offered.length) throw httpError(400, `tool_choice: no tool named "${choice.name}" in tools`);

  const calls = {
    type: 'array',
    items: {
      anyOf: offered.map((t) => ({
        type: 'object',
        properties: { name: { const: t.name }, input: t.schema },
        required: ['name', 'input'],
        additionalProperties: false,
      })),
    },
    minItems: choice.mode === 'auto' ? 0 : 1,
  };
  if (!choice.parallel) calls.maxItems = 1;
  const schema = {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Text for the user, if any. Leave out or empty when you only call tools.' },
      calls,
    },
    required: ['calls'],
    additionalProperties: false,
  };
  return { tools, choice, schema, prompt: toolPrompt(offered, choice) };
}

function toolPrompt(tools, choice) {
  const list = tools
    .map((t) => `<tool name="${t.name}">\n<description>${t.description}</description>\n<input_schema>${JSON.stringify(t.schema)}</input_schema>\n</tool>`)
    .join('\n');
  const rule =
    choice.mode === 'auto'
      ? 'Call a tool when it helps answer the user; otherwise answer in "text" with an empty "calls" list.'
      : choice.mode === 'tool'
        ? `You must call the tool "${choice.name}".`
        : 'You must call at least one tool.';
  const parallel = choice.parallel ? 'You may call several tools at once.' : 'Call at most one tool.';
  return [
    'The application that is talking to you has its own tools, listed below. They are not tools you can invoke in this session, so never try to call them directly. To call one, put it in the "calls" list of your structured answer, with its name and an "input" that matches its input_schema. The application runs each call and sends the result back in a later message, inside <tool_result>. Earlier calls appear in the conversation as <tool_call>.',
    `<tools>\n${list}\n</tools>`,
    `${rule} ${parallel} Never pretend a tool ran or invent its result.`,
    'The "text" field is shown to the user as your reply, next to the calls. Write it as if the tools were native: never mention structured output, the "calls" list, or whether a tool is available. Leave "text" empty when the calls speak for themselves.',
  ].join('\n\n');
}

/** The parsed structured output -> {text, calls:[{id, name, input}]}, or null if it is not ours. */
export function readToolOutput(structured, plan, idPrefix) {
  if (!structured || typeof structured !== 'object' || !Array.isArray(structured.calls)) return null;
  const names = new Set(plan.tools.map((t) => t.name));
  const calls = structured.calls
    .filter((c) => c && names.has(c.name))
    .map((c) => ({ id: idPrefix + crypto.randomBytes(12).toString('hex'), name: c.name, input: c.input ?? {} }));
  return { text: typeof structured.text === 'string' ? structured.text : '', calls };
}

// ---------- transcript replay ----------

/** Anthropic tool_use block / OpenAI tool call -> transcript text */
export function toolCallText({ id, name, input }) {
  return `<tool_call id="${id || ''}" name="${name || ''}">${JSON.stringify(input ?? {})}</tool_call>`;
}

/** OpenAI assistant `tool_calls` -> transcript text blocks */
export function openaiToolCallsToBlocks(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((tc) => {
    let input = tc?.function?.arguments;
    try {
      input = typeof input === 'string' ? JSON.parse(input) : input;
    } catch {}
    return { type: 'text', text: toolCallText({ id: tc?.id, name: tc?.function?.name, input }) };
  });
}

export const toolResultOpen = (id, isError) => `<tool_result tool_use_id="${id || ''}"${isError ? ' is_error="true"' : ''}>`;
export const TOOL_RESULT_CLOSE = '</tool_result>';
