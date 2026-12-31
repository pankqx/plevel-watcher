'use strict';
// Pure logic for the Plevel VS Code extension. No vscode imports, so it can be tested with plain node.
// The Python twin is plevel/agent.py; both are checked against tests/vectors/comments.json.

const COMMENT_RE = /^([ \t]*)(#|\/\/|--|;|%|\/\*|<!--)[ \t]*plevel[ \t]*:[ \t]*(.*?)[ \t]*(?:\*\/|-->)?[ \t]*$/i;

const SYSTEM_PROMPT =
  "You are Plevel, a code-writing assistant inside the user's editor. The user wrote an " +
  'instruction as a comment in a file. Reply with ONLY the code that should replace that ' +
  'comment, inside exactly one fenced code block. Match the file\'s language, naming style and ' +
  'indentation, and reuse names and imports that already exist in the file. Prefer the ' +
  'standard library and never invent libraries or functions. If the instruction is a question ' +
  "that code cannot answer, reply with a short comment block in the file's comment syntax " +
  'instead. Do not write any text outside the code block.';

/** Returns {indent, task, raw} if the line is a `plevel:` command comment, else null. */
function parseCommentLine(line) {
  const raw = line.replace(/\r$/, '');
  const m = COMMENT_RE.exec(raw);
  if (!m || !m[3].trim()) return null;
  return { indent: m[1], task: m[3].trim(), raw };
}

function extractCode(reply) {
  const lines = reply.replace(/\r\n/g, '\n').split('\n');
  const body = [];
  let inside = false;
  let found = false;
  for (const ln of lines) {
    if (!inside && /^\s{0,3}`{3,}[\w+#.\-]*\s*$/.test(ln)) { inside = true; found = true; continue; }
    if (inside && /^\s{0,3}`{3,}\s*$/.test(ln)) break;
    if (inside) body.push(ln);
  }
  const code = found ? body.join('\n') : reply;
  return code.replace(/^\n+/, '').replace(/\s+$/, '');
}

function dedent(code) {
  const lines = code.split('\n');
  let min = Infinity;
  for (const ln of lines) {
    if (!ln.trim()) continue;
    const lead = /^[ \t]*/.exec(ln)[0].length;
    if (lead < min) min = lead;
  }
  if (!isFinite(min) || min === 0) return code;
  return lines.map((ln) => (ln.trim() ? ln.slice(min) : '')).join('\n');
}

function reindent(code, indent) {
  return dedent(code).split('\n').map((ln) => (ln.trim() ? indent + ln : '')).join('\n');
}

/** Replace comment line `line` of `text` with the code. Throws if the line no longer matches. */
function applyCode(text, line, raw, code, keepComment) {
  const lines = text.split('\n');
  if (line >= lines.length || lines[line].replace(/\r$/, '') !== raw) {
    throw new Error('the comment line changed; not applying');
  }
  const cmd = parseCommentLine(raw);
  let add = reindent(code, cmd.indent).split('\n');
  if (keepComment) add = [raw, ...add];
  const eol = lines[line].endsWith('\r') ? '\r' : '';
  add = add.map((l) => l + eol);
  return [...lines.slice(0, line), ...add, ...lines.slice(line + 1)].join('\n');
}

/** The part of the file the model sees; the comment line is marked. */
function fileWindow(text, line, maxLines = 200, before = 80, after = 40) {
  const lines = text.split('\n');
  const marked = lines.slice();
  marked[line] = marked[line].replace(/\r$/, '') + '   <-- INSTRUCTION IS HERE';
  if (lines.length <= maxLines) return marked.join('\n');
  const head = marked.slice(0, 20);
  const lo = Math.max(20, line - before);
  const hi = Math.min(lines.length, line + after + 1);
  return [...head, ...(lo > 20 ? ['...'] : []), ...marked.slice(lo, hi), ...(hi < lines.length ? ['...'] : [])].join('\n');
}

const LANGS = {
  py: 'Python', js: 'JavaScript', mjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript React',
  jsx: 'JavaScript React', java: 'Java', kt: 'Kotlin', c: 'C', h: 'C', cpp: 'C++', cs: 'C#',
  go: 'Go', rs: 'Rust', rb: 'Ruby', php: 'PHP', swift: 'Swift', sh: 'Bash', sql: 'SQL',
  html: 'HTML', css: 'CSS', yml: 'YAML', yaml: 'YAML', toml: 'TOML', md: 'Markdown', lua: 'Lua',
};

const tokens = (text) => Math.ceil(text.length / 3.5);

/** Cut a text to a number of tokens, at the end of a line. */
function clip(text, max) {
  if (tokens(text) <= max) return text;
  const cut = text.slice(0, Math.max(0, Math.floor(max * 3.5)));
  return (cut.lastIndexOf('\n') > cut.length / 2 ? cut.slice(0, cut.lastIndexOf('\n')) : cut).trimEnd() + '\n...';
}

/** What is known about the project, best first, as much as fits into `room` tokens.
 * info: {rules?, overview?, passages?: [{path, from, to, text}], tree?: string[]} */
function projectPart(info, room) {
  const out = [];
  let left = room;
  const add = (title, text, share) => {
    if (!text || left < 60) return;
    const body = clip(text, Math.min(left - 20, Math.floor(room * share)));
    out.push(`${title}\n${body}`);
    left -= tokens(title) + tokens(body) + 2;
  };
  add('Rules of this project. Follow them:', info.rules, 0.3);
  add('What this project is:', info.overview, 0.2);
  const code = [];
  for (const p of info.passages || []) {
    const piece = `### ${p.path}, lines ${p.from}-${p.to}\n\`\`\`\n${p.text}\n\`\`\``;
    if (tokens(piece) + 20 > left) continue;
    code.push(piece);
    left -= tokens(piece) + 2;
  }
  if (code.length) out.push('Code from other files of the project (use it if relevant):\n' + code.join('\n\n'));
  if (info.tree && info.tree.length) add('Project files:', info.tree.join('\n'), 0.25);
  return out.join('\n\n');
}

/** info: {path, text, line, task, rules?, overview?, passages?, tree?, numCtx?, maxTokens?} */
function buildMessages(info) {
  const ext = (info.path.split('.').pop() || '').toLowerCase();
  const lang = LANGS[ext] || 'code';
  const user =
    `File: ${info.path} (${lang})\n\n\`\`\`\n${fileWindow(info.text, info.line)}\n\`\`\`\n\n` +
    `Instruction: ${info.task}\n` +
    'Reply with the code that replaces the instruction comment, in one fenced code block.';
  // the file itself comes first; the rest of the project gets what is left of the window
  const room = (info.numCtx || 4096) - (info.maxTokens || 1024) - tokens(SYSTEM_PROMPT) - tokens(user) - 120;
  const about = projectPart(info, room);
  return [{ role: 'system', content: about ? `${SYSTEM_PROMPT}\n\n${about}` : SYSTEM_PROMPT }, { role: 'user', content: user }];
}

/** Streams a chat reply from Ollama. Returns the full text. `fetchImpl` and `signal` are injectable.
 * `think: false` skips the hidden reasoning some models do first. `onStats` gets Ollama's timings. */
async function streamChat({ host, model, messages, temperature, numCtx, maxTokens, signal, onToken, onStats, think, fetchImpl }) {
  const f = fetchImpl || fetch;
  const ask = (extra) => f(host.replace(/\/$/, '') + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true, ...extra, options: { temperature, num_ctx: numCtx, num_predict: maxTokens || 1024 } }),
    signal,
  });
  let res = await ask(think === undefined ? {} : { think });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch (e) { /* ignore */ }
    if (think !== undefined && /think/i.test(detail)) res = await ask({});      // this model has nothing to switch off
    if (!res.ok) throw new Error(`Ollama answered ${res.status}. ${detail}`);
  }
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  const handle = (line) => {
    if (!line.trim()) return;
    const obj = JSON.parse(line);
    if (obj.error) throw new Error(obj.error);
    const piece = obj.message && obj.message.content;
    if (piece) { full += piece; if (onToken) onToken(piece); }
    if (obj.done && onStats) onStats(obj);
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  handle(buf);
  return full;
}

module.exports = { COMMENT_RE, SYSTEM_PROMPT, parseCommentLine, extractCode, reindent, applyCode, fileWindow, buildMessages, projectPart, clip, tokens, streamChat };
