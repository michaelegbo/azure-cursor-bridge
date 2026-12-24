import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCliAccounts } from '../electron/cli-accounts.mjs';
import { SIGNED_OUT, assertPlanInUse } from '../src/accounts.mjs';
import { claudeAccountDir } from '../src/claude-cli-adapter.mjs';
import { chatgptAccountDir } from '../src/chatgpt-cli-adapter.mjs';
import { openDb } from '../src/db.mjs';

// A fake CLI: who is signed in per login folder ('' = this computer's own).
// No real CLI runs, so no real login is ever read or changed.
function setup({ own = 'own@example.com', logoutWorks = true, installed = true } = {}) {
  const state = mkdtempSync(path.join(os.tmpdir(), 'accounts-'));
  const settings = new Map(), logins = new Map([['', own]]), calls = { logout: [], terminal: [] };
  const at = env => env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.startsWith(state) ? env.CLAUDE_CONFIG_DIR : '';
  const accounts = createCliAccounts({
    db: { settingGet: k => settings.get(k) ?? null, settingSet: (k, v) => settings.set(k, v), settingDelete: k => settings.delete(k) },
    run: async (_bin, args, env) => {
      assert.deepEqual(args, ['auth', 'logout']);
      calls.logout.push(at(env));
      if (!logoutWorks) return { err: Error('exit 1'), stdout: '', stderr: 'could not reach the server' };
      logins.set(at(env), '');
      return { err: null, stdout: '', stderr: '' };
    },
    openTerminal: async (_title, _bin, _args, env) => { calls.terminal.push(at(env)); },
    signedOutId: SIGNED_OUT,
    key: 'claude', name: 'Claude', cli: 'Claude Code', envVar: 'CLAUDE_CONFIG_DIR',
    dirFor: id => claudeAccountDir(state, id),
    exe: () => (installed ? process.execPath : null),
    notFound: () => 'not installed',
    loginArgs: ['auth', 'login'], logoutArgs: ['auth', 'logout'],
    readStatus: async (_bin, env) => { const email = logins.get(at(env)); return { loggedIn: Boolean(email), account: { email } }; },
  });
  const settle = async () => { accounts.summary(); await new Promise(r => setTimeout(r, 5)); return accounts.summary(); };
  return { state, settings, logins, calls, accounts, settle, active: () => settings.get('claude-account-active'), done: () => rmSync(state, { recursive: true, force: true }) };
}

test('signing out of this computer’s own login stops the bridge using it and leaves the CLI signed in', async () => {
  const t = setup();
  try {
    assert.equal((await t.settle()).loggedIn, true);
    const r = await t.accounts.handle({ action: 'sign-out', id: 'default' });
    assert.match(r.message, /Claude Code on this computer is still signed in/);
    assert.equal(t.active(), SIGNED_OUT);
    assert.deepEqual(t.calls.logout, [], 'the CLI itself is not signed out');
    const s = await t.settle();
    assert.equal(s.signedOut, true);
    assert.equal(s.loggedIn, false);
    assert.equal(s.account, null);
    assert.equal(s.accounts.find(a => a.id === 'default').loggedIn, true);
    // Signing back in needs no terminal while the CLI is still signed in.
    assert.match((await t.accounts.handle({ action: 'login-active' })).message, /Signed back in.*own@example\.com/);
    assert.equal(t.active(), 'default');
    assert.deepEqual(t.calls.terminal, []);
  } finally { t.done(); }
});

test('signing out everywhere also signs the CLI out, and signing in again opens its login', async () => {
  const t = setup();
  try {
    await t.settle();
    assert.match((await t.accounts.handle({ action: 'sign-out', id: 'default', everywhere: true })).message, /both signed out/);
    assert.deepEqual(t.calls.logout, ['']);
    assert.equal((await t.settle()).accounts[0].loggedIn, false);
    await t.accounts.handle({ action: 'login-active' });
    assert.deepEqual(t.calls.terminal, ['']);
    assert.equal(t.active(), 'default');
  } finally { t.done(); }
});

test('a CLI that will not sign out is reported, and the bridge still stops using it', async () => {
  const t = setup({ logoutWorks: false });
  try {
    await t.settle();
    await assert.rejects(t.accounts.handle({ action: 'sign-out', everywhere: true }), /Claude Code on this computer is still signed in\. could not reach the server/);
    assert.equal(t.active(), SIGNED_OUT);
  } finally { t.done(); }
});

test('signing out of a saved plan deletes its login and never falls back to this computer’s own', async () => {
  const t = setup();
  try {
    await t.accounts.handle({ action: 'add' });
    const dir = claudeAccountDir(t.state, 'plan-2');
    assert.equal(existsSync(dir), true);
    assert.equal(t.active(), undefined, 'adding a plan does not switch to it');
    t.logins.set(dir, 'work@example.com');
    t.accounts.clearCache();
    await t.settle();
    await t.accounts.handle({ action: 'use', id: 'plan-2' });
    assert.equal((await t.settle()).account.email, 'work@example.com');
    await t.accounts.handle({ action: 'sign-out', id: 'plan-2' });
    assert.deepEqual(t.calls.logout, [dir]);
    assert.equal(existsSync(dir), false);
    const s = await t.settle();
    assert.deepEqual(s.accounts.map(a => a.id), ['default']);
    assert.equal(s.signedOut, true);
    await t.accounts.handle({ action: 'use', id: 'default' });
    assert.equal((await t.settle()).account.email, 'own@example.com');
  } finally { t.done(); }
});

test('only the plan the user confirmed is signed out', async () => {
  const t = setup();
  try {
    await assert.rejects(t.accounts.handle({ action: 'sign-out', id: 'plan-2' }), /has just changed/);
    assert.equal(t.active(), undefined);
    assert.deepEqual(t.calls.logout, []);
  } finally { t.done(); }
});

test('while signed out, a newly added plan becomes the one in use; removing it signs out again', async () => {
  const t = setup();
  try {
    await t.accounts.handle({ action: 'sign-out' });
    await t.accounts.handle({ action: 'add' });
    assert.equal(t.active(), 'plan-2');
    await t.accounts.handle({ action: 'remove', id: 'plan-2' });
    assert.equal(t.active(), SIGNED_OUT);
    await assert.rejects(t.accounts.handle({ action: 'remove', id: 'default' }), /Use Sign out instead/);
  } finally { t.done(); }
});

test('clearing saved accounts keeps the bridge signed out', async () => {
  const t = setup();
  try {
    await t.accounts.handle({ action: 'sign-out' });
    await t.accounts.removeAll();
    assert.equal(t.active(), SIGNED_OUT);
  } finally { t.done(); }
});

test('the signed-out marker can never be a saved plan, and each provider is separate', () => {
  assert.equal(claudeAccountDir('S', SIGNED_OUT), null);
  assert.equal(chatgptAccountDir('S', SIGNED_OUT), null);
  const db = { settingGet: k => (k === 'claude-account-active' ? SIGNED_OUT : null) };
  assert.throws(() => assertPlanInUse(db, 'claude-cli'), e => e.status === 503 && /signed out of Claude/.test(e.message));
  assert.doesNotThrow(() => assertPlanInUse(db, 'chatgpt'));
  assert.doesNotThrow(() => assertPlanInUse({ settingGet: () => 'default' }, 'claude-cli'));
});

test('the proxy refuses requests for a signed-out provider without starting its CLI', async () => {
  const state = mkdtempSync(path.join(os.tmpdir(), 'accounts-proxy-'));
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const apiKey = 'ccp_' + 'k'.repeat(40);
  writeFileSync(path.join(state, 'config.json'), JSON.stringify({ host: '127.0.0.1', port, apiKey }));
  // Not a program: if the proxy tried to start a CLI, the error would say so.
  const notACli = path.join(state, 'not-a-cli.txt');
  writeFileSync(notACli, 'x');
  const db = openDb(state);
  db.settingSet('custom-models', [{ id: 'c1', label: 'C', protocol: 'claude-cli', deployment: 'sonnet' }, { id: 'g1', label: 'G', protocol: 'chatgpt', deployment: 'gpt-x' }]);
  db.settingSet('app-settings', { claudeCliPath: notACli, codexCliPath: notACli });
  db.settingSet('claude-account-active', SIGNED_OUT);
  db.settingSet('chatgpt-account-active', SIGNED_OUT);
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/server.mjs');
  const child = spawn(process.execPath, [server], { env: { ...process.env, CODEX_BRIDGE_STATE_DIR: state, AZURE_BRIDGE_PORT: String(port) }, stdio: 'ignore' });
  const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) { up = await fetch(`${base}/health`).then(r => r.ok, () => false); if (!up) await new Promise(r => setTimeout(r, 100)); }
    assert.equal(up, true, 'the proxy started');
    const models = (await (await fetch(`${base}/v1/models`, { headers })).json()).data.map(m => m.id);
    for (const [match, name] of [[/c1$/, 'Claude'], [/g1$/, 'ChatGPT']]) {
      const model = models.find(m => match.test(m));
      assert.ok(model, `${name} model listed: ${models.join(', ')}`);
      const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });
      assert.equal(r.status, 503);
      assert.match((await r.json()).error.message, new RegExp(`signed out of ${name}\\. Open Router Bridge → Accounts`));
    }
    const [last] = db.listRequests(1);
    assert.equal(last.status, 'failed', 'it shows as failed under Requests');
    // Back in use: the same request now gets as far as the CLI.
    db.settingSet('claude-account-active', 'default');
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ model: models.find(m => /c1$/.test(m)), messages: [{ role: 'user', content: 'hi' }] }) });
    assert.doesNotMatch((await r.json()).error.message, /signed out/);
  } finally {
    child.kill();
    await new Promise(r => child.once('exit', r));
    db.close?.();
    rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
