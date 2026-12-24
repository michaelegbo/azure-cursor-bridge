import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';

// Saved subscription accounts for the Claude CLI (Claude plans) and the Codex
// CLI (ChatGPT plans). 'default' is this computer's own CLI login; every other
// account keeps a separate login in its own folder under the state dir
// (selected with the CLI's config-dir variable), so adding or switching never
// signs Claude Code or the Codex app out. The proxy uses the active account,
// or none at all while the active setting is `signedOutId`.
const LOGIN_HINT = 'finish signing in there (it opens your browser; choose the account or organization you want).';

export function createCliAccounts({ db, run, openTerminal, signedOutId, key, name, cli, envVar, dirFor, exe, notFound, readStatus, loginArgs, logoutArgs }) {
  const LIST = `${key}-accounts`, ACTIVE = `${key}-account-active`;
  const cache = new Map();
  const saved = () => (db.settingGet(LIST) || []).filter(a => a && dirFor(a.id));
  const all = () => [{ id: 'default', label: 'This computer' }, ...saved()];
  const activeId = () => {
    const id = db.settingGet(ACTIVE) || 'default';
    return id === signedOutId || all().some(a => a.id === id) ? id : 'default';
  };
  const setActive = id => db.settingSet(ACTIVE, id);
  const extraEnv = id => (dirFor(id) ? { [envVar]: dirFor(id) } : {});
  const envFor = id => ({ ...process.env, ...extraEnv(id) });
  const found = () => { const bin = exe(); return bin && existsSync(bin) ? bin : null; };
  const describe = (c, label) => [c.account?.email, c.account?.org, c.account?.plan && `${c.account.plan} plan`].filter(Boolean).join(' · ') || `“${label}”`;

  // The CLI's own status command is authoritative. Cached and refreshed
  // off-thread; polled faster while a login terminal is open.
  function auth(id) {
    let c = cache.get(id);
    if (!c) cache.set(id, c = { at: 0, checked: false, checking: null, loggedIn: false, account: null, watchUntil: 0, watchFrom: '' });
    const ttl = Date.now() < c.watchUntil ? 4000 : 30000;
    const bin = found();
    if (bin && Date.now() - c.at > ttl && !c.checking) {
      c.checking = readStatus(bin, envFor(id), id).then(r => {
        c.loggedIn = Boolean(r.loggedIn);
        c.account = r.loggedIn ? r.account : null;
        c.checked = true;
        if (c.watchUntil && JSON.stringify(c.account) !== c.watchFrom) c.watchUntil = 0;
      }).catch(() => {}).finally(() => { c.at = Date.now(); c.checking = null; });
    }
    return c;
  }
  // The state right now, not the cached one.
  async function checkNow(id) {
    cache.delete(id);
    const c = auth(id);
    await c.checking;
    return c;
  }

  function summary() {
    const active = activeId(), signedOut = active === signedOutId;
    const accounts = all().map(a => {
      const c = auth(a.id);
      return { id: a.id, label: a.label, active: a.id === active, checked: c.checked, loggedIn: c.loggedIn, account: c.account };
    });
    const current = signedOut ? { checked: true, loggedIn: false, account: null, label: '' } : accounts.find(a => a.active);
    return { installed: Boolean(found()), signedOut, checked: current.checked, loggedIn: current.loggedIn, account: current.account, active, activeLabel: current.label, accounts };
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
    if (bin) await run(bin, logoutArgs, envFor(id));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    cache.delete(id);
  }
  async function forget(id) {
    await removeLogin(id);
    db.settingSet(LIST, saved().filter(a => a.id !== id));
  }
  async function removeAll() {
    for (const a of saved()) await removeLogin(a.id);
    db.settingDelete(LIST);
    // Clearing saved plans must not sign the bridge back in.
    if (db.settingGet(ACTIVE) !== signedOutId) db.settingDelete(ACTIVE);
  }

  async function signOut({ id, everywhere }) {
    const current = activeId();
    if (current === signedOutId) return { message: `Router Bridge is already signed out of ${name}.` };
    if (id && id !== current) throw Error('The plan in use has just changed. Check it and try again.');
    // Stop using the plan first, so it is off even if a later step fails.
    setActive(signedOutId);
    const next = `${name} models stay off until you sign back in or pick another plan.`;
    if (dirFor(current)) {
      await forget(current);
      return { message: `Signed out of ${name}. ${next}` };
    }
    if (!everywhere) return { message: `Router Bridge is signed out of ${name}. ${cli} on this computer is still signed in. ${next}` };
    const bin = found();
    const result = bin ? await run(bin, logoutArgs, envFor('default')) : null;
    const after = bin ? await checkNow('default') : null;
    if (!after?.checked || after.loggedIn) {
      const why = String(result?.stderr || result?.err?.message || '').trim().slice(0, 200);
      throw Error(`Router Bridge is signed out of ${name}, but ${cli} on this computer ${after?.loggedIn ? 'is still signed in' : 'could not be checked'}.${why ? ` ${why}` : ''}`);
    }
    return { message: `Router Bridge and ${cli} are both signed out of ${name} on this computer. ${next}` };
  }

  async function handle(request) {
    const { action, id, label } = request || {};
    const list = saved();
    const signedOut = activeId() === signedOutId;
    if (action === 'login-active') {
      if (signedOut) {
        const c = await checkNow('default');
        if (c.loggedIn) {
          setActive('default');
          return { message: `Signed back in: ${name} models run on ${describe(c, 'This computer')} from the next request.` };
        }
      }
      const target = signedOut ? 'default' : activeId();
      await openLogin(target);
      if (signedOut) setActive(target);
      return { message: `A terminal opened with the ${name} login — ${LOGIN_HINT} ${name} models work as soon as you are signed in.` };
    }
    if (action === 'sign-out') return signOut(request);
    if (action === 'add') {
      if (!found()) throw Error(notFound());
      // The panel names each plan from its signed-in account; this label is
      // only the fallback until the login completes.
      const label2 = String(label || '').trim().slice(0, 40) || `Plan ${list.length + 2}`;
      const base = label2.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'plan';
      let newId = base;
      for (let n = 2; all().some(a => a.id === newId); n++) newId = `${base}-${n}`;
      await mkdir(dirFor(newId), { recursive: true });
      db.settingSet(LIST, [...list, { id: newId, label: label2 }]);
      await openLogin(newId);
      // With nothing in use, the plan being signed in to becomes the one in use.
      if (signedOut) setActive(newId);
      return { message: `A terminal opened to sign in to another ${name} plan — ${LOGIN_HINT} ${signedOut ? `${name} models use it as soon as you are signed in.` : 'When you are signed in it appears under “Plan in use”; pick it there to switch.'}` };
    }
    const account = all().find(a => a.id === id);
    if (!account) throw Error(`Unknown ${name} account`);
    if (action === 'use') {
      const c = auth(account.id);
      if (!c.loggedIn) throw Error(`“${account.label}” is not signed in yet — press Log in on it first.`);
      setActive(account.id);
      return { message: `${name} models now run on ${describe(c, account.label)} from the next request — no restart needed.` };
    }
    if (action === 'login') {
      await openLogin(account.id);
      if (signedOut) setActive(account.id);
      return { message: `A terminal opened to sign in “${account.label}” — ${LOGIN_HINT}` };
    }
    if (action === 'remove') {
      if (account.id === 'default') throw Error(`This computer’s own ${name} login can’t be removed. Use Sign out instead.`);
      const wasActive = activeId() === account.id;
      if (wasActive) setActive(signedOutId);
      await forget(account.id);
      return { message: `Removed “${account.label}”.${wasActive ? ` No ${name} plan is in use now: sign in or pick another one.` : ''}` };
    }
    throw Error(`Unknown ${name} account action`);
  }
  return { summary, handle, removeAll, clearCache: () => cache.clear() };
}
