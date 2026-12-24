import { createHash } from 'node:crypto';

// Prompt optimizer (Settings → Prompt optimizer). Coding clients send the same
// large scaffolding with every request: a system prompt full of rules, skill
// and plugin catalogs, integration instructions and reference docs, plus every
// tool definition — most of it unrelated to what the user is asking right now.
// The optimizer splits that scaffolding into sections, asks the request's own model
// which sections and tools this request doesn't need, and leaves those out.
//
// It only ever REMOVES text (nothing is rewritten, so no instruction can be
// invented), never touches the conversation itself, always keeps tools the
// conversation has used, and tells the model what was left out. Decisions are
// cached per user request, so an agent loop pays for one decision per user
// message, not per step. Any problem means the request goes through as sent.
export const OPTIMIZER_LEVELS = ['off', 'mild', 'medium', 'aggressive'];

const PROFILES = {
  // Only clearly unrelated catalogs and reference material; tools untouched.
  mild: { minScaffoldChars: 20000, minLeafChars: 1200, maxLeafChars: 6000, tools: false, maxDropShare: 0.8 },
  // Plus sections and tools unlikely to be needed for this request. Core
  // tools (reading, editing, searching files, running commands) always stay.
  medium: { minScaffoldChars: 10000, minLeafChars: 500, maxLeafChars: 3500, tools: true, keepCoreTools: true, toolIndexDescriptions: true, maxDropShare: 0.95 },
  // Only what this request needs; core behaviour and safety rules stay.
  aggressive: { minScaffoldChars: 5000, minLeafChars: 250, maxLeafChars: 2000, tools: true, maxDropShare: 0.98 },
};
// Tools an agent needs for nearly any coding task (Cursor, Codex, Claude Code names).
const CORE_TOOL = /^(read(_files?)?|edit(_file)?|write(_file)?|create_file|multi_?edit|apply_?patch|search_replace|str_replace\w*|grep(_search)?|glob|rg|codebase_search|file_search|list_dir|list_files|ls|run_terminal_cmd|run_command|shell(_command)?|bash|exec_command|write_stdin|update_plan|todo_?(write|read))$/i;
const LEVEL_RULES = {
  mild: 'MILD: leave out only sections that are clearly unrelated to the request — catalogs of skills, plugins, integrations or MCP servers for other jobs, and documentation, examples or reference material for features the request does not involve. When in doubt, keep it.',
  medium: 'MEDIUM: leave out sections and tools that are unlikely to be needed for this request or the next few steps of working on it. Keep anything that could reasonably matter.',
  aggressive: 'AGGRESSIVE: keep only what is needed to handle this request well and leave out everything else, including general guidance that does not apply to this task. Still keep the core rules listed below.',
};
const MAX_LEAVES = 140;
const MAX_REQUEST_CHARS = 4000;
export const OPTIMIZER_TIMEOUT_MS = 60000;
// Codex and others inject instructions as early user messages.
const INJECTED = /^\s*(<(user_instructions|environment_context|INSTRUCTIONS|skills_instructions|developer_instructions|permissions instructions)\b|# AGENTS\.md instructions)/i;

const partText = p => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : '');
const textOf = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(partText).filter(Boolean).join('\n') : '');
const isSystemRole = role => role === 'system' || role === 'developer';
const isUserMessage = (m, protocol) => m?.role === 'user' && (protocol === 'chat' || !m.type || m.type === 'message');

// Every piece of scaffolding text, as a getter/setter pair on the cloned body.
function collectSources(out, protocol) {
  const sources = [];
  const addContent = (holder, field) => {
    const v = holder[field];
    if (typeof v === 'string') sources.push({ get: () => holder[field], set: x => { holder[field] = x; } });
    else if (Array.isArray(v)) for (const part of v) if (part && typeof part === 'object' && typeof part.text === 'string') sources.push({ get: () => part.text, set: x => { part.text = x; } });
  };
  if (protocol === 'responses' && typeof out.instructions === 'string') addContent(out, 'instructions');
  const items = protocol === 'chat' ? out.messages : (Array.isArray(out.input) ? out.input : []);
  const lastUser = items.findLastIndex(m => isUserMessage(m, protocol) && !INJECTED.test(textOf(m.content)));
  const firstAssistant = items.findIndex(m => m?.role === 'assistant' || (m?.type && m.type !== 'message'));
  items.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    if (isSystemRole(m.role)) return addContent(m, 'content');
    // An instruction preamble the client sent as a user message.
    if (isUserMessage(m, protocol) && i !== lastUser && (firstAssistant < 0 || i < firstAssistant) && INJECTED.test(textOf(m.content))) addContent(m, 'content');
  });
  return sources;
}

// The user's real messages (not injected preambles), oldest first. The newest
// is the current request; the first identifies the conversation.
function userRequests(out, protocol) {
  if (protocol === 'responses' && typeof out.input === 'string') return [out.input];
  const items = protocol === 'chat' ? out.messages : out.input;
  if (!Array.isArray(items)) return [];
  return items.filter(m => isUserMessage(m, protocol) && !INJECTED.test(textOf(m.content))).map(m => textOf(m.content));
}

const toolName = t => t?.function?.name || t?.name || '';
const toolDesc = t => String(t?.function?.description ?? t?.description ?? '');
// Function tools only: a call to a removed tool still reaches the client as a
// function call, but a freeform (custom) tool such as Codex's apply_patch must
// be called in its own format, which needs its definition — so those stay.
const prunableTool = t => t && (t.type === 'function' || (!t.type && t.name));

// Tool names the conversation has already called, plus a forced tool_choice.
function usedTools(out, protocol) {
  const used = new Set();
  if (protocol === 'chat') for (const m of out.messages || []) for (const c of m?.tool_calls || []) used.add(c?.function?.name);
  else for (const item of Array.isArray(out.input) ? out.input : []) if (item?.type === 'function_call' || item?.type === 'custom_tool_call') used.add(item.name);
  const choice = out.tool_choice;
  if (choice && typeof choice === 'object') used.add(choice.function?.name || choice.name);
  used.delete(undefined);
  return used;
}

/**
 * Splits instruction text into leaves (contiguous character ranges covering
 * the whole text). Sections start at markdown headings and at lines that open
 * an XML-style block; long sections are cut at paragraph, list-item or child-
 * tag boundaries. Heading lines and a block's opening/closing tag lines are
 * pinned (never removed on their own), so a partly trimmed block stays well-formed.
 */
export function splitLeaves(text, maxLeafChars = 3000) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const segments = [];
  let seg = { start: 0, title: '', xml: null, lines: [] };
  let pos = 0;
  const close = () => { if (seg.lines.length) segments.push(seg); };
  for (const line of lines) {
    if (!seg.xml) {
      const open = /^\s*<([A-Za-z][\w:.-]*)(\s[^<>]*)?>\s*$/.exec(line);
      if (open && text.indexOf(`</${open[1]}>`, pos + line.length) >= 0) {
        close();
        seg = { start: pos, title: `<${open[1]}>`, xml: open[1], lines: [] };
      } else if (/^#{1,6}\s+\S/.test(line)) {
        close();
        seg = { start: pos, title: line.trim().replace(/^#+\s*/, ''), xml: null, lines: [] };
      }
    }
    seg.lines.push({ start: pos, text: line });
    pos += line.length;
    if (seg.xml && line.trim().startsWith(`</${seg.xml}>`)) {
      close();
      seg = { start: pos, title: '', xml: null, lines: [], after: segments.at(-1)?.title };
    }
  }
  close();

  const leaves = [];
  for (const s of segments) {
    const end = s.lines.at(-1).start + s.lines.at(-1).text.length;
    const title = (s.title || (s.after ? `text after ${s.after}` : 'opening text')).slice(0, 120);
    if (end - s.start <= maxLeafChars) { leaves.push({ start: s.start, end, title, seg: segments.indexOf(s) }); continue; }
    const body = [...s.lines];
    const head = [], tail = [];
    if (s.xml || /^#{1,6}\s/.test(body[0].text)) head.push(body.shift());
    if (s.xml && body.length && body.at(-1).text.trim().startsWith(`</${s.xml}>`)) tail.push(body.pop());
    for (const l of head) leaves.push({ start: l.start, end: l.start + l.text.length, title, pinned: true, seg: segments.indexOf(s) });
    // Pack pieces that start at natural boundaries into chunks.
    let chunk = null, part = 0;
    const flush = () => { if (chunk) { leaves.push({ ...chunk, title: `${title} › part ${++part}`, seg: segments.indexOf(s) }); chunk = null; } };
    for (const l of body) {
      const boundary = !l.text.trim() || /^\s*([-*+]\s|\d+[.)]\s|<[A-Za-z/]|#{1,6}\s)/.test(l.text);
      if (chunk && boundary && chunk.end - chunk.start + l.text.length > maxLeafChars) flush();
      if (!chunk) chunk = { start: l.start, end: l.start };
      chunk.end = l.start + l.text.length;
    }
    flush();
    for (const l of tail) leaves.push({ start: l.start, end: l.start + l.text.length, title, pinned: true, seg: segments.indexOf(s) });
  }
  return leaves.sort((a, b) => a.start - b.start);
}

// A skim of a leaf for the decision menu: the start of each non-empty line.
function preview(text, max = 320) {
  let out = '';
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const piece = t.length > 70 ? `${t.slice(0, 70)}…` : t;
    if (out.length + piece.length + 3 > max) { out += out ? ' …' : piece.slice(0, max); break; }
    out += (out ? ' | ' : '') + piece;
  }
  return out;
}

export const OPTIMIZER_PROMPT_HEAD = 'You are the prompt optimizer inside an API proxy. An AI coding client (such as Cursor or Codex) is about to send the request below to a model. Its system prompt and tool list are mostly generic scaffolding that the client sends with every request. Decide which parts are not needed for THIS request so they can be left out to save tokens.';

export function optimizerPrompt({ level, request, used, sections, tools }) {
  return [
    OPTIMIZER_PROMPT_HEAD,
    '',
    `Level: ${LEVEL_RULES[level]}`,
    '',
    'Always keep (never list): the assistant\'s core role and behaviour rules; safety, security, privacy and permission rules; output and formatting rules; instructions on how to call or use tools; facts about the environment, project, files or user; and anything the request mentions or clearly needs.',
    'Usually safe to leave out when unrelated: catalogs of skills, plugins, agents, integrations or MCP servers meant for other jobs; documentation, examples and reference material for features the request does not touch; tools for unrelated jobs.',
    '',
    'The user\'s request:',
    '"""',
    request.length > MAX_REQUEST_CHARS ? `${request.slice(0, MAX_REQUEST_CHARS)}\n…(request continues)` : request,
    '"""',
    used.size ? `Tools already used while working on it: ${[...used].join(', ')}` : '',
    '',
    'Sections of the system prompt (id, size, title: start of each line):',
    ...sections.map(s => `${s.id} (${s.chars.toLocaleString('en-US')} chars) ${s.title}: ${s.preview}`),
    ...(tools.length ? ['', 'Tools (id, name: start of description):', ...tools.map(t => `${t.id} ${t.name}: ${preview(t.desc, 160)}`)] : []),
    '',
    'Reply with JSON only, no other text: {"drop": ["S3", "T7"]} — the ids to leave out. An empty list is fine.',
  ].filter(line => line !== '').join('\n');
}

export function parseDecision(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (!match) throw Error('the optimizer model did not answer with JSON');
  const parsed = JSON.parse(match[0]);
  if (!Array.isArray(parsed?.drop)) throw Error('the optimizer model answered without a "drop" list');
  return parsed.drop.filter(id => typeof id === 'string' && /^[ST]\d{1,4}$/.test(id));
}

/**
 * Optimizes a chat-completions or responses request body. Returns a new body
 * (the original is untouched) and stats for the request breakdown.
 * decide(prompt) → Promise<string> asks the optimizer model; cache has
 * get(key)/set(key, text).
 */
export async function optimizePrompt(body, protocol, level, { decide, cache = null } = {}) {
  const profile = PROFILES[level];
  if (!profile || !decide || !body || (protocol === 'chat' && !Array.isArray(body.messages))) return { body, stats: null };
  const out = structuredClone(body);
  const sources = collectSources(out, protocol);
  const tools = Array.isArray(out.tools) ? out.tools : [];
  const scaffoldChars = sources.reduce((n, s) => n + s.get().length, 0) + JSON.stringify(tools).length;
  const stats = { level, beforeChars: scaffoldChars, afterChars: scaffoldChars, sectionsRemoved: 0, toolsRemoved: 0, removedSections: [], removedTools: [] };
  if (scaffoldChars < profile.minScaffoldChars) return { body, stats: { ...stats, skipped: 'small' } };
  const requests = userRequests(out, protocol);
  const request = (requests.at(-1) || '').trim();
  if (!request) return { body, stats: { ...stats, skipped: 'no user request' } };
  const used = usedTools(out, protocol);
  const fingerprint = text => `s:${createHash('sha1').update(text).digest('hex')}`;

  // The decision menu: droppable sections and tools, with short ids.
  const sections = [];
  const leavesBySource = sources.map((src, si) => splitLeaves(src.get(), profile.maxLeafChars).map(l => ({ ...l, si, text: src.get().slice(l.start, l.end) })));
  for (const leaves of leavesBySource) for (const l of leaves) {
    if (l.pinned || l.text.trim().length < profile.minLeafChars) continue;
    sections.push(l);
  }
  // Too many to list: offer only the largest.
  if (sections.length > MAX_LEAVES) sections.sort((a, b) => b.text.length - a.text.length).splice(MAX_LEAVES);
  sections.sort((a, b) => a.si - b.si || a.start - b.start).forEach((l, i) => { l.id = `S${i + 1}`; });
  const toolMenu = profile.tools ? tools.map((t, index) => ({ t, index, name: toolName(t), desc: toolDesc(t) })).filter(x => x.name && prunableTool(x.t) && !used.has(x.name) && !(profile.keepCoreTools && CORE_TOOL.test(x.name))) : [];
  toolMenu.forEach((x, i) => { x.id = `T${i + 1}`; });
  if (!sections.length && !toolMenu.length) return { body, stats: { ...stats, skipped: 'nothing to remove' } };

  const prompt = optimizerPrompt({
    level, request, used,
    sections: sections.map(l => ({ id: l.id, chars: l.text.length, title: l.title, preview: preview(l.text) })),
    tools: toolMenu,
  });
  const scaffoldHash = createHash('sha256').update(sources.map(s => s.get()).join('\u0000')).update('\u0001').update(JSON.stringify(tools.map(toolName))).digest('hex');
  // One decision per user message: every step of the agent's work on it
  // reuses it. It is kept as fingerprints of what to leave out (not menu ids,
  // which shift once the agent starts using tools); a tool used since is no
  // longer on the menu, so it stays whatever the decision said.
  const key = `opt2:${createHash('sha256').update(`${level}\n${scaffoldHash}\n${request}`).digest('hex')}`;
  let decided = null;
  const hit = cache?.get(key);
  if (hit) { try { decided = JSON.parse(hit); stats.cached = Array.isArray(decided); } catch {} }
  if (!Array.isArray(decided)) {
    const ids = new Set(parseDecision(await decide(prompt)));
    decided = [...sections.filter(l => ids.has(l.id)).map(l => fingerprint(l.text)), ...toolMenu.filter(x => ids.has(x.id)).map(x => `t:${x.name}`)];
    cache?.set(key, JSON.stringify(decided));
  }
  // Sticky per conversation, and only ever adding back: something kept for
  // an earlier request in this conversation stays kept. Removals then settle
  // after the first request, so the instructions stay byte-identical from
  // request to request and the upstream prompt cache keeps working.
  const convKey = `optc:${createHash('sha256').update(`${level}\n${scaffoldHash}\n${requests[0] || ''}`).digest('hex')}`;
  let prior = null;
  try { prior = JSON.parse(cache?.get(convKey) || 'null'); } catch {}
  if (Array.isArray(prior)) { const before = new Set(prior); decided = decided.filter(f => before.has(f)); }
  const drop = new Set(decided);

  // What goes: the chosen sections, plus — when every part of a section that
  // was offered is chosen — the whole section, i.e. its heading or block tags
  // and any parts too small (or too many) to be offered, so nothing is left
  // dangling. Then the chosen tools.
  const droppedSections = sections.filter(l => drop.has(fingerprint(l.text)));
  const dropSet = new Set(droppedSections);
  const offered = new Set(sections);
  const goneLeaves = leavesBySource.map(leaves => {
    const gone = new Set(leaves.filter(l => dropSet.has(l)));
    if (!gone.size) return gone;
    for (const seg of new Set([...gone].map(l => l.seg))) {
      const inSeg = leaves.filter(l => l.seg === seg);
      if (inSeg.filter(l => offered.has(l)).every(l => dropSet.has(l))) inSeg.forEach(l => gone.add(l));
    }
    return gone;
  });
  const droppedTools = toolMenu.filter(x => drop.has(`t:${x.name}`));
  const removable = goneLeaves.reduce((n, gone) => n + [...gone].reduce((m, l) => m + l.text.length, 0), 0) + droppedTools.reduce((n, x) => n + JSON.stringify(x.t).length, 0);
  // Small sections, pinned lines and protected tools are never offered, so a
  // large share can be right (a prompt full of unrelated skills and MCP tools);
  // only an answer that would leave almost nothing is taken as a misreading.
  if (removable / scaffoldChars > profile.maxDropShare) return { body, stats: { ...stats, skipped: `the optimizer model wanted to remove ${Math.round(removable / scaffoldChars * 100)}% of the instructions, more than this level allows` } };
  cache?.set(convKey, JSON.stringify(decided));
  if (!droppedSections.length && !droppedTools.length) return { body, stats: { ...stats, cached: stats.cached || false } };

  leavesBySource.forEach((leaves, si) => {
    const gone = goneLeaves[si];
    if (!gone.size) return;
    const textOut = leaves.filter(l => !gone.has(l)).map(l => l.text).join('').replace(/\n{4,}/g, '\n\n\n');
    sources[si].set(textOut);
  });
  if (droppedTools.length) {
    const gone = new Set(droppedTools.map(x => x.index));
    out.tools = tools.filter((_, i) => !gone.has(i));
  }

  // Tell the model what was left out, at the end of the first instructions.
  const notes = [];
  if (droppedSections.length) {
    const titles = [...new Set(droppedSections.map(l => l.title.replace(/ › part \d+$/, '')))];
    notes.push(`The bridge's prompt optimizer left out ${droppedSections.length} section${droppedSections.length === 1 ? '' : 's'} of these instructions as not relevant to the current request: ${titles.join('; ').slice(0, 800)}.`);
  }
  if (droppedTools.length) {
    const firstSentence = d => { const s = d.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0]; return s.length > 110 ? `${s.slice(0, 110)}…` : s; };
    const index = profile.toolIndexDescriptions ? droppedTools.map(x => `${x.name} (${firstSentence(x.desc) || 'no description'})`).join('; ') : droppedTools.map(x => x.name).join(', ');
    notes.push(`These client tools are also available but their definitions were left out for this request: ${index.slice(0, 4000)}. If you need one, call it by name with the arguments you expect.`);
  }
  const note = `\n\n[${notes.join(' ')}]`;
  if (sources.length) sources[0].set(sources[0].get() + note);
  else if (protocol === 'chat') out.messages.unshift({ role: 'system', content: note.trim() });
  else out.instructions = note.trim();

  stats.afterChars = collectSources(out, protocol).reduce((n, s) => n + s.get().length, 0) + JSON.stringify(out.tools || []).length;
  stats.sectionsRemoved = droppedSections.length;
  stats.toolsRemoved = droppedTools.length;
  stats.removedSections = [...new Set(droppedSections.map(l => l.title))].slice(0, 60);
  stats.removedTools = droppedTools.map(x => x.name).slice(0, 200);
  stats.cached = stats.cached || false;
  return { body: out, stats };
}
