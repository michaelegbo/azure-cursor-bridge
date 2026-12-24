// Request-shape conversion between the two OpenAI wire formats the bridge
// accepts: Responses requests are flattened to chat-completions messages for
// the adapters that work on messages.
const text = v => typeof v === 'string' ? v : JSON.stringify(v ?? '');

export function responsesToChat(body) {
  const messages = [];
  if (body.instructions) messages.push({ role: 'system', content: body.instructions });
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input || [];
  for (const item of input) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') { messages.push({ role: 'tool', tool_call_id: item.call_id, content: text(item.output) }); continue; }
    if (item.type === 'function_call') { messages.push({ role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }] }); continue; }
    if (item.type === 'custom_tool_call') { messages.push({ role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: JSON.stringify({ input: item.input ?? '' }) } }] }); continue; }
    if (item.type && item.type !== 'message') continue;
    messages.push({ role: item.role || 'user', content: typeof item.content === 'string' ? item.content : (item.content || []).map(p => p.type === 'input_image' ? { type: 'image_url', image_url: { url: p.image_url } } : { type: 'text', text: p.text }) });
  }
  return {
    messages,
    // Freeform (custom) tools such as Codex's apply_patch take raw text; they
    // become a one-string-argument function marked freeform so a call to one
    // goes back to the client as a custom tool call.
    tools: body.tools?.map(t => (t.type === 'custom' ? { type: 'function', freeform: true, function: { name: t.name, description: t.description, parameters: { type: 'object', properties: { input: { type: 'string', description: 'Raw text input (freeform tool)' } }, required: ['input'] } } } : { type: 'function', function: { name: t.name || t.function?.name, description: t.description || t.function?.description, parameters: t.parameters || t.function?.parameters } })),
    tool_choice: typeof body.tool_choice === 'object' ? { type: 'function', function: { name: body.tool_choice.name } } : body.tool_choice,
    max_tokens: body.max_output_tokens,
  };
}
