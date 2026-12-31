'use strict';
// Reads a whole project with a small local model, part by part, and keeps what it learned.
//
// A 4 GB graphics card holds a few thousand words at a time, never a codebase. So every file is cut
// into parts that fit; the model writes a short note about each part; the notes are summed up per
// file and then for the project. Everything is kept in .plevel/notes.json next to a fingerprint of
// each part, so stopping loses nothing and only parts that changed are read again.
const fs = require('fs');
const path = require('path');
const files = require('./files');
const { clip, tokens } = require('./core');

const VERSION = 1;
const SMALL = 90;               // a file this short explains itself: its outline is enough
const NOTE = 120;               // longest note about one part, in tokens
const WORD = 12;                // writing one token takes about as long as reading this many

const SYSTEM = 'You take short, exact notes about a software project for a programmer who will work on it. ' +
  'Write only what the text shows. Keep names, paths and commands exactly as they are. No introduction, no advice.';

/** Small models like to wrap their notes. Keep the content. */
function clean(text, lines = 4) {
  return text.replace(/```[\w]*\n?/g, '').split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter((l) => l && !/^(here (is|are)|sure|note(s)?:?$|in summary:?$|this part:?$)/i.test(l)).slice(0, lines).join('\n').slice(0, 700);
}

class Notes {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, '.plevel');
    this.data = this._load();
  }

  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(this.dir, 'notes.json'), 'utf8'));
      if (d.version === VERSION && d.files && typeof d.files === 'object') return d;
    } catch (e) { /* none yet, or broken: start again */ }
    return { version: VERSION, model: '', overview: '', overviewOf: '', rules: '', rulesOf: '', speed: 0, files: {} };
  }

  get files() { return this.data.files; }
  get exists() { return Object.keys(this.data.files).length > 0; }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const own = path.join(this.dir, '.gitignore');
    if (!fs.existsSync(own)) fs.writeFileSync(own, '*\n');          // the notes are yours; they don't belong in commits
    const f = path.join(this.dir, 'notes.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(this.data, null, 1));
    fs.renameSync(f + '.tmp', f);                                   // never leaves half a file behind
  }

  forget() {
    for (const n of ['notes.json', 'notes.md']) fs.rmSync(path.join(this.dir, n), { force: true });
    this.data = this._load();
  }

  /** The same notes for people. */
  writeReadable(project) {
    const d = this.data;
    const out = [`# What Plevel knows about ${project.name}`, '', `Written by ${d.model} on this computer. Plevel makes this file; changes to it are not read back.`, ''];
    if (d.overview) out.push(d.overview, '');
    if (d.rules) out.push('## Rules it follows', '', d.rules, '');
    out.push('## File by file', '');
    let dir = null;
    const folder = (p) => (path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p));
    for (const p of Object.keys(d.files).sort((a, b) => (folder(a) === folder(b) ? (a < b ? -1 : 1) : folder(a) < folder(b) ? -1 : 1))) {
      if (path.posix.dirname(p) !== dir) { dir = path.posix.dirname(p); out.push(`### ${dir === '.' ? 'Top folder' : dir}`, ''); }
      const n = d.files[p];
      out.push(`**${path.posix.basename(p)}** (${n.lines} lines). ${n.note.replace(/\n/g, ' ')}`, '');
    }
    const f = path.join(this.dir, 'notes.md');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(f, out.join('\n'));
    return f;
  }

  /** What still has to be read: files and the parts of them that are new or changed. */
  plan(project, partTokens) {
    const todo = [];
    let weight = 0;
    for (const f of project.order()) {
      const known = this.files[f.path];
      if (known && known.hash === f.hash) continue;
      const parts = f.tokens <= SMALL ? [] : files.splitParts(f.text, partTokens, f.marks).map((p) => ({ ...p, hash: files.hash(p.text) }));
      const had = new Map(((known && known.parts) || []).map((p) => [p.hash, p.note]));
      const fresh = parts.filter((p) => !had.has(p.hash));
      const w = fresh.reduce((s, p) => s + tokens(p.text) + 150 + WORD * NOTE * 0.6, 0) + (parts.length > 1 && fresh.length ? 600 + WORD * NOTE * 0.6 : 0);
      todo.push({ file: f, parts, had, weight: w });
      weight += w;
    }
    const gone = Object.keys(this.files).filter((p) => !project.files.has(p));
    const guides = project.guides();
    const rulesOf = files.hash(guides.map((g) => g.path + g.hash).join());
    const rules = rulesOf !== this.data.rulesOf ? guides.reduce((s, g) => s + g.tokens, 0) : 0;
    if (rules > 700) weight += rules + WORD * 400;
    if (todo.length || gone.length || !this.data.overview) weight += 2500 + WORD * 260;
    return { todo, gone, guides, rulesOf, weight, parts: todo.reduce((s, t) => s + t.parts.filter((p) => !t.had.has(p.hash)).length, 0) };
  }

  /** Seconds a plan will take, from how fast it went before on this computer. */
  estimate(plan) { return plan.weight / (this.data.speed || 1100); }
}

/** An outline in words, for files too short to need a model. */
function fromOutline(f) {
  const names = f.marks.filter((m) => m.depth === 0).map((m) => m.name).slice(0, 8);
  return names.length ? `Defines ${names.join(', ')}.` : clip(f.text.trim().split('\n').slice(0, 2).join(' '), 40);
}

/** Joins many notes into one text that fits: sums up groups until the rest is small enough. */
async function reduce(say, pieces, room, instruction, max, signalled) {
  let list = pieces.filter(Boolean);
  for (let round = 0; round < 6 && tokens(list.join('\n')) > room && list.length > 1; round++) {
    const next = [];
    let group = [];
    for (const piece of [...list, null]) {
      if (piece === null || tokens([...group, piece].join('\n')) > room) {
        if (group.length) next.push(group.length === 1 ? clip(group[0], Math.floor(room / 3)) : clean(await say(`${clip(group.join('\n'), room)}\n\nSum these notes up in at most 5 short lines. Keep the names of files and functions.`, 160, signalled), 6));
        group = [];
      }
      if (piece !== null) group.push(piece);
    }
    if (next.length >= list.length) break;
    list = next;
  }
  return say(`${clip(list.join('\n'), room)}\n\n${instruction}`, max, signalled);
}

/** Read everything that is new. `say(prompt, maxTokens)` asks the model; `report({percent, file, part, parts, left})`
 * is called often. Returns the notes. Throws AbortError when stopped; what was read so far is saved. */
async function learn({ project, notes, numCtx, model, say, report = () => {}, signal, wait = async () => {} }) {
  await project.refresh();
  const partTokens = Math.min(2400, Math.floor(numCtx * 0.5));
  const room = numCtx - 700;
  const plan = notes.plan(project, partTokens);
  const d = notes.data;
  d.model = model;
  for (const p of plan.gone) delete d.files[p];
  const total = Math.max(plan.weight, 1);
  const began = Date.now();
  let done = 0;
  let shown = 0;
  let saved = Date.now();
  let paused = 0;
  const speed = () => (done > 3000 ? done / ((Date.now() - began - paused) / 1000) : d.speed || 1100);
  const tell = (what) => {
    shown = Math.max(shown, Math.min(99, 100 * done / total));
    report({ percent: shown, left: Math.max(0, total - done) / speed(), files: Object.keys(d.files).length, of: project.files.size, ...what });
  };
  const ask = async (prompt, max) => {
    const t = Date.now();
    await wait();                                       // somebody asked a question: let it go first
    paused += Date.now() - t;
    if (signal && signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
    for (let attempt = 0; ; attempt++) {
      try { return await say(`${prompt}`, max); } catch (e) {
        if (e.name === 'AbortError' || attempt || /fetch failed|ECONN|not found|memory/i.test(String(e.message))) throw e;
      }
    }
  };
  const keep = (force) => { if (force || Date.now() - saved > 4000) { notes.save(); saved = Date.now(); } };

  try {
    // 1. the rules people wrote down for whoever works on this project
    if (plan.rulesOf !== d.rulesOf) {
      const texts = plan.guides.map((g) => `${g.path}:\n${g.text.trim()}`);
      const size = tokens(texts.join('\n\n'));
      if (size <= 700) d.rules = texts.join('\n\n');
      else {
        const out = [];
        for (const g of plan.guides) {
          const parts = files.splitParts(g.text, partTokens, g.marks);
          for (let i = 0; i < parts.length; i++) {
            tell({ file: g.path, part: i + 1, parts: parts.length, doing: 'rules' });
            out.push(clean(await ask(`From ${g.path}:\n\n${parts[i].text}\n\nList the rules and instructions in this text that somebody who writes code here must follow, one short line each, the most important first. Copy commands and names exactly.`, 220), 10));
            done += tokens(parts[i].text) + WORD * 130;
          }
        }
        d.rules = clip(out.filter(Boolean).join('\n').split('\n').map((l) => `- ${l}`).join('\n'), 800);
      }
      d.rulesOf = plan.rulesOf;
      keep(true);
    }

    // 2. every file, part by part
    for (const { file: f, parts, had, weight } of plan.todo) {
      const before = done;
      const got = [];
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        let note = had.get(p.hash);
        if (note === undefined) {
          tell({ file: f.path, part: i + 1, parts: parts.length, doing: 'read' });
          const where = parts.length > 1 ? `, lines ${p.from}-${p.to} of ${f.lines}` : '';
          note = clean(await ask(`${f.path}${where}:\n\n\`\`\`\n${p.text}\n\`\`\`\n\nIn at most 3 short lines: what this does, the main names in it, and anything surprising.`, NOTE));
          done += tokens(p.text) + 150 + WORD * tokens(note);
          // remember a half-read file too, so stopping in the middle of a big one loses nothing
          const old = d.files[f.path] || { note: '' };
          const rest = parts.slice(i + 1).filter((q) => had.has(q.hash)).map((q) => ({ from: q.from, to: q.to, hash: q.hash, note: had.get(q.hash) }));
          d.files[f.path] = { ...old, hash: '', lines: f.lines, note: old.note || note, parts: [...got, { from: p.from, to: p.to, hash: p.hash, note }, ...rest] };
          keep();
        }
        got.push({ from: p.from, to: p.to, hash: p.hash, note });
      }
      let note = got.length ? got[0].note : fromOutline(f);
      if (got.length > 1) {
        tell({ file: f.path, part: parts.length, parts: parts.length, doing: 'sum' });
        note = clean(await reduce(ask, got.map((g) => `Lines ${g.from}-${g.to}: ${g.note.replace(/\n/g, ' ')}`), room,
          `These are notes on ${f.path}, in order. In at most 3 short lines: what the whole file is for and the main names in it.`, NOTE));
      }
      d.files[f.path] = { hash: f.hash, lines: f.lines, note: note || fromOutline(f), parts: got };
      done = before + weight;                           // the plan's numbers, so the bar ends where it should
      tell({ file: f.path, part: parts.length, parts: parts.length, doing: 'read' });
      keep();
    }

    // 3. the project as a whole
    const of = files.hash(Object.entries(d.files).map(([p, n]) => p + n.hash).sort().join());
    if (of !== d.overviewOf || !d.overview) {
      tell({ file: '', doing: 'overview' });
      const readme = project.readme();
      const lines = project.order().filter((f) => d.files[f.path] && !files.GUIDES.test(f.path)).map((f) => `${f.path}: ${d.files[f.path].note.split('\n')[0]}`);
      const head = readme ? `README of the project:\n${clip(readme.text, 700)}\n\n` : '';
      d.overview = (await reduce((q, m) => ask(q, m), lines, room - tokens(head) - 150,
        `${head}Those were notes on the files of the project "${project.name}". Describe the project for a new programmer, in at most 180 words of plain Markdown: what it is for, how it is built, which files matter most and what each does, and how to run it if the README says so.`, 320)).trim();
      d.overviewOf = of;
    }
    if (done > 3000) d.speed = Math.round(speed());
  } finally {
    notes.save();
    if (notes.exists) notes.writeReadable(project);
  }
  report({ percent: 100, left: 0, files: project.files.size, of: project.files.size, doing: 'done' });
  return notes;
}

module.exports = { Notes, learn, reduce, clean, fromOutline, SYSTEM };
