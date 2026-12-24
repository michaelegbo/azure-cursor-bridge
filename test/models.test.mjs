import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MODELS, DEFAULTS_VERSION, migrateModels, buildRegistry, chatgptCatalog, catalogModelId, routeModel, resolveEffort, outputLimit } from '../src/models.mjs';

const catalog = [
  { slug: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', listed: true, priority: 1, contextWindow: 272000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', listed: true, priority: 2, contextWindow: 500000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { slug: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', listed: true, priority: 3, contextWindow: 272000, efforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-6-luna', name: 'GPT-6 Luna', listed: true, priority: 4, contextWindow: 272000, efforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', listed: false, priority: 9, contextWindow: 272000, efforts: [] },
];

test('the defaults are the current Claude models and the four ChatGPT families', () => {
  const byId = Object.fromEntries(DEFAULT_MODELS.map(m => [m.id, m]));
  assert.equal(byId['bridge-claude-fable'].deployment, 'claude-fable-5-2');
  assert.equal(byId['bridge-claude-opus'].deployment, 'claude-opus-5-6');
  assert.equal(byId['bridge-claude-sonnet'].deployment, 'claude-sonnet-5-6');
  assert.equal(byId['bridge-claude-haiku'].deployment, 'claude-haiku-5-5');
  for (const f of ['astra', 'sol', 'terra', 'luna']) assert.equal(byId[`bridge-chatgpt-${f}`].family, f);
  assert.ok(DEFAULT_MODELS.every(m => ['claude-cli', 'chatgpt'].includes(m.protocol)));
});

test('migration drops Azure models, moves stale defaults to the new models and keeps the owner’s own', () => {
  const saved = [
    { id: 'azure-astra', deployment: 'gpt-6-astra', protocol: 'responses' },
    { id: 'azure-opus', deployment: 'claude-opus-5', protocol: 'anthropic' },
    { id: 'bridge-claude-opus', deployment: 'claude-opus-5-5', protocol: 'claude-cli', defaultEffort: 'max', tokensPerMinute: 90000 },
    { id: 'bridge-claude-sonnet', deployment: 'claude-sonnet-pinned', protocol: 'claude-cli', defaultEffort: 'low' },
    { id: 'bridge-chatgpt-astra', deployment: 'gpt-6-astra', protocol: 'chatgpt' },
    { id: 'bridge-chatgpt-5-5', deployment: 'gpt-5.5', protocol: 'chatgpt' },
    { id: 'my-model', deployment: 'claude-opus-5-6', protocol: 'claude-cli' },
  ];
  const out = migrateModels(saved, 1);
  const byId = Object.fromEntries(out.map(m => [m.id, m]));
  assert.equal(byId['azure-astra'], undefined);
  assert.equal(byId['azure-opus'], undefined);
  assert.equal(byId['bridge-chatgpt-5-5'], undefined, 'retired');
  assert.equal(byId['bridge-claude-opus'].deployment, 'claude-opus-5-6');
  assert.equal(byId['bridge-claude-opus'].defaultEffort, 'max', 'the owner’s effort is kept');
  assert.equal(byId['bridge-claude-opus'].tokensPerMinute, 90000);
  assert.equal(byId['bridge-claude-sonnet'].deployment, 'claude-sonnet-pinned', 'an owner-changed model is left alone');
  assert.equal(byId['bridge-chatgpt-astra'].family, 'astra');
  assert.ok(byId['my-model']);
  for (const d of DEFAULT_MODELS) assert.ok(byId[d.id], `${d.id} added`);
  // Already current: only non-CLI entries are dropped.
  assert.deepEqual(migrateModels([{ id: 'x1', deployment: 'claude-opus-5-5', protocol: 'claude-cli' }], DEFAULTS_VERSION).map(m => m.id), ['x1']);
});

test('family models follow the newest model of their family; other plan models are added', () => {
  const models = buildRegistry(DEFAULT_MODELS, catalog);
  const byId = Object.fromEntries(models.map(m => [m.id, m]));
  assert.equal(byId['bridge-chatgpt-astra'].deployment, 'gpt-6.3-astra');
  assert.deepEqual(byId['bridge-chatgpt-astra'].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(byId['bridge-chatgpt-sol'].deployment, 'gpt-6.2-sol');
  assert.equal(byId['bridge-chatgpt-sol'].contextWindow, 500000);
  assert.equal(byId['bridge-chatgpt-terra'].deployment, 'gpt-6.1-terra', 'not in the plan: the fallback stays');
  assert.equal(byId['bridge-chatgpt-6-2-astra'].deployment, 'gpt-6.2-astra');
  assert.equal(byId['bridge-chatgpt-6-2-astra'].fromCatalog, true);
  assert.equal(byId['bridge-chatgpt-6-luna'], undefined, 'already served by bridge-chatgpt-luna');
  assert.equal(byId['bridge-chatgpt-5-6-luna'], undefined, 'hidden in the plan');
  assert.equal(catalogModelId('gpt-6.2-astra'), 'bridge-chatgpt-6-2-astra');
  // Without a catalog the saved deployments are used as they are.
  assert.equal(buildRegistry(DEFAULT_MODELS, []).find(m => m.id === 'bridge-chatgpt-astra').deployment, 'gpt-6.3-astra');
});

test('the ChatGPT catalog is read from the Codex home folder', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bridge-catalog-'));
  try {
    assert.deepEqual(chatgptCatalog(dir), []);
    writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', priority: 2, context_window: 500000, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', priority: 1, context_window: 272000, supported_reasoning_levels: [] },
      { slug: 'bad slug!', visibility: 'list' },
    ] }));
    const c = chatgptCatalog(dir);
    assert.deepEqual(c.map(m => m.slug), ['gpt-6.3-astra', 'gpt-6.2-sol']);
    assert.deepEqual(c[1].efforts, ['low', 'high']);
    assert.equal(c[1].listed, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('routing: ids, deployments and effort suffixes; effort and output limits', () => {
  const models = buildRegistry(DEFAULT_MODELS, catalog);
  assert.equal(routeModel('bridge-claude-opus', models).deployment, 'claude-opus-5-6');
  const r = routeModel('bridge-chatgpt-sol-high', models);
  assert.equal(r.id, 'bridge-chatgpt-sol');
  assert.equal(r.effort, 'high');
  assert.equal(routeModel('claude-haiku-5-5', models).id, 'bridge-claude-haiku');
  assert.throws(() => routeModel('azure-astra', models), /Unknown model/);
  assert.equal(resolveEffort({}, { defaultEffort: 'high' }), 'high');
  assert.equal(resolveEffort({ reasoning: { effort: 'minimal' } }, {}), 'low');
  assert.equal(resolveEffort({ reasoning_effort: 'ultra' }, {}), 'max');
  assert.equal(resolveEffort({ reasoning_effort: 'low' }, { effort: 'max' }), 'max', 'a suffix wins');
  assert.throws(() => resolveEffort({ reasoning_effort: 'turbo' }, {}), /reasoning effort/);
  assert.equal(outputLimit({ max_tokens: 999999 }, { maxOutputTokens: 128000 }), 128000);
  assert.equal(outputLimit({}, { maxOutputTokens: 64000 }), 64000);
});
