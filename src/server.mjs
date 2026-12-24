import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { createSink, sendJson, sendOpenAIError, openSse } from './openai-protocol.mjs';
import { BridgeError } from './errors.mjs';
import { EFFORTS, DEFAULT_MODELS, buildRegistry, routeModel, resolveEffort, outputLimit, chatgptCatalog } from './models.mjs';
import { runClaudeCli, activeClaudeConfigDir } from './claude-cli-adapter.mjs';
import { runChatgptCli, activeCodexHome } from './chatgpt-cli-adapter.mjs';
import { assertPlanInUse } from './accounts.mjs';
import { createTpmQueue } from './rate-limiter.mjs';
import { openDb } from './db.mjs';
import { appSettings } from './app-settings.mjs';
import { trimBloat } from './bloat.mjs';
import { optimizePrompt, OPTIMIZER_TIMEOUT_MS } from './optimizer.mjs';

function defaultStateDir() {
  if (process.env.CODEX_BRIDGE_STATE_DIR) return process.env.CODEX_BRIDGE_STATE_DIR;
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA, 'CodexCursorProxy');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'CodexCursorProxy');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'CodexCursorProxy');
}
const stateDir = defaultStateDir();
await mkdir(stateDir, { recursive: true });
const db = openDb(stateDir);
const config = JSON.parse((await readFile(path.join(stateDir, 'config.json'), 'utf8')).replace(/^﻿/, ''));
let VERSION = '';
try { VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || ''; } catch {}

// The saved models plus every model the active ChatGPT plan lists (read from
// the Codex CLI's own catalog). Re-read on every request, so model changes in
// the app and new ChatGPT models apply without a restart. Until a model list
// has been saved (a proxy started without the app), the defaults are served.
function registry() {
  let saved = DEFAULT_MODELS;
  try { saved = db.settingGet('custom-models') ?? DEFAULT_MODELS; } catch {}
  return buildRegistry(saved, chatgptCatalog(activeCodexHome(db, stateDir)));
}

const host = '127.0.0.1', port = Number(process.env.ROUTER_BRIDGE_PORT || config.port || 17834);
const tpmQueue = createTpmQueue();
// Streams still waiting (prompt optimizer, TPM queue) after this long get
// their SSE headers early plus keepalives: Cloudflare drops a response that
// sends no first byte within 100 seconds.
const HOLD_OPEN_MS = 8000;
if (!process.env.ROUTER_BRIDGE_PORT) await writeFile(path.join(stateDir, 'proxy.pid'), String(process.pid));

function clientLabel(req) {
  const explicit = req.headers['x-bridge-client']; if (explicit) return String(explicit).slice(0, 40);
  const ua = String(req.headers['user-agent'] || '');
  if (/cursor/i.test(ua)) return 'Cursor';
  if (/codex/i.test(ua)) return 'Codex';
  if (/openai/i.test(ua)) return 'OpenAI client';
  if (/anthropic|claude/i.test(ua)) return 'Claude client';
  if (!ua) return req.headers['cf-connecting-ip'] ? 'Unknown (public)' : 'Local app';
  return ua.split(/[\/ ]/)[0].slice(0, 24) || 'Unknown';
}

function composition(body, protocol) {
  const cats = { system: { label: 'System & instructions', group: 'scaffolding', chars: 0, count: 0 }, tools: { label: 'Tool definitions', group: 'scaffolding', chars: 0, count: 0 }, user: { label: 'User messages', group: 'conversation', chars: 0, count: 0 }, assistant: { label: 'Assistant history', group: 'conversation', chars: 0, count: 0 }, toolflow: { label: 'Tool calls & results', group: 'conversation', chars: 0, count: 0 } };
  const messages = [];
  const str = v => typeof v === 'string' ? v : JSON.stringify(v ?? '');
  const add = (cat, role, value) => { const s = str(value); cats[cat].chars += s.length; cats[cat].count += 1; if (messages.length < 150) messages.push({ cat, role, chars: s.length, preview: s.slice(0, 400) }); };
  if (protocol === 'chat') {
    for (const m of body.messages || []) {
      if (['system', 'developer'].includes(m.role)) { add('system', m.role, m.content); continue; }
      if (m.role === 'tool') { add('toolflow', 'tool result', m.content); continue; }
      if (m.role === 'assistant') { if (m.content) add('assistant', 'assistant', m.content); for (const c of m.tool_calls || []) add('toolflow', 'tool call', c); continue; }
      add('user', m.role || 'user', m.content);
    }
    for (const t of body.tools || []) add('tools', `tool: ${t?.function?.name || t?.name || 'unnamed'}`, t);
  } else {
    if (body.instructions) add('system', 'instructions', body.instructions);
    const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : (body.input || []);
    for (const item of input) {
      if (item.type === 'function_call' || item.type === 'custom_tool_call') { add('toolflow', 'tool call', item); continue; }
      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') { add('toolflow', 'tool result', item.output); continue; }
      if (item.type === 'reasoning') { add('assistant', 'reasoning', item); continue; }
      const role = item.role || 'user';
      if (['system', 'developer'].includes(role)) add('system', role, item.content);
      else if (role === 'assistant') add('assistant', role, item.content);
      else add('user', role, item.content);
    }
    for (const t of body.tools || []) add('tools', `tool: ${t?.name || t?.function?.name || 'unnamed'}`, t);
  }
  const totalChars = Object.values(cats).reduce((n, c) => n + c.chars, 0);
  for (const c of Object.values(cats)) c.estTokens = Math.ceil(c.chars / 4);
  return { categories: cats, messages, totalChars, estTokens: Math.ceil(totalChars / 4) };
}

function recordDetail(entry, body, req) {
  try {
    const comp = composition(body, entry.protocol);
    db.saveDetail(entry.id, { id: entry.id, at: entry.at, model: entry.model, deployment: entry.deployment, protocol: entry.protocol, effort: entry.effort, bytes: entry.bytes, client: entry.client, via: entry.via, userAgent: String(req.headers['user-agent'] || '').slice(0, 200), remoteIp: String(req.headers['cf-connecting-ip'] || '').slice(0, 60), ...comp });
  } catch {}
}
function addToDetail(id, patch) {
  try { const detail = db.getDetail(id); if (detail) db.saveDetail(id, { ...detail, ...patch }); } catch {}
}

const countedEntries = new WeakSet();

// The bridge's own helper requests (bloat-remover summaries, prompt-optimizer
// decisions) run through this same bridge on the owner key, marked so they are
// neither trimmed nor optimized themselves.
async function askBridgeModel({ prompt, model, client, signal, timeoutMs }) {
  let ownerKey = config.apiKey;
  try { ownerKey = JSON.parse((await readFile(path.join(stateDir, 'config.json'), 'utf8')).replace(/^﻿/, '')).apiKey; } catch {}
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json', 'x-bridge-client': client, 'x-bridge-skip-trim': '1', 'x-bridge-skip-optimize': '1' },
    body: JSON.stringify({ model, stream: false, reasoning_effort: 'low', messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw Error(j?.error?.message || `${model} returned HTTP ${r.status}`);
  return j?.choices?.[0]?.message?.content || '';
}

// Prompt-optimizer decisions are made by the model the request is for, at low
// effort. Parallel requests with the same decision share one model call, and
// after a failure (model not signed in, CLI missing…) optimization pauses for a
// minute for that model instead of delaying every request to it.
const pendingDecisions = new Map();
const optimizerPaused = new Map(); // model id → { until, reason }
function decideOnce(prompt, model) {
  const key = createHash('sha256').update(`${model}\n${prompt}`).digest('hex');
  if (!pendingDecisions.has(key)) {
    // Not tied to one client's connection: other requests may be waiting on it.
    const p = askBridgeModel({ prompt, model, client: 'Prompt optimizer', signal: new AbortController().signal, timeoutMs: OPTIMIZER_TIMEOUT_MS })
      .finally(() => pendingDecisions.delete(key));
    pendingDecisions.set(key, p);
  }
  return pendingDecisions.get(key);
}

// Keys are re-read on every request so a rotate, disable, reset or expiry
// takes effect immediately without restarting the proxy.
async function auth(req) {
  const supplied = Buffer.from((req.headers.authorization || '').replace(/^Bearer /i, ''));
  const matches = v => { const e = Buffer.from(v || ''); return e.length >= 16 && supplied.length === e.length && timingSafeEqual(supplied, e); };
  let ownerKey = config.apiKey;
  try { ownerKey = JSON.parse((await readFile(path.join(stateDir, 'config.json'), 'utf8')).replace(/^﻿/, '')).apiKey; } catch {}
  if (matches(ownerKey)) return { kind: 'owner', label: 'Owner' };
  for (const k of db.guestList()) {
    if (!matches(k.key)) continue;
    if (k.enabled === false) throw new BridgeError('This bridge key has been turned off', 401);
    // A temporary key is gone once its time is up.
    if (k.expiresAt && Date.now() >= Date.parse(k.expiresAt)) { db.guestDelete(k.id); throw new BridgeError('This temporary bridge key has expired', 401); }
    db.guestTouch(k.id);
    return { kind: 'guest', label: k.label || 'Guest', id: k.id };
  }
  return null;
}

// Guest and temporary keys only see the models they can use.
const modelList = who => ({ object: 'list', data: registry().filter(m => who?.kind === 'owner' || m.protocol !== 'chatgpt').flatMap(m => [{ id: m.id, name: m.label }, ...EFFORTS.map(e => ({ id: `${m.id}-${e}`, name: `${m.label} · ${e}` }))].map(v => ({ id: v.id, object: 'model', created: 1789170000, owned_by: m.protocol === 'chatgpt' ? 'openai' : 'anthropic', name: v.name, context_window: m.contextWindow, max_input_tokens: m.contextWindow, max_output_tokens: m.maxOutputTokens, tokens_per_minute: m.tokensPerMinute || 0, reasoning_efforts: EFFORTS }))) });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let sink, entry;
  try {
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { status: 'ok', service: 'router-bridge', modelCount: registry().length, version: VERSION });
    const who = await auth(req);
    if (!who) throw new BridgeError('Invalid bridge API key', 401);
    if (req.method === 'GET' && url.pathname === '/bridge/queue') {
      if (who.kind !== 'owner') throw new BridgeError('Only the owner key can read the queue', 403);
      const models = registry();
      return sendJson(res, 200, { at: new Date().toISOString(), deployments: tpmQueue.snapshot().map(d => ({ ...d, models: models.filter(m => m.deployment === d.deployment).map(m => m.id) })) });
    }
    if (req.method === 'GET' && ['/v1/models', '/models'].includes(url.pathname)) return sendJson(res, 200, modelList(who));
    if (req.method !== 'POST' || !['/v1/chat/completions', '/chat/completions', '/v1/responses', '/responses'].includes(url.pathname)) throw new BridgeError('Not found', 404);
    let bytes = 0; const chunks = []; for await (const chunk of req) { bytes += chunk.length; if (bytes > 32 * 1024 * 1024) throw new BridgeError('Request too large', 413); chunks.push(chunk); }
    let body; try { body = JSON.parse(Buffer.concat(chunks)); } catch { throw new BridgeError('Invalid JSON', 400); }
    const route = routeModel(body.model, registry()), protocol = url.pathname.endsWith('/responses') ? 'responses' : 'chat';
    // ChatGPT plans are personal subscriptions, so guest keys can't use them.
    if (route.protocol === 'chatgpt' && who.kind !== 'owner') throw new BridgeError('ChatGPT plan models can only be used with the bridge owner key.', 403);
    if (body.previous_response_id) throw new BridgeError('Send the full conversation history; previous_response_id is not supported by this stateless bridge.', 400);
    if (protocol === 'chat' && !Array.isArray(body.messages)) throw new BridgeError('messages must be an array', 400);
    const effort = resolveEffort(body, route);
    let estimatedInputTokens = Math.ceil(bytes / 4);
    entry = { effort, contextWindow: route.contextWindow, id: randomUUID(), at: new Date().toISOString(), model: route.id, deployment: route.deployment, protocol, bytes, status: 'running', client: clientLabel(req), via: req.headers['cf-connecting-ip'] ? 'public' : 'local', key: who.label };
    let started = Date.now();
    let ticket = null;
    db.upsertRequest(entry);
    recordDetail(entry, body, req);
    assertPlanInUse(db, route.protocol);
    const abort = new AbortController(); res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    sink = createSink(protocol, res, { stream: Boolean(body.stream), onLifecycle: ({ status, error }) => {
      entry.status = status; entry.durationMs = Date.now() - started; entry.usage = sink.session?.usage;
      if (entry.usage && status !== 'running' && !countedEntries.has(entry)) { countedEntries.add(entry); ticket?.settle(entry.usage); }
      if (error) entry.error = String(error.message).slice(0, 500);
      try { db.upsertRequest(entry); } catch {}
    } });
    const holdOpen = body.stream ? setTimeout(() => { if (!res.headersSent && !res.writableEnded) { openSse(res); res.write(': preparing request\n\n'); } }, HOLD_OPEN_MS) : null;
    const heartbeat = setInterval(() => { if (res.headersSent && !res.writableEnded) res.write(': keepalive\n\n'); }, 15000);
    try {
      const prefs = appSettings(db);
      // Prompt optimizer (Settings → Prompt optimizer): leaves out the parts of
      // the client's instructions and tool list this request doesn't need. A
      // problem here never fails the request; it goes through as sent.
      if (prefs.optimizerLevel !== 'off' && !req.headers['x-bridge-skip-optimize']) {
        const before = body;
        try {
          const paused = optimizerPaused.get(route.id);
          if (paused && Date.now() < paused.until) addToDetail(entry.id, { optimize: { level: prefs.optimizerLevel, skipped: `paused after an error: ${paused.reason}` } });
          else {
            const optimized = await optimizePrompt(body, protocol, prefs.optimizerLevel, {
              decide: prompt => decideOnce(prompt, route.id),
              cache: { get: k => db.summaryGet(k), set: (k, v) => db.summarySet(k, v) },
            });
            if (optimized.stats) {
              body = optimized.body;
              estimatedInputTokens = Math.max(1, estimatedInputTokens - Math.floor((optimized.stats.beforeChars - optimized.stats.afterChars) / 4));
              addToDetail(entry.id, { optimize: optimized.stats });
            }
          }
        } catch (error) {
          body = before;
          if (abort.signal.aborted) throw new BridgeError('Request cancelled by the client', 499);
          const reason = String(error?.message || error).slice(0, 200);
          optimizerPaused.set(route.id, { until: Date.now() + 60000, reason });
          addToDetail(entry.id, { optimize: { level: prefs.optimizerLevel, error: reason } });
        }
      }
      // Bloat remover (Settings → Bloat remover): trims old tool output and
      // history before the request is queued or sent upstream. A problem here
      // never fails the request; it just goes through untrimmed.
      if (prefs.bloatLevel !== 'off' && !req.headers['x-bridge-skip-trim']) {
        try {
          const trimmed = await trimBloat(body, protocol, prefs.bloatLevel, {
            summarize: prefs.bloatLevel === 'deep' ? prompt => askBridgeModel({ prompt, model: prefs.bloatModel, client: 'Bloat remover', signal: abort.signal, timeoutMs: 180000 }) : null,
            cache: { get: k => db.summaryGet(k), set: (k, v) => db.summarySet(k, v) },
          });
          if (trimmed.stats) {
            body = trimmed.body;
            estimatedInputTokens = Math.max(1, estimatedInputTokens - Math.floor((trimmed.stats.beforeChars - trimmed.stats.afterChars) / 4));
            addToDetail(entry.id, { trim: trimmed.stats });
          }
        } catch {}
      }
      // Models with a TPM budget wait here until their estimated tokens fit;
      // models without one pass straight through.
      ticket = await tpmQueue.acquire({
        deployment: route.deployment,
        tokensPerMinute: route.tokensPerMinute,
        estimatedTokens: estimatedInputTokens + outputLimit(body, route),
        estimatedInputTokens,
        signal: abort.signal,
        info: { model: route.id, client: entry.client, requestId: entry.id },
        onQueued: () => { entry.status = 'queued'; try { db.upsertRequest(entry); } catch {} },
      });
      if (!ticket.freestyle) {
        entry.queueMs = ticket.waitedMs;
        entry.queueJumped = ticket.jumpedAhead;
        try { db.queueRecord(route.id, ticket); } catch {}
      }
      entry.status = 'running';
      started = Date.now();
      try { db.upsertRequest(entry); } catch {}
      assertPlanInUse(db, route.protocol); // it may have waited in the queue since the first check
      if (route.protocol === 'claude-cli') await runClaudeCli({ body, protocol, route, effort, sink, signal: abort.signal, stateDir, configDir: activeClaudeConfigDir(db, stateDir), cliPath: prefs.claudeCliPath });
      else await runChatgptCli({ body, protocol, route, effort, sink, signal: abort.signal, stateDir, cliPath: prefs.codexCliPath, codexHome: activeCodexHome(db, stateDir) });
    } finally { clearInterval(heartbeat); clearTimeout(holdOpen); }
  } catch (error) {
    if (entry) { entry.status = 'failed'; entry.error = String(error.message).slice(0, 500); try { db.upsertRequest(entry); } catch {} }
    if (sink) sink.error(error); else sendOpenAIError(res, error);
  }
});
server.requestTimeout = 0; server.keepAliveTimeout = 75000; server.headersTimeout = 80000;
server.listen(port, host, () => console.log(`Cursor Bridge listening on http://${host}:${port}/v1 (Claude and ChatGPT plans)`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); setTimeout(() => process.exit(0), 1000).unref(); });
