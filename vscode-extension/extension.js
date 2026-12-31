'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const core = require('./core');
const { Panel } = require('./panel');
const { forComment } = require('./answer');

const SCHEME = 'plevel-proposal';
const LOCK = path.join('.plevel', 'busy');

let statusItem;
let running = null; // {abort: AbortController}
let panel = null;
const proposals = new Map(); // uri string -> proposed file text

function cfg() {
  const c = vscode.workspace.getConfiguration('plevel');
  return {
    enabled: c.get('enabled', false),
    host: c.get('host', 'http://127.0.0.1:11434'),
    model: c.get('model', 'qwen2.5-coder:1.5b'),
    temperature: c.get('temperature', 0.2),
    numCtx: c.get('numCtx', 8192),
    maxTokens: c.get('maxTokens', 1024),
    approval: c.get('approval', 'diff'),
    keepComment: c.get('keepComment', false),
    watcherCommand: c.get('watcherCommand', 'plevel-watch'),
  };
}

function updateStatus(state) {
  const c = cfg();
  if (state === 'working') {
    statusItem.text = '$(sync~spin) Plevel thinking… (click to STOP)';
    statusItem.command = 'plevel.stop';
    statusItem.tooltip = 'Click to stop the current request';
  } else if (c.enabled) {
    statusItem.text = '$(sparkle) Plevel ON';
    statusItem.command = 'plevel.toggle';
    statusItem.tooltip = `Plevel is ON (${c.model}). Type "# plevel: <task>" and press Enter. Click to turn OFF.`;
  } else {
    statusItem.text = '$(circle-slash) Plevel OFF';
    statusItem.command = 'plevel.toggle';
    statusItem.tooltip = 'Plevel is OFF and does nothing. Click to turn it ON.';
  }
  if (vscode.ThemeColor) {
    statusItem.backgroundColor = state !== 'working' && !c.enabled ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
  }
  statusItem.show();
}

/** Ask Ollama to drop the model from GPU memory right away (best effort). */
async function unloadModel() {
  const c = cfg();
  try {
    await fetch(c.host.replace(/\/$/, '') + '/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: c.model, keep_alive: 0 }),
    });
  } catch (e) { /* Ollama not running: nothing to unload */ }
}

function stopEverything() {
  if (running) running.abort.abort();
  if (panel) { panel.stopReading(); panel.stopAsking(); }
  return unloadModel();
}

function workspaceRoot(doc) {
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri) || (vscode.workspace.workspaceFolders || [])[0];
  return folder ? folder.uri.fsPath : null;
}

function setLock(root, on) {
  if (!root) return;
  try {
    const f = path.join(root, LOCK);
    if (on) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(Date.now())); }
    else if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) { /* the lock is a courtesy; never fail the request because of it */ }
}

/** What the model should know besides the file itself: the project's rules, what the project is, and the
 * passages of other files that fit the task. Works without notes too, only less well. */
async function gatherContext(doc, line, task, numCtx) {
  try {
    const project = await panel.open();
    if (!project || doc.uri.scheme !== 'file' || !doc.uri.fsPath.startsWith(project.root + path.sep)) return {};
    const here = path.relative(project.root, doc.uri.fsPath).split(path.sep).join('/');
    return { ...forComment(project, panel.notes, { path: here, text: doc.getText(), line, task, numCtx }), tree: [...project.files.keys()].slice(0, 120) };
  } catch (e) { return {}; }        // a comment must work even when the project can't be read
}

const REQUEST_TIMEOUT_MS = 3 * 60 * 1000; // never stay in "thinking" longer than this
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000; // same as the watcher's lock TTL

async function closeProposalTab(uri) {
  try {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (input instanceof vscode.TabInputTextDiff && input.modified.toString() === uri.toString()) {
          await vscode.window.tabGroups.close(tab);
        }
      }
    }
  } catch (e) { /* closing the diff is a nicety only */ }
}

async function showProposal(doc, newText, lineCount) {
  const uri = vscode.Uri.parse(`${SCHEME}:/${path.basename(doc.uri.fsPath)}?${Date.now()}`);
  proposals.set(uri.toString(), newText);
  await vscode.commands.executeCommand('vscode.diff', doc.uri, uri, `Plevel: proposed change to ${path.basename(doc.uri.fsPath)}`);
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), APPROVAL_TIMEOUT_MS); });
  const choice = await Promise.race([
    vscode.window.showInformationMessage(
      `Plevel wrote ${lineCount} line${lineCount === 1 ? '' : 's'}. Apply this change?`, 'Apply', 'Discard'),
    timeout,
  ]);
  clearTimeout(timer);
  proposals.delete(uri.toString());
  await closeProposalTab(uri);
  return choice === 'Apply';
}

async function writeIntoDocument(doc, line, raw, code, keepComment) {
  // the line may have moved while the model was thinking: look for it near where it was
  let at = -1;
  for (let d = 0; d < doc.lineCount && at < 0; d++) {
    for (const cand of [line + d, line - d]) {
      if (cand >= 0 && cand < doc.lineCount && doc.lineAt(cand).text.replace(/\r$/, '') === raw) { at = cand; break; }
    }
  }
  if (at < 0) throw new Error('the comment line was edited or removed; nothing was written');
  // replace only the affected line so the user's undo stack and cursor stay sane
  const replacement = core.applyCode(raw, 0, raw, code, keepComment);
  const e2 = new vscode.WorkspaceEdit();
  e2.replace(doc.uri, new vscode.Range(at, 0, at, doc.lineAt(at).text.length), replacement);
  const ok = await vscode.workspace.applyEdit(e2);
  if (!ok) throw new Error('VS Code refused the edit');
}

async function run(doc, line) {
  if (running) { vscode.window.showWarningMessage('Plevel is already working on a request.'); return; }
  const parsed = core.parseCommentLine(doc.lineAt(line).text);
  if (!parsed) { vscode.window.showInformationMessage('Plevel: this line is not a "# plevel: <task>" comment.'); return; }
  const c = cfg();
  const root = workspaceRoot(doc);
  const abort = new AbortController();
  running = { abort };
  const watchdog = setTimeout(() => { timedOut = true; abort.abort(); }, REQUEST_TIMEOUT_MS);
  let timedOut = false;
  setLock(root, true);
  updateStatus('working');
  try {
    const ctx = await gatherContext(doc, line, parsed.task, c.numCtx);
    const messages = core.buildMessages({
      path: vscode.workspace.asRelativePath(doc.uri), text: doc.getText(), line, task: parsed.task,
      ...ctx, numCtx: c.numCtx, maxTokens: c.maxTokens,
    });
    const reply = await core.streamChat({
      host: c.host, model: c.model, messages, temperature: c.temperature, numCtx: c.numCtx, maxTokens: c.maxTokens, think: false, signal: abort.signal,
    });
    const code = core.extractCode(reply);
    if (!code.trim()) throw new Error('the model returned nothing');
    const lineCount = code.split('\n').length;
    if (c.approval === 'direct') {
      await writeIntoDocument(doc, line, parsed.raw, code, c.keepComment);
    } else {
      const newText = core.applyCode(doc.getText(), line, parsed.raw, code, c.keepComment);
      const ok = await showProposal(doc, newText, lineCount);
      if (ok) await writeIntoDocument(doc, line, parsed.raw, code, c.keepComment);
    }
  } catch (err) {
    if (err && err.name === 'AbortError' && timedOut) vscode.window.showErrorMessage('Plevel: no answer after 3 minutes, stopped. Is the model too big or Ollama busy? Try plevel.model = qwen2.5-coder:1.5b.');
    else if (err && err.name === 'AbortError') vscode.window.setStatusBarMessage('Plevel: stopped', 3000);
    else {
      const msg = String(err && err.message || err);
      const hint = /fetch failed|ECONNREFUSED/i.test(msg) ? ' Is Ollama running?' + (process.platform === 'linux' ? ' (sudo systemctl start ollama)' : '') : '';
      vscode.window.showErrorMessage(`Plevel: ${msg}${hint}`);
    }
  } finally {
    clearTimeout(watchdog);
    running = null;
    setLock(root, false);
    updateStatus('idle');
  }
}

/** True when this edit looks like the user pressing Enter (and nothing else). */
function isEnterKey(change) {
  return change.rangeLength === 0 && /^\r?\n[ \t]*$/.test(change.text);
}

function activate(context) {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  context.subscriptions.push(statusItem);
  updateStatus('idle');

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    provideTextDocumentContent: (uri) => proposals.get(uri.toString()) || '',
  }));

  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => {
    if (!cfg().enabled || e.reason || running) return;          // reason is set for undo/redo
    if (!['file', 'untitled'].includes(e.document.uri.scheme)) return;   // saved files and new unsaved tabs
    for (const ch of e.contentChanges) {
      if (!isEnterKey(ch)) continue;
      const line = ch.range.start.line;
      if (line >= e.document.lineCount) continue;
      if (core.parseCommentLine(e.document.lineAt(line).text)) {
        run(e.document, line);
        return;
      }
    }
  }));

  panel = new Panel(context, cfg, () => !!running);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('plevel.panel', panel, { webviewOptions: { retainContextWhenHidden: true } }));
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(() => panel.lookSoon()));

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('plevel.run', () => {
    const ed = vscode.window.activeTextEditor;
    if (ed) run(ed.document, ed.selection.active.line);
  });
  reg('plevel.cancel', () => { if (running) running.abort.abort(); });
  reg('plevel.stop', async () => {
    await stopEverything();
    vscode.window.setStatusBarMessage('Plevel: stopped and model unloaded', 3000);
  });
  reg('plevel.toggle', async () => {
    const on = !cfg().enabled;
    await vscode.workspace.getConfiguration('plevel').update('enabled', on, vscode.ConfigurationTarget.Global);
    if (!on) await stopEverything();      // turning off also cancels work and frees the GPU
    updateStatus(running ? 'working' : 'idle');
    vscode.window.setStatusBarMessage(`Plevel ${on ? 'ON' : 'OFF'}`, 3000);
  });
  reg('plevel.pickModel', async () => {
    const c = cfg();
    try {
      const res = await fetch(c.host.replace(/\/$/, '') + '/api/tags');
      const data = await res.json();
      const pick = await vscode.window.showQuickPick((data.models || []).map((m) => m.name), { placeHolder: 'Choose the Ollama model for Plevel' });
      if (pick) {
        await vscode.workspace.getConfiguration('plevel').update('model', pick, vscode.ConfigurationTarget.Global);
        updateStatus('idle');
      }
    } catch (err) {
      vscode.window.showErrorMessage('Plevel: cannot reach Ollama at ' + c.host);
    }
  });
  reg('plevel.startWatcher', () => {
    const c = cfg();
    const term = vscode.window.createTerminal({ name: 'Plevel watcher', cwd: (vscode.workspace.workspaceFolders || [])[0]?.uri.fsPath });
    term.show();
    term.sendText(`${c.watcherCommand} --model ${c.model}`);
  });

  reg('plevel.read', async () => { await panel.focus(); await panel.read(); });
  reg('plevel.readFile', async (uri) => {
    const root = panel.root();
    const full = uri && uri.fsPath;
    await panel.readFile(full && root && full.startsWith(root + path.sep) ? path.relative(root, full).split(path.sep).join('/') : '');
  });
  reg('plevel.ask', async () => {
    const q = await vscode.window.showInputBox({ prompt: 'Ask about this project', placeHolder: 'Where is the login checked?' });
    if (q) { await panel.focus(); await panel.ask(q); }
  });
  reg('plevel.notes', () => panel.openNotes());
  reg('plevel.forget', () => panel.forget());

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('plevel')) { updateStatus(running ? 'working' : 'idle'); panel.show(); }
  }));
}

function deactivate() { return stopEverything(); }

module.exports = { activate, deactivate, isEnterKey, getPanel: () => panel };
