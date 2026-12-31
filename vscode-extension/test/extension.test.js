'use strict';
// Drives the real extension.js with a mock `vscode` module and a fake Ollama HTTP server.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const servers = [];
test.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));      // also after a failed test, or node never ends

const REPLY = 'Sure:\n```python\ndef add(a, b):\n    return a + b\n```\n';

function startOllama(reply = REPLY, hang = false) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', async () => {
        server.lastBody = body ? JSON.parse(body) : null;
        (server.bodies = server.bodies || []).push({ url: req.url, body: server.lastBody });
        if (server.delay) await new Promise((r) => setTimeout(r, server.delay));
        if (hang && req.url === '/api/chat') { res.writeHead(200); res.write(JSON.stringify({ message: { content: 'x' }, done: false }) + '\n'); return; }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        const words = reply.split(' ');
        words.forEach((w, i) => res.write(JSON.stringify({ message: { role: 'assistant', content: w + (i < words.length - 1 ? ' ' : '') }, done: false }) + '\n'));
        res.end(JSON.stringify({ done: true, message: { content: '' } }) + '\n');
      });
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function makeVscode(root, host, choices) {
  const handlers = {};
  const commands = {};
  const executed = [];
  const tabs = [];
  const messages = [];
  const config = { enabled: true, host, model: 'm', temperature: 0.2, numCtx: 4096, approval: 'diff', keepComment: false, watcherCommand: 'plevel-watch' };
  class Position { constructor(l, c) { this.line = l; this.character = c; } }
  class Range { constructor(a, b, c, d) { this.start = new Position(a, b); this.end = new Position(c, d); this.isEmpty = a === c && b === d; } }
  class WorkspaceEdit { constructor() { this.edits = []; } replace(uri, range, text) { this.edits.push({ uri, range, text }); } }
  const docs = [];
  const closedTabs = [];
  const shown = [];
  class TabInputTextDiff { constructor(o, m) { this.original = o; this.modified = m; } }
  class Doc {
    constructor(name, text) { this.uri = { scheme: 'file', fsPath: path.join(root, name), toString: () => 'file://' + path.join(root, name) }; this.lines = text.split('\n'); }
    get lineCount() { return this.lines.length; }
    getText() { return this.lines.join('\n'); }
    lineAt(i) { return { text: this.lines[i] }; }
  }
  const vscode = {
    Uri: { parse: (s) => ({ scheme: s.split(':')[0], fsPath: s, toString: () => s }), file: (f) => ({ scheme: 'file', fsPath: f, toString: () => 'file://' + f }) },
    Range, Position, WorkspaceEdit, TabInputTextDiff,
    StatusBarAlignment: { Right: 2 }, ConfigurationTarget: { Global: 1 },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root } }],
      textDocuments: docs,
      getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      asRelativePath: (u) => path.relative(root, u.fsPath || String(u)),
      findFiles: async () => [{ fsPath: path.join(root, 'app.py') }, { fsPath: path.join(root, 'util.py') }],
      getConfiguration: () => ({ get: (k, d) => (k in config ? config[k] : d), update: async (k, v) => { config[k] = v; } }),
      onDidChangeTextDocument: (h) => { handlers.change = h; return { dispose() {} }; },
      onDidSaveTextDocument: (h) => { handlers.save = h; return { dispose() {} }; },
      openTextDocument: async (u) => ({ uri: u, lineCount: 50 }),
      onDidChangeConfiguration: (h) => { handlers.config = h; return { dispose() {} }; },
      registerTextDocumentContentProvider: (s, p) => { handlers.provider = p; return { dispose() {} }; },
      applyEdit: async (edit) => {
        for (const e of edit.edits) {
          const d = docs.find((x) => x.uri === e.uri);
          const r = e.range;
          const line = d.lines[r.start.line];
          assert.strictEqual(r.start.line, r.end.line);
          d.lines.splice(r.start.line, 1, ...(line.slice(0, r.start.character) + e.text + line.slice(r.end.character)).split('\n'));
        }
        return true;
      },
    },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showInformationMessage: async (msg, ...btns) => { messages.push(msg); return btns.length ? choices.next : undefined; },
      showWarningMessage: async (m) => { messages.push(m); },
      showErrorMessage: async (m) => { messages.push('ERROR ' + m); },
      setStatusBarMessage: () => {},
      createTerminal: (o) => { const t = { sent: [], opts: o, show() {}, sendText(x) { t.sent.push(x); } }; vscode.window.terminals.push(t); return t; },
      terminals: [],
      tabGroups: { get all() { return [{ tabs }]; }, close: async (tab) => { closedTabs.push(tab); tabs.splice(tabs.indexOf(tab), 1); } },
      showQuickPick: async () => undefined,
      activeTextEditor: null,
      showInputBox: async () => undefined,
      showTextDocument: async (d, o) => { shown.push([d.uri.fsPath, o]); },
      registerWebviewViewProvider: (id, p) => { handlers.panel = p; return { dispose() {} }; },
    },
    commands: {
      registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; },
      executeCommand: async (...a) => {
        executed.push(a);
        if (a[0] === 'vscode.diff') tabs.push({ input: new TabInputTextDiff(a[1], a[2]) });
      },
    },
  };
  return { vscode, handlers, commands, executed, messages, config, docs, Doc, closedTabs, tabs, shown };
}

async function setup(choice, reply, hang = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plv-'));
  const server = await startOllama(reply, hang);
  const host = `http://127.0.0.1:${server.address().port}`;
  const choices = { next: choice };
  const env = makeVscode(root, host, choices);
  const origLoad = Module._load;
  Module._load = function (request, ...rest) { return request === 'vscode' ? env.vscode : origLoad.call(this, request, ...rest); };
  for (const f of ['../extension', '../panel']) delete require.cache[require.resolve(f)];
  const ext = require('../extension');
  Module._load = origLoad;
  const ctx = { subscriptions: [], extensionPath: path.join(__dirname, '..') };
  ext.activate(ctx);
  return { ...env, ext, server, root, choices };
}

async function pressEnterOn(env, doc, line) {
  // VS Code reports Enter as an insertion of "\n" + auto-indent
  const indent = /^[ \t]*/.exec(doc.lines[line])[0];
  doc.lines.splice(line + 1, 0, indent);
  env.handlers.change({
    document: doc, reason: undefined,
    contentChanges: [{ rangeLength: 0, text: '\n' + indent, range: new env.vscode.Range(line, doc.lines[line].length, line, doc.lines[line].length) }],
  });
  for (let i = 0; i < 200 && (env.executed.length === 0 && env.docs[0].getText().includes('plevel:') && !env.messages.some((m) => m.startsWith('ERROR'))); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 100));
}

test('Enter on a plevel comment -> diff -> Apply writes the code', async () => {
  const env = await setup('Apply');
  const doc = new env.Doc('app.py', 'import os\n# plevel: write add\nprint(1)');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 1);
  assert.strictEqual(env.executed[0][0], 'vscode.diff');
  const proposed = env.handlers.provider.provideTextDocumentContent({ toString: () => env.executed[0][2].toString() });
  void proposed;
  assert.match(env.messages[0], /Apply this change/);
  assert.strictEqual(env.closedTabs.length, 1, 'diff tab is closed after the decision');
  const text = doc.getText();
  assert.match(text, /def add\(a, b\):\n    return a \+ b/);
  assert.ok(!text.includes('plevel:'), text);
  assert.ok(text.startsWith('import os\n') && text.endsWith('print(1)'));
  assert.ok(!fs.existsSync(path.join(env.root, '.plevel', 'busy')), 'lock released');
  assert.strictEqual(env.server.lastBody.options.temperature, 0.2);
  assert.match(env.server.lastBody.messages[1].content, /write add/);
  env.server.close();
});

test('works in an unsaved (untitled) tab too', async () => {
  const env = await setup('Apply');
  const doc = new env.Doc('Untitled-1', '#plevel:write add');
  doc.uri.scheme = 'untitled';
  env.docs.push(doc);
  await pressEnterOn(env, doc, 0);
  assert.match(doc.getText(), /def add\(a, b\):/);
  env.server.close();
});

test('Discard leaves the file untouched', async () => {
  const env = await setup('Discard');
  const doc = new env.Doc('app.py', '# plevel: write add');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 0);
  assert.strictEqual(doc.lines[0], '# plevel: write add');
  env.server.close();
});

test('direct mode writes without asking, keeps indentation', async () => {
  const env = await setup(undefined, '```python\nx = 1\nif x:\n    print(x)\n```');
  env.config.approval = 'direct';
  const doc = new env.Doc('app.py', 'def f():\n    # plevel: body\n');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 1);
  assert.strictEqual(doc.getText().split('\n').slice(0, 4).join('\n'), 'def f():\n    x = 1\n    if x:\n        print(x)');
  assert.strictEqual(env.executed.length, 0);
  env.server.close();
});

test('ordinary Enter, paste, undo, and disabled mode do nothing', async () => {
  const env = await setup('Apply');
  const doc = new env.Doc('app.py', 'x = 1\n# plevel: write add');
  env.docs.push(doc);
  const mk = (over) => ({ document: doc, reason: undefined, contentChanges: [{ rangeLength: 0, text: '\n', range: new env.vscode.Range(0, 5, 0, 5) }], ...over });
  env.handlers.change(mk({}));                                                              // Enter on "x = 1"
  env.handlers.change({ ...mk({}), contentChanges: [{ rangeLength: 0, text: '\n\n', range: new env.vscode.Range(1, 99, 1, 99) }] }); // paste of 2 newlines
  env.handlers.change({ ...mk({}), reason: 1, contentChanges: [{ rangeLength: 0, text: '\n', range: new env.vscode.Range(1, 99, 1, 99) }] }); // undo
  env.config.enabled = false;
  env.handlers.change({ ...mk({}), contentChanges: [{ rangeLength: 0, text: '\n', range: new env.vscode.Range(1, 99, 1, 99) }] });
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(env.server.lastBody, undefined, 'model must not have been called');
  env.server.close();
});

test('Ollama down shows a helpful error and releases the lock', async () => {
  const env = await setup('Apply');
  env.config.host = 'http://127.0.0.1:1';
  const doc = new env.Doc('app.py', '# plevel: write add');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 0);
  assert.ok(env.messages.some((m) => /ERROR Plevel/.test(m) && /Ollama running/.test(m)), env.messages.join('|'));
  assert.ok(!fs.existsSync(path.join(env.root, '.plevel', 'busy')));
  assert.strictEqual(doc.lines[0], '# plevel: write add');
  env.server.close();
});

test('turning OFF while thinking stops the request and unloads the model', async () => {
  const env = await setup('Apply', REPLY, true);   // server that never finishes answering
  const doc = new env.Doc('app.py', '# plevel: write add');
  env.docs.push(doc);
  env.handlers.change({ document: doc, contentChanges: [{ rangeLength: 0, text: '\n', range: new env.vscode.Range(0, 19, 0, 19) }] });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(fs.existsSync(path.join(env.root, '.plevel', 'busy')), 'lock held while thinking');
  await env.commands['plevel.toggle']();                       // user clicks the status bar button
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(env.config.enabled, false);
  assert.ok(!fs.existsSync(path.join(env.root, '.plevel', 'busy')), 'lock released after stop');
  const unload = env.server.bodies.find((b) => b.url === '/api/generate');
  assert.ok(unload && unload.body.keep_alive === 0, 'asked Ollama to unload the model');
  assert.strictEqual(doc.lines[0], '# plevel: write add');
  // and a new request works again once switched on
  env.server.closeAllConnections();
  env.server.close();
});

test('stop command works and is repeatable when nothing runs', async () => {
  const env = await setup('Apply');
  await env.commands['plevel.stop']();
  await env.commands['plevel.stop']();
  env.server.close();
});

test('answers are length-limited', async () => {
  const env = await setup('Discard');
  const doc = new env.Doc('app.py', '# plevel: write add');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 0);
  assert.strictEqual(env.server.bodies.find((b) => b.url === '/api/chat').body.options.num_predict, 1024);
  env.server.close();
});

test('startWatcher opens a terminal with the model', async () => {
  const env = await setup('Apply');
  env.commands['plevel.startWatcher']();
  assert.strictEqual(env.vscode.window.terminals[0].sent[0], 'plevel-watch --model m');
  env.server.close();
});

// ------------------------------------------------------------------ side bar
function openPanel(env) {
  const posts = [];
  let hear;
  const view = { visible: true, webview: { cspSource: 'vscode-resource:', asWebviewUri: (u) => 'res:' + u.fsPath, postMessage: (m) => { posts.push(m); }, onDidReceiveMessage: (h) => { hear = h; } } };
  env.handlers.panel.resolveWebviewView(view);
  return { view, posts, send: (m) => hear(m), last: () => posts.filter((p) => p.type === 'state').pop() };
}
const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), 'gave up waiting'); };
const put = (env, files) => { for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(env.root, n), t); };
const CODE = { 'AGENTS.md': '# Rules\n\n- Never use tabs.\n', 'shop.py': 'def order_total(items):\n    """Adds up the prices of an order."""\n    return sum(i.price for i in items)\n' + '# more words about orders\n'.repeat(30) };

test('the side bar page is locked down and complete', async () => {
  const env = await setup();
  const { view } = openPanel(env);
  const html = view.webview.html;
  assert.ok(!html.includes('{{'), 'every placeholder is filled');
  assert.match(html, /default-src 'none'; style-src vscode-resource:; script-src 'nonce-[0-9a-f]{32}'/);
  assert.ok(!/ on\w+=/.test(html) && !html.includes('http://') && !html.includes('https://'));
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(__dirname, '../media/panel.js'), 'utf8')), 'model text never becomes markup');
  env.server.close();
});

test('reads the project from the side bar, then answers from it', async () => {
  const env = await setup(undefined, 'Adds up prices in `shop.py`.');
  put(env, CODE);
  const p = openPanel(env);
  await p.send({ type: 'ready' });
  assert.deepStrictEqual([p.last().project.files, p.last().project.known, p.last().todo.files, p.last().project.guide], [2, 0, 2, 'AGENTS.md']);
  await p.send({ type: 'read' });
  assert.deepStrictEqual([p.last().project.known, p.last().todo.files, p.last().learning], [2, 0, null]);
  assert.ok(p.posts.some((m) => m.learning && m.learning.file === 'shop.py' && m.learning.percent < 100));
  assert.match(p.last().project.overview, /Adds up prices/);
  const chats = env.server.bodies.filter((b) => b.url === '/api/chat').map((b) => b.body);
  assert.ok(chats.every((b) => b.think === false && b.options.num_ctx === 4096), 'one window size, or Ollama loads the model again');
  await p.send({ type: 'ask', text: 'How is the order total made?' });
  const turn = p.last().chat[0];
  assert.deepStrictEqual([turn.state, turn.a, turn.sources[0].path], ['done', 'Adds up prices in `shop.py`.', 'shop.py']);
  assert.ok(p.posts.filter((m) => m.type === 'token').length > 2, 'the answer appears while it is written');
  assert.match(env.server.lastBody.messages[1].content, /def order_total/);
  // a comment in the editor now knows the rules and the other file
  const doc = new env.Doc('new.py', '# plevel: print the order total');
  env.docs.push(doc);
  await pressEnterOn(env, doc, 0);
  const sys = env.server.lastBody.messages[0].content;
  assert.ok(sys.includes('Never use tabs') && sys.includes('def order_total'), sys);
  // a saved change is noticed
  fs.appendFileSync(path.join(env.root, 'shop.py'), 'X = 1\n');
  env.handlers.save();
  await until(() => p.last().todo.files === 1);
  env.server.close();
});

test('stops reading and asking; says so when Ollama is away', async () => {
  const env = await setup(undefined, REPLY, true);
  put(env, CODE);
  const p = openPanel(env);
  const reading = p.send({ type: 'read' });
  await until(() => p.last() && p.last().learning && env.server.lastBody);
  await p.send({ type: 'stopReading' });
  await reading;
  assert.strictEqual(p.last().learning, null);
  assert.strictEqual(p.last().problem, '');
  const asking = p.send({ type: 'ask', text: 'order total?' });
  await until(() => p.last().asking && p.posts.some((m) => m.type === 'token'));
  await env.commands['plevel.stop']();
  await asking;
  assert.strictEqual(p.last().chat[0].state, 'stopped');
  env.config.host = 'http://127.0.0.1:1';
  await p.send({ type: 'read' });
  assert.match(p.last().problem, /Can't reach Ollama/);
  await p.send({ type: 'ask', text: 'order total?' });
  assert.match(p.last().chat[1].error, /Can't reach Ollama/);
  env.server.closeAllConnections();
  env.server.close();
});

test('reading waits while a question is answered', async () => {
  const env = await setup(undefined, 'word '.repeat(40));
  put(env, { ...CODE, 'b.py': CODE['shop.py'].replace(/order/g, 'cart'), 'c.py': CODE['shop.py'].replace(/order/g, 'user') });
  env.server.delay = 60;
  const p = openPanel(env);
  const reading = p.send({ type: 'read' });
  await until(() => p.last() && p.last().learning);
  const asking = p.send({ type: 'ask', text: 'cart total?' });
  await Promise.all([reading, asking]);
  assert.strictEqual(p.last().chat[0].state, 'done');
  assert.strictEqual(p.last().project.known, 4);
  const chats = env.server.bodies.filter((b) => b.url === '/api/chat').map((b) => b.body.messages[1].content);
  const at = chats.findIndex((c) => c.includes('Question: cart total?'));
  assert.ok(at > 0 && at < chats.length - 1, 'the question went in between, not to the end of the queue');
  env.server.close();
});

test('opens only files inside the project', async () => {
  const env = await setup();
  put(env, CODE);
  const p = openPanel(env);
  await p.send({ type: 'ready' });
  await p.send({ type: 'open', path: '../../etc/passwd' });
  await p.send({ type: 'open', path: 'nothing.py' });
  assert.strictEqual(env.shown.length, 0);
  await p.send({ type: 'open', path: 'shop.py', from: 2, to: 3 });
  assert.strictEqual(env.shown[0][0], path.join(env.root, 'shop.py'));
  assert.strictEqual(env.shown[0][1].selection.start.line, 1);
  env.server.close();
});

test('read a file from the explorer menu', async () => {
  const env = await setup(undefined, 'It adds.');
  put(env, CODE);
  const p = openPanel(env);
  await env.commands['plevel.readFile']({ fsPath: path.join(env.root, 'shop.py') });
  assert.match(p.last().chat[0].q, /Summarise shop\.py/);
  assert.deepStrictEqual(p.last().chat[0].sources, [{ path: 'shop.py', from: 1, to: 34 }]);
  env.server.close();
});
