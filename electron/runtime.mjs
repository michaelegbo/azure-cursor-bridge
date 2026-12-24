import { spawn } from 'node:child_process';
import { openSync, closeSync, existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The proxy's /health names the service; versions named Azure Cursor Bridge
// answered 'azure-cursor-bridge'.
export const isBridgeHealth = r => r?.service === 'router-bridge' || r?.service === 'azure-cursor-bridge';

// Cross-platform lifecycle manager. The proxy server runs on Electron's own
// bundled Node (ELECTRON_RUN_AS_NODE), so no separate Node installation is
// needed. cloudflared is bundled per platform under bridge/vendor.
export function createRuntime({ stateDir, bridgeRoot, secrets, log, tunnelPrefs = () => ({}) }) {
  const serverPath = path.join(bridgeRoot, 'src', 'server.mjs');
  const cloudflaredPath = () => {
    const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    for (const p of [path.join(bridgeRoot, 'vendor', name), path.join(bridgeRoot, 'vendor', process.platform, name)]) {
      if (existsSync(p)) return p;
    }
    throw Error('cloudflared is not bundled for this platform');
  };
  const statePath = name => path.join(stateDir, name);
  let ownVersion = '';
  try { ownVersion = JSON.parse(readFileSync(path.join(bridgeRoot, 'package.json'), 'utf8')).version || ''; } catch {}

  async function readJson(name) {
    try { return JSON.parse((await readFile(statePath(name), 'utf8')).replace(/^﻿/, '')); } catch { return null; }
  }
  async function pidAlive(name) {
    try {
      const pid = Number((await readFile(statePath(name), 'utf8')).trim());
      if (!pid) return null;
      process.kill(pid, 0);
      return pid;
    } catch { return null; }
  }
  async function killPid(name) {
    const pid = await pidAlive(name);
    if (pid) { try { process.kill(pid); } catch {} }
    await rm(statePath(name), { force: true }).catch(() => {});
  }
  async function healthInfo(port) {
    try {
      const r = await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).json();
      return isBridgeHealth(r) ? r : null;
    } catch { return null; }
  }
  const health = async port => Boolean(await healthInfo(port));
  async function publicHealth(url) {
    try {
      const r = await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) })).json();
      return isBridgeHealth(r);
    } catch { return false; }
  }
  function spawnLogged(file, args, extraEnv, outName, errName) {
    const out = openSync(statePath(outName), 'w');
    const err = openSync(statePath(errName), 'w');
    const child = spawn(file, args, {
      cwd: bridgeRoot,
      env: { ...process.env, ...extraEnv },
      // detached on every platform: otherwise the OS ties the child to the
      // app process and kills the proxy/tunnel when the app window is closed.
      // The bridge must keep serving Cursor/Codex with the app closed.
      detached: true,
      stdio: ['ignore', out, err],
      windowsHide: true,
    });
    child.unref();
    closeSync(out); closeSync(err);
    return child;
  }

  async function startProxy() {
    const config = await readJson('config.json');
    const port = config?.port || 17834;
    const running = await healthInfo(port);
    if (running && (!ownVersion || running.version === ownVersion)) return port;
    if (running) {
      // A proxy from another app version is still serving (it keeps running
      // when the app closes, also across an update): replace it with this one.
      log?.(`replacing running proxy ${running.version || '?'} with ${ownVersion}`);
      await stopProxy();
      if (await health(port)) return port; // could not stop it: keep serving with it
    }
    const child = spawnLogged(process.execPath, [serverPath], {
      ELECTRON_RUN_AS_NODE: '1',
      CODEX_BRIDGE_STATE_DIR: stateDir,
    }, 'proxy.log', 'proxy-error.log');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await delay(300);
      if (await health(port)) return port;
      if (child.exitCode !== null && child.exitCode !== 0) break;
    }
    throw Error(`The proxy did not become healthy. See ${statePath('proxy-error.log')}`);
  }

  async function stopProxy() {
    await killPid('proxy.pid');
    const config = await readJson('config.json');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && await health(config?.port || 17834)) await delay(200);
  }

  // Which tunnel to run: the user's own Cloudflare tunnel (permanent hostname)
  // when configured, otherwise a temporary public URL; or none ('off').
  async function tunnelPlan() {
    const prefs = (await tunnelPrefs()) || {};
    const named = await readJson('named-tunnel.json');
    const token = named?.hostname ? await secrets.get('tunnel-token') : null;
    const configured = Boolean(named?.hostname && token);
    let mode = ['named', 'quick', 'off'].includes(prefs.tunnelMode) ? prefs.tunnelMode : (configured ? 'named' : 'quick');
    let note = null;
    if (mode === 'named' && !configured) {
      if (prefs.tunnelFallback === false) throw Error('No Cloudflare tunnel is configured. Add a hostname and tunnel token in Settings → Public URL, or choose a temporary public URL.');
      mode = 'quick';
      note = 'No Cloudflare tunnel is configured, so a temporary public URL is used.';
    }
    return { mode, named, token, note, fallback: prefs.tunnelFallback !== false };
  }

  async function startTunnel() {
    const plan = await tunnelPlan();
    const existing = await readJson('tunnel.json');
    const existingMode = existing?.mode || 'quick';
    const sameTarget = plan.mode === existingMode && (plan.mode !== 'named' || existing?.publicUrl === `https://${plan.named.hostname}`);
    if (plan.mode !== 'off' && sameTarget && existing?.publicUrl && await pidAlive('tunnel.pid') && await publicHealth(existing.publicUrl)) return existing;
    await stopTunnel();
    if (plan.mode === 'off') {
      const state = { mode: 'off', publicUrl: '', baseUrl: '', startedAt: new Date().toISOString() };
      await writeFile(statePath('tunnel.json'), JSON.stringify(state, null, 2));
      return state;
    }
    if (plan.mode === 'quick') return finishTunnel(await launchTunnel('quick', plan), plan.note);
    try {
      return finishTunnel(await launchTunnel('named', plan), null);
    } catch (error) {
      if (!plan.fallback) throw error;
      log?.(`own tunnel failed, falling back to a temporary URL: ${error.message}`);
      return finishTunnel(await launchTunnel('quick', plan), `Your Cloudflare tunnel failed (${error.message}), so a temporary public URL is used instead.`);
    }
  }

  async function finishTunnel(state, note) {
    if (note) state.note = note;
    await writeFile(statePath('tunnel.json'), JSON.stringify(state, null, 2));
    return state;
  }

  async function launchTunnel(kind, { named, token }) {
    const config = await readJson('config.json');
    let child, publicUrl;
    // A tunnel Router Bridge created itself ("Connect Cloudflare") has no
    // dashboard routing, so it is told where the bridge listens, and runs
    // with the bridge's own cloudflared home so ~/.cloudflared is never read.
    const appTunnel = kind === 'named' && named?.managed === 'app';
    if (kind === 'named') {
      const args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run'];
      const env = { TUNNEL_TOKEN: token };
      if (appTunnel) {
        args.push('--url', `http://127.0.0.1:${config?.port || 17834}`);
        Object.assign(env, { HOME: statePath('cloudflare'), USERPROFILE: statePath('cloudflare') });
      }
      child = spawnLogged(cloudflaredPath(), args, env, 'tunnel.log', 'tunnel-error.log');
      publicUrl = `https://${named.hostname}`;
    } else {
      child = spawnLogged(cloudflaredPath(), ['tunnel', '--url', `http://127.0.0.1:${config?.port || 17834}`, '--protocol', 'http2', '--no-autoupdate'], {}, 'tunnel.log', 'tunnel-error.log');
      const deadline = Date.now() + 45000;
      while (!publicUrl && Date.now() < deadline) {
        await delay(500);
        for (const logName of ['tunnel.log', 'tunnel-error.log']) {
          const text = await readFile(statePath(logName), 'utf8').catch(() => '');
          const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
          if (match) { publicUrl = match[0]; break; }
        }
        if (child.exitCode !== null) break;
      }
      if (!publicUrl) { try { child.kill(); } catch {} throw Error(`The tunnel did not publish a URL. See ${statePath('tunnel-error.log')}`); }
    }
    await writeFile(statePath('tunnel.pid'), String(child.pid));

    if (kind === 'named' && !appTunnel) {
      // Permanent hostname: DNS already exists, so reachability is a hard gate.
      const deadline = Date.now() + 60000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (await publicHealth(publicUrl)) { healthy = true; break; }
        if (child.exitCode !== null) break;
        await delay(1500);
      }
      if (!healthy) { try { child.kill(); } catch {} await rm(statePath('tunnel.pid'), { force: true }).catch(() => {}); throw Error(`The tunnel URL did not become reachable. See ${statePath('tunnel-error.log')}`); }
    } else {
      // Quick tunnel, or a hostname Router Bridge has just created: cloudflared
      // logging a registered connection is the real success signal. The fresh hostname can take minutes to reach local
      // resolvers, so DNS/reachability below is best-effort, not a gate.
      const regDeadline = Date.now() + 45000;
      let registered = false;
      while (Date.now() < regDeadline) {
        const text = (await readFile(statePath('tunnel.log'), 'utf8').catch(() => '')) + (await readFile(statePath('tunnel-error.log'), 'utf8').catch(() => ''));
        if (/Registered tunnel connection/.test(text)) { registered = true; break; }
        if (child.exitCode !== null) break;
        await delay(500);
      }
      if (!registered) { try { child.kill(); } catch {} await rm(statePath('tunnel.pid'), { force: true }).catch(() => {}); throw Error(`The tunnel did not connect to Cloudflare. See ${statePath('tunnel-error.log')}`); }
      const host = new URL(publicUrl).hostname;
      const dnsDeadline = Date.now() + (appTunnel ? 60000 : 120000);
      while (Date.now() < dnsDeadline) {
        try {
          const doh = await (await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) })).json();
          if (doh?.Answer?.length) break;
        } catch {}
        await delay(1500);
      }
      if (process.platform === 'win32') { try { spawn('ipconfig', ['/flushdns'], { windowsHide: true }).unref(); } catch {} }
      const warmDeadline = Date.now() + 45000;
      while (Date.now() < warmDeadline) {
        if (await publicHealth(publicUrl)) break;
        await delay(1500);
      }
    }

    return { pid: child.pid, publicUrl, baseUrl: `${publicUrl}/v1`, startedAt: new Date().toISOString(), mode: kind, ...(kind === 'named' ? { tunnelName: named.tunnelName || named.hostname } : {}) };
  }

  async function stopTunnel() { await killPid('tunnel.pid'); await rm(statePath('tunnel.json'), { force: true }).catch(() => {}); }

  async function start() {
    await startProxy();
    const status = { at: new Date().toISOString(), proxy: { ok: true }, tunnel: { ok: false, error: null } };
    try {
      const tunnel = await startTunnel();
      status.tunnel = { ok: true, error: null, mode: tunnel.mode, baseUrl: tunnel.baseUrl, publicUrl: tunnel.publicUrl, note: tunnel.note || null };
    } catch (error) {
      status.tunnel.error = error.message;
      log?.(`tunnel failed: ${error.message}`);
    }
    await writeFile(statePath('start-status.json'), JSON.stringify(status, null, 2));
    return status;
  }

  async function stop() { await stopTunnel(); await stopProxy(); }

  async function restartProxy() { await stopProxy(); await startProxy(); }

  // Re-apply the public URL settings; the local proxy keeps serving. Without
  // force a tunnel that already matches the settings is kept as is.
  async function restartTunnel({ force = true } = {}) {
    if (force) await stopTunnel();
    const status = { at: new Date().toISOString(), proxy: { ok: true }, tunnel: { ok: false, error: null } };
    try {
      const tunnel = await startTunnel();
      status.tunnel = { ok: true, error: null, mode: tunnel.mode, baseUrl: tunnel.baseUrl, publicUrl: tunnel.publicUrl, note: tunnel.note || null };
    } catch (error) { status.tunnel.error = error.message; }
    await writeFile(statePath('start-status.json'), JSON.stringify(status, null, 2));
    return status;
  }

  return { start, stop, startProxy, stopProxy, restartProxy, startTunnel, stopTunnel, restartTunnel, tunnelPlan, health, readJson, cloudflaredPath };
}
