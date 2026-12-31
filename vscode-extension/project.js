'use strict';
// A project in memory: its files, their outlines, and a search that finds the right passages.
const fs = require('fs');
const path = require('path');
const files = require('./files');

const CHUNK = 420;              // tokens in one passage of the search
const STOP = new Set(('the a an and or of in on to for from with is are was be do does did how what where which who when why can could should would ' +
  'it its this that these those there i you we my our your me us not no if then than so as at by into about have has had will just please ' +
  'file files code project function functions class use used uses using work works make get set show tell explain find write add').split(' '));

/** Words worth looking for. camelCase and snake_case names also count as their parts. */
function terms(text) {
  const out = new Map();
  const add = (w, n) => { if (w.length > 1 && !STOP.has(w)) out.set(w, Math.max(out.get(w) || 0, n)); };
  for (const word of text.match(/[A-Za-z_$][\w$]*|\d{3,}/g) || []) {
    const low = word.toLowerCase();
    add(low, /[a-z][A-Z]|_/.test(word) ? 2 : 1);
    const bits = word.replace(/([a-z\d])([A-Z])/g, '$1 $2').split(/[\s_$]+/);
    if (bits.length > 1) bits.forEach((b) => add(b.toLowerCase(), 0.6));
    for (const end of ['ing', 'ies', 'ed', 'es', 's']) {    // "logging" should also find "log"
      if (low.endsWith(end) && low.length - end.length >= 4) { add(low.slice(0, -end.length), 0.7); break; }
    }
  }
  return out;
}

function count(hay, needle) {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0 && n < 8; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

class Project {
  constructor(root) {
    this.root = root;
    this.files = new Map();     // path -> {path, text, tokens, lines, hash, marks, uses, stamp}
    this.skipped = [];          // too big to read without being asked
    this.usedBy = new Map();
  }

  get name() { return path.basename(this.root); }

  /** Read what is new or changed since the last time. */
  async refresh() {
    const list = await files.listFiles(this.root);
    const seen = new Set();
    this.skipped = [];
    let total = 0;
    let changed = false;
    let n = 0;
    for (const rel of list) {
      let st;
      try { st = fs.statSync(path.join(this.root, rel)); } catch (e) { continue; }
      if (!st.isFile() || !st.size) continue;
      if (st.size > files.MAX_FILE || (files.DATA.test(rel) && st.size > files.MAX_DATA) || total + st.size > files.MAX_TOTAL) { this.skipped.push(rel); continue; }
      const stamp = `${st.size}:${st.mtimeMs}`;
      const old = this.files.get(rel);
      if (!old || old.stamp !== stamp) {
        const f = this.open(rel);
        if (!f) continue;
        this.files.set(rel, { ...f, stamp });
        changed = true;
        if (++n % 200 === 0) await new Promise((r) => setImmediate(r));     // let the editor breathe
      }
      total += st.size;
      seen.add(rel);
    }
    for (const rel of [...this.files.keys()]) if (!seen.has(rel)) { this.files.delete(rel); changed = true; }
    if (changed) this._link();
    return this;
  }

  /** One file with its outline, also if the project leaves it out for its size. */
  open(rel) {
    const text = files.readText(path.join(this.root, rel));
    if (text === null || !text.trim()) return null;
    const ext = files.extOf(rel);
    return { path: rel, ext, text, tokens: files.tokens(text), lines: text.split('\n').length, hash: files.hash(text),
      marks: files.outline(text, ext), uses: files.imports(text, ext) };
  }

  _link() {
    const stems = new Map();
    for (const f of this.files.values()) {
      const base = path.basename(f.path).replace(/\.[^.]+$/, '');
      const stem = /^(index|__init__|mod|main)$/.test(base) ? path.basename(path.dirname(f.path)) || base : base;
      if (!stems.has(stem)) stems.set(stem, []);
      stems.get(stem).push(f.path);
    }
    this.usedBy = new Map([...this.files.keys()].map((p) => [p, 0]));
    for (const f of this.files.values()) {
      for (const name of f.uses) {
        const hits = stems.get(name) || [];
        if (hits.length <= 3) hits.forEach((p) => { if (p !== f.path) this.usedBy.set(p, this.usedBy.get(p) + 1); });
      }
    }
  }

  guides() {
    const depth = (p) => p.split('/').length;
    return [...this.files.values()].filter((f) => files.GUIDES.test(f.path)).sort((a, b) => depth(a.path) - depth(b.path));
  }

  readme() {
    return [...this.files.values()].filter((f) => files.README.test(f.path)).sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0];
  }

  /** Reading order: rules first, then the files most others depend on, tests and long prose last. */
  order() {
    const rank = (f) => files.GUIDES.test(f.path) ? -3 : files.README.test(f.path) && !f.path.includes('/') ? -2 :
      /(^|\/)(tests?|specs?|__tests__|fixtures|examples?|docs?)\//i.test(f.path) || /[._-](test|spec)\.\w+$|(^|\/)test_/.test(f.path) ? 2 : f.ext === 'md' ? 1 : 0;
    return [...this.files.values()].sort((a, b) => rank(a) - rank(b) || this.usedBy.get(b.path) - this.usedBy.get(a.path) || (a.path < b.path ? -1 : 1));
  }

  /** Files a question names, by path or by file name: "what does AGENTS.md say?" */
  named(question) {
    const q = question.replace(/\\/g, '/').toLowerCase();
    const hits = [];
    for (const p of [...this.files.keys(), ...this.skipped]) {
      const low = p.toLowerCase();
      for (const [name, sure] of [[low, 2], [path.basename(low), 1]]) {
        if (!name.includes('.') && sure < 2 && !/^(dockerfile|makefile|procfile|jenkinsfile|license)$/.test(name)) continue;
        const at = q.indexOf(name);
        if (at < 0 || /[\w./-]/.test(q[at - 1] || '') || /[\w/-]/.test(q[at + name.length] || '')) continue;
        hits.push({ path: p, sure, at });
        break;
      }
    }
    const best = Math.max(0, ...hits.map((h) => h.sure));
    const shallow = (p) => p.split('/').length;
    // the whole path beats the bare name; two files with the same name: the one nearest the top
    const out = [];
    for (const h of hits.filter((x) => x.sure === best || !hits.some((y) => y.sure === 2 && y.at === x.at)).sort((a, b) => a.at - b.at || shallow(a.path) - shallow(b.path))) {
      if (!out.some((o) => path.basename(o.path) === path.basename(h.path) && o.sure === 1 && h.sure === 1)) out.push(h);
    }
    return out.map((h) => h.path).slice(0, 5);
  }

  chunks(f) {
    if (!f.chunks) f.chunks = files.splitParts(f.text, CHUNK, f.marks).map((c) => ({ ...c, low: c.text.toLowerCase() }));
    return f.chunks;
  }

  /** The passages that fit a question best: [{path, from, to, text, score}]. `notes` are what the
   * model wrote about each file, so "where do people sign in?" can find a file called auth.py. */
  search(question, { notes = {}, limit = 40, skip = '' } = {}) {
    const wanted = typeof question === 'string' ? terms(question) : question;
    if (!wanted.size) return [];
    const list = [...this.files.values()].filter((f) => f.path !== skip);
    const said = (f) => ((notes[f.path] || {}).note || '').toLowerCase();
    for (const f of list) f.low = f.low || f.text.toLowerCase();
    const weight = new Map();
    for (const [t, w] of wanted) {
      const n = list.reduce((sum, f) => sum + (f.low.includes(t) || f.path.toLowerCase().includes(t) || said(f).includes(t) ? 1 : 0), 0);
      if (n) weight.set(t, w * Math.log(1 + list.length / n));      // a word that is everywhere says little
    }
    const found = [];
    for (const f of list) {
      const name = f.path.toLowerCase();
      const note = said(f);
      let about = 0;
      for (const [t, w] of weight) about += w * ((name.includes(t) ? 1.6 : 0) + (note.includes(t) ? 1.1 : 0));
      for (const c of this.chunks(f)) {
        let s = 0;
        let kinds = 0;
        for (const [t, w] of weight) {
          const n = count(c.low, t);
          if (n) { s += w * (n / (n + 1.2)) * 2; kinds++; }
        }
        for (const m of f.marks) {
          if (m.line < c.from || m.line > c.to) continue;
          m.terms = m.terms || [...terms(m.name).keys()];
          for (const t of m.terms) s += (weight.get(t) || 0) * (t === m.name.toLowerCase() ? 2.5 : 1.2);   // where a name is defined
        }
        if (!s && !about) continue;
        const dull = /(^|\/)(tests?|__tests__|fixtures)\//i.test(f.path) ? 0.7 : 1;
        found.push({ path: f.path, from: c.from, to: c.to, text: c.text, score: (s * (1 + 0.12 * (kinds - 1)) + about) * dull });
      }
    }
    found.sort((a, b) => b.score - a.score);
    const out = [];
    const per = new Map();
    for (const c of found) {                                        // not everything from one file
      const n = per.get(c.path) || 0;
      if (n >= 6) continue;
      per.set(c.path, n + 1);
      out.push(c);
      if (out.length >= limit) break;
    }
    return out;
  }
}

module.exports = { Project, terms };
