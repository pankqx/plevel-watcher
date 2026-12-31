'use strict';
// Runs inside a real VS Code, started like this (see .github/workflows/test.yml):
//   code --extensionDevelopmentPath=vscode-extension --extensionTestsPath=vscode-extension/test/real <folder>
// Only the model is pretend. Everything else is the real thing: commands, side bar page, files, editor.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vscode = require('vscode');

const until = async (what, ok, ms = 20000) => {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error(`gave up waiting: ${what}`); await new Promise((r) => setTimeout(r, 100)); }
};

function pretendOllama() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const asked = body ? JSON.parse(body) : {};
        const last = (asked.messages || []).map((m) => m.content).pop() || '';
        const says = last.includes('INSTRUCTION IS HERE') ? '```python\nprint(total([1, 2]))\n```' : 'Adds up prices in `shop.py`.';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        for (const w of says.split(/(?<= )/)) res.write(JSON.stringify({ message: { content: w }, done: false }) + '\n');
        res.end(JSON.stringify({ done: true, message: { content: '' } }) + '\n');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

exports.run = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '- Never use tabs.\n');
  fs.writeFileSync(path.join(root, 'shop.py'), 'def total(prices):\n    """Adds up the prices of an order."""\n    return sum(prices)\n' + '# more words about orders\n'.repeat(30));
  const server = await pretendOllama();
  const set = (k, v) => vscode.workspace.getConfiguration('plevel').update(k, v, vscode.ConfigurationTarget.Global);
  await set('host', `http://127.0.0.1:${server.address().port}`);
  await set('approval', 'direct');

  const ext = vscode.extensions.getExtension('pankqx.plevel-watcher');
  await ext.activate();
  const panel = require('../../extension').getPanel();
  const all = await vscode.commands.getCommands(true);
  for (const c of ext.packageJSON.contributes.commands) assert.ok(all.includes(c.command), `${c.command} is registered`);
  console.log('ok  the extension starts and has its commands');

  const heard = [];
  const hear = panel.hear.bind(panel);
  panel.hear = (m) => { heard.push(m.type); return hear(m); };
  await vscode.commands.executeCommand('plevel.panel.focus');
  await until('the side bar page to report that its script runs', () => heard.includes('ready'));
  console.log('ok  the side bar opens and its page runs');

  await vscode.commands.executeCommand('plevel.read');
  const notes = JSON.parse(fs.readFileSync(path.join(root, '.plevel', 'notes.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(notes.files).sort(), ['AGENTS.md', 'shop.py']);
  assert.match(notes.rules, /Never use tabs/);
  console.log('ok  it reads the project');

  const turn = await panel.ask('How is the total of an order made?');
  assert.strictEqual(turn.state, 'done', turn.error);
  assert.strictEqual(turn.sources[0].path, 'shop.py');
  await panel.openAt('shop.py', 2, 3);
  assert.strictEqual(path.basename(vscode.window.activeTextEditor.document.uri.fsPath), 'shop.py');
  assert.strictEqual(vscode.window.activeTextEditor.selection.start.line, 1);
  console.log('ok  it answers, and a source opens at its line');

  await set('enabled', true);
  const doc = await vscode.workspace.openTextDocument({ language: 'python', content: '# plevel: print the total' });
  const ed = await vscode.window.showTextDocument(doc);
  await ed.edit((b) => b.insert(new vscode.Position(0, doc.lineAt(0).text.length), '\n'));       // what pressing Enter does
  await until('the comment to become code', () => doc.getText().includes('print(total([1, 2]))'));
  console.log('ok  Enter on a comment writes the code');
  server.closeAllConnections();
  server.close();
  console.log('ALL OK in VS Code ' + vscode.version);
};
