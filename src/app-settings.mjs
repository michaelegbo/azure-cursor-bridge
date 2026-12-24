import { DEFAULT_MODELS } from './models.mjs';
import { OPTIMIZER_LEVELS } from './optimizer.mjs';

// App-wide preferences shared by the Electron app and the proxy. Stored in the
// SQLite settings table under 'app-settings'; anything missing or invalid falls
// back to these defaults, so a fresh install works with no configuration.
export const APP_DEFAULTS = Object.freeze({
  // 'auto' = the user's own Cloudflare tunnel when one is configured, else a
  // temporary public URL. 'named' / 'quick' / 'off' force one choice.
  tunnelMode: 'auto',
  // If the user's tunnel fails, publish a temporary public URL instead.
  tunnelFallback: true,
  analyzerModel: 'bridge-claude-haiku',
  claudeCliPath: '',
  codexCliPath: '',
  requestHistoryLimit: 500,
  breakdownLimit: 60,
  // Bloat remover: 'off' | 'small' | 'medium' | 'high' | 'aggressive' | 'deep'.
  bloatLevel: 'off',
  // The model that writes 'deep' summaries; a small, fast one is best.
  bloatModel: 'bridge-claude-haiku',
  // Prompt optimizer: 'off' | 'mild' | 'medium' | 'aggressive' (see optimizer.mjs).
  optimizerLevel: 'off',
});
export const BLOAT_LEVEL_IDS = ['off', 'small', 'medium', 'high', 'aggressive', 'deep'];
export const OPTIMIZER_LEVEL_IDS = OPTIMIZER_LEVELS;

export const TUNNEL_MODES = ['auto', 'named', 'quick', 'off'];
const intIn = (v, min, max, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);
const pathOrEmpty = v => (typeof v === 'string' && v.length <= 1024 && !/[\0\r\n]/.test(v) ? v.trim() : '');
const modelOr = (v, fallback) => (typeof v === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(v) ? v : fallback);

export function normalizeAppSettings(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    tunnelMode: TUNNEL_MODES.includes(s.tunnelMode) ? s.tunnelMode : APP_DEFAULTS.tunnelMode,
    tunnelFallback: typeof s.tunnelFallback === 'boolean' ? s.tunnelFallback : APP_DEFAULTS.tunnelFallback,
    // Azure models are gone; an analyzer saved as one falls back to the default.
    analyzerModel: /^azure-/.test(s.analyzerModel || '') ? APP_DEFAULTS.analyzerModel : modelOr(s.analyzerModel, APP_DEFAULTS.analyzerModel),
    claudeCliPath: pathOrEmpty(s.claudeCliPath),
    codexCliPath: pathOrEmpty(s.codexCliPath),
    requestHistoryLimit: intIn(s.requestHistoryLimit, 50, 10000, APP_DEFAULTS.requestHistoryLimit),
    breakdownLimit: intIn(s.breakdownLimit, 10, 1000, APP_DEFAULTS.breakdownLimit),
    bloatLevel: BLOAT_LEVEL_IDS.includes(s.bloatLevel) ? s.bloatLevel : APP_DEFAULTS.bloatLevel,
    bloatModel: modelOr(s.bloatModel, APP_DEFAULTS.bloatModel),
    optimizerLevel: OPTIMIZER_LEVELS.includes(s.optimizerLevel) ? s.optimizerLevel : APP_DEFAULTS.optimizerLevel,
  };
}

export function appSettings(db) {
  try { return normalizeAppSettings(db.settingGet('app-settings') || {}); } catch { return normalizeAppSettings(); }
}

// Models a fresh install starts with (and "reset models to defaults" restores).
export const DEFAULT_CUSTOM_MODELS = DEFAULT_MODELS;
