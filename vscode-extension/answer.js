'use strict';
// Answers a question about the project: finds what is needed, reads it, says where it looked.
const files = require('./files');
const { clip, tokens } = require('./core');
const { terms } = require('./project');
const { clean, reduce } = require('./notes');

const SYSTEM = 'You answer questions about one software project, from the extracts below. Say which file things are in. ' +
  'Be short and concrete, and show code only when it helps. If the extracts do not hold the answer, say so and name the file or word to look for. ' +
  'Never invent files, functions or settings.';
const BROAD = /\b(summar\w*|overview|outline|explain|describe|understand|go through|walk me|what (is|does|are)|main (points|parts)|key points|all (the )?rules|whole|entire)\b/i;
const WHOLE = /\b(this|the|my|our|whole|entire) (project|repo\w*|codebase|code base|app)\b|\bwhat (is|does) (this|it)\b|\barchitecture\b|\boverview\b/i;
const MANY = 24;                // passages read one by one when somebody wants a thorough answer

/** Pieces of text about the question, read one at a time. Returns [{path, from, to, note}] of those that help. */
async function readParts({ parts, question, broad, notes, say, step }) {
  const found = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    step({ doing: 'read', file: p.path, part: i + 1, parts: parts.length, percent: 100 * i / (parts.length + 1) });
    const known = broad && ((notes[p.path] || {}).parts || []).find((n) => n.hash === files.hash(p.text));
    const said = known ? known.note : clean(await say(`${p.path}, lines ${p.from}-${p.to}:\n\n\`\`\`\n${p.text}\n\`\`\`\n\nQuestion: ${question}\n\n` +
      (broad ? 'Write down the points in this part that belong in the answer, in at most 6 short lines. Copy names, numbers and commands exactly.' :
        'Write down only what in this part helps to answer the question, in at most 4 short lines, with exact names. If nothing helps, write: nothing'), broad ? 220 : 140), broad ? 8 : 5);
    if (said && !/^nothing\b/i.test(said)) found.push({ path: p.path, from: p.from, to: p.to, note: said });
  }
  return found;
}

/**
 * history: [{q, a}] the last exchanges. thorough: read many passages one by one instead of the best few at once.
 * say(prompt, maxTokens, {system, onToken, before}) asks the model. step({doing, file, part, parts, percent}) reports.
 * Returns {text, sources: [{path, from, to}]}.
 */
async function answer({ project, notes, question, file = '', history = [], thorough = false, numCtx, maxTokens = 900, say, step = () => {}, onToken }) {
  step({ doing: 'search', percent: 0 });
  await project.refresh();
  const known = notes.data;
  const last = history[history.length - 1];
  const short = terms(question).size < 3 && last;         // "why?" belongs to the question before it
  const query = terms(question);
  if (short) for (const [t, w] of terms(last.q)) query.set(t, Math.max(query.get(t) || 0, w * 0.6));

  const talk = history.slice(-2).map((h) => `Earlier question: ${clip(h.q, 80)}\nEarlier answer: ${clip(h.a, 160)}`).join('\n');
  const room = numCtx - maxTokens - tokens(SYSTEM) - tokens(question) - tokens(talk) - 160;
  const partTokens = Math.min(2400, Math.floor(numCtx * 0.5));
  const named = file ? [file] : project.named(question);
  const opened = named.map((p) => project.files.get(p) || project.open(p)).filter(Boolean);
  const sources = [];
  let blocks = [];

  if (opened.length && tokens(opened.map((f) => f.text).join('\n')) <= room * 0.8) {
    // the whole file fits: nothing beats reading it
    for (const f of opened) { blocks.push(`### ${f.path}\n${f.text}`); sources.push({ path: f.path, from: 1, to: f.lines }); }
  } else if (opened.length) {
    const broad = BROAD.test(question);
    const parts = opened.flatMap((f) => files.splitParts(f.text, partTokens, f.marks).map((p) => ({ ...p, path: f.path })));
    const found = await readParts({ parts, question, broad, notes: known.files, say, step });
    const list = found.map((n) => `${n.path}, lines ${n.from}-${n.to}: ${n.note}`);
    step({ doing: 'answer', percent: 100 * parts.length / (parts.length + 1) });
    blocks = [tokens(list.join('\n')) <= room ? list.join('\n') : await shrink(list, room, say)];
    for (const f of opened) sources.push(...(broad || !found.length ? [{ path: f.path, from: 1, to: f.lines }] : found.filter((n) => n.path === f.path).map(({ path, from, to }) => ({ path, from, to })))
      .slice(0, 6));
  }

  let left = room - tokens(blocks.join('\n'));
  const add = (title, text, max) => {
    if (!text || left < 80) return;
    const body = clip(text, Math.min(max, left - 30));
    blocks.push(`${title}\n${body}`);
    left -= tokens(title) + tokens(body) + 4;
  };
  if (!opened.length) {
    const whole = WHOLE.test(question);
    add('What the project is:', known.overview, Math.floor(room * (whole ? 0.45 : 0.18)));
    const best = project.search(query, { notes: known.files, limit: MANY });
    if (whole) add('Files and what they do:', project.order().filter((f) => known.files[f.path] && !files.GUIDES.test(f.path)).slice(0, 40)
      .map((f) => `${f.path}: ${known.files[f.path].note.split('\n')[0]}`).join('\n') || project.order().slice(0, 80).map((f) => f.path).join('\n'), Math.floor(room * 0.4));
    if (/\b(rule|commit|convention|style|instruction|allowed|agents)\w*/i.test(question)) add('Rules of the project:', known.rules, Math.floor(room * 0.3));
    if (thorough && best.length) {
      const found = await readParts({ parts: best, question, broad: false, notes: {}, say, step });
      const list = found.map((n) => `${n.path}, lines ${n.from}-${n.to}: ${n.note}`);
      step({ doing: 'answer', percent: 96 });
      add('Notes from reading the code:', tokens(list.join('\n')) <= left - 40 ? list.join('\n') : await shrink(list, left - 60, say), left);
      sources.push(...found.map(({ path, from, to }) => ({ path, from, to })));
    } else {
      const about = [...new Set(best.slice(0, 12).map((c) => c.path))].filter((p) => known.files[p]).slice(0, 8);
      add('What the files are for:', about.map((p) => `${p}: ${known.files[p].note.replace(/\n/g, ' ')}`).join('\n'), Math.floor(room * 0.15));
      for (const c of best) {
        const piece = `### ${c.path}, lines ${c.from}-${c.to}\n\`\`\`\n${c.text}\n\`\`\``;
        if (tokens(piece) + 10 > left) continue;
        blocks.push(piece);
        left -= tokens(piece) + 4;
        sources.push({ path: c.path, from: c.from, to: c.to });
      }
    }
  }
  if (!thorough && !opened.length) step({ doing: 'answer', percent: 30 });
  const nothing = blocks.length ? '' : 'No file of the project matches this question.\n\n';
  const text = await say(`${nothing}${blocks.join('\n\n')}\n\n${talk ? talk + '\n\n' : ''}Question: ${question}`, maxTokens, { system: SYSTEM, onToken });
  return { text: text.trim(), sources: merge(sources).slice(0, 10) };
}

async function shrink(list, room, say) {
  return reduce((q, max) => say(q, max), list, room, 'Join these notes: keep every fact once, with its file and lines.', Math.min(700, Math.floor(room * 0.6)));
}

/** Neighbouring passages of one file become one source. */
function merge(sources) {
  const out = [];
  for (const s of sources) {
    const near = out.find((o) => o.path === s.path && s.from <= o.to + 2 && s.to >= o.from - 2);
    if (near) { near.from = Math.min(near.from, s.from); near.to = Math.max(near.to, s.to); } else out.push({ ...s });
  }
  return out;
}

/** For a `# plevel:` comment: the rules, the overview and the passages of other files that fit the task. */
function forComment(project, notes, { path: here, text, line, task, numCtx }) {
  const near = text.split('\n').slice(Math.max(0, line - 25), line + 15).join('\n');
  const query = terms(task);
  for (const [t, w] of terms(near)) if (!query.has(t)) query.set(t, w * 0.25);
  const rules = notes.data.rules || project.guides().map((g) => clip(g.text, 500)).slice(0, 1).join('');
  return { rules, overview: notes.data.overview, passages: project.search(query, { notes: notes.files, limit: numCtx > 6000 ? 10 : 5, skip: here }) };
}

module.exports = { answer, forComment, merge, SYSTEM };
