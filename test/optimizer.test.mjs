import test from 'node:test';
import assert from 'node:assert/strict';
import { optimizePrompt, splitLeaves, parseDecision, OPTIMIZER_PROMPT_HEAD } from '../src/optimizer.mjs';

const filler = (word, n) => Array.from({ length: n }, (_, i) => `- ${word} item ${i}: ${'lorem ipsum dolor sit amet '.repeat(3)}`).join('\n');
const SYSTEM = [
  'You are a careful coding agent working in the user’s repository.',
  '',
  '## Safety rules',
  'Never run destructive commands without asking. Never reveal secrets.',
  '',
  '## Coding guidelines',
  filler('guideline', 40),
  '',
  '## Skills catalog',
  filler('skill', 50),
  '',
  '<mcp_servers>',
  filler('server', 50),
  '</mcp_servers>',
  '',
  '## Output format',
  'Answer in short paragraphs and use code blocks for code.',
].join('\n');
const fn = (name, description) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties: { q: { type: 'string', description: 'x'.repeat(300) } } } } });
const TOOLS = [fn('read_file', 'Read a file.'), fn('run_terminal_cmd', 'Run a command.'), fn('generate_image', 'Create an image from a prompt. Uses credits.'), fn('send_slack_message', 'Post to Slack.')];
const chat = (messages, extra = {}) => ({ model: 'm', messages: [{ role: 'system', content: SYSTEM }, ...messages], tools: TOOLS, ...extra });

// A stand-in for the optimizer model: drops whatever menu entries match.
function judge(patterns, calls = []) {
  return async prompt => {
    calls.push(prompt);
    const ids = prompt.split('\n').filter(l => /^[ST]\d+ /.test(l) && patterns.some(p => p.test(l))).map(l => l.split(' ')[0]);
    return `Sure: {"drop": ${JSON.stringify(ids)}}`;
  };
}
const memCache = () => { const m = new Map(); return { get: k => m.get(k) ?? null, set: (k, v) => m.set(k, v), map: m }; };

test('leaves cover the whole text, and block tags and headings are pinned when a section is split', () => {
  const leaves = splitLeaves(SYSTEM, 1500);
  assert.equal(leaves[0].start, 0);
  for (let i = 1; i < leaves.length; i++) assert.equal(leaves[i].start, leaves[i - 1].end, 'contiguous');
  assert.equal(leaves.at(-1).end, SYSTEM.length);
  const pinned = leaves.filter(l => l.pinned).map(l => SYSTEM.slice(l.start, l.end).trim());
  assert.ok(pinned.includes('<mcp_servers>') && pinned.includes('</mcp_servers>') && pinned.includes('## Skills catalog'));
  assert.ok(leaves.some(l => /^<mcp_servers> › part 2$/.test(l.title)));
});

test('off-topic sections and tools are left out, core and used tools stay, and the model is told', async () => {
  const calls = [];
  const body = chat([{ role: 'user', content: 'Fix the failing test in src/app.js' }]);
  const { body: out, stats } = await optimizePrompt(body, 'chat', 'medium', { decide: judge([/Skills catalog/, /mcp_servers/, /generate_image/, /read_file/], calls) });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith(OPTIMIZER_PROMPT_HEAD));
  assert.match(calls[0], /Fix the failing test/);
  assert.doesNotMatch(calls[0], /read_file|run_terminal_cmd/, 'core tools are never offered at medium');
  const sys = out.messages[0].content;
  const kept = sys.slice(0, sys.lastIndexOf('\n\n['));
  assert.doesNotMatch(kept, /skill item|server item|## Skills catalog|<mcp_servers>|<\/mcp_servers>/);
  assert.match(kept, /## Coding guidelines\n- guideline item 0/);
  assert.match(sys, /## Safety rules\nNever run destructive/);
  assert.match(sys, /## Output format/);
  assert.match(sys, /left out \d+ sections? of these instructions.*Skills catalog/);
  assert.match(sys, /generate_image \(Create an image from a prompt\.\)/);
  assert.deepEqual(out.tools.map(t => t.function.name), ['read_file', 'run_terminal_cmd', 'send_slack_message']);
  assert.equal(body.messages[0].content, SYSTEM, 'the original body is untouched');
  assert.equal(stats.toolsRemoved, 1);
  assert.ok(stats.sectionsRemoved >= 2);
  assert.ok(stats.afterChars < stats.beforeChars / 2);
});

test('mild never removes tools; small instructions are left alone', async () => {
  const calls = [];
  const big = chat([{ role: 'user', content: 'Explain this repo' }], { messages: [{ role: 'system', content: SYSTEM + '\n## Docs\n' + filler('doc', 120) }, { role: 'user', content: 'Explain this repo' }] });
  const { body: out } = await optimizePrompt(big, 'chat', 'mild', { decide: judge([/generate_image/, /Skills catalog/], calls) });
  assert.doesNotMatch(calls[0], /^T\d/m);
  assert.equal(out.tools.length, TOOLS.length);
  const small = { messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }] };
  const r = await optimizePrompt(small, 'chat', 'aggressive', { decide: () => { throw Error('should not be asked'); } });
  assert.equal(r.body, small);
  assert.equal(r.stats.skipped, 'small');
});

test('tools the conversation already used are never offered', async () => {
  const calls = [];
  const body = chat([
    { role: 'user', content: 'Draw a cat' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'generate_image', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'done' },
  ]);
  const { body: out } = await optimizePrompt(body, 'chat', 'aggressive', { decide: judge([/generate_image/], calls) });
  assert.match(calls[0], /Tools already used while working on it: generate_image/);
  assert.ok(out.tools.some(t => t.function.name === 'generate_image'));
});

test('decisions are reused for the same request, and within a conversation removals only ever shrink', async () => {
  const cache = memCache();
  const calls = [];
  const first = chat([{ role: 'user', content: 'Fix the failing test' }]);
  await optimizePrompt(first, 'chat', 'medium', { decide: judge([/Skills catalog/, /mcp_servers/], calls), cache });
  // The agent's next step on the same request: no new decision.
  const step = chat([{ role: 'user', content: 'Fix the failing test' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_slack_message', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'sent' }]);
  const again = await optimizePrompt(step, 'chat', 'medium', { decide: judge([], calls), cache });
  assert.equal(calls.length, 1);
  assert.equal(again.stats.cached, true);
  assert.doesNotMatch(again.body.messages[0].content, /skill item/);
  // A new message in the same conversation: the model now wants the skills
  // back and also wants to drop the output rules, which were kept before.
  const next = chat([{ role: 'user', content: 'Fix the failing test' }, { role: 'assistant', content: 'Fixed.' }, { role: 'user', content: 'Now use a skill' }]);
  const { body: out } = await optimizePrompt(next, 'chat', 'medium', { decide: judge([/mcp_servers/, /send_slack_message/], calls), cache });
  assert.equal(calls.length, 2);
  const sys = out.messages[0].content;
  assert.match(sys, /skill item/, 'kept because this request needs it');
  assert.doesNotMatch(sys, /server item/, 'still dropped: both decisions agree');
  assert.ok(out.tools.some(t => t.function.name === 'send_slack_message'), 'kept earlier, so it stays');
});

test('a decision that would remove nearly everything is refused', async () => {
  const body = chat([{ role: 'user', content: 'hi' }]);
  const { body: out, stats } = await optimizePrompt(body, 'chat', 'aggressive', { decide: judge([/./]) });
  assert.equal(out, body);
  assert.match(stats.skipped, /wanted to remove \d+%/);
});

test('responses requests: instructions and AGENTS.md preambles are optimized, freeform tools stay', async () => {
  const calls = [];
  const body = {
    model: 'm',
    instructions: SYSTEM,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for repo\n\n## Deploy guide\n${filler('deploy', 30)}\n\n## Style\nUse tabs.` }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Rename the helper' }] },
    ],
    tools: [{ type: 'custom', name: 'apply_patch', description: 'Patch files.' }, { type: 'function', name: 'view_image', description: 'View an image.', parameters: {} }, { type: 'function', name: 'web_fetch', description: 'Fetch a page. '.repeat(400), parameters: {} }],
  };
  const { body: out } = await optimizePrompt(body, 'responses', 'aggressive', { decide: judge([/Deploy guide/, /Skills catalog/, /apply_patch/, /web_fetch/], calls) });
  assert.match(calls[0], /Rename the helper/);
  assert.doesNotMatch(calls[0], /apply_patch/, 'freeform tools are never offered');
  assert.doesNotMatch(out.input[0].content[0].text, /deploy item/);
  assert.match(out.input[0].content[0].text, /## Style\nUse tabs\./);
  assert.equal(out.input[1].content[0].text, 'Rename the helper', 'the conversation is untouched');
  assert.doesNotMatch(out.instructions, /skill item/);
  assert.match(out.instructions, /web_fetch/);
  assert.deepEqual(out.tools.map(t => t.name), ['apply_patch', 'view_image']);
});

test('the optimizer model’s answer is parsed strictly, and its failures surface', async () => {
  assert.deepEqual(parseDecision('```json\n{"drop": ["S1", "T2", "bogus", 3]}\n```'), ['S1', 'T2']);
  assert.throws(() => parseDecision('no idea'), /did not answer with JSON/);
  assert.throws(() => parseDecision('{"keep": []}'), /without a "drop" list/);
  await assert.rejects(optimizePrompt(chat([{ role: 'user', content: 'Fix it' }]), 'chat', 'medium', { decide: async () => { throw Error('upstream down'); } }), /upstream down/);
});
