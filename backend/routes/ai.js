const router      = require('express').Router();
const requireAuth = require('../middleware/auth');
const db          = require('../db');
const { decrypt } = require('../services/crypto');
const { TOOLS, runTool } = require('../services/ai-tools');

// DB-stored key/model for a provider, if an admin has set one via Admin — Users & Access;
// falls back to .env so a zero-config deployment keeps working untouched. api_key is
// stored encrypted (see routes/ai-settings.js's PUT handler) — decrypted here, the one
// place it's actually used to call a provider. A decrypt failure (encryption secret
// rotated out from under an existing row, or a corrupted value) is treated as "not
// configured" rather than crashing the chat endpoint.
function dbRow(provider) {
  const row = db.prepare('SELECT api_key, model FROM ai_provider_keys WHERE provider = ?').get(provider);
  if (!row) return row;
  try {
    return { ...row, api_key: decrypt(row.api_key) };
  } catch (e) {
    console.error(`[ai] Failed to decrypt stored key for ${provider}:`, e.message);
    return null;
  }
}

// ── Upstream errors ─────────────────────────────────────────────────────────────────
// A provider rejecting the request used to surface only as a generic "AI service returned
// an error." — the real reason (no credit, bad key, unknown model…) was only in the server
// log. These turn it into a plain-language reason the chat can show to admins.
const PROVIDER_NAMES = { gemini: 'Gemini', openai: 'ChatGPT (OpenAI)', groq: 'Groq', claude: 'Claude' };

function upstreamError(provider, status, detail) {
  let message = '', code = '';
  try {
    const j = JSON.parse(detail);
    const e = j.error || j;
    message = e.message || '';
    code = e.code || e.type || e.status || '';
  } catch { message = detail || ''; }
  return { type: 'error', provider, status, code: String(code), message: String(message).slice(0, 300) };
}

// Plain-language explanation of an upstream error, with what to do about it.
function explainUpstream(err) {
  const name = PROVIDER_NAMES[err.provider] || err.provider;
  const text = `${err.code} ${err.message}`.toLowerCase();
  if (err.status === 401 || /invalid.*(api.?key|x-api-key)|incorrect api key|api key not valid|authentication/.test(text))
    return `${name} rejected the API key (${err.status}). The key is wrong, revoked, or was pasted with extra characters — save a fresh key in Admin — Users & Access.`;
  if (/insufficient_quota|quota|billing|credit balance/.test(text))
    return `${name} says the account has no API credit (${err.status} ${err.code || 'quota'}). API usage is billed separately from a ChatGPT/Claude subscription — add credit in the provider's billing settings.`;
  if (err.status === 429)
    return `${name} is rate-limiting requests (429). Wait a minute and try again, or raise the account's rate limit.`;
  if (err.status === 404 || /model_not_found|does not exist|not found/.test(text))
    return `${name} doesn't recognise the model (${err.status}). Clear the model override in Admin — Users & Access to use the default, or enter a valid model name.`;
  if (err.status === 403)
    return `${name} refused access (403) — the key's project or organisation isn't allowed to use this model or API.`;
  if (err.status >= 500)
    return `${name} is having a problem on its side (${err.status}). Try again shortly.`;
  return `${name} returned an error (${err.status}).`;
}

// The server couldn't reach the provider at all (DNS, firewall, proxy, TLS).
function explainNetwork(e, provider) {
  const name = PROVIDER_NAMES[provider] || provider;
  const code = e.cause?.code || e.code || '';
  return `The server couldn't reach ${name}${code ? ` (${code})` : ''} — outbound internet access from the server to the provider's API is likely blocked by a firewall or proxy.`;
}

// ── Agent loop (docs/agentic-ai-roadmap.md, layer 1) ─────────────────────────────────
// Each provider's callX() makes ONE upstream request and returns a normalized shape:
//   { type: 'text', content }                                        — final answer
//   { type: 'tool_calls', calls: [{ id, name, args }], native }       — wants tool(s) run
// `native` is whatever that provider needs appended to ITS OWN message history to
// continue the conversation (shape differs completely per provider — OpenAI/Groq use
// role:'assistant'+tool_calls then role:'tool' turns; Claude uses content blocks; Gemini
// uses functionCall/functionResponse parts) — callX() owns that shape entirely; the loop
// below never inspects it, just passes it back on the next call.
const MAX_TOOL_ITERATIONS = 6;

// Gemini only accepts 'user' / 'model' roles; system messages go in systemInstruction.
function toGeminiContents(messages) {
  return messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
}

function toGeminiTools(tools) {
  if (!tools?.length) return undefined;
  return [{ functionDeclarations: tools.map(t => {
    // Gemini rejects an OBJECT schema with empty `properties` (the shape every no-argument
    // tool here uses, e.g. get_tax_summary) with a 400 — its own convention for a no-arg
    // function is to omit `parameters` entirely. OpenAI/Groq/Claude all accept
    // {type:'object', properties:{}} fine, so this is adapted here rather than in the
    // tool definitions themselves, which stay correct for those three providers.
    const hasProps = t.parameters?.properties && Object.keys(t.parameters.properties).length > 0;
    return { name: t.name, description: t.description, parameters: hasProps ? t.parameters : undefined };
  }) }];
}

async function callGemini(messages, apiKey, modelOverride, tools, nativeHistory) {
  // gemini-2.0-flash was retired by Google (returns 404 for everyone, not key-specific) —
  // gemini-3.6-flash is the current default. Override with GEMINI_MODEL if that changes again.
  const model = modelOverride || process.env.GEMINI_MODEL || 'gemini-3.6-flash';
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const contents = nativeHistory || toGeminiContents(messages);
  const body = {
    ...(system && { systemInstruction: { parts: [{ text: system }] } }),
    contents,
    tools: toGeminiTools(tools),
    // gemini-3.6-flash spends output tokens on hidden "thinking" before the visible reply —
    // an uncapped thinking budget regularly ate the entire token limit on ordinary
    // questions, cutting the answer off mid-sentence with no visible text at all. Capping
    // thinkingBudget and raising the ceiling leaves guaranteed room for the actual answer.
    generationConfig: { maxOutputTokens: 800, temperature: 0.5, thinkingConfig: { thinkingBudget: 200 } }
  };
  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  );
  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 300);
    console.error('Gemini error:', upstream.status, detail);
    return upstreamError('gemini', upstream.status, detail);
  }
  const j = await upstream.json();
  const parts = j.candidates?.[0]?.content?.parts || [];
  const functionCalls = parts.filter(p => p.functionCall);
  if (functionCalls.length) {
    return {
      type: 'tool_calls',
      calls: functionCalls.map((p, i) => ({ id: `${i}`, name: p.functionCall.name, args: p.functionCall.args || {} })),
      native: [...contents, { role: 'model', parts: functionCalls.map(p => ({ functionCall: p.functionCall })) }]
    };
  }
  const text = parts.map(p => p.text).filter(Boolean).join('');
  return { type: 'text', content: text };
}

function geminiToolResultTurn(calls, results) {
  return { role: 'user', parts: calls.map((c, i) => ({ functionResponse: { name: c.name, response: { result: results[i] } } })) };
}

// ── OpenAI-compatible (OpenAI + Groq both speak this format) ─────────────────────────
function toOpenAiTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

async function callOpenAiCompatible(url, defaultModel, messages, apiKey, modelOverride, tools, nativeHistory) {
  const upstream = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: modelOverride || defaultModel,
      messages: nativeHistory || messages,
      tools: toOpenAiTools(tools),
      max_tokens: 800,
      temperature: 0.5
    })
  });
  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 300);
    console.error(`${url} error:`, upstream.status, detail);
    return upstreamError(url.includes('groq.com') ? 'groq' : 'openai', upstream.status, detail);
  }
  const j = await upstream.json();
  const message = j.choices?.[0]?.message;
  if (message?.tool_calls?.length) {
    return {
      type: 'tool_calls',
      calls: message.tool_calls.map(tc => ({ id: tc.id, name: tc.function.name, args: JSON.parse(tc.function.arguments || '{}') })),
      native: [...(nativeHistory || messages), message]
    };
  }
  return { type: 'text', content: message?.content || '' };
}

function openAiToolResultTurns(calls, results) {
  return calls.map((c, i) => ({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(results[i]) }));
}

async function callGroq(messages, apiKey, modelOverride, tools, nativeHistory) {
  // llama-3.1-8b-instant was retired by Groq (404s for everyone, not key-specific —
  // found while smoke-testing the agent loop). openai/gpt-oss-20b is current and
  // supports tool-calling; override with GROQ_MODEL if Groq's lineup changes again.
  return callOpenAiCompatible('https://api.groq.com/openai/v1/chat/completions', process.env.GROQ_MODEL || 'openai/gpt-oss-20b', messages, apiKey, modelOverride, tools, nativeHistory);
}

async function callOpenAI(messages, apiKey, modelOverride, tools, nativeHistory) {
  return callOpenAiCompatible('https://api.openai.com/v1/chat/completions', 'gpt-4o-mini', messages, apiKey, modelOverride, tools, nativeHistory);
}

// ── Claude ─────────────────────────────────────────────────────────────────────────
function toClaudeTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

async function callClaude(messages, apiKey, modelOverride, tools, nativeHistory) {
  const model = modelOverride || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const chatMessages = nativeHistory || messages.filter(m => m.role !== 'system');
  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model, max_tokens: 800, temperature: 0.5,
      ...(system && { system }),
      tools: toClaudeTools(tools),
      messages: chatMessages
    })
  });
  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 300);
    console.error('Claude error:', upstream.status, detail);
    return upstreamError('claude', upstream.status, detail);
  }
  const j = await upstream.json();
  const toolUses = (j.content || []).filter(b => b.type === 'tool_use');
  if (j.stop_reason === 'tool_use' && toolUses.length) {
    return {
      type: 'tool_calls',
      calls: toolUses.map(b => ({ id: b.id, name: b.name, args: b.input || {} })),
      native: [...chatMessages, { role: 'assistant', content: j.content }]
    };
  }
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return { type: 'text', content: text };
}

function claudeToolResultTurn(calls, results) {
  return {
    role: 'user',
    content: calls.map((c, i) => ({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(results[i]) }))
  };
}

// Provider is forced via Admin's "active provider" setting, or failing that AI_PROVIDER
// ('gemini' | 'openai' | 'groq' | 'claude'), or picked by whichever key is set (DB first,
// then .env), in that same priority order.
const PROVIDERS = {
  gemini: { envKey: 'GEMINI_KEY',    call: callGemini,  toolResultTurn: (calls, results) => [geminiToolResultTurn(calls, results)] },
  openai: { envKey: 'OPENAI_KEY',    call: callOpenAI,  toolResultTurn: openAiToolResultTurns },
  groq:   { envKey: 'GROQ_KEY',      call: callGroq,    toolResultTurn: openAiToolResultTurns },
  claude: { envKey: 'ANTHROPIC_KEY', call: callClaude,  toolResultTurn: (calls, results) => [claudeToolResultTurn(calls, results)] }
};

// Resolves the provider to use plus the key/model it should run with — DB-stored key wins
// over .env when both exist for the same provider.
function resolveProvider() {
  const activeSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'ai_active_provider'").get()?.value;
  const forced = (activeSetting || process.env.AI_PROVIDER || '').toLowerCase();

  const hasConfig = name => dbRow(name) || process.env[PROVIDERS[name].envKey];
  const provider = (forced && PROVIDERS[forced] && hasConfig(forced))
    ? forced
    : Object.keys(PROVIDERS).find(hasConfig);

  if (!provider) return null;
  const row = dbRow(provider);
  return {
    name:   provider,
    apiKey: row?.api_key || process.env[PROVIDERS[provider].envKey],
    model:  row?.model || null,
  };
}

// Runs the tool-calling loop against whichever provider is active, for up to
// MAX_TOOL_ITERATIONS round trips, executing each requested tool (services/ai-tools.js —
// permission-checked and audit-logged there) and feeding the result back before asking
// the model to continue. Returns the same { choices: [{ message }] } shape the frontend
// already expects, whether or not any tool was actually used — this is a drop-in upgrade
// to the existing /chat endpoint, not a new one.
async function runAgentLoop(messages, resolved, user) {
  const provider = PROVIDERS[resolved.name];
  let nativeHistory = null;
  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    const out = await provider.call(messages, resolved.apiKey, resolved.model, TOOLS, nativeHistory);
    if (!out || out.type === 'error') return out || null;
    if (out.type === 'text') return { choices: [{ message: { role: 'assistant', content: out.content } }] };

    const results = await Promise.all(out.calls.map(c => runTool(c.name, c.args, user)));
    nativeHistory = [...out.native, ...provider.toolResultTurn(out.calls, results)];
  }
  return { choices: [{ message: { role: 'assistant', content: "I wasn't able to finish looking that up within my step limit — try asking a narrower question." } }] };
}

// POST /api/ai/chat — proxy to whichever provider is configured so the API key never reaches the browser
router.post('/chat', requireAuth, async (req, res) => {
  const { messages } = req.body || {};
  if (!Array.isArray(messages) || !messages.length)
    return res.status(400).json({ error: 'messages array is required.' });

  const resolved = resolveProvider();
  if (!resolved)
    return res.status(503).json({ error: 'AI service not configured.' });

  // Admins get the specific reason (and what to fix); everyone else keeps the generic
  // message, since the fix is an admin setting anyway.
  const isAdmin = !!req.user?.isAdmin;
  const reply = (status, generic, specific) =>
    res.status(status).json({ error: isAdmin && specific ? specific : generic });
  try {
    const result = await runAgentLoop(messages, resolved, req.user);
    if (!result) return reply(502, 'AI service returned an error.');
    if (result.type === 'error') return reply(502, 'AI service returned an error.', explainUpstream(result));
    res.json(result);
  } catch (e) {
    const network = e.name === 'TypeError' && /fetch failed/i.test(e.message);
    console.error('AI proxy error:', e.message, e.cause?.code || '');
    reply(network ? 502 : 500, network ? 'AI service is unreachable.' : 'Server error.',
      network ? explainNetwork(e, resolved.name) : `Server error: ${e.message}`);
  }
});

module.exports = router;
