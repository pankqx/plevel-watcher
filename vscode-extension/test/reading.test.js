'use strict';
// Reading a project part by part, with a pretend model: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../files');
const { Project, terms } = require('../project');
const { Notes, learn } = require('../notes');
const { answer, forComment, merge } = require('../answer');
const core = require('../core');

function make(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plv-read-'));
  for (const [name, text] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const filler = (n, word) => Array.from({ length: n }, (_, i) => `def ${word}_${i}(a, b):\n    """Works on ${word} number ${i}."""\n    return a + b + ${i}\n\n`).join('\n');
const TREE = {
  'AGENTS.md': '# Rules\n\n- Commit only as the owner.\n- Never add a dependency.\n',
  'README.md': '# Shop\n\nA small shop. Run it with `python app.py`.\n',
  'app.py': 'from store import load\nfrom auth import check_password\n\n\ndef main():\n    user = check_password("x")\n    print(load(user))\n' + filler(6, 'route'),
  'store.py': 'import json\n\n\ndef load(user):\n    """Read the orders of one user from disk."""\n    return json.load(open(user))\n' + filler(8, 'order'),
  'auth.py': 'import hashlib\n\n\ndef check_password(text):\n    """Compare with the saved hash."""\n    return hashlib.sha256(text.encode()).hexdigest()\n' + filler(8, 'login'),
  'big.py': filler(700, 'thing'),
  'tiny.py': 'VERSION = 1\n',
  '.env': 'TOKEN=hunter2\n', 'keys/server.pem': 'PRIVATE', 'package-lock.json': '{}', 'logo.png': '\0\0', 'node_modules/x/index.js': 'x()',
  'data.json': '[' + '1,'.repeat(80000) + '1]',
};

/** A model that writes down what it was asked, so tests can see every request. */
function pretend(reply = (p) => `Note on ${/^([\w./-]+)/.exec(p)[1]}.`) {
  const asked = [];
  const say = async (prompt, max, opts) => { asked.push(prompt); const r = await reply(prompt, max, opts); if (opts && opts.onToken) opts.onToken(r); return r; };
  return { say, asked };
}

test('finds what is worth reading and never touches secrets', async () => {
  const p = await new Project(make(TREE)).refresh();
  assert.deepStrictEqual([...p.files.keys()].sort(), ['AGENTS.md', 'README.md', 'app.py', 'auth.py', 'big.py', 'store.py', 'tiny.py']);
  assert.deepStrictEqual(p.skipped, ['data.json']);
  assert.ok(files.wanted('.env.example') && !files.wanted('a/.env.local') && !files.wanted('deploy/id_rsa') && !files.wanted('x/node_modules/y.js'));
  assert.strictEqual(p.order()[0].path, 'AGENTS.md');
  assert.strictEqual(p.usedBy.get('auth.py'), 1);
});

test('git decides what belongs to the project when there is one', async () => {
  const root = make({ 'a.py': 'x = 1', 'ignored/b.py': 'y = 2', '.gitignore': 'ignored/\n' });
  require('child_process').execFileSync('git', ['init', '-q'], { cwd: root });
  const p = await new Project(root).refresh();
  assert.deepStrictEqual([...p.files.keys()].sort(), ['.gitignore', 'a.py']);
});

test('outlines the usual languages', () => {
  const names = (t, e) => files.outline(t, e).map((m) => m.name);
  assert.deepStrictEqual(names('class A:\n    def f(self):\n        pass\nasync def g(): pass\nLIMIT = 3', 'py'), ['A', 'f', 'g', 'LIMIT']);
  assert.deepStrictEqual(names('export default function App() {\n  if (x) {\n  }\n}\nconst go = async (a) => a;\nclass B {\n  run(a) {\n  }\n}\nexport interface C {}', 'ts'), ['App', 'go', 'B', 'run', 'C']);
  assert.deepStrictEqual(names('public class Main {\n  public static void main(String[] a) {\n    for (int i = 0;;) {\n    }\n  }\n}', 'java'), ['Main', 'main']);
  assert.deepStrictEqual(names('func (s *Server) Start(a int) error {\n}\ntype Server struct {', 'go'), ['Start', 'Server']);
  assert.deepStrictEqual(names('pub fn run() {}\nimpl Foo {\n    fn a(&self) {}', 'rs'), ['run', 'Foo', 'a']);
  assert.deepStrictEqual(names('# One\n```\n# not a heading\n```\n## Two', 'md'), ['One', 'Two']);
});

test('cuts a big file into parts that fit, without losing a line', () => {
  const text = TREE['big.py'];
  const marks = files.outline(text, 'py');
  const parts = files.splitParts(text, 600, marks);
  assert.ok(parts.length > 8);
  assert.strictEqual(parts.map((p) => p.text).join('\n'), text);
  assert.ok(parts.every((p) => files.tokens(p.text) <= 601));
  assert.ok(parts.slice(1).every((p) => p.text.startsWith('def ')), 'a part starts where a function starts');
  assert.ok(parts.every((p, i) => !i || p.from === parts[i - 1].to + 1));
  const wall = files.splitParts('x'.repeat(9000), 600, []);           // one line without an end
  assert.strictEqual(wall.map((p) => p.text).join(''), 'x'.repeat(9000));
});

test('reads everything once, then only what changed', async () => {
  const root = make(TREE);
  const project = new Project(root);
  const notes = new Notes(root);
  const m = pretend();
  const seen = [];
  await learn({ project, notes, numCtx: 4096, model: 'm', say: m.say, report: (r) => seen.push(r) });
  assert.strictEqual(Object.keys(notes.files).length, 7);
  assert.match(notes.data.rules, /Never add a dependency/);
  assert.match(notes.files['tiny.py'].note, /VERSION/, 'a tiny file needs no model');
  assert.ok(notes.files['big.py'].parts.length > 5);
  const reads = m.asked.filter((p) => p.startsWith('big.py, lines'));
  assert.strictEqual(reads.length, notes.files['big.py'].parts.length);
  assert.ok(m.asked.every((p) => core.tokens(p) < 4096 - 200), 'every request fits the window');
  assert.ok(!m.asked.some((p) => p.includes('hunter2')));
  const pct = seen.map((s) => s.percent);
  assert.ok(pct.every((x, i) => !i || x >= pct[i - 1]) && pct[0] < 5 && pct[pct.length - 1] === 100, 'the number only goes up');
  assert.ok(pct[pct.length - 2] > 60);
  assert.ok(fs.existsSync(path.join(root, '.plevel', 'notes.md')) && fs.readFileSync(path.join(root, '.plevel', '.gitignore'), 'utf8') === '*\n');

  assert.strictEqual(fs.readFileSync(path.join(root, '.plevel', 'notes.md'), 'utf8').split('### Top folder').length, 2);

  // nothing changed: nothing is asked
  const again = pretend();
  const n2 = new Notes(root);
  await learn({ project: new Project(root), notes: n2, numCtx: 4096, model: 'm', say: again.say });
  assert.strictEqual(again.asked.length, 0);
  // one function near the end changed: one part of the big file is read again
  fs.writeFileSync(path.join(root, 'big.py'), TREE['big.py'].replace('thing number 390.', 'something else.'));
  fs.rmSync(path.join(root, 'auth.py'));
  const third = pretend();
  await learn({ project: new Project(root), notes: n2, numCtx: 4096, model: 'm', say: third.say });
  assert.strictEqual(third.asked.filter((p) => p.startsWith('big.py, lines')).length, 1);
  assert.ok(!n2.files['auth.py'], 'a deleted file is forgotten');
});

test('stopping keeps what was read, also inside a big file', async () => {
  const root = make({ 'big.py': TREE['big.py'] });
  const abort = new AbortController();
  let n = 0;
  const m = pretend(() => { if (++n === 4) abort.abort(); return `note ${n}`; });
  const notes = new Notes(root);
  await assert.rejects(learn({ project: new Project(root), notes, numCtx: 4096, model: 'm', say: m.say, signal: abort.signal }), { name: 'AbortError' });
  const kept = new Notes(root).files['big.py'].parts.length;
  assert.strictEqual(kept, 4);
  const rest = pretend();
  await learn({ project: new Project(root), notes: new Notes(root), numCtx: 4096, model: 'm', say: rest.say });
  const all = new Notes(root).files['big.py'].parts;
  assert.strictEqual(rest.asked.filter((p) => p.startsWith('big.py, lines')).length, all.length - 4, 'it carries on where it stopped');
  // stopping while an edited file is read again must not lose the parts after the stop
  fs.writeFileSync(path.join(root, 'big.py'), 'NEW = 1\n' + TREE['big.py'].replace('thing number 200.', 'something else.'));
  const ab2 = new AbortController();
  const once = pretend(() => { ab2.abort(); return 'x'; });
  await learn({ project: new Project(root), notes: new Notes(root), numCtx: 4096, model: 'm', say: once.say, signal: ab2.signal }).catch(() => {});
  assert.ok(new Notes(root).files['big.py'].parts.length >= all.length - 3);
});

test('very long rules are read in parts too', async () => {
  const root = make({ 'AGENTS.md': '# Rules\n\n' + Array.from({ length: 900 }, (_, i) => `- Rule ${i}: never do thing ${i} without asking.`).join('\n'), 'a.py': 'x = 1' });
  const m = pretend((p) => (p.startsWith('From AGENTS.md') ? `- first rule of this part ${/Rule (\d+)/.exec(p)[1]}\n- another` : 'ok'));
  const notes = new Notes(root);
  await learn({ project: new Project(root), notes, numCtx: 4096, model: 'm', say: m.say });
  assert.ok(m.asked.filter((p) => p.startsWith('From AGENTS.md')).length >= 5);
  assert.match(notes.data.rules, /- first rule of this part 0/);
  assert.ok(core.tokens(notes.data.rules) <= 810);
});

test('a broken notes file is not a disaster', () => {
  const root = make({ 'a.py': 'x', '.plevel/notes.json': '{"version": 1, "files"' });
  assert.strictEqual(new Notes(root).exists, false);
});

test('finds passages by name, by content and by what the notes say', async () => {
  const p = await new Project(make(TREE)).refresh();
  assert.strictEqual(p.search('where is check_password defined?')[0].path, 'auth.py');
  assert.strictEqual(p.search('reading orders from disk')[0].path, 'store.py');
  const notes = { 'auth.py': { note: 'Lets people sign in.' } };
  assert.strictEqual(p.search('where do people sign in?', { notes })[0].path, 'auth.py');
  assert.deepStrictEqual(p.search('?!'), []);
  assert.deepStrictEqual(p.named('what does AGENTS.md say, and store.py?'), ['AGENTS.md', 'store.py']);
  assert.deepStrictEqual(p.named('look at data.json'), ['data.json']);
  assert.deepStrictEqual(p.named('restore.py is not here'), []);
  assert.ok(terms('getUserName').has('user'));
});

test('answers from the best passages and says where it looked', async () => {
  const root = make(TREE);
  const project = new Project(root);
  const m = pretend(() => 'In `auth.py`.');
  const steps = [];
  const r = await answer({ project, notes: new Notes(root), question: 'How is the password checked?', numCtx: 4096, say: m.say, step: (s) => steps.push(s.doing) });
  assert.strictEqual(r.text, 'In `auth.py`.');
  assert.strictEqual(r.sources[0].path, 'auth.py');
  assert.strictEqual(m.asked.length, 1);
  assert.ok(m.asked[0].includes('hashlib.sha256') && core.tokens(m.asked[0]) < 4096 - 900 && steps[0] === 'search');
  // "why?" is about the question before it
  const n = pretend(() => 'because');
  await answer({ project, notes: new Notes(root), question: 'why?', history: [{ q: 'How is the password checked?', a: 'With a hash.' }], numCtx: 4096, say: n.say });
  assert.ok(n.asked[0].includes('hashlib') && n.asked[0].includes('Earlier answer: With a hash.'));
});

test('a named file is read whole: at once if it fits, in parts if not', async () => {
  const root = make(TREE);
  const project = new Project(root);
  const small = pretend(() => 'ok');
  await answer({ project, notes: new Notes(root), question: 'What does AGENTS.md say?', numCtx: 4096, say: small.say });
  assert.ok(small.asked.length === 1 && small.asked[0].includes('Never add a dependency'));
  const big = pretend((p) => (p.includes('Question:') && p.startsWith('big.py, lines') ? (p.includes('thing number 250.') ? 'thing_250 adds 250' : 'nothing') : 'It adds 250.'));
  const steps = [];
  const r = await answer({ project, notes: new Notes(root), question: 'In big.py, what is special about number 250?', numCtx: 4096, say: big.say, step: (s) => steps.push(s) });
  const parts = big.asked.length - 1;
  assert.ok(parts > 5 && big.asked[parts].includes('thing_250 adds 250') && !big.asked[parts].includes('nothing\n'));
  assert.strictEqual(r.sources.length, 1);
  assert.ok(r.sources[0].from < 1250 && r.sources[0].to > 1000);
  assert.ok(steps.filter((s) => s.doing === 'read').map((s) => s.percent).every((x, i, a) => !i || x > a[i - 1]));
  // a file the project leaves out for its size can still be asked about
  const data = pretend(() => 'numbers');
  const d = await answer({ project, notes: new Notes(root), question: 'summarise data.json', numCtx: 4096, say: data.say });
  assert.ok(data.asked.length > 10 && d.sources[0].path === 'data.json');
});

test('a summary uses the notes that are already there', async () => {
  const root = make(TREE);
  const project = new Project(root);
  const notes = new Notes(root);
  await learn({ project, notes, numCtx: 4096, model: 'm', say: pretend().say });
  const m = pretend(() => 'sum');
  await answer({ project, notes, question: 'Summarise big.py', numCtx: 4096, say: m.say });
  assert.ok(m.asked.length <= 3, `asked ${m.asked.length} times`);
  const whole = pretend(() => 'a shop');
  await answer({ project, notes, question: 'What does this project do?', numCtx: 4096, say: whole.say });
  assert.ok(whole.asked[0].includes('What the project is:') && whole.asked[0].includes('store.py: Note on store.py'));
});

test('thorough reads passages one by one', async () => {
  const root = make(TREE);
  const m = pretend((p) => (p.includes('If nothing helps') ? (p.includes('sha256') ? 'uses sha256' : 'nothing') : 'sha256'));
  const r = await answer({ project: new Project(root), notes: new Notes(root), question: 'which hash is used for the password login?', thorough: true, numCtx: 4096, say: m.say });
  assert.ok(m.asked.length > 2 && m.asked[m.asked.length - 1].includes('uses sha256'), m.asked.length);
  assert.deepStrictEqual(r.sources.map((s) => s.path), ['auth.py']);
});

test('a comment gets the rules and code from other files, within its window', async () => {
  const root = make(TREE);
  const project = await new Project(root).refresh();
  const text = 'from auth import check_password\n\n# plevel: ask for the password and check it\n';
  const ctx = forComment(project, new Notes(root), { path: 'new.py', text, line: 2, task: 'ask for the password and check it', numCtx: 4096 });
  const [system] = core.buildMessages({ path: 'new.py', text, line: 2, task: 'x', ...ctx, tree: [...project.files.keys()], numCtx: 4096, maxTokens: 1024 });
  assert.ok(system.content.includes('Commit only as the owner') && system.content.includes('def check_password') && system.content.includes('store.py'));
  assert.ok(core.tokens(system.content) < 4096 - 1024);
  // a huge file being edited leaves no room: the comment still works, just without the rest
  const [bare] = core.buildMessages({ path: 'a.py', text: 'x'.repeat(20000) + '\n# plevel: y', line: 1, task: 'y', ...ctx, numCtx: 4096, maxTokens: 1024 });
  assert.strictEqual(bare.content, core.SYSTEM_PROMPT);
});

test('neighbouring passages become one source', () => {
  assert.deepStrictEqual(merge([{ path: 'a', from: 1, to: 10 }, { path: 'b', from: 1, to: 2 }, { path: 'a', from: 11, to: 20 }]),
    [{ path: 'a', from: 1, to: 20 }, { path: 'b', from: 1, to: 2 }]);
});

test('models without a reasoning switch still answer', async () => {
  const seen = [];
  const reply = (body) => ({ ok: true, body: (async function* () { yield Buffer.from(JSON.stringify({ message: { content: 'hi' } }) + '\n' + JSON.stringify({ done: true, eval_count: 1 }) + '\n'); }()) });
  const fetchImpl = async (u, o) => { const b = JSON.parse(o.body); seen.push('think' in b); return 'think' in b ? { ok: false, status: 400, text: async () => '"m" does not support thinking' } : reply(b); };
  let stats;
  assert.strictEqual(await core.streamChat({ host: 'http://x', model: 'm', messages: [], think: false, fetchImpl, onStats: (s) => { stats = s; } }), 'hi');
  assert.deepStrictEqual(seen, [true, false]);
  assert.strictEqual(stats.eval_count, 1);
});
