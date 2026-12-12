// One `complete()` for whatever model is configured.
//
// Workers AI is the default because it needs no API key and its free
// allocation is enough for a personal assistant. Gemini is a fallback for
// when the daily neuron budget runs out.

const GEMINI_MODEL = 'gemini-2.5-flash';

export function modelName(env) {
  return env.MODEL || '@cf/openai/gpt-oss-120b';
}

function asArguments(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return { raw: value };
    }
  }
  return value;
}

function pickUsage(resp) {
  const u = (resp && (resp.usage || resp.usage_metadata)) || null;
  if (!u) return { inTokens: 0, outTokens: 0 };
  const inTokens = u.prompt_tokens || u.input_tokens || u.promptTokenCount || 0;
  const outTokens = u.completion_tokens || u.output_tokens || u.candidatesTokenCount || 0;
  return { inTokens, outTokens };
}

// Workers AI replies differ a little per model, so read them all the same way.
function normalize(resp) {
  let text = '';
  let calls = [];
  if (typeof resp === 'string') {
    text = resp;
  } else if (resp && typeof resp === 'object') {
    if (typeof resp.response === 'string') text = resp.response;
    if (resp.response && typeof resp.response === 'object') {
      if (typeof resp.response.content === 'string') text = resp.response.content;
      if (Array.isArray(resp.response.tool_calls)) calls = resp.response.tool_calls;
    }
    if (Array.isArray(resp.tool_calls)) calls = resp.tool_calls;
    if (Array.isArray(resp.choices) && resp.choices[0] && resp.choices[0].message) {
      const m = resp.choices[0].message;
      if (typeof m.content === 'string' && m.content) text = m.content;
      if (Array.isArray(m.tool_calls)) {
        calls = m.tool_calls.map((t) => ({
          name: t.function ? t.function.name : t.name,
          arguments: t.function ? t.function.arguments : t.arguments,
        }));
      }
    }
  }
  return {
    text: String(text || '').trim(),
    toolCalls: (calls || [])
      .map((c) => ({
        name: c.name || (c.function && c.function.name) || '',
        args: asArguments(c.arguments || (c.function && c.function.arguments)),
      }))
      .filter((c) => c.name),
  };
}

async function runWorkersAI(env, { messages, tools, temperature, maxTokens }) {
  const params = { messages, temperature: temperature ?? 0.4, max_tokens: maxTokens ?? 700, stream: false };
  if (tools && tools.length) params.tools = tools;
  const resp = await env.AI.run(modelName(env), params);
  return { ...normalize(resp), ...pickUsage(resp), model: modelName(env) };
}

function toGeminiContents(messages) {
  const contents = [];
  const push = (role, part) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else contents.push({ role, parts: [part] });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', { text: m.content });
    else if (m.role === 'assistant') {
      if (m.toolCalls && m.toolCalls.length) {
        for (const tc of m.toolCalls) push('model', { functionCall: { name: tc.name, args: tc.args } });
        if (m.content) push('model', { text: m.content });
      } else {
        push('model', { text: m.content || ' ' });
      }
    } else if (m.role === 'tool') {
      push('user', { functionResponse: { name: m.name, response: { result: m.content } } });
    }
  }
  return contents;
}

async function runGemini(env, { messages, tools, temperature, maxTokens, system }) {
  const systemText = system || (messages.find((m) => m.role === 'system') || {}).content || '';
  const body = {
    contents: toGeminiContents(messages.filter((m) => m.role !== 'system')),
    generationConfig: { temperature: temperature ?? 0.4, maxOutputTokens: maxTokens ?? 700 },
  };
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
  if (tools && tools.length) {
    body.tools = [{
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    }];
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`gemini: ${data && data.error ? data.error.message : res.status}`);
  }
  const candidate = (data.candidates || [])[0] || {};
  const parts = (candidate.content && candidate.content.parts) || [];
  let text = '';
  const toolCalls = [];
  for (const part of parts) {
    if (part.text) text += part.text;
    if (part.functionCall) toolCalls.push({ name: part.functionCall.name, args: part.functionCall.args || {} });
  }
  return {
    text: text.trim(),
    toolCalls,
    ...pickUsage(data),
    model: GEMINI_MODEL,
  };
}

export async function complete(env, request) {
  const messages = request.messages;
  try {
    return await runWorkersAI(env, request);
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    const quota = /quota|neuron|limit|capacity|rate/i.test(message);
    if (env.GEMINI_API_KEY && (quota || !env.AI)) {
      return await runGemini(env, request);
    }
    throw err;
  }
}
