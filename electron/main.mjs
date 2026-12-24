import { app, BrowserWindow, ipcMain, clipboard, shell } from 'electron';
import net from 'node:net';
import { appendFile, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { existsSync, statSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { createSecrets } from './secrets.mjs';
import { createRuntime, isBridgeHealth } from './runtime.mjs';
import { createCodexSwitch } from './codex-switch.mjs';
import { createCloudflareConnect, HOSTNAME, TUNNEL_TOKEN, LOGIN_URL } from './cloudflare-connect.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const icon = path.join(here, 'icon.png');
const bridgeRoot = app.isPackaged ? path.join(process.resourcesPath, 'bridge') : path.resolve(here, '..');
function defaultStateDir() {
  if (process.env.CODEX_BRIDGE_STATE_DIR) return process.env.CODEX_BRIDGE_STATE_DIR;
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA, 'CodexCursorProxy');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'CodexCursorProxy');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'CodexCursorProxy');
}
const state = defaultStateDir();
await mkdir(state, { recursive: true });
const codexSwitch = createCodexSwitch({ stateDir: state, assetsDir: here });
const { EFFORTS, MODEL_ID, EFFORT_SUFFIX, PROTOCOLS, DEFAULTS_VERSION, buildRegistry, chatgptCatalog, migrateModels } = await import(pathToFileURL(path.join(bridgeRoot, 'src/models.mjs')).href);
const { codexCliPath, chatgptAccountDir, activeCodexHome } = await import(pathToFileURL(path.join(bridgeRoot, 'src/chatgpt-cli-adapter.mjs')).href);
const { claudeAccountDir, claudeCliPath: findClaudeCli } = await import(pathToFileURL(path.join(bridgeRoot, 'src/claude-cli-adapter.mjs')).href);
const { appSettings, normalizeAppSettings, DEFAULT_CUSTOM_MODELS, BLOAT_LEVEL_IDS, OPTIMIZER_LEVEL_IDS } = await import(pathToFileURL(path.join(bridgeRoot, 'src/app-settings.mjs')).href);
const { openDb } = await import(pathToFileURL(path.join(bridgeRoot, 'src/db.mjs')).href);

let win;
let lifecycle = Promise.resolve();
let lifecycleAction = '';
const primaryInstance = app.requestSingleInstanceLock();

async function lifecycleLog(message) {
  try { await appendFile(path.join(state, 'lifecycle.log'), `${new Date().toISOString()} ${message}\n`); } catch {}
}
async function json(name) {
  try { return JSON.parse((await readFile(path.join(state, name), 'utf8')).replace(/^﻿/, '')); } catch { return null; }
}
const newKeyValue = () => 'ccp_' + randomBytes(32).toString('base64url');
async function ensureConfig() {
  if (await json('config.json')) return;
  await writeFile(path.join(state, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 17834, apiKey: newKeyValue() }, null, 2));
}

// Windows only: keep the MSIX-virtualized shadow copy of the state dir in sync
// so a bridge launched under an MSIX app context sees the same credentials.
// Only for the real state dir: an app started on another one (tests, a second
// profile) must never overwrite the real bridge's shadow copy.
const mirrorState = process.platform === 'win32' && !process.env.CODEX_BRIDGE_STATE_DIR ? path.join(process.env.LOCALAPPDATA, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'CodexCursorProxy') : null;
async function mirrorWrite(name, text) {
  if (!mirrorState || !existsSync(mirrorState)) return;
  try { await writeFile(path.join(mirrorState, name), text); } catch {}
}

const secrets = createSecrets(state);
const runtime = createRuntime({ stateDir: state, bridgeRoot, secrets, log: lifecycleLog, tunnelPrefs: () => (db ? appSettings(db) : {}) });
const cloudflare = createCloudflareConnect({ stateDir: state, secrets, log: lifecycleLog, command: () => ({ file: runtime.cloudflaredPath(), args: [] }) });
let db;

async function health() {
  const config = await json('config.json');
  if (!config?.port) return null;
  try { return await (await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; }
}
async function liveQueue() {
  const config = await json('config.json');
  if (!config?.port || !config.apiKey) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${config.port}/bridge/queue`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function runLifecycle(action) {
  await lifecycleLog(`${action} requested`);
  if (action === 'stop') {
    await runtime.stop();
    const result = await health();
    if (isBridgeHealth(result)) throw Error('The bridge is still responding after stop.');
    await lifecycleLog('stop complete');
    return 'Bridge stopped';
  }
  // 'tunnel' re-applies the public URL settings (keeps a matching tunnel);
  // 'tunnel-reconnect' always reconnects it.
  if (action === 'tunnel' || action === 'tunnel-reconnect') {
    const status = await runtime.restartTunnel({ force: action === 'tunnel-reconnect' });
    await lifecycleLog(`${action} (${status.tunnel.mode || 'failed'})`);
    return tunnelMessage('Public URL updated', status);
  }
  // 'restart-all' (port change): the tunnel must follow the proxy to the new port.
  if (action === 'restart-all') await runtime.stop();
  else if (action === 'restart') await runtime.stopProxy();
  const status = await runtime.start();
  const result = await health();
  if (!isBridgeHealth(result)) throw Error('The bridge started but the local health check failed.');
  await lifecycleLog(`${action} healthy`);
  return tunnelMessage(action === 'start' ? 'Bridge started' : 'Bridge restarted', status);
}
function tunnelMessage(base, status) {
  if (status?.tunnel?.ok === false) return `${base} locally. Public URL failed: ${status.tunnel.error}`;
  if (status?.tunnel?.mode === 'off') return `${base} — local only (public URL is off in Settings).`;
  if (status?.tunnel?.note) return `${base}. ${status.tunnel.note}`;
  return base;
}

function queueLifecycle(action) {
  const queued = lifecycle.then(async () => {
    lifecycleAction = action;
    try { return await runLifecycle(action); }
    finally { lifecycleAction = ''; }
  });
  lifecycle = queued.catch(() => {});
  return queued;
}

const maskKey = v => v ? `${v.slice(0, 8)}…${v.slice(-4)}` : '';
// A guest key with an end time is a temporary key: it is deleted once that
// time passes (here, and by the proxy if it is used after its time).
const keyView = k => ({ id: k.id, label: k.label, kind: k.expiresAt ? 'temporary' : 'guest', masked: maskKey(k.key), status: k.enabled === false ? 'disabled' : 'active', createdAt: k.createdAt || null, expiresAt: k.expiresAt || null, requests: k.requests || 0, lastUsedAt: k.lastUsedAt || null, history: (k.history || []).map(h => ({ v: h.v, createdAt: h.createdAt, masked: maskKey(h.key) })) });
const MAX_TEMPORARY_MS = 366 * 86400000;
// What someone given a key needs: where to connect and which models it can use.
async function accessInfo(kind) {
  const tunnel = await json('tunnel.json'), config = await json('config.json');
  const publicUrl = tunnel?.mode !== 'off' ? tunnel?.baseUrl || '' : '';
  return {
    baseUrl: publicUrl || (config?.port ? `http://127.0.0.1:${config.port}/v1` : ''),
    local: !publicUrl,
    models: modelRegistry().filter(m => kind === 'owner' || m.protocol !== 'chatgpt').map(m => m.id),
  };
}
const fmtEnd = iso => new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
async function setupDetails(kind, label, key, expiresAt) {
  const info = await accessInfo(kind);
  return [
    kind === 'owner' ? 'Router Bridge access' : `Router Bridge access for ${label}`,
    `Base URL: ${info.baseUrl}${info.local ? ' (works on this computer only: the public URL is off)' : ''}`,
    `API key: ${key}`,
    `Models: ${info.models.join(', ')}`,
    ...(expiresAt ? [`Works until: ${fmtEnd(expiresAt)}. After that the key stops working.`] : []),
    'In Cursor: Settings → Models → API Keys. Turn on OpenAI API Key and paste the key, turn on Override OpenAI Base URL and paste the base URL, then add the model names. Any other OpenAI-compatible client works with the same base URL and key.',
  ].join('\n');
}

// The same live list the proxy serves: saved models plus every model the
// active ChatGPT plan lists. Catalog models (fromCatalog) come from the plan
// and can't be removed here; saving one makes it a saved model.
function modelRegistry() {
  return buildRegistry(db.settingGet('custom-models') || [], chatgptCatalog(activeCodexHome(db, state)));
}
const PROTOCOL_NAMES = { 'claude-cli': 'Claude (your Claude subscription, via the Claude CLI)', chatgpt: 'ChatGPT (your ChatGPT plan, via the Codex CLI)' };
ipcMain.handle('bridge:models', async (_e, cmd) => {
  const action = cmd?.action;
  const custom = db.settingGet('custom-models') || [];
  if (action === 'delete') {
    const id = String(cmd.id || '');
    if (!custom.some(m => m.id === id)) {
      if (modelRegistry().some(m => m.id === id && m.fromCatalog)) throw Error('This model comes from your ChatGPT plan’s own model list, so it can’t be removed here.');
      throw Error('Model not found');
    }
    db.settingSet('custom-models', custom.filter(m => m.id !== id));
    return { message: `Model “${id}” removed. Requests to it now fail closed.` };
  }
  if (action === 'save') {
    const id = String(cmd.model?.id || '').trim().toLowerCase();
    if (!MODEL_ID.test(id)) throw Error('Model id must be 2-40 lowercase letters, digits or dashes');
    if (EFFORT_SUFFIX.test(id)) throw Error('Model id must not end in an effort suffix (-low, -medium, -high, -xhigh, -max)');
    const deployment = String(cmd.model?.deployment || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9.\-[\]]{0,79}$/.test(deployment)) throw Error('Enter the model name the CLI uses, for example claude-opus-5-6, opus or gpt-6.2-sol');
    const protocol = cmd.model?.protocol;
    if (!PROTOCOLS.includes(protocol)) throw Error(`Pick where the model runs: ${Object.values(PROTOCOL_NAMES).join(' or ')}`);
    const contextWindow = Number(cmd.model?.contextWindow);
    if (!Number.isInteger(contextWindow) || contextWindow < 1000 || contextWindow > 10000000) throw Error('Context window must be between 1,000 and 10,000,000 tokens');
    const maxOutputTokens = Number(cmd.model?.maxOutputTokens);
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 128000) throw Error('Max output must be between 256 and 128,000 tokens');
    const tokensPerMinute = Number(cmd.model?.tokensPerMinute ?? 0);
    if (!Number.isInteger(tokensPerMinute) || (tokensPerMinute !== 0 && tokensPerMinute < 1000) || tokensPerMinute > 100000000) throw Error('Tokens per minute must be 0 (off) or between 1,000 and 100,000,000');
    const defaultEffort = EFFORTS.includes(cmd.model?.defaultEffort) ? cmd.model.defaultEffort : 'medium';
    const prior = custom.find(m => m.id === id);
    const entry = { id, deployment, label: String(cmd.model?.label || '').trim().slice(0, 60) || id, protocol, contextWindow, maxOutputTokens, tokensPerMinute, defaultEffort };
    // A ChatGPT family model keeps following the newest model of its family.
    if (prior?.family && protocol === 'chatgpt') entry.family = prior.family;
    const existing = custom.findIndex(m => m.id === id);
    if (existing >= 0) custom[existing] = entry; else custom.push(entry);
    db.settingSet('custom-models', custom);
    return { message: `Model “${id}” saved — it is live on the next request (add it in Cursor's model list to use it there)` };
  }
  throw Error('Unknown models action');
});

// ── Settings page: public URL (Cloudflare), bridge server, tools, local data ──
async function mirrorRemove(name) { if (mirrorState) await rm(path.join(mirrorState, name), { force: true, recursive: true }).catch(() => {}); }
async function forgetTunnel() {
  await rm(path.join(state, 'named-tunnel.json'), { force: true });
  await mirrorRemove('named-tunnel.json');
  await secrets.remove('tunnel-token');
  await rm(path.join(state, 'tunnel-token.dpapi'), { force: true }); // legacy copy would be re-imported
  if (appSettings(db).tunnelMode === 'named') saveAppSettings({ tunnelMode: 'auto' });
}

// "Connect Cloudflare": browser sign-in, then Router Bridge creates its own
// tunnel and hostname in that account and switches the public URL to it.
ipcMain.handle('bridge:cloudflare', async (_e, cmd) => {
  const action = cmd?.action;
  if (action === 'status') return cloudflare.status();
  if (action === 'login') return cloudflare.login();
  if (action === 'cancel') return cloudflare.cancel();
  if (action === 'reset') return cloudflare.reset();
  if (action === 'sign-out') return cloudflare.signOut();
  if (action === 'open-login') {
    const url = cloudflare.status().url;
    if (!LOGIN_URL.test(url)) throw Error('The Cloudflare sign-in has not started.');
    await shell.openExternal(url);
    return cloudflare.status();
  }
  if (action === 'open-dashboard') {
    const id = cloudflare.status().accountId;
    await shell.openExternal(/^[0-9a-f]{32}$/i.test(id) ? `https://one.dash.cloudflare.com/${id}/networks/tunnels` : 'https://one.dash.cloudflare.com/');
    return cloudflare.status();
  }
  if (action !== 'create') throw Error('Unknown Cloudflare action');
  const made = await cloudflare.create(cmd.hostname);
  const prior = await json('named-tunnel.json') || {};
  const text = JSON.stringify({ hostname: made.hostname, tunnelName: made.tunnelName, tunnelId: made.tunnelId, zone: made.zone, managed: 'app', createdAt: new Date().toISOString(), ...(prior.hostname && prior.managed !== 'app' ? { replaced: prior.hostname } : {}) }, null, 2);
  await writeFile(path.join(state, 'named-tunnel.json'), text);
  await mirrorWrite('named-tunnel.json', text);
  await secrets.set('tunnel-token', made.token);
  saveAppSettings({ tunnelMode: 'named' });
  const message = await queueLifecycle('tunnel-reconnect');
  const tunnel = await json('tunnel.json');
  const ok = tunnel?.mode === 'named' && tunnel.publicUrl === `https://${made.hostname}`;
  cloudflare.finish(ok, ok ? '' : message);
  return { ...cloudflare.status(), ok, message: ok ? `Connected: https://${made.hostname} is your permanent URL.` : message };
});

// Fixed help links the window may open in the browser.
const LINKS = { claudeCode: 'https://claude.com/claude-code', codex: 'https://openai.com/codex/', cloudflareSignup: 'https://dash.cloudflare.com/sign-up' };
ipcMain.handle('bridge:open-link', async (_e, name) => {
  if (!Object.hasOwn(LINKS, name)) throw Error('Unknown link');
  await shell.openExternal(LINKS[name]);
  return { message: 'Opened in your browser.' };
});

async function tunnelConfigInfo() {
  const named = await json('named-tunnel.json');
  return { hostname: named?.hostname || '', hasToken: secrets.has('tunnel-token'), tunnelName: named?.tunnelName || '', managed: named?.managed === 'app', tunnelId: named?.tunnelId || '', zone: named?.zone || '' };
}
function systemInfo() {
  const s = appSettings(db);
  const claude = claudeExe(), codex = codexExe();
  const loginItemSupported = process.platform === 'win32' || process.platform === 'darwin';
  return {
    platform: process.platform,
    version: app.getVersion(),
    loginItemSupported,
    openAtLogin: loginItemSupported ? app.getLoginItemSettings().openAtLogin : false,
    claudeCli: { path: claude, found: existsSync(claude), custom: Boolean(s.claudeCliPath) },
    codexCli: { path: codex || '', found: Boolean(codex), custom: Boolean(s.codexCliPath) },
  };
}
const fileSize = p => { try { return statSync(p).size; } catch { return 0; } };
function dataInfo() {
  const file = path.join(state, 'bridge.db');
  return { dir: state, file, bytes: fileSize(file) + fileSize(`${file}-wal`), ...db.stats() };
}
async function writeConfig(cfg) {
  const text = JSON.stringify(cfg, null, 2);
  await writeFile(path.join(state, 'config.json'), text);
  await mirrorWrite('config.json', text);
}
function saveAppSettings(patch) {
  const next = normalizeAppSettings({ ...appSettings(db), ...patch });
  db.settingSet('app-settings', next);
  return next;
}

ipcMain.handle('bridge:tunnel', async (_e, cmd) => {
  const action = cmd?.action;
  if (action === 'reconnect') return { message: await queueLifecycle('tunnel-reconnect') };
  if (action === 'remove') {
    const named = await json('named-tunnel.json');
    await forgetTunnel();
    const lifecycleNote = await queueLifecycle('tunnel');
    // A tunnel Router Bridge created can be deleted from Cloudflare too, once
    // this computer has stopped using it.
    let cloudNote = ' The tunnel itself stays in your Cloudflare account.';
    if (cmd.deleteInCloudflare && named?.managed === 'app' && named.tunnelId) {
      try {
        const { dnsRemoved } = await cloudflare.deleteTunnel({ tunnelId: named.tunnelId, hostname: named.hostname });
        cloudNote = dnsRemoved ? ` The tunnel and ${named.hostname} were deleted from your Cloudflare account.` : ` The tunnel was deleted from your Cloudflare account. Cloudflare did not let Router Bridge remove the DNS record ${named.hostname}: delete it in the Cloudflare dashboard (DNS → Records) if you no longer need it.`;
      } catch (error) {
        cloudNote = error.code === 'signed-out' ? ' To delete the tunnel from Cloudflare too, delete it in the Cloudflare dashboard (Networks → Tunnels).' : ` Deleting it from Cloudflare failed (${error.message}); delete it in the Cloudflare dashboard (Networks → Tunnels).`;
      }
    }
    return { message: `Cloudflare tunnel removed from this computer.${cloudNote} ${lifecycleNote}` };
  }
  if (action !== 'save') throw Error('Unknown tunnel action');
  const mode = ['auto', 'named', 'quick', 'off'].includes(cmd.mode) ? cmd.mode : 'auto';
  const hostname = String(cmd.hostname || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '');
  if (hostname && !HOSTNAME.test(hostname)) throw Error('Enter just the hostname, for example bridge.example.com');
  // Accept the token alone or the whole "cloudflared service install <token>" command.
  const rawToken = String(cmd.token || '').trim();
  const token = rawToken ? rawToken.split(/\s+/).filter(t => TUNNEL_TOKEN.test(t)).pop() : '';
  if (rawToken && !token) throw Error('That does not look like a Cloudflare tunnel token. Paste the long token from the tunnel’s install command in the Cloudflare dashboard.');
  const current = await tunnelConfigInfo();
  if (mode === 'named' && !((hostname || current.hostname) && (token || current.hasToken))) throw Error('To use your own Cloudflare tunnel, enter both its public hostname and its tunnel token.');
  const prior = await json('named-tunnel.json') || {};
  const hostChanged = Boolean(hostname) && hostname !== current.hostname;
  // A pasted hostname or token is a tunnel set up in the Cloudflare dashboard,
  // even when it replaces one Router Bridge created.
  if (hostChanged || (token && prior.managed === 'app')) {
    const { managed, tunnelId, zone, createdAt, replaced, ...manual } = prior;
    const text = JSON.stringify({ ...manual, hostname: hostname || current.hostname }, null, 2);
    await writeFile(path.join(state, 'named-tunnel.json'), text);
    await mirrorWrite('named-tunnel.json', text);
  }
  if (token) await secrets.set('tunnel-token', token);
  const before = appSettings(db);
  saveAppSettings({ tunnelMode: mode, tunnelFallback: cmd.fallback !== false });
  if (!hostChanged && !token && before.tunnelMode === mode) return { message: 'Saved.' };
  return { message: await queueLifecycle(hostChanged || token ? 'tunnel-reconnect' : 'tunnel') };
});

ipcMain.handle('bridge:server', async (_e, cmd) => {
  if (cmd?.action === 'login-item') {
    if (!(process.platform === 'win32' || process.platform === 'darwin')) throw Error('On Linux, add this app to your desktop’s startup applications instead.');
    app.setLoginItemSettings({ openAtLogin: cmd.enabled === true });
    return { message: cmd.enabled ? 'The bridge will start when you sign in to this computer.' : 'The bridge will no longer start at sign-in.' };
  }
  if (cmd?.action !== 'port') throw Error('Unknown server action');
  const port = Number(cmd.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('The port must be a whole number between 1024 and 65535.');
  const cfg = await json('config.json');
  if (cfg.port === port) return { message: `The bridge already uses port ${port}.` };
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(Error(`Port ${port} is already in use on this computer. Pick another.`)));
    probe.once('listening', () => probe.close(resolve));
    probe.listen(port, '127.0.0.1');
  });
  await writeConfig({ ...cfg, port });
  const message = await queueLifecycle('restart-all');
  const { hostname } = await tunnelConfigInfo();
  return { message: `${message} Now on port ${port}.${hostname ? ` In the Cloudflare dashboard, point your tunnel’s public hostname at http://localhost:${port}.` : ''} If Codex is in bridge mode, switch it off and on again.` };
});

ipcMain.handle('bridge:app-settings', async (_e, patch) => {
  const p = patch || {};
  const clean = {};
  if ('analyzerModel' in p) {
    if (!modelRegistry().some(m => m.id === p.analyzerModel)) throw Error('Pick one of the bridge models for request analysis.');
    clean.analyzerModel = p.analyzerModel;
  }
  if ('bloatLevel' in p) {
    if (!BLOAT_LEVEL_IDS.includes(p.bloatLevel)) throw Error('Choose a bloat remover level.');
    clean.bloatLevel = p.bloatLevel;
  }
  if ('bloatModel' in p) {
    if (!modelRegistry().some(m => m.id === p.bloatModel)) throw Error('Pick one of the bridge models to write the summaries.');
    clean.bloatModel = p.bloatModel;
  }
  if ('optimizerLevel' in p) {
    if (!OPTIMIZER_LEVEL_IDS.includes(p.optimizerLevel)) throw Error('Choose a prompt optimizer level: off, mild, medium or aggressive.');
    clean.optimizerLevel = p.optimizerLevel;
  }
  for (const k of ['claudeCliPath', 'codexCliPath']) if (k in p) {
    const v = String(p[k] || '').trim();
    if (v && !(existsSync(v) && statSync(v).isFile())) throw Error(`No program found at ${v}`);
    clean[k] = v;
  }
  for (const [k, min, max, name] of [['requestHistoryLimit', 50, 10000, 'Request history'], ['breakdownLimit', 10, 1000, 'Request breakdowns']]) if (k in p) {
    const n = Number(p[k]);
    if (!Number.isInteger(n) || n < min || n > max) throw Error(`${name} must be between ${min} and ${max}.`);
    clean[k] = n;
  }
  saveAppSettings(clean);
  db.applyHistoryLimits();
  if ('claudeCliPath' in clean) claudeAccounts.clearCache();
  if ('codexCliPath' in clean) chatgptAccounts.clearCache();
  return { message: 'Settings saved. They apply to the next request.' };
});

const DATA_PARTS = ['requests', 'queue', 'preferences', 'models', 'guestKeys', 'claudeAccounts', 'chatgptAccounts', 'tunnel'];
ipcMain.handle('bridge:data', async (_e, cmd) => {
  if (cmd?.action === 'open-folder') {
    const error = await shell.openPath(state);
    if (error) throw Error(error);
    return { message: 'Opened the data folder.' };
  }
  if (cmd?.action === 'compact') return { message: db.compact() ? 'Database compacted.' : 'The bridge is busy writing right now. Try again in a moment.' };
  if (cmd?.action !== 'clear') throw Error('Unknown data action');
  const parts = [...new Set((cmd.parts || []).filter(p => DATA_PARTS.includes(p)))];
  if (!parts.length) throw Error('Choose what to clear.');
  const before = appSettings(db);
  if (parts.includes('requests')) db.clearRequests();
  if (parts.includes('queue')) db.clearQueue();
  if (parts.includes('preferences')) db.settingDelete('app-settings');
  if (parts.includes('models')) {
    db.settingSet('custom-models', DEFAULT_CUSTOM_MODELS.map(m => ({ ...m })));
    db.settingSet('models-defaults-version', DEFAULTS_VERSION);
  }
  if (parts.includes('guestKeys')) db.clearGuestKeys();
  if (parts.includes('claudeAccounts')) await claudeAccounts.removeAll();
  if (parts.includes('chatgptAccounts')) await chatgptAccounts.removeAll();
  if (parts.includes('tunnel')) {
    await forgetTunnel();
    await cloudflare.signOut();
  }
  if (parts.includes('preferences')) { claudeAccounts.clearCache(); chatgptAccounts.clearCache(); }
  db.compact();
  // Tunnel changes need the public URL re-applied.
  let lifecycleNote = '';
  if (parts.includes('tunnel') || (parts.includes('preferences') && before.tunnelMode !== 'auto')) lifecycleNote = await queueLifecycle('tunnel');
  return { message: `Cleared: ${parts.length} item${parts.length > 1 ? 's' : ''}.${lifecycleNote ? ` ${lifecycleNote}` : ''}` };
});

ipcMain.handle('bridge:snapshot', async () => {
  const tunnel = await json('tunnel.json'), startStatus = await json('start-status.json'), config = await json('config.json'), result = await health();
  db.guestPurgeExpired();
  return {
    running: isBridgeHealth(result),
    busy: lifecycleAction,
    baseUrl: tunnel?.baseUrl || '',
    localUrl: config?.port ? `http://127.0.0.1:${config.port}/v1` : '',
    mode: tunnel?.mode || '',
    tunnelName: tunnel?.tunnelName || '',
    tunnel: startStatus?.tunnel || null,
    tunnelNote: tunnel?.note || '',
    tunnelConfig: await tunnelConfigInfo(),
    cloudflare: cloudflare.status(),
    appSettings: appSettings(db),
    system: systemInfo(),
    data: dataInfo(),
    models: modelRegistry(),
    codex: process.platform === 'win32' ? await codexSwitch.status().catch(error => ({ enabled: false, error: error.message })) : { enabled: false, error: 'Codex switching is currently available on Windows.' },
    codexRestart: await readFile(path.join(state, 'codex-restart-status.txt'), 'utf8').catch(() => ''),
    claudeCli: claudeAccounts.summary(),
    chatgpt: chatgptAccounts.summary(),
    queueLive: await liveQueue(),
    queueStats: { today: db.queueAggregate(1), week: db.queueAggregate(7) },
    apiKeys: [{ id: 'owner', label: 'Owner key', kind: 'owner', masked: maskKey(config?.apiKey), permanent: true, status: 'active' }, ...db.guestList().map(keyView)],
    requests: db.listRequests(100),
  };
});

ipcMain.handle('bridge:codex-switch', async (_e, enabled) => {
  if (process.platform !== 'win32') throw Error('Codex switching is currently available on Windows.');
  if (typeof enabled !== 'boolean') throw Error('Choose bridge mode on or off.');
  const current = await codexSwitch.status();
  if (current.enabled === enabled) return { ...current, message: 'Codex is already in this mode.' };
  if (enabled) {
    const config = await json('config.json');
    if (!config?.apiKey) throw Error('The bridge owner key is missing.');
    const result = await health();
    if (!isBridgeHealth(result)) throw Error('Start the bridge before switching Codex to it.');
    // Codex already has the ChatGPT plan models natively.
    const models = modelRegistry().filter(m => m.protocol !== 'chatgpt');
    if (!models.length) throw Error('Add a Claude model first: Codex already has your ChatGPT models, so bridge mode only adds Claude models.');
    await codexSwitch.enable(models, Number(config.port));
    await mirrorWrite('codex-model-catalog.json', await readFile(path.join(state, 'codex-model-catalog.json'), 'utf8'));
    var switchNote = '';
  } else { var switchNote = (await codexSwitch.disable()).note || ''; }
  const { spawn } = await import('node:child_process');
  const statusPath = path.join(state, 'codex-restart-status.txt');
  await writeFile(statusPath, 'Restart pending');
  const helper = path.join(here, 'restart-codex.ps1');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helper, '-StatusPath', statusPath], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return { enabled, message: `Codex will restart now. ${enabled ? 'Bridge models' : 'Your previous OpenAI models'} will be available when it reopens.${switchNote ? ` ${switchNote}` : ''}` };
});

ipcMain.handle('bridge:test', async (_e, payload) => {
  const config = await json('config.json');
  if (!config?.apiKey) throw Error('Bridge is not installed.');
  const known = new Set(modelRegistry().map(m => m.id));
  const model = known.has(payload?.model) ? payload.model : [...known][0];
  const prompt = String(payload?.prompt || '').trim().slice(0, 4000);
  if (!prompt) throw Error('Enter a prompt to test.');
  let base = `http://127.0.0.1:${config.port || 17834}/v1`;
  if (payload?.target === 'public') {
    const tunnel = await json('tunnel.json');
    if (!tunnel?.baseUrl) throw Error('The tunnel is not running, so the public URL cannot be tested.');
    base = tunnel.baseUrl;
  }
  const started = Date.now();
  let response;
  try {
    response = await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}`, 'x-bridge-client': 'Playground' }, body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(300000) });
  } catch (error) {
    throw Error(`Could not reach ${base}: ${error.message}`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw Error(body?.error?.message || `The bridge responded with HTTP ${response.status}.`);
  return { text: body?.choices?.[0]?.message?.content || '', usage: body?.usage || null, durationMs: Date.now() - started, base, model };
});

ipcMain.handle('bridge:request-detail', async (_e, id) => {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) throw Error('Invalid request id');
  const detail = db.getDetail(id);
  if (!detail) throw Error('No breakdown was captured for this request. Breakdowns are kept for the most recent 60 requests.');
  detail.result = db.listRequests(200).find(r => r.id === id) || null;
  return detail;
});

// The model that explains requests (Settings → Tools); any bridge model works.
function analyzerModel() {
  const models = modelRegistry();
  const chosen = appSettings(db).analyzerModel;
  if (models.some(m => m.id === chosen)) return chosen;
  // Fall back to a Claude model, then anything.
  return (models.find(m => m.protocol === 'claude-cli') || models[0])?.id;
}
ipcMain.handle('bridge:analyze', async (_e, payload) => {
  const id = String(payload?.id || '');
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid request id');
  const detail = db.getDetail(id);
  if (!detail) throw Error('No breakdown was captured for this request.');
  if (detail.analysis?.text && !payload?.force) return detail.analysis.text;
  const config = await json('config.json');
  const result = db.listRequests(200).find(r => r.id === id) || null;
  const summary = { client: detail.client, via: detail.via, userAgent: detail.userAgent, model: detail.model, protocol: detail.protocol, effort: detail.effort, requestBytes: detail.bytes, estimatedInputTokens: detail.estTokens, categories: detail.categories, exactUsage: result?.usage || null, status: result?.status, durationMs: result?.durationMs };
  let previews = '';
  for (const m of detail.messages || []) {
    const line = `- [${m.cat}] ${m.role} (${m.chars} chars): ${m.preview.slice(0, 220).replace(/\s+/g, ' ')}\n`;
    if (previews.length + line.length > 7000) break;
    previews += line;
  }
  if (detail.optimize) summary.promptOptimizer = detail.optimize;
  if (detail.trim) summary.bloatRemover = detail.trim;
  const prompt = `You are analyzing one LLM API request that passed through the owner's local proxy ("Cursor Bridge"), which runs requests on the owner's Claude subscription (Claude CLI) or ChatGPT plan (Codex CLI). The categories describe what the client sent; the prompt optimizer and bloat remover (if present) show what the bridge left out before sending it on. "Cached tokens" are the provider's own prompt-cache reuse of repeated prefixes.\n\nExplain to the bridge owner, in plain language and under 200 words: which client sent this request, what made up the input (system prompt vs tool definitions vs conversation history vs tool results), why the input token count is the size it is, what the bridge removed (if anything), how much was served from the prompt cache, and 2-3 practical observations. Character counts are estimates (about 4 chars per token).\n\nRequest summary JSON:\n${JSON.stringify(summary)}\n\nMessage previews (truncated):\n${previews}`;
  const response = await fetch(`http://127.0.0.1:${config.port || 17834}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}`, 'x-bridge-client': 'Bridge analyzer' }, body: JSON.stringify({ model: analyzerModel(), stream: false, reasoning_effort: 'low', messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(300000) });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw Error(body?.error?.message || `Analysis failed: HTTP ${response.status}`);
  const text = body?.choices?.[0]?.message?.content || '';
  detail.analysis = { at: new Date().toISOString(), text };
  delete detail.result;
  db.saveDetail(id, detail);
  return text;
});

ipcMain.handle('bridge:keys', async (_e, cmd) => {
  const action = cmd?.action;
  if (action === 'create') {
    const label = String(cmd.label || '').slice(0, 40).trim() || (cmd.until || cmd.hours ? 'Temporary' : 'Guest');
    // No end time: a guest key. An end time (hours from now, or a date and
    // time): a temporary key, deleted when that time comes.
    let expiresAt = null;
    if (cmd.until) {
      const at = Date.parse(cmd.until);
      if (!Number.isFinite(at)) throw Error('Pick a valid date and time for the key to end.');
      if (at <= Date.now() + 60000) throw Error('Pick an end time at least a minute from now.');
      if (at > Date.now() + MAX_TEMPORARY_MS) throw Error('A temporary key can last at most a year.');
      expiresAt = new Date(at).toISOString();
    } else if (Number(cmd.hours) > 0) {
      const ms = Number(cmd.hours) * 3600000;
      if (ms > MAX_TEMPORARY_MS) throw Error('A temporary key can last at most a year.');
      expiresAt = new Date(Date.now() + ms).toISOString();
    }
    const entry = { id: randomUUID(), label, key: newKeyValue(), enabled: true, createdAt: new Date().toISOString(), expiresAt, requests: 0 };
    db.guestUpsert(entry);
    clipboard.writeText(entry.key);
    return { message: `${expiresAt ? 'Temporary' : 'Guest'} key “${label}” created and copied to the clipboard.`, created: { ...keyView(entry), key: entry.key, ...(await accessInfo(keyView(entry).kind)) } };
  }
  if (action === 'reveal') {
    if (cmd?.id === 'owner') return { key: (await json('config.json'))?.apiKey || '' };
    const found = db.guestList().find(x => x.id === cmd?.id);
    if (!found) throw Error('Key not found');
    return { key: found.key };
  }
  if (action === 'rotate-owner') {
    const cfg = await json('config.json');
    cfg.apiKey = newKeyValue();
    const text = JSON.stringify(cfg, null, 2);
    await writeFile(path.join(state, 'config.json'), text);
    await mirrorWrite('config.json', text);
    clipboard.writeText(cfg.apiKey);
    return { message: 'Owner key rotated and copied. The old key stops working now: paste the new key into Cursor (OpenAI API key) and anywhere else you use it. Codex bridge mode picks it up by itself.' };
  }
  if (action === 'copy' && cmd?.id === 'owner') { clipboard.writeText((await json('config.json')).apiKey); return { message: 'Owner key copied' }; }
  if (action === 'copy-setup' && cmd?.id === 'owner') { clipboard.writeText(await setupDetails('owner', 'Owner', (await json('config.json')).apiKey, null)); return { message: 'Setup details for the owner key copied' }; }
  const k = db.guestList().find(x => x.id === cmd?.id);
  if (!k) throw Error('Key not found');
  if (action === 'copy') { clipboard.writeText(k.key); return { message: `Key “${k.label}” copied` }; }
  if (action === 'copy-setup') { clipboard.writeText(await setupDetails(keyView(k).kind, k.label, k.key, k.expiresAt)); return { message: `Setup details for “${k.label}” copied, ready to send` }; }
  if (action === 'toggle') { k.enabled = k.enabled === false; db.guestUpsert(k); return { message: k.enabled ? `Key “${k.label}” turned on` : `Key “${k.label}” turned off — requests with it are rejected from now` }; }
  if (action === 'reset') {
    const history = k.history || [];
    history.push({ v: Math.max(0, ...history.map(h => h.v)) + 1, key: k.key, createdAt: k.createdAt });
    k.history = history; k.key = newKeyValue(); k.requests = 0; k.createdAt = new Date().toISOString(); k.lastUsedAt = null;
    db.guestUpsert(k); clipboard.writeText(k.key);
    return { message: `Key “${k.label}” reset — new value copied; the old value is kept as v${history.at(-1).v} and can be reverted to` };
  }
  if (action === 'revert') {
    const target = (k.history || []).find(h => h.v === Number(cmd.v));
    if (!target) throw Error('That key version does not exist');
    const history = k.history || [];
    history.push({ v: Math.max(0, ...history.map(h => h.v)) + 1, key: k.key, createdAt: k.createdAt });
    k.history = history; k.key = target.key; k.createdAt = new Date().toISOString();
    db.guestUpsert(k); clipboard.writeText(k.key);
    return { message: `Key “${k.label}” reverted to v${target.v} — value copied; it works on the next request` };
  }
  if (action === 'delete') { db.guestDelete(k.id); return { message: k.expiresAt ? `Temporary key “${k.label}” ended and deleted` : `Key “${k.label}” deleted` }; }
  throw Error('Unknown keys action');
});

// CLI locations: a path set in Settings → Tools wins, else auto-detected.
const claudeExe = () => findClaudeCli(appSettings(db).claudeCliPath);
const codexExe = () => codexCliPath(appSettings(db).codexCliPath);
// Saved subscription accounts for the Claude CLI (Claude plans) and the Codex
// CLI (ChatGPT plans). 'default' is this computer's own CLI login; every other
// account keeps a separate login in its own folder under the state dir
// (selected with the CLI's config-dir variable), so adding or switching never
// signs Claude Code or the Codex app out. The proxy uses the active account.
const execFileP = async (file, args, env) => {
  const { execFile } = await import('node:child_process');
  return new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 15000, env }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
};
async function openTerminal(title, bin, args, extraEnv) {
  const { spawn } = await import('node:child_process');
  const env = { ...process.env, ...extraEnv };
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', title, 'cmd', '/k', bin, ...args], { detached: true, windowsHide: false, env }).unref();
  } else if (process.platform === 'darwin') {
    const command = [...Object.entries(extraEnv).map(([k, v]) => `${k}=${q(v)}`), ...[bin, ...args].map(q)].join(' ');
    spawn('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(command)}`, '-e', 'tell application "Terminal" to activate'], { detached: true }).unref();
  } else {
    spawn('x-terminal-emulator', ['-e', 'env', ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), bin, ...args], { detached: true, env }).unref();
  }
}
function createCliAccounts({ key, name, envVar, dirFor, exe, notFound, readStatus, loginArgs, logoutArgs }) {
  const cache = new Map();
  const saved = () => (db.settingGet(`${key}-accounts`) || []).filter(a => a && dirFor(a.id));
  const all = () => [{ id: 'default', label: 'This computer' }, ...saved()];
  const activeId = () => {
    const id = db.settingGet(`${key}-account-active`) || 'default';
    return all().some(a => a.id === id) ? id : 'default';
  };
  const extraEnv = id => (dirFor(id) ? { [envVar]: dirFor(id) } : {});
  const found = () => { const bin = exe(); return bin && existsSync(bin) ? bin : null; };
  // The CLI's own status command is authoritative. Cached and refreshed
  // off-thread; polled faster while a login terminal is open.
  function auth(id) {
    let c = cache.get(id);
    if (!c) cache.set(id, c = { at: 0, checked: false, checking: false, loggedIn: false, account: null, watchUntil: 0, watchFrom: '' });
    const ttl = Date.now() < c.watchUntil ? 4000 : 30000;
    const bin = found();
    if (bin && Date.now() - c.at > ttl && !c.checking) {
      c.checking = true;
      readStatus(bin, { ...process.env, ...extraEnv(id) }, id).then(r => {
        c.loggedIn = Boolean(r.loggedIn);
        c.account = r.loggedIn ? r.account : null;
        c.checked = true;
        if (c.watchUntil && JSON.stringify(c.account) !== c.watchFrom) c.watchUntil = 0;
      }).catch(() => {}).finally(() => { c.at = Date.now(); c.checking = false; });
    }
    return c;
  }
  function summary() {
    const active = activeId();
    const accounts = all().map(a => {
      const c = auth(a.id);
      return { id: a.id, label: a.label, active: a.id === active, checked: c.checked, loggedIn: c.loggedIn, account: c.account };
    });
    const current = accounts.find(a => a.active);
    return { installed: Boolean(found()), checked: current.checked, loggedIn: current.loggedIn, account: current.account, active, activeLabel: current.label, accounts };
  }
  async function openLogin(id) {
    const bin = found();
    if (!bin) throw Error(notFound());
    await openTerminal(`Log in with ${name}${dirFor(id) ? ` (${id})` : ''}`, bin, loginArgs, extraEnv(id));
    const c = auth(id);
    c.watchFrom = JSON.stringify(c.account);
    c.watchUntil = Date.now() + 10 * 60000;
    c.at = 0;
  }
  // Sign a saved (non-default) account out and delete its local login folder.
  async function removeLogin(id) {
    const dir = dirFor(id);
    if (!dir) return;
    const bin = found();
    if (bin) await execFileP(bin, logoutArgs, { ...process.env, ...extraEnv(id) });
    await rm(dir, { recursive: true, force: true });
    cache.delete(id);
  }
  async function removeAll() {
    for (const a of saved()) await removeLogin(a.id);
    db.settingDelete(`${key}-accounts`);
    db.settingDelete(`${key}-account-active`);
  }
  async function handle(request) {
    const { action, id, label } = request || {};
    const list = saved();
    if (action === 'login-active') {
      await openLogin(activeId());
      return { message: `A terminal opened with the ${name} login — ${LOGIN_HINT} ${name} models work as soon as you are signed in.` };
    }
    if (action === 'add') {
      if (!found()) throw Error(notFound());
      // The panel names each plan from its signed-in account; this label is
      // only the fallback until the login completes.
      const label2 = String(label || '').trim().slice(0, 40) || `Plan ${list.length + 2}`;
      const base = label2.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'plan';
      let newId = base;
      for (let n = 2; all().some(a => a.id === newId); n++) newId = `${base}-${n}`;
      await mkdir(dirFor(newId), { recursive: true });
      db.settingSet(`${key}-accounts`, [...list, { id: newId, label: label2 }]);
      await openLogin(newId);
      return { message: `A terminal opened to sign in to another ${name} plan — ${LOGIN_HINT} When you are signed in it appears under “Plan in use”; pick it there to switch.` };
    }
    const account = all().find(a => a.id === id);
    if (!account) throw Error(`Unknown ${name} account`);
    if (action === 'use') {
      const c = auth(account.id);
      if (!c.loggedIn) throw Error(`“${account.label}” is not signed in yet — press Log in on it first.`);
      db.settingSet(`${key}-account-active`, account.id);
      const who = [c.account?.email, c.account?.org, c.account?.plan && `${c.account.plan} plan`].filter(Boolean).join(' · ');
      return { message: `${name} models now run on ${who || `“${account.label}”`} from the next request — no restart needed.` };
    }
    if (action === 'login') {
      await openLogin(account.id);
      return { message: `A terminal opened to sign in “${account.label}” — ${LOGIN_HINT}` };
    }
    if (action === 'remove') {
      if (account.id === 'default') throw Error(`This computer’s own ${name} login cannot be removed here.`);
      await removeLogin(account.id);
      db.settingSet(`${key}-accounts`, list.filter(a => a.id !== account.id));
      const wasActive = db.settingGet(`${key}-account-active`) === account.id;
      if (wasActive) db.settingSet(`${key}-account-active`, 'default');
      return { message: `Removed “${account.label}”.${wasActive ? ` ${name} models are back on this computer’s own login.` : ''}` };
    }
    throw Error(`Unknown ${name} account action`);
  }
  return { summary, handle, removeAll, clearCache: () => cache.clear() };
}

const CLAUDE_INSTALL = process.platform === 'win32'
  ? 'Install it first: in PowerShell run  irm https://claude.ai/install.ps1 | iex'
  : 'Install it first: in a terminal run  curl -fsSL https://claude.ai/install.sh | bash';
const LOGIN_HINT = 'finish signing in there (it opens your browser; choose the account or organization you want).';

const claudeAccounts = createCliAccounts({
  key: 'claude', name: 'Claude', envVar: 'CLAUDE_CONFIG_DIR',
  dirFor: id => claudeAccountDir(state, id),
  exe: claudeExe,
  notFound: () => `The Claude CLI was not found. ${CLAUDE_INSTALL} — or set its location in Settings → Tools.`,
  loginArgs: ['auth', 'login', '--claudeai'],
  logoutArgs: ['auth', 'logout'],
  readStatus: async (bin, env) => {
    const s = JSON.parse((await execFileP(bin, ['auth', 'status'], env)).stdout);
    return { loggedIn: s.loggedIn, account: { email: s.email || '', org: s.orgName || '', plan: s.subscriptionType || '', method: s.authMethod || '' } };
  },
});

// Which ChatGPT account a Codex login belongs to: the email and plan claims
// of the id_token in that login's auth.json. Tokens themselves are never
// returned or shown.
function codexAccountInfo(home) {
  try {
    const auth = JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8'));
    const idToken = auth?.tokens?.id_token;
    const claims = typeof idToken === 'string' ? JSON.parse(Buffer.from(idToken.split('.')[1] || '', 'base64url').toString('utf8')) : {};
    const openai = claims['https://api.openai.com/auth'] || {};
    return { email: String(claims.email || ''), plan: String(openai.chatgpt_plan_type || ''), activeUntil: String(openai.chatgpt_subscription_active_until || '') };
  } catch { return { email: '', plan: '', activeUntil: '' }; }
}
const chatgptAccounts = createCliAccounts({
  key: 'chatgpt', name: 'ChatGPT', envVar: 'CODEX_HOME',
  dirFor: id => chatgptAccountDir(state, id),
  exe: codexExe,
  notFound: () => 'The Codex CLI was not found. Install the Codex app (or `npm i -g @openai/codex`) — or set its location in Settings → Tools.',
  loginArgs: ['login'],
  logoutArgs: ['logout'],
  readStatus: async (bin, env, id) => {
    const r = await execFileP(bin, ['login', 'status'], env);
    const out = `${r.stdout}\n${r.stderr}`;
    const loggedIn = !r.err && /logged in/i.test(out) && !/not logged in/i.test(out);
    const method = /chatgpt/i.test(out) ? 'chatgpt' : /api key/i.test(out) ? 'api-key' : '';
    const home = chatgptAccountDir(state, id) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return { loggedIn, account: { ...codexAccountInfo(home), method } };
  },
});

ipcMain.handle('bridge:claude-login', () => claudeAccounts.handle({ action: 'login-active' }));
ipcMain.handle('bridge:claude-account', (_e, request) => claudeAccounts.handle(request));
ipcMain.handle('bridge:chatgpt-login', () => chatgptAccounts.handle({ action: 'login-active' }));
ipcMain.handle('bridge:chatgpt-account', (_e, request) => chatgptAccounts.handle(request));
ipcMain.handle('bridge:action', async (_e, action) => {
  if (action === 'copy-key') { clipboard.writeText((await json('config.json')).apiKey); return 'Bridge key copied'; }
  if (action === 'copy-url') {
    const publicBase = (await json('tunnel.json'))?.baseUrl;
    clipboard.writeText(publicBase || `http://127.0.0.1:${(await json('config.json'))?.port || 17834}/v1`);
    return publicBase ? 'URL copied' : 'Local URL copied (the public URL is off or not running)';
  }
  if (action === 'start' || action === 'stop' || action === 'restart') return queueLifecycle(action);
  throw Error('Unknown action');
});

// Azure, usage history and cost rates are no longer part of the bridge:
// remove what older versions stored for them (Azure endpoint and keys, Azure
// request logs, Azure model settings, usage totals, rates), here and in the
// Codex app's shadow copy of this folder.
const RETIRED_FILE = /^(azure[\w.-]*|usage-totals\.json|pricing\.json|model-settings\.json)$/i;
async function removeRetiredData() {
  for (const dir of [state, mirrorState].filter(Boolean)) {
    for (const name of await readdir(dir).catch(() => [])) {
      if (RETIRED_FILE.test(name)) await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  for (const key of ['azure-key-manifest', 'pricing', 'model-settings', 'hidden-builtins']) db.settingDelete(key);
}
// Start at sign-in points at the app's own program file. An update can move
// it (the app was renamed), so keep the entry pointing at this copy.
function refreshLoginItem() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  try {
    const items = app.getLoginItemSettings().launchItems || [];
    if (items.some(i => i.enabled !== false && i.path && path.resolve(i.path).toLowerCase() !== path.resolve(process.execPath).toLowerCase())) app.setLoginItemSettings({ openAtLogin: true });
  } catch {}
}

// The internal name stays the one older versions used: the encryption key
// for stored secrets (such as the Cloudflare tunnel token) lives in the app's
// data folder, which is named after it, so renaming it would make them
// unreadable. Everything the user sees says Router Bridge.
app.setName('Azure Cursor Bridge');
app.setAboutPanelOptions({ applicationName: 'Router Bridge' });
app.setAppUserModelId('com.local.codexcursorbridge');
if (!primaryInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  });
  app.whenReady().then(async () => {
    await ensureConfig();
    await secrets.migrateLegacy();
    db = openDb(state);
    // Fresh install: start with the default Claude and ChatGPT models. An
    // existing install is brought up to the current defaults once: Azure
    // models dropped, default models on old versions moved to the newest.
    const savedModels = db.settingGet('custom-models');
    const defaultsVersion = Number(db.settingGet('models-defaults-version')) || 0;
    if (savedModels === null) db.settingSet('custom-models', DEFAULT_CUSTOM_MODELS.map(m => ({ ...m })));
    else if (defaultsVersion < DEFAULTS_VERSION) db.settingSet('custom-models', migrateModels(savedModels, defaultsVersion));
    if (defaultsVersion < DEFAULTS_VERSION) {
      db.settingSet('models-defaults-version', DEFAULTS_VERSION);
      // Settings that only applied to the Azure models.
      db.settingDelete('model-settings');
      db.settingDelete('hidden-builtins');
    }
    await removeRetiredData();
    refreshLoginItem();
    win = new BrowserWindow({ title: 'Router Bridge', icon, width: 1280, height: 840, minWidth: 880, minHeight: 620, backgroundColor: '#0a0c0f', autoHideMenuBar: true, webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    // The window only ever shows renderer.html; links open in the browser through bridge:open-link.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(pathToFileURL(path.join(here, 'renderer.html')).href)) event.preventDefault(); });
    await win.loadFile(path.join(here, 'renderer.html'));
    queueLifecycle('start').catch(error => win?.webContents.send('bridge:lifecycle-error', error.message));
  });
  app.on('window-all-closed', () => app.quit());
}
