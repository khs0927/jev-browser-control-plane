import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { chatToResponses, readSSE } from '../src/worker.mjs';

const env = { CALLER_BEARER_SECRET: 'test-caller-secret', MUSE_API_KEY: 'test-upstream-key' };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const req = (path, body, auth = env.CALLER_BEARER_SECRET) => new Request('https://worker.test' + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: auth === null ? {} : { authorization: `Bearer ${auth}` },
  ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) })
});
const upstreamJSON = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', ...headers }
});
const functionTool = name => ({ type: 'function', function: { name } });
const sse = data => new ReadableStream({ start(c) {
  for (const byte of new TextEncoder().encode(data)) c.enqueue(Uint8Array.of(byte));
  c.close();
}});

test('fails closed without separate caller secret and rejects missing/wrong credentials', async () => {
  let calls = 0; globalThis.fetch = () => { calls++; };
  for (const secret of [null, '', 'wrong', env.MUSE_API_KEY]) {
    assert.equal((await worker.fetch(req('/v1/models', undefined, secret), env)).status, 401);
  }
  assert.equal((await worker.fetch(req('/v1/models'), { MUSE_API_KEY: 'k' })).status, 503);
  assert.equal((await worker.fetch(req('/v1/models'), { CALLER_BEARER_SECRET: 'x', MUSE_API_KEY: 'x' })).status, 503);
  assert.equal(calls, 0);
});

test('chat conversion preserves history, all deduplicated tools and named tool choice', () => {
  const { payload } = chatToResponses({ model: 'muse-spark-1.3-contributor', max_tokens: 12,
    messages: [{ role: 'system', content: 'rule' }, { role: 'developer', content: 'extra' },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"p":1}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'result' }],
    tools: ['other', 'read_file', 'bash', 'repl', 'write_file', 'edit_file', 'bash', 'memory_write'].map(functionTool),
    tool_choice: { type: 'function', function: { name: 'memory_write' } } });
  assert.equal(payload.model, 'muse-spark-1.3-contributor');
  assert.equal(payload.instructions, 'rule\n\nextra');
  assert.equal(payload.max_output_tokens, 16384);
  assert.deepEqual(payload.input.slice(-2), [{ type: 'function_call', call_id: 'c1', name: 'client_read_file', arguments: '{"p":1}' },
    { type: 'function_call_output', call_id: 'c1', output: 'result' }]);
  assert.deepEqual(payload.tools.map(t => t.name), ['other', 'client_read_file', 'client_bash', 'repl',
    'client_write_file', 'client_edit_file', 'memory_write']);
  assert.deepEqual(payload.tool_choice, { type: 'function', name: 'memory_write' });
  assert.deepEqual(chatToResponses({ tools: [functionTool('read_file')],
    tool_choice: { type: 'function', function: { name: 'read_file' } } }).payload.tool_choice,
    { type: 'function', name: 'client_read_file' });
  assert.throws(() => chatToResponses({ tools: [functionTool('read_file')],
    tool_choice: { type: 'function', function: { name: 'missing' } } }), /supplied tools/);
  assert.throws(() => chatToResponses({ tools: ['read_file', 'client_read_file'].map(functionTool) }), /ambiguous/);
  assert.throws(() => chatToResponses({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }] }), /text/);
});

test('successful non-stream chat uses correct upstream authentication and restores tools', async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.meta.ai/v1/responses');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.authorization, 'Bearer ' + env.MUSE_API_KEY);
    assert.equal(JSON.parse(options.body).tools[0].name, 'client_read_file');
    return upstreamJSON({ id: 'r1', model: 'muse-spark-1.3-contributor', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'c1', name: 'client_read_file', arguments: '{}' }],
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { messages: [], tools: [functionTool('read_file')] }), env);
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.model, 'muse-spark-1.3-contributor');
  assert.equal(j.choices[0].message.tool_calls[0].function.name, 'read_file');
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(j.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
});

test('models, upstream errors and invalid inputs are handled', async () => {
  globalThis.fetch = async () => upstreamJSON({ data: [{ id: 'muse-spark-1.3' }] });
  assert.equal((await (await worker.fetch(req('/v1/models'), env)).json()).data[0].id, 'muse-spark-1.3');
  globalThis.fetch = async () => upstreamJSON({ error: { message: 'quota ' + env.MUSE_API_KEY } }, 429, { 'retry-after': '9' });
  const r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
  assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '9');
  assert.equal((await r.json()).error.message, 'quota [redacted]');
  assert.equal((await worker.fetch(req('/v1/chat/completions', '{'), env)).status, 400);
  assert.equal((await worker.fetch(req('/v1/unknown'), env)).status, 404);
  globalThis.fetch = async () => { throw new Error('secret'); };
  assert.equal((await worker.fetch(req('/v1/models'), env)).status, 502);
});

test('refresh mints and retries once using request-local fake key', async () => {
  const calls = [];
  const e = { ...env, MUSE_REFRESH_TOKEN: 'test-refresh-token' };
  globalThis.fetch = async (url, opts) => {
    calls.push([url, opts.headers.authorization]);
    if (calls.length === 1) return upstreamJSON({ error: 'expired' }, 401);
    if (calls.length === 2) return upstreamJSON({ api_key: 'minted-test-key-1234567890' });
    return upstreamJSON({ data: [] });
  };
  assert.equal((await worker.fetch(req('/v1/models'), e)).status, 200);
  assert.deepEqual(calls.map(x => x[1]), ['Bearer ' + e.MUSE_API_KEY, 'Bearer ' + e.MUSE_REFRESH_TOKEN, 'Bearer minted-test-key-1234567890']);
  assert.equal(calls[1][0], 'https://api.meta.ai/muse-code/key');
});

test('SSE parser handles one-byte UTF-8, CRLF, multiline data and DONE', async () => {
  const stream = sse(': comment\r\ndata: {"text":\r\ndata: "안녕 🌱"}\r\n\r\ndata:[DONE]\n\ndata: ignored\n\n');
  const events = [];
  for await (const e of readSSE(stream.getReader())) events.push(JSON.parse(e));
  assert.deepEqual(events, [{ text: '안녕 🌱' }]);
});

test('streaming translates tokens, tool calls, usage and DONE', async () => {
  const events = [
    { type: 'response.created', response: { id: 'r-stream', model: 'muse-spark-1.3-contributor' } },
    { type: 'response.output_text.delta', delta: '안녕 🌱' },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'client_read_file', arguments: '{}' } },
    { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } }
  ];
  globalThis.fetch = async (_url, opts) => {
    assert.equal(JSON.parse(opts.body).stream, true);
    return new Response(sse(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'),
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [], tools: [functionTool('read_file')] }), env);
  assert.equal(r.status, 200);
  const eventsOut = []; for await (const e of readSSE(r.body.getReader())) eventsOut.push(JSON.parse(e));
  assert.equal(eventsOut[0].id, 'r-stream'); assert.equal(eventsOut[1].choices[0].delta.content, '안녕 🌱');
  assert.equal(eventsOut[2].choices[0].delta.tool_calls[0].function.name, 'read_file');
  assert.equal(eventsOut[3].choices[0].finish_reason, 'tool_calls');
  assert.equal(eventsOut[3].usage.total_tokens, 3);
});

test('truncated and failed streams do not pretend success', async () => {
  for (const message of [
    'data: [DONE]\n\n',
    'data: ' + JSON.stringify({ type: 'response.failed', response: { error: { message: 'failure' } } }) + '\n\n'
  ]) {
    globalThis.fetch = async () => new Response(sse(message), { headers: { 'content-type': 'text/event-stream' } });
    const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
    const out = await r.text(); assert.match(out, /"error"/); assert.match(out, /\[DONE\]/); assert.doesNotMatch(out, /"finish_reason":"stop"/);
  }
});

test('streaming propagates pre-header HTTP error and rejects non-SSE success', async () => {
  globalThis.fetch = async () => upstreamJSON({ error: { message: 'no' } }, 403);
  let r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  assert.equal(r.status, 403); assert.equal((await r.json()).error.message, 'no');
  globalThis.fetch = async () => upstreamJSON({ unexpected: true });
  r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  assert.equal(r.status, 502);
});

test('SSE incomplete maps to length and preserves explicit error events', async () => {
  const event = { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } };
  globalThis.fetch = async () => new Response(sse('data: ' + JSON.stringify(event) + '\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  const text = await r.text(); assert.match(text, /"finish_reason":"length"/); assert.match(text, /\[DONE\]/);
});

test('non-stream continues after max_output_tokens and merges segments', async () => {
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return upstreamJSON({ id: 'r1', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'A' }] }],
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } });
    return upstreamJSON({ id: 'r2', status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'B' }] }],
      usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
  const j = await r.json();
  assert.equal(j.choices[0].message.content, 'AB');
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.deepEqual(j.usage, { prompt_tokens: 6, completion_tokens: 8, total_tokens: 14 });
  assert.equal(calls[1].previous_response_id, 'r1');
  assert.equal(calls[1].input, 'Continue exactly where you left off. Do not repeat content.');
});

test('streaming continues after max_output_tokens and joins deltas', async () => {
  const segments = [
    [{ type: 'response.created', response: { id: 'r1' } },
     { type: 'response.output_text.delta', delta: 'A' },
     { type: 'response.incomplete', response: { id: 'r1', status: 'incomplete',
       incomplete_details: { reason: 'max_output_tokens' },
       usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } } }],
    [{ type: 'response.created', response: { id: 'r2' } },
     { type: 'response.output_text.delta', delta: 'B' },
     { type: 'response.completed', response: { id: 'r2', status: 'completed',
       usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } }]
  ];
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    const events = segments[calls.length - 1];
    return new Response(sse(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'),
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  const out = []; for await (const e of readSSE(r.body.getReader())) out.push(JSON.parse(e));
  const text = out.filter(e => e.choices?.[0]?.delta?.content).map(e => e.choices[0].delta.content).join('');
  const finish = out.find(e => e.choices?.[0]?.finish_reason);
  assert.equal(text, 'AB');
  assert.equal(finish.choices[0].finish_reason, 'stop');
  assert.deepEqual(finish.usage, { prompt_tokens: 6, completion_tokens: 8, total_tokens: 14 });
  assert.equal(calls[1].previous_response_id, 'r1');
  assert.equal(calls[1].input, 'Continue exactly where you left off. Do not repeat content.');
});

test('SSE accepts multiple small events in a single large network chunk', async () => {
  const data = ':'.repeat(1024) + '\n\ndata: {}\n\n';
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(data.repeat(2100))); c.close(); } });
  let count = 0; for await (const event of readSSE(stream.getReader())) { assert.equal(event, '{}'); count++; }
  assert.equal(count, 2100);
});


test('non-stream follows the latest segment cursor and preserves the public id', async () => {
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    calls.push(payload);
    const index = payload.previous_response_id === 'r2' ? 3 : payload.previous_response_id === 'r1' ? 2 : 1;
    return upstreamJSON({ id: `r${index}`, status: index < 3 ? 'incomplete' : 'completed',
      incomplete_details: index < 3 ? { reason: 'max_output_tokens' } : undefined,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ABC'[index - 1] }] }],
      usage: { input_tokens: index, output_tokens: index, total_tokens: 2 * index } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.id, 'r1');
  assert.equal(j.choices[0].message.content, 'ABC');
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.deepEqual(calls.map(c => c.previous_response_id), [undefined, 'r1', 'r2']);
  assert.deepEqual(j.usage, { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 });
});

test('non-stream continuation failures retain errors rather than successful partial output', async () => {
  for (const [failure, expectedStatus] of [
    [() => upstreamJSON({ status: 'failed', error: { message: 'failed ' + env.MUSE_API_KEY } }), 502],
    [() => upstreamJSON({ status: 'completed', error: { message: 'failed ' + env.MUSE_API_KEY } }), 502],
    [() => upstreamJSON({ error: { message: 'failed ' + env.MUSE_API_KEY } }, 429, { 'retry-after': '7' }), 429]
  ]) {
    let calls = 0;
    globalThis.fetch = async () => ++calls === 1 ? upstreamJSON({ id: 'r1', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' }, output: [] }) : failure();
    const r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
    assert.equal(r.status, expectedStatus);
    const body = await r.json();
    assert.equal(body.error.message, 'failed [redacted]');
    assert.equal(body.choices, undefined);
    assert.equal(calls, 2);
    if (r.status === 429) assert.equal(r.headers.get('retry-after'), '7');
  }
});

test('stream terminal completes without waiting for DONE or EOF', { timeout: 1000 }, async () => {
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
      type: 'response.completed', response: { id: 'r1', status: 'completed' }
    }) + '\n\n')); },
    cancel() { cancelled = true; }
  }), { headers: { 'content-type': 'text/event-stream' } });
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  const out = await r.text();
  assert.match(out, /"finish_reason":"stop"/);
  assert.match(out, /\[DONE\]/);
  assert.equal(cancelled, true);
});

test('incomplete tool items are not exposed for execution in JSON or SSE', async () => {
  const item = { type: 'function_call', status: 'incomplete', call_id: 'c1',
    name: 'client_read_file', arguments: '{"path":' };
  globalThis.fetch = async () => upstreamJSON({ id: 'r1', status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' }, output: [item] });
  let r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
  const body = await r.json();
  assert.equal(body.choices[0].message.tool_calls, undefined);
  assert.equal(body.choices[0].finish_reason, 'length');
  const events = [
    { type: 'response.output_item.done', item },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }
  ];
  globalThis.fetch = async () => new Response(sse(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
    { headers: { 'content-type': 'text/event-stream' } });
  r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  const out = await r.text();
  assert.doesNotMatch(out, /tool_calls/);
  assert.match(out, /"finish_reason":"length"/);
});


test('chat conversion forwards all twenty tools, including later renamed tool choice', () => {
  const names = [...Array.from({ length: 18 }, (_, i) => `tool_${i}`), 'memory_write', 'bash'];
  const { payload } = chatToResponses({ tools: [...names, 'tool_0'].map(functionTool),
    tool_choice: { type: 'function', function: { name: 'bash' } } });
  assert.deepEqual(payload.tools.map(t => t.name), [...names.slice(0, -1), 'client_bash']);
  assert.deepEqual(payload.tool_choice, { type: 'function', name: 'client_bash' });
});

test('continuation limit and absent cursor return length without restarting the request', async () => {
  for (const withId of [false, true]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return upstreamJSON({ id: withId ? `r${calls}` : undefined,
        status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] });
    };
    const r = await worker.fetch(req('/v1/chat/completions', { messages: [] }), env);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].finish_reason, 'length');
    assert.equal(calls, withId ? 4 : 1);
  }
});

test('stream continuation HTTP, non-SSE and failed terminals are errors, not length or stop', async () => {
  const encode = events => events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('');
  for (const failure of [
    () => upstreamJSON({ error: { message: 'no' } }, 429),
    () => upstreamJSON({ status: 'completed' }),
    ...[
      { type: 'response.failed', response: { status: 'failed', error: { message: 'failed ' + env.MUSE_API_KEY } } },
      { type: 'response.completed', response: { status: 'failed', error: { message: 'failed ' + env.MUSE_API_KEY } } },
      { type: 'response.completed', response: { status: 'completed', error: { message: 'failed ' + env.MUSE_API_KEY } } }
    ].map(event => () => new Response(sse(encode([event])), { headers: { 'content-type': 'text/event-stream' } }))
  ]) {
    let calls = 0;
    globalThis.fetch = async () => ++calls === 1 ? new Response(sse(encode([
      { type: 'response.output_text.delta', delta: 'A' },
      { type: 'response.incomplete', response: { id: 'r1', status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' } } }
    ])), { headers: { 'content-type': 'text/event-stream' } }) : failure();
    const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
    const out = await r.text();
    assert.equal(r.status, 200);
    assert.equal(calls, 2);
    assert.match(out, /"error"/);
    assert.match(out, /\[DONE\]/);
    assert.doesNotMatch(out, /"finish_reason":"(?:length|stop)"/);
    assert.doesNotMatch(out, new RegExp(env.MUSE_API_KEY));
  }
});

test('stream continuation follows three segment cursors without DONE or EOF', { timeout: 1000 }, async () => {
  const calls = [], cancelled = [];
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    calls.push(payload.previous_response_id);
    const index = calls.length;
    const events = [
      { type: 'response.created', response: { id: `r${index}` } },
      { type: 'response.output_text.delta', delta: 'ABC'[index - 1] },
      { type: index < 3 ? 'response.incomplete' : 'response.completed', response: {
        id: `r${index}`, status: index < 3 ? 'incomplete' : 'completed',
        incomplete_details: index < 3 ? { reason: 'max_output_tokens' } : undefined,
        usage: { input_tokens: index, output_tokens: index, total_tokens: index * 2 } } }
    ];
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''))); },
      cancel() { cancelled.push(index); }
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [] }), env);
  const events = []; for await (const e of readSSE(r.body.getReader())) events.push(JSON.parse(e));
  assert.equal(events.map(e => e.choices[0].delta.content || '').join(''), 'ABC');
  assert.deepEqual(calls, [undefined, 'r1', 'r2']);
  assert.deepEqual(cancelled, [1, 2, 3]);
  assert.ok(events.every(e => e.id === 'r1'));
  assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
  assert.deepEqual(events.at(-1).usage, { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 });
});


test('stream buffers tools until terminal completion and emits one snapshot without argument duplicates', async () => {
  const item = { type: 'function_call', status: 'completed', call_id: 'c1',
    name: 'client_read_file', arguments: '{"path":"ok"}' };
  const second = { ...item, call_id: 'c2', arguments: '{"path":"second"}' };
  let upstreamController, terminalSent = false;
  const upstream = new ReadableStream({ start(c) {
    upstreamController = c;
    const events = [
      { type: 'response.output_item.done', item },
      { type: 'response.output_item.done', item: second },
      { type: 'response.function_call_arguments.delta', delta: '{"path":' },
      { type: 'response.function_call_arguments.done', arguments: item.arguments },
      { type: 'response.output_text.delta', delta: 'checking' }
    ];
    c.enqueue(new TextEncoder().encode(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
  }});
  globalThis.fetch = async () => new Response(upstream, { headers: { 'content-type': 'text/event-stream' } });
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [], tools: [functionTool('read_file')] }), env);
  const events = [];
  for await (const data of readSSE(r.body.getReader())) {
    const event = JSON.parse(data);
    events.push(event);
    if (event.choices[0].delta.tool_calls) assert.equal(terminalSent, true);
    if (event.choices[0].delta.content === 'checking') {
      terminalSent = true;
      upstreamController.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
        type: 'response.completed', response: { status: 'completed', output: [item, second] }
      }) + '\n\n'));
    }
  }
  const snapshots = events.filter(e => e.choices[0].delta.tool_calls);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].choices[0].delta.tool_calls[0].function.arguments, item.arguments);
  assert.deepEqual(snapshots[0].choices[0].delta.tool_calls.map(c => c.id), ['c1', 'c2']);
  assert.equal(snapshots[0].choices[0].delta.tool_calls[0].function.name, 'read_file');
});

test('terminal-only completed tools use fallback and reject explicitly unfinished items', async () => {
  const items = ['completed', 'incomplete', 'in_progress'].map((status, i) => ({
    type: 'function_call', status, call_id: `c${i}`, name: 'client_read_file', arguments: '{}' }));
  globalThis.fetch = async () => new Response(sse('data: ' + JSON.stringify({
    type: 'response.completed', response: { status: 'completed', output: items }
  }) + '\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  const r = await worker.fetch(req('/v1/chat/completions', { stream: true, messages: [], tools: [functionTool('read_file')] }), env);
  const events = []; for await (const data of readSSE(r.body.getReader())) events.push(JSON.parse(data));
  const snapshots = events.filter(e => e.choices[0].delta.tool_calls);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].choices[0].delta.tool_calls.map(c => c.id), ['c0']);
  assert.equal(events.at(-1).choices[0].finish_reason, 'tool_calls');
});

test('incomplete, failed and refused responses never expose tools or auto-continue in JSON or SSE', async () => {
  const item = { type: 'function_call', status: 'completed', call_id: 'c1', name: 'client_read_file', arguments: '{}' };
  for (const terminal of [
    { type: 'response.incomplete', response: { id: 'r1', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' }, output: [item] } },
    { type: 'response.incomplete', response: { id: 'r1', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' }, output: [] } },
    { type: 'response.failed', response: { id: 'r1', status: 'failed', output: [item] } },
    { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [item,
      { type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] } }
  ]) {
    for (const stream of terminal.response.output.length ? [false, true] : [true]) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        assert.equal(calls, 1);
        if (!stream) return upstreamJSON(terminal.response);
        return new Response(sse([
          { type: 'response.output_item.done', item }, terminal
        ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
        { headers: { 'content-type': 'text/event-stream' } });
      };
      const r = await worker.fetch(req('/v1/chat/completions', { stream, messages: [], tools: [functionTool('read_file')] }), env);
      const out = await r.text();
      assert.equal(calls, 1);
      assert.doesNotMatch(out, /"tool_calls"/);
      if (terminal.type === 'response.failed') assert.match(out, /"error"/);
      else assert.equal(r.status, 200);
    }
  }
});
