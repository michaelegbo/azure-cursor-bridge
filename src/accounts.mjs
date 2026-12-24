import { BridgeError } from './errors.mjs';

// What the "plan in use" setting holds while the bridge is signed out of a
// provider. It is deliberately not a valid account id, so no saved plan can
// ever have it. Being signed out has to be stored: without it the bridge would
// fall back to this computer's own Claude Code or Codex login.
export const SIGNED_OUT = '@signed-out';

const PLANS = { 'claude-cli': { key: 'claude', name: 'Claude' }, chatgpt: { key: 'chatgpt', name: 'ChatGPT' } };

/** Refuse a request for a provider the user signed the bridge out of. */
export function assertPlanInUse(db, protocol) {
  const plan = PLANS[protocol];
  if (plan && db.settingGet(`${plan.key}-account-active`) === SIGNED_OUT) {
    throw new BridgeError(`Router Bridge is signed out of ${plan.name}. Open Router Bridge → Accounts to sign back in or pick another plan.`, 503);
  }
}
