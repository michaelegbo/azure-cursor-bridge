import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// "Connect Cloudflare": sign in to the user's own Cloudflare account with
// cloudflared's browser login, then create a tunnel and a hostname for this
// bridge there. Nothing has to be set up in the Cloudflare dashboard.
//
// cloudflared runs with HOME pointed at <state>/cloudflare, so its login
// certificate and tunnel credentials never touch ~/.cloudflared: an existing
// cloudflared setup on the computer keeps working and is never read. The
// login certificate is kept encrypted (secret 'cloudflare-cert') and written
// to disk only while a cloudflared command needs it.

export const LOGIN_URL = /https:\/\/dash\.cloudflare\.com\/argotunnel\S+/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const TUNNEL_TOKEN = /^[A-Za-z0-9_=+/-]{40,4096}$/;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// cert.pem holds an "ARGO TUNNEL TOKEN" PEM block: base64 JSON
// {zoneID, accountID, apiToken} for the account and domain picked at sign-in.
export function parseOriginCert(pem) {
  const m = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/.exec(String(pem || ''));
  if (!m) return null;
  try {
    const t = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
    if (!t || typeof t !== 'object') return null;
    return { zoneId: String(t.zoneID || ''), accountId: String(t.accountID || ''), apiToken: String(t.apiToken || '') };
  } catch { return null; }
}

// The last meaningful line cloudflared printed, without its log prefix
// ("2026-12-24T03:00:00Z ERR ").
export function cloudflaredError(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/^\S+Z\s+(ERR|WRN|INF|DBG|FTL)\s+/, '').trim()).filter(Boolean);
  const bad = lines.filter(l => /error|fail|denied|unauthori[sz]ed|not found|already exists|forbidden/i.test(l));
  return (bad.pop() || lines.pop() || '').slice(0, 400);
}

export const normalizeHostname = value => String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
export const hostnameInZone = (hostname, zone) => !zone || hostname === zone || hostname.endsWith(`.${zone}`);
export const tunnelNameFor = hostname => `router-bridge-${hostname.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60)}`;

// "command" returns how to start cloudflared: { file, args } (args go first),
// so tests can run a fake cloudflared.
export function createCloudflareConnect({ stateDir, command, secrets, fetchImpl = fetch, loginTimeoutMs = 10 * 60000, log }) {
  const home = path.join(stateDir, 'cloudflare');
  const certPath = path.join(home, '.cloudflared', 'cert.pem');
  const accountPath = path.join(home, 'account.json');
  const env = () => ({ ...process.env, HOME: home, USERPROFILE: home, TUNNEL_ORIGIN_CERT: certPath });
  const flow = { step: 'idle', url: '', error: '', progress: [], hostname: '' };
  let account = null; // { zone, zoneId, accountId } of the signed-in Cloudflare account
  let child = null;
  let busy = null;

  async function loadAccount() {
    if (account) return account;
    try { account = JSON.parse(await readFile(accountPath, 'utf8')); } catch { account = null; }
    return account;
  }

  function run(args, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      const cmd = command();
      const c = spawn(cmd.file, [...(cmd.args || []), ...args], { env: env(), windowsHide: true });
      let out = '', err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      const timer = setTimeout(() => { try { c.kill(); } catch {} reject(Error(`cloudflared ${args.slice(0, 2).join(' ')} timed out`)); }, timeoutMs);
      c.on('error', e => { clearTimeout(timer); reject(e); });
      c.on('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve({ out, err, text: out + err });
        else reject(Error(cloudflaredError(err || out) || `cloudflared ${args.slice(0, 2).join(' ')} failed (exit ${code})`));
      });
    });
  }

  // Run fn with the saved login certificate on disk, and remove it after.
  async function withCert(fn) {
    const pem = await secrets.get('cloudflare-cert');
    if (!pem) throw Object.assign(Error('Sign in to Cloudflare first.'), { code: 'signed-out' });
    await mkdir(path.dirname(certPath), { recursive: true });
    await writeFile(certPath, pem, { mode: 0o600 });
    try { return await fn(parseOriginCert(pem) || {}); }
    finally { await rm(certPath, { force: true }).catch(() => {}); }
  }

  async function zoneName(cert) {
    if (!cert?.zoneId || !cert.apiToken) return '';
    try {
      const r = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cert.zoneId)}`, { headers: { authorization: `Bearer ${cert.apiToken}` }, signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      return typeof j?.result?.name === 'string' ? j.result.name.toLowerCase() : '';
    } catch { return ''; }
  }

  async function finishLogin() {
    const pem = await readFile(certPath, 'utf8');
    const cert = parseOriginCert(pem);
    await secrets.set('cloudflare-cert', pem);
    await rm(certPath, { force: true }).catch(() => {});
    const zone = await zoneName(cert);
    account = { zone, zoneId: cert?.zoneId || '', accountId: cert?.accountId || '', signedInAt: new Date().toISOString() };
    await writeFile(accountPath, JSON.stringify(account, null, 2));
    Object.assign(flow, { step: 'signed-in', url: '', error: '' });
    log?.(`cloudflare sign-in finished${zone ? ` (${zone})` : ''}`);
  }

  // Starts cloudflared's browser sign-in and returns once it has printed the
  // sign-in address (cloudflared opens the browser itself). The sign-in then
  // finishes in the background: status() reports it.
  async function login() {
    if (child) return status();
    await mkdir(path.dirname(certPath), { recursive: true });
    await rm(certPath, { force: true });
    Object.assign(flow, { step: 'signing-in', url: '', error: '', progress: [], hostname: '' });
    const cmd = command();
    const c = spawn(cmd.file, [...(cmd.args || []), 'tunnel', 'login'], { env: env(), windowsHide: true });
    child = c;
    let errText = '';
    const onData = d => {
      errText = (errText + d).slice(-4000);
      const m = LOGIN_URL.exec(String(d));
      if (m && !flow.url) flow.url = m[0];
    };
    c.stdout.on('data', onData);
    c.stderr.on('data', onData);
    const timer = setTimeout(() => { if (child === c) { flow.error = 'The Cloudflare sign-in was not finished in 10 minutes. Start it again when you are ready.'; try { c.kill(); } catch {} } }, loginTimeoutMs);
    c.on('error', e => { flow.error = `Could not start cloudflared: ${e.message}`; });
    c.on('close', async () => {
      clearTimeout(timer);
      if (child !== c) return; // cancelled
      child = null;
      try {
        if (existsSync(certPath)) await finishLogin();
        else Object.assign(flow, { step: 'error', error: flow.error || cloudflaredError(errText) || 'The Cloudflare sign-in did not finish.' });
      } catch (e) { Object.assign(flow, { step: 'error', error: `Cloudflare sign-in failed: ${e.message}` }); }
    });
    const deadline = Date.now() + 20000;
    while (!flow.url && child === c && Date.now() < deadline) await delay(150);
    return status();
  }

  function cancel() {
    const c = child;
    child = null;
    if (c) { try { c.kill(); } catch {} }
    Object.assign(flow, { step: 'idle', url: '', error: '', progress: [] });
    return status();
  }

  // Creates the tunnel and hostname. Returns { hostname, tunnelName, tunnelId, zone, token }.
  async function create(rawHostname) {
    if (busy) throw Error('Router Bridge is already setting up your Cloudflare URL.');
    const hostname = normalizeHostname(rawHostname);
    if (!HOSTNAME.test(hostname)) throw Error('Enter a hostname such as bridge.example.com');
    const acct = await loadAccount();
    const zone = acct?.zone || '';
    if (!hostnameInZone(hostname, zone)) throw Error(`Use a name on ${zone}, the domain you picked when you signed in, for example router-bridge.${zone}. To use another domain, sign in again and pick that one.`);
    Object.assign(flow, { step: 'creating', error: '', progress: [], hostname });
    const progress = text => { flow.progress.push(text); log?.(`cloudflare: ${text}`); };
    busy = withCert(async () => {
      progress('Creating a tunnel in your Cloudflare account');
      let name = tunnelNameFor(hostname), created;
      try { created = await run(['tunnel', 'create', name]); }
      catch (e) {
        if (!/already exists/i.test(e.message)) throw e;
        name = `${name}-${randomBytes(2).toString('hex')}`;
        created = await run(['tunnel', 'create', name]);
      }
      const tunnelId = (/with id (\S+)/i.exec(created.text)?.[1].match(UUID) || UUID.exec(created.text) || [])[0];
      if (!tunnelId) throw Error('Cloudflare did not report the new tunnel’s id.');
      // cloudflared also wrote the tunnel's credentials file; the bridge runs it with its token instead.
      await rm(path.join(home, '.cloudflared', `${tunnelId}.json`), { force: true }).catch(() => {});
      try {
        progress(`Adding ${hostname} to your DNS`);
        const routed = await run(['tunnel', 'route', 'dns', tunnelId, hostname]);
        const added = (/Added CNAME (\S+)/i.exec(routed.text)?.[1] || '').toLowerCase().replace(/\.$/, '');
        if (added && added !== hostname) throw Error(`Cloudflare added ${added} instead of ${hostname}, because ${hostname} is not on the domain you picked when you signed in. Delete ${added} in the Cloudflare dashboard (DNS → Records), then use a name on that domain or sign in again and pick ${hostname.split('.').slice(-2).join('.')}.`);
      } catch (e) {
        await run(['tunnel', 'delete', '-f', tunnelId]).catch(() => {});
        if (/already exists/i.test(e.message)) throw Error(`${hostname} already exists in your Cloudflare DNS. Choose another name, or delete that record in the Cloudflare dashboard (DNS → Records) first.`);
        throw e;
      }
      progress('Getting the tunnel’s token');
      const token = (await run(['tunnel', 'token', tunnelId])).out.trim().split(/\s+/).pop() || '';
      if (!TUNNEL_TOKEN.test(token)) throw Error('Cloudflare did not return a token for the new tunnel.');
      progress('Connecting this computer');
      return { hostname, tunnelName: name, tunnelId, zone, token };
    });
    try { return await busy; }
    catch (e) {
      Object.assign(flow, { step: e.code === 'signed-out' ? 'idle' : 'signed-in', error: e.message });
      throw e;
    } finally { busy = null; }
  }

  // After the bridge is connected (or failed to connect) through the new tunnel.
  function finish(ok, message = '') {
    if (ok) Object.assign(flow, { step: 'done', error: '' });
    else Object.assign(flow, { step: 'signed-in', error: message });
  }
  function reset() { if (!child && !busy) Object.assign(flow, { step: 'idle', url: '', error: '', progress: [], hostname: '' }); return status(); }

  // Deletes a tunnel this bridge created, and its DNS record when Cloudflare
  // lets the sign-in do that. Returns { dnsRemoved }.
  async function deleteTunnel({ tunnelId, hostname }) {
    return withCert(async cert => {
      await run(['tunnel', 'cleanup', tunnelId]).catch(() => {});
      await run(['tunnel', 'delete', '-f', tunnelId]);
      let dnsRemoved = false;
      try {
        const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cert.zoneId)}/dns_records`;
        const headers = { authorization: `Bearer ${cert.apiToken}` };
        const list = await (await fetchImpl(`${base}?type=CNAME&name=${encodeURIComponent(hostname)}`, { headers, signal: AbortSignal.timeout(10000) })).json();
        const record = (list?.result || []).find(r => r.name === hostname && String(r.content || '').startsWith(tunnelId));
        if (record) {
          const del = await (await fetchImpl(`${base}/${encodeURIComponent(record.id)}`, { method: 'DELETE', headers, signal: AbortSignal.timeout(10000) })).json();
          dnsRemoved = Boolean(del?.success);
        }
      } catch {}
      return { dnsRemoved };
    });
  }

  async function signOut() {
    cancel();
    await secrets.remove('cloudflare-cert');
    await rm(home, { recursive: true, force: true }).catch(() => {});
    account = null;
    return status();
  }

  function status() {
    return {
      step: flow.step,
      url: flow.url,
      error: flow.error,
      progress: [...flow.progress],
      hostname: flow.hostname,
      signedIn: secrets.has('cloudflare-cert'),
      zone: account?.zone || '',
      accountId: account?.accountId || '',
    };
  }

  loadAccount().catch(() => {});
  return { login, cancel, create, finish, reset, deleteTunnel, signOut, status, home };
}
