import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCloudflareConnect, parseOriginCert, cloudflaredError, hostnameInZone, tunnelNameFor, normalizeHostname } from '../electron/cloudflare-connect.mjs';

const ID = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
const TOKEN = 'eyJhIjoiYWNjb3VudCIsInQiOiI2ZmY0MmFlMiIsInMiOiJzZWNyZXQtc2VjcmV0LXNlY3JldCJ9';
const certPem = (zoneID = 'zone123', accountID = 'a'.repeat(32), apiToken = 'cf-api-token') =>
  `-----BEGIN ARGO TUNNEL TOKEN-----\n${Buffer.from(JSON.stringify({ zoneID, accountID, apiToken })).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END ARGO TUNNEL TOKEN-----\n`;

// A stand-in for cloudflared: records each call and answers like the real one.
const FAKE = `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const home = process.env.HOME;
const cert = process.env.TUNNEL_ORIGIN_CERT;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, home, userprofile: process.env.USERPROFILE, cert, certExists: fs.existsSync(cert), certText: fs.existsSync(cert) ? fs.readFileSync(cert, 'utf8') : '' }) + '\\n');
const [, cmd, ...rest] = args;
if (cmd === 'login') {
  process.stderr.write('Please open the following URL and log in with your Cloudflare account:\\n\\nhttps://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Fabc123\\n\\nLeave cloudflared running to download the cert automatically.\\n');
  if (process.env.FAKE_LOGIN === 'hang') setTimeout(() => {}, 60000);
  else setTimeout(() => {
    fs.mkdirSync(path.join(home, '.cloudflared'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), process.env.FAKE_CERT);
    process.stdout.write('You have successfully logged in.\\n');
  }, 200);
} else if (cmd === 'create') {
  const name = rest[0];
  if (process.env.FAKE_CREATE_TAKEN === name) { process.stderr.write('2026-12-24T03:00:00Z ERR failed to create tunnel: Create Tunnel API call failed: tunnel with name already exists\\n'); process.exit(1); }
  fs.writeFileSync(path.join(home, '.cloudflared', '${ID}.json'), '{"secret":"x"}');
  process.stdout.write('Tunnel credentials written to ' + path.join(home, '.cloudflared', '${ID}.json') + '. cloudflared chose this file based on where your origin certificate was found.\\n\\nCreated tunnel ' + name + ' with id ${ID}\\n');
} else if (cmd === 'route') {
  const host = rest[2];
  if (process.env.FAKE_ROUTE === 'exists') { process.stderr.write('2026-12-24T03:00:01Z ERR Failed to add route: code: 1003, reason: Failed to create record ' + host + ' with err An A, AAAA, or CNAME record with that host already exists.\\n'); process.exit(1); }
  const added = process.env.FAKE_ROUTE === 'wrongzone' ? host + '.other.com' : host;
  process.stderr.write('2026-12-24T03:00:01Z INF Added CNAME ' + added + ' which will route to this tunnel tunnelID=${ID}\\n');
} else if (cmd === 'token') {
  process.stdout.write('${TOKEN}\\n');
} else if (cmd === 'delete' || cmd === 'cleanup') {
  process.stdout.write('ok\\n');
} else { process.stderr.write('unknown command ' + cmd); process.exit(2); }
`;

function setup({ zone = 'example.com', fetchImpl } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-connect-'));
  const script = path.join(dir, 'fake-cloudflared.cjs');
  writeFileSync(script, FAKE);
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  process.env.FAKE_LOG = log;
  process.env.FAKE_CERT = certPem();
  delete process.env.FAKE_LOGIN; delete process.env.FAKE_ROUTE; delete process.env.FAKE_CREATE_TAKEN;
  const store = new Map();
  const secrets = { get: async n => store.get(n) ?? null, set: async (n, v) => { store.set(n, String(v)); }, has: n => store.has(n), remove: async n => { store.delete(n); } };
  const requests = [];
  const fakeFetch = fetchImpl || (async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', auth: init.headers?.authorization });
    if (/\/zones\/zone123$/.test(url)) return { json: async () => ({ success: true, result: { name: zone } }) };
    if (/dns_records\?/.test(url)) return { json: async () => ({ success: true, result: [{ id: 'rec1', name: 'bridge.example.com', content: `${ID}.cfargotunnel.com` }] }) };
    if (/dns_records\/rec1$/.test(url)) return { json: async () => ({ success: true }) };
    return { json: async () => ({ success: false }) };
  });
  const cf = createCloudflareConnect({ stateDir: dir, secrets, fetchImpl: fakeFetch, command: () => ({ file: process.execPath, args: [script] }) });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { dir, cf, store, calls, requests, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };

test('parses the login certificate and cloudflared errors', () => {
  assert.deepEqual(parseOriginCert(certPem('z', 'acc', 'tok')), { zoneId: 'z', accountId: 'acc', apiToken: 'tok' });
  assert.equal(parseOriginCert('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'), null);
  assert.equal(cloudflaredError('2026-12-24T03:00:00Z INF Starting\n2026-12-24T03:00:01Z ERR Failed to add route: code: 1003\n'), 'Failed to add route: code: 1003');
  assert.equal(normalizeHostname(' https://Bridge.Example.com/v1 '), 'bridge.example.com');
  assert.ok(hostnameInZone('bridge.example.com', 'example.com'));
  assert.ok(hostnameInZone('example.com', 'example.com'));
  assert.ok(!hostnameInZone('bridge.example.org', 'example.com'));
  assert.ok(!hostnameInZone('badexample.com', 'example.com'));
  assert.equal(tunnelNameFor('bridge.example.com'), 'router-bridge-bridge-example-com');
});

test('signs in with an isolated cloudflared home and keeps the certificate encrypted, not on disk', async () => {
  const t = setup();
  try {
    const started = await t.cf.login();
    assert.equal(started.step, 'signing-in');
    assert.match(started.url, /^https:\/\/dash\.cloudflare\.com\/argotunnel\?/);
    assert.ok(await until(() => t.cf.status().step === 'signed-in'), `still ${t.cf.status().step}: ${t.cf.status().error}`);
    const s = t.cf.status();
    assert.equal(s.zone, 'example.com');
    assert.equal(s.accountId, 'a'.repeat(32));
    assert.ok(s.signedIn);
    assert.equal(t.store.get('cloudflare-cert'), certPem());
    assert.ok(!existsSync(path.join(t.cf.home, '.cloudflared', 'cert.pem')), 'certificate file is removed after sign-in');
    const [call] = t.calls();
    assert.deepEqual(call.args, ['tunnel', 'login']);
    assert.equal(call.home, t.cf.home);
    assert.equal(call.userprofile, t.cf.home);
    assert.equal(t.requests[0].auth, 'Bearer cf-api-token');
  } finally { t.cleanup(); }
});

test('cancelling the sign-in stops cloudflared and goes back to the start', async () => {
  const t = setup();
  process.env.FAKE_LOGIN = 'hang';
  try {
    const started = await t.cf.login();
    assert.equal(started.step, 'signing-in');
    assert.equal(t.cf.cancel().step, 'idle');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(t.cf.status().step, 'idle');
    assert.ok(!t.cf.status().signedIn);
  } finally { t.cleanup(); }
});

test('creates the tunnel, its DNS name and token, with the certificate only on disk while needed', async () => {
  const t = setup();
  try {
    await t.cf.login();
    assert.ok(await until(() => t.cf.status().step === 'signed-in'));
    const made = await t.cf.create('Bridge.Example.com');
    assert.deepEqual(made, { hostname: 'bridge.example.com', tunnelName: 'router-bridge-bridge-example-com', tunnelId: ID, zone: 'example.com', token: TOKEN });
    const calls = t.calls().slice(1);
    assert.deepEqual(calls.map(c => c.args.slice(1)), [['create', 'router-bridge-bridge-example-com'], ['route', 'dns', ID, 'bridge.example.com'], ['token', ID]]);
    for (const c of calls) { assert.ok(c.certExists, 'cert is on disk for cloudflared'); assert.equal(c.certText, certPem()); assert.equal(c.home, t.cf.home); }
    assert.ok(!existsSync(path.join(t.cf.home, '.cloudflared', 'cert.pem')), 'cert removed afterwards');
    assert.ok(!existsSync(path.join(t.cf.home, '.cloudflared', `${ID}.json`)), 'credentials file removed');
    assert.deepEqual(t.cf.status().progress, ['Creating a tunnel in your Cloudflare account', 'Adding bridge.example.com to your DNS', 'Getting the tunnel’s token', 'Connecting this computer']);
    t.cf.finish(true);
    assert.equal(t.cf.status().step, 'done');
  } finally { t.cleanup(); }
});

test('a tunnel name already in use gets a suffix', async () => {
  const t = setup();
  process.env.FAKE_CREATE_TAKEN = 'router-bridge-bridge-example-com';
  try {
    await t.cf.login();
    assert.ok(await until(() => t.cf.status().signedIn));
    const made = await t.cf.create('bridge.example.com');
    assert.match(made.tunnelName, /^router-bridge-bridge-example-com-[0-9a-f]{4}$/);
  } finally { t.cleanup(); }
});

test('refuses a hostname outside the signed-in domain before touching Cloudflare', async () => {
  const t = setup();
  try {
    await t.cf.login();
    assert.ok(await until(() => t.cf.status().signedIn));
    await assert.rejects(t.cf.create('bridge.other.org'), /Use a name on example\.com/);
    assert.equal(t.calls().length, 1, 'only the login ran');
  } finally { t.cleanup(); }
});

test('an existing DNS record, or a name Cloudflare put on another domain, fails and deletes the new tunnel', async () => {
  for (const [mode, message] of [['exists', /already exists in your Cloudflare DNS/], ['wrongzone', /instead of bridge\.example\.com/]]) {
    const t = setup({ zone: '' }); // zone unknown: the hostname is checked from cloudflared's answer
    try {
      await t.cf.login();
      assert.ok(await until(() => t.cf.status().signedIn));
      process.env.FAKE_ROUTE = mode;
      await assert.rejects(t.cf.create('bridge.example.com'), message);
      assert.deepEqual(t.calls().at(-1).args.slice(1), ['delete', '-f', ID]);
      assert.equal(t.cf.status().step, 'signed-in', 'can try again with another name');
      assert.match(t.cf.status().error, message);
    } finally { t.cleanup(); }
  }
});

test('deleting a created tunnel removes it and its DNS record; signing out forgets the login', async () => {
  const t = setup();
  try {
    await t.cf.login();
    assert.ok(await until(() => t.cf.status().signedIn));
    const r = await t.cf.deleteTunnel({ tunnelId: ID, hostname: 'bridge.example.com' });
    assert.deepEqual(r, { dnsRemoved: true });
    assert.deepEqual(t.calls().slice(1).map(c => c.args.slice(1)), [['cleanup', ID], ['delete', '-f', ID]]);
    assert.ok(t.requests.some(q => q.method === 'DELETE' && q.url.endsWith('/dns_records/rec1')));
    await t.cf.signOut();
    assert.ok(!t.cf.status().signedIn);
    assert.ok(!existsSync(t.cf.home));
    await assert.rejects(t.cf.deleteTunnel({ tunnelId: ID, hostname: 'bridge.example.com' }), e => e.code === 'signed-out');
  } finally { t.cleanup(); }
});
