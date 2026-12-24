import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BridgeError } from './errors.mjs';

// The bridge serves two kinds of models, both on the owner's own logins:
//  - 'claude-cli': the Claude subscription, through the Claude Code CLI;
//  - 'chatgpt':    the ChatGPT plan, through the Codex CLI.
export const PROTOCOLS = ['claude-cli', 'chatgpt'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MODEL_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

// Bump when DEFAULT_MODELS changes in a way existing installs should pick up
// (see migrateModels).
export const DEFAULTS_VERSION = 2;

// ChatGPT "family" models (astra, sol, terra, luna) follow the newest model of
// that family in the ChatGPT plan's own catalog (see chatgptCatalog), so they
// stay current without an update. The deployment here is only the fallback for
// when the catalog can't be read.
export const DEFAULT_MODELS = Object.freeze([
  // Current Claude models (Dec 2026): 1M-token context, 128K output.
  { id: 'bridge-claude-fable', deployment: 'claude-fable-5-2', label: 'Claude · Fable 5.2', protocol: 'claude-cli', contextWindow: 1000000, maxOutputTokens: 128000, defaultEffort: 'high' },
  { id: 'bridge-claude-opus', deployment: 'claude-opus-5-6', label: 'Claude · Opus 5.6', protocol: 'claude-cli', contextWindow: 1000000, maxOutputTokens: 128000, defaultEffort: 'high' },
  { id: 'bridge-claude-sonnet', deployment: 'claude-sonnet-5-6', label: 'Claude · Sonnet 5.6', protocol: 'claude-cli', contextWindow: 1000000, maxOutputTokens: 128000, defaultEffort: 'medium' },
  { id: 'bridge-claude-haiku', deployment: 'claude-haiku-5-5', label: 'Claude · Haiku 5.5', protocol: 'claude-cli', contextWindow: 1000000, maxOutputTokens: 128000, defaultEffort: 'medium' },
  { id: 'bridge-chatgpt-astra', deployment: 'gpt-6.3-astra', family: 'astra', label: 'ChatGPT · Astra (newest)', protocol: 'chatgpt', contextWindow: 272000, maxOutputTokens: 128000, defaultEffort: 'medium' },
  { id: 'bridge-chatgpt-sol', deployment: 'gpt-6.2-sol', family: 'sol', label: 'ChatGPT · Sol (newest)', protocol: 'chatgpt', contextWindow: 500000, maxOutputTokens: 128000, defaultEffort: 'medium' },
  { id: 'bridge-chatgpt-terra', deployment: 'gpt-6.1-terra', family: 'terra', label: 'ChatGPT · Terra (newest)', protocol: 'chatgpt', contextWindow: 500000, maxOutputTokens: 128000, defaultEffort: 'medium' },
  { id: 'bridge-chatgpt-luna', deployment: 'gpt-6-luna', family: 'luna', label: 'ChatGPT · Luna (newest)', protocol: 'chatgpt', contextWindow: 272000, maxOutputTokens: 128000, defaultEffort: 'medium' },
].map(m => Object.freeze({ tokensPerMinute: 0, ...m })));

// Deployments earlier versions shipped as defaults, and what replaces them.
// null = retired (the entry is removed; the catalog still lists the model if
// the ChatGPT plan offers it).
const SUPERSEDED = {
  'claude-fable-5-1': 'bridge-claude-fable',
  'claude-opus-5-5': 'bridge-claude-opus',
  'claude-sonnet-5': 'bridge-claude-sonnet',
  'claude-haiku-4-5-20251001': 'bridge-claude-haiku',
  'gpt-6-astra': 'bridge-chatgpt-astra',
  'gpt-6-sol': 'bridge-chatgpt-sol',
  'gpt-6-luna': 'bridge-chatgpt-luna',
};
const RETIRED_IDS = new Set(['bridge-chatgpt-5-5', 'bridge-chatgpt-5-6-sol', 'bridge-chatgpt-5-6-terra']);

/**
 * Brings a saved model list up to the current defaults once per
 * DEFAULTS_VERSION: drops Azure models (no longer supported), moves default
 * models still on an old deployment to the new one (keeping the owner's
 * effort and limits), removes retired defaults and adds new ones. Models the
 * owner added or changed are kept as they are.
 */
export function migrateModels(saved, fromVersion = 0) {
  const list = (Array.isArray(saved) ? saved : []).filter(m => m && typeof m === 'object' && PROTOCOLS.includes(m.protocol));
  if (fromVersion >= DEFAULTS_VERSION) return list;
  const out = [];
  for (const m of list) {
    if (RETIRED_IDS.has(m.id)) continue;
    const def = DEFAULT_MODELS.find(d => d.id === m.id);
    if (def && SUPERSEDED[m.deployment] === m.id) {
      out.push({ ...def, defaultEffort: m.defaultEffort || def.defaultEffort, tokensPerMinute: m.tokensPerMinute || 0 });
      continue;
    }
    out.push(m);
  }
  for (const def of DEFAULT_MODELS) if (!out.some(m => m.id === def.id)) out.push({ ...def });
  return out;
}

// ── ChatGPT plan catalog ─────────────────────────────────────────────────────
// The Codex CLI keeps the models the signed-in ChatGPT plan offers in
// models_cache.json in its home folder (refreshed by Codex itself). Read-only.
const catalogCache = new Map();
export function chatgptCatalog(codexHome = null) {
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'models_cache.json');
  let mtime = 0;
  try { mtime = statSync(file).mtimeMs; } catch { return []; }
  const hit = catalogCache.get(file);
  if (hit && hit.mtime === mtime) return hit.models;
  let models = [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    models = (Array.isArray(raw?.models) ? raw.models : [])
      .filter(m => typeof m?.slug === 'string' && /^[a-z0-9][a-z0-9.\-]{1,60}$/i.test(m.slug))
      .map(m => ({
        slug: m.slug,
        name: String(m.display_name || m.slug),
        listed: m.visibility === 'list',
        priority: Number.isFinite(m.priority) ? m.priority : 999,
        contextWindow: Number(m.context_window) || 272000,
        efforts: (m.supported_reasoning_levels || []).map(e => e?.effort || e).filter(e => typeof e === 'string'),
        upgrade: m.upgrade?.model || null,
      }))
      .sort((a, b) => a.priority - b.priority);
  } catch { models = []; }
  catalogCache.set(file, { mtime, models });
  return models;
}

const familyOf = slug => /-(astra|sol|terra|luna)$/.exec(slug)?.[1] || null;
export const catalogModelId = slug => `bridge-chatgpt-${slug.replace(/^gpt-/, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`.slice(0, 40);

/**
 * The live model list: the saved models (family models resolved to the
 * newest ChatGPT model of their family) plus every other model the ChatGPT
 * plan lists. Each entry is ready for routeModel.
 */
export function buildRegistry(saved, catalog = []) {
  const listed = catalog.filter(c => c.listed);
  const valid = (Array.isArray(saved) ? saved : []).filter(m => m && MODEL_ID.test(m.id || '') && m.deployment && PROTOCOLS.includes(m.protocol));
  const models = valid.map(m => {
    const entry = {
      id: m.id, deployment: String(m.deployment), label: m.label || m.id, protocol: m.protocol,
      defaultEffort: EFFORTS.includes(m.defaultEffort) ? m.defaultEffort : 'medium',
      contextWindow: Number(m.contextWindow) || 200000,
      maxOutputTokens: Number(m.maxOutputTokens) || 64000,
      tokensPerMinute: Number(m.tokensPerMinute) || 0,
      family: m.family || null,
    };
    if (m.protocol === 'chatgpt') {
      const newest = m.family ? listed.find(c => familyOf(c.slug) === m.family) : null;
      if (newest) { entry.deployment = newest.slug; entry.contextWindow = newest.contextWindow; entry.resolvedName = newest.name; }
      const info = catalog.find(c => c.slug === entry.deployment);
      if (info) entry.efforts = info.efforts;
    }
    return entry;
  });
  const taken = new Set(models.flatMap(m => [m.id, m.deployment]));
  for (const c of listed) {
    const id = catalogModelId(c.slug);
    if (taken.has(id) || taken.has(c.slug) || !MODEL_ID.test(id) || EFFORT_SUFFIX.test(id)) continue;
    taken.add(id); taken.add(c.slug);
    models.push({ id, deployment: c.slug, label: `ChatGPT · ${c.name}`, protocol: 'chatgpt', defaultEffort: 'medium', contextWindow: c.contextWindow, maxOutputTokens: 128000, tokensPerMinute: 0, family: null, efforts: c.efforts, fromCatalog: true });
  }
  return models;
}

export function routeModel(id, models) {
  const s = String(id || '');
  // Effort-suffixed aliases (bridge-claude-opus-high, bridge-chatgpt-astra-max,
  // ...) let clients without a reasoning selector, like Cursor, pick the effort
  // by model name.
  const match = /^(.*)-(low|medium|high|xhigh|max)$/.exec(s);
  if (match) {
    const base = models.find(m => m.id === match[1] || m.deployment === match[1]);
    if (base) return { ...base, effort: match[2] };
  }
  const route = models.find(m => m.id === s || m.deployment === s);
  if (!route) throw new BridgeError(`Unknown model: ${s.slice(0, 80)}. Choose one of ${models.map(m => m.id).join(', ')}, optionally with an effort suffix such as -high.`, 400);
  return route;
}

// Client effort names the bridge doesn't use map to the nearest one.
const EFFORT_ALIASES = { none: 'low', minimal: 'low', ultra: 'max', persistent: 'max' };
export function resolveEffort(body, route) {
  const raw = route.effort ?? body.reasoning?.effort ?? body.reasoning_effort ?? body.output_config?.effort ?? route.defaultEffort ?? 'medium';
  const effort = EFFORT_ALIASES[raw] || raw;
  if (!EFFORTS.includes(effort)) throw new BridgeError('Choose low, medium, high, xhigh, or max reasoning effort', 400);
  return effort;
}
export function outputLimit(body, route) {
  const cap = route.maxOutputTokens ?? 128000;
  const n = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? cap;
  if (!Number.isInteger(n) || n < 1 || n > 1000000) throw new BridgeError('Output limit must be a positive whole number of tokens', 400);
  return Math.min(n, cap);
}
