import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeAppSettings } from './app-settings.mjs';

// Embedded SQLite storage shared by the Electron main process and the proxy
// server child process. WAL mode allows both to read and write concurrently.
export function openDb(stateDir) {
  const db = new DatabaseSync(path.join(stateDir, 'bridge.db'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS requests(
      id TEXT PRIMARY KEY, at TEXT, model TEXT, deployment TEXT, protocol TEXT,
      effort TEXT, bytes INTEGER, status TEXT, client TEXT, via TEXT, key_label TEXT,
      duration_ms INTEGER, input_tokens INTEGER, cached_tokens INTEGER,
      output_tokens INTEGER, error TEXT, context_window INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_requests_at ON requests(at DESC);
    CREATE TABLE IF NOT EXISTS request_details(id TEXT PRIMARY KEY, at TEXT, json TEXT);
    CREATE TABLE IF NOT EXISTS guest_keys(
      id TEXT PRIMARY KEY, label TEXT, key TEXT, enabled INTEGER DEFAULT 1,
      created_at TEXT, expires_at TEXT, requests INTEGER DEFAULT 0, last_used_at TEXT
    );
    DROP TABLE IF EXISTS usage_daily;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS queue_daily(
      day TEXT, model TEXT, admitted INTEGER DEFAULT 0, queued INTEGER DEFAULT 0,
      wait_ms INTEGER DEFAULT 0, max_wait_ms INTEGER DEFAULT 0, jumped INTEGER DEFAULT 0,
      throttled INTEGER DEFAULT 0,
      PRIMARY KEY(day, model)
    );
    CREATE TABLE IF NOT EXISTS trim_summaries(hash TEXT PRIMARY KEY, at TEXT, summary TEXT);
  `);
  try { db.exec(`ALTER TABLE guest_keys ADD COLUMN history TEXT`); } catch {}
  try { db.exec(`ALTER TABLE requests ADD COLUMN queue_ms INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE requests ADD COLUMN queue_jumped INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE requests ADD COLUMN tier_requested TEXT`); } catch {}
  try { db.exec(`ALTER TABLE requests ADD COLUMN tier_served TEXT`); } catch {}

  const requestToRow = r => ({
    id: r.id, at: r.at, model: r.model ?? null, deployment: r.deployment ?? null,
    protocol: r.protocol ?? null, effort: r.effort ?? null, bytes: r.bytes ?? null,
    status: r.status ?? null, client: r.client ?? null, via: r.via ?? null,
    key_label: r.key ?? null, duration_ms: r.durationMs ?? null,
    input_tokens: r.usage?.inputTokens ?? null, cached_tokens: r.usage?.cachedTokens ?? null,
    output_tokens: r.usage?.outputTokens ?? null, error: r.error ?? null,
    context_window: r.contextWindow ?? null,
    queue_ms: r.queueMs ?? null, queue_jumped: r.queueJumped ?? null,
    tier_requested: r.tierRequested ?? null, tier_served: r.tierServed ?? null,
  });
  const rowToRequest = row => ({
    id: row.id, at: row.at, model: row.model, deployment: row.deployment,
    protocol: row.protocol, effort: row.effort, bytes: row.bytes, status: row.status,
    client: row.client, via: row.via, key: row.key_label, durationMs: row.duration_ms,
    error: row.error, contextWindow: row.context_window,
    queueMs: row.queue_ms ?? null, queueJumped: row.queue_jumped ?? null,
    tierRequested: row.tier_requested ?? null, tierServed: row.tier_served ?? null,
    usage: row.input_tokens === null && row.output_tokens === null ? null : {
      inputTokens: row.input_tokens || 0, cachedTokens: row.cached_tokens || 0,
      outputTokens: row.output_tokens || 0,
    },
  });

  // History caps come from Settings; re-read at most every 5 s.
  let limitsCache = { at: 0, value: null };
  const limits = () => {
    if (Date.now() - limitsCache.at > 5000) {
      let raw = null;
      try { const row = db.prepare(`SELECT value FROM settings WHERE key='app-settings'`).get(); raw = row ? JSON.parse(row.value) : null; } catch {}
      limitsCache = { at: Date.now(), value: normalizeAppSettings(raw || {}) };
    }
    return limitsCache.value;
  };
  const pruneRequests = () => db.prepare(`DELETE FROM requests WHERE id NOT IN (SELECT id FROM requests ORDER BY at DESC LIMIT ?)`).run(limits().requestHistoryLimit);
  const pruneDetails = () => db.prepare(`DELETE FROM request_details WHERE id NOT IN (SELECT id FROM request_details ORDER BY at DESC LIMIT ?)`).run(limits().breakdownLimit);

  const api = {
    upsertRequest(entry) {
      const r = requestToRow(entry);
      db.prepare(`INSERT INTO requests(id,at,model,deployment,protocol,effort,bytes,status,client,via,key_label,duration_ms,input_tokens,cached_tokens,output_tokens,error,context_window,queue_ms,queue_jumped,tier_requested,tier_served)
        VALUES(:id,:at,:model,:deployment,:protocol,:effort,:bytes,:status,:client,:via,:key_label,:duration_ms,:input_tokens,:cached_tokens,:output_tokens,:error,:context_window,:queue_ms,:queue_jumped,:tier_requested,:tier_served)
        ON CONFLICT(id) DO UPDATE SET status=:status,duration_ms=:duration_ms,input_tokens=:input_tokens,cached_tokens=:cached_tokens,output_tokens=:output_tokens,error=:error,queue_ms=:queue_ms,queue_jumped=:queue_jumped,tier_served=:tier_served`).run(r);
      pruneRequests();
    },
    listRequests(limit = 100) {
      return db.prepare(`SELECT * FROM requests ORDER BY at DESC LIMIT ?`).all(limit).map(rowToRequest);
    },
    saveDetail(id, detail) {
      db.prepare(`INSERT INTO request_details(id,at,json) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET json=excluded.json`).run(id, detail.at || new Date().toISOString(), JSON.stringify(detail));
      pruneDetails();
    },
    getDetail(id) {
      const row = db.prepare(`SELECT json FROM request_details WHERE id=?`).get(id);
      return row ? JSON.parse(row.json) : null;
    },
    guestList() {
      return db.prepare(`SELECT * FROM guest_keys ORDER BY created_at`).all().map(k => ({
        id: k.id, label: k.label, key: k.key, enabled: Boolean(k.enabled),
        createdAt: k.created_at, expiresAt: k.expires_at, requests: k.requests || 0,
        lastUsedAt: k.last_used_at, history: k.history ? JSON.parse(k.history) : [],
      }));
    },
    guestUpsert(k) {
      db.prepare(`INSERT INTO guest_keys(id,label,key,enabled,created_at,expires_at,requests,last_used_at,history)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET label=excluded.label,key=excluded.key,enabled=excluded.enabled,expires_at=excluded.expires_at,requests=excluded.requests,last_used_at=excluded.last_used_at,history=excluded.history`)
        .run(k.id, k.label, k.key, k.enabled === false ? 0 : 1, k.createdAt, k.expiresAt ?? null, k.requests || 0, k.lastUsedAt ?? null, JSON.stringify(k.history || []));
    },
    guestDelete(id) { db.prepare(`DELETE FROM guest_keys WHERE id=?`).run(id); },
    // A key with an end time is temporary: once that time passes it is deleted.
    guestPurgeExpired(now = Date.now()) {
      const gone = db.prepare(`SELECT id,label,expires_at FROM guest_keys WHERE expires_at IS NOT NULL`).all().filter(k => Date.parse(k.expires_at) <= now);
      for (const k of gone) db.prepare(`DELETE FROM guest_keys WHERE id=?`).run(k.id);
      return gone.map(k => k.label);
    },
    guestTouch(id) {
      db.prepare(`UPDATE guest_keys SET requests=requests+1,last_used_at=? WHERE id=?`).run(new Date().toISOString(), id);
    },
    settingGet(key) {
      const row = db.prepare(`SELECT value FROM settings WHERE key=?`).get(key);
      return row ? JSON.parse(row.value) : null;
    },
    settingSet(key, value) {
      db.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify(value));
    },
    queueRecord(model, ticket) {
      const day = new Date().toISOString().slice(0, 10);
      const waited = Math.max(0, Math.round(ticket.waitedMs || 0));
      db.prepare(`INSERT INTO queue_daily(day,model,admitted,queued,wait_ms,max_wait_ms,jumped) VALUES(?,?,1,?,?,?,?)
        ON CONFLICT(day,model) DO UPDATE SET admitted=admitted+1,queued=queued+excluded.queued,wait_ms=wait_ms+excluded.wait_ms,max_wait_ms=MAX(max_wait_ms,excluded.max_wait_ms),jumped=jumped+excluded.jumped`)
        .run(day, model, ticket.queued ? 1 : 0, waited, waited, ticket.jumpedAhead > 0 ? 1 : 0);
    },
    queueThrottle(model) {
      const day = new Date().toISOString().slice(0, 10);
      db.prepare(`INSERT INTO queue_daily(day,model,throttled) VALUES(?,?,1)
        ON CONFLICT(day,model) DO UPDATE SET throttled=throttled+1`).run(day, model);
    },
    queueAggregate(daysBack) {
      const cutoff = new Date(Date.now() - (daysBack - 1) * 86400000).toISOString().slice(0, 10);
      const res = {};
      for (const r of db.prepare(`SELECT model,SUM(admitted) admitted,SUM(queued) queued,SUM(wait_ms) wait_ms,MAX(max_wait_ms) max_wait_ms,SUM(jumped) jumped,SUM(throttled) throttled FROM queue_daily WHERE day>=? GROUP BY model`).all(cutoff))
        res[r.model] = { admitted: r.admitted || 0, queued: r.queued || 0, waitMs: r.wait_ms || 0, maxWaitMs: r.max_wait_ms || 0, jumped: r.jumped || 0, throttled: r.throttled || 0 };
      return res;
    },
    // Local data management (Settings → Local database).
    stats() {
      const count = sql => db.prepare(sql).get().c || 0;
      return {
        requests: count(`SELECT COUNT(*) c FROM requests`),
        breakdowns: count(`SELECT COUNT(*) c FROM request_details`),
        guestKeys: count(`SELECT COUNT(*) c FROM guest_keys`),
      };
    },
    applyHistoryLimits() { limitsCache.at = 0; pruneRequests(); pruneDetails(); },
    clearRequests() { db.exec(`DELETE FROM requests; DELETE FROM request_details; DELETE FROM trim_summaries;`); },
    // Bloat remover 'deep' summaries, keyed by a hash of the summarized span.
    summaryGet(hash) { return db.prepare(`SELECT summary FROM trim_summaries WHERE hash=?`).get(hash)?.summary || null; },
    summarySet(hash, summary) {
      // Shared by bloat-remover summaries and prompt-optimizer decisions.
      db.prepare(`INSERT INTO trim_summaries(hash,at,summary) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET at=excluded.at, summary=excluded.summary`).run(hash, new Date().toISOString(), summary);
      db.prepare(`DELETE FROM trim_summaries WHERE hash NOT IN (SELECT hash FROM trim_summaries ORDER BY at DESC LIMIT 600)`).run();
    },
    clearQueue() { db.exec(`DELETE FROM queue_daily;`); },
    clearGuestKeys() { db.exec(`DELETE FROM guest_keys;`); },
    settingDelete(key) { db.prepare(`DELETE FROM settings WHERE key=?`).run(key); limitsCache.at = 0; },
    // Give freed pages back to the disk; skipped quietly if the proxy is busy writing.
    compact() { try { db.exec(`PRAGMA wal_checkpoint(TRUNCATE); VACUUM;`); return true; } catch { return false; } },
    close() { db.close(); },
  };

  migrateFromJson(api, stateDir);
  return api;
}

// One-time import of the guest keys from the pre-SQLite JSON state file.
function migrateFromJson(api, stateDir) {
  if (api.settingGet('json-migrated')) return;
  const readJson = name => {
    try { return JSON.parse(readFileSync(path.join(stateDir, name), 'utf8').replace(/^﻿/, '')); }
    catch { return null; }
  };
  for (const k of readJson('api-keys.json')?.keys || []) api.guestUpsert(k);
  api.settingSet('json-migrated', { at: new Date().toISOString() });
}
