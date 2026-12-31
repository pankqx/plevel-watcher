'use strict';
// The side bar: reads the project, answers questions about it, shows how far it is.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./core');
const { Project } = require('./project');
const { Notes, learn, SYSTEM: NOTE_SYSTEM } = require('./notes');
const { answer } = require('./answer');

const SILENCE_MS = 4 * 60 * 1000;       // a big model may load slowly; longer than this and something is wrong

class Panel {
  /** settings(): host, model, numCtx, ...   working(): a comment is being answered right now */
  constructor(context, settings, working = () => false) {
    this.context = context;
    this.settings = settings;
    this.working = working;
    this.view = null;
    this.project = null;
    this.notes = null;
    this.chat = [];                     // [{q, a, sources, state: 'run' | 'done' | 'stopped' | 'error', step}]
    this.learning = null;               // {abort, percent, file, part, parts, left}
    this.asking = null;                 // {abort}
    this.todo = null;                   // what a "read" would do now: {files, parts, seconds}
    this.problem = '';
    this._later = null;
  }

  // ---- the project ----------------------------------------------------------
  root() {
    const folders = vscode.workspace.workspaceFolders || [];
    const ed = vscode.window.activeTextEditor;
    const here = ed && vscode.workspace.getWorkspaceFolder(ed.document.uri);
    return (here || folders[0] || { uri: {} }).uri.fsPath || null;
  }

  /** The project of the open folder, with its files up to date. Null without a folder. */
  async open() {
    if (this.learning || this.asking) return this.project;      // don't change the ground while something runs
    const root = this.root();
    if (!root) { this.project = null; this.notes = null; return null; }
    if (!this.project || this.project.root !== root) {
      this.project = new Project(root);
      this.notes = new Notes(root);
      this.chat = [];
    }
    await this.project.refresh();
    return this.project;
  }

  async look() {
    if (!(await this.open())) { this.todo = null; this.show(); return; }
    if (this.learning) { this.show(); return; }
    const plan = this.notes.plan(this.project, Math.min(2400, Math.floor(this.settings().numCtx * 0.5)));
    this.todo = { files: plan.todo.length + plan.gone.length, parts: plan.parts, seconds: Math.round(this.notes.estimate(plan)) };
    this.show();
  }

  /** After a file was saved: count again, but not on every keystroke of "save all". */
  lookSoon() {
    if (!this.view || !this.view.visible) return;
    clearTimeout(this._later);
    this._later = setTimeout(() => this.look().catch(() => {}), 1500);
  }

  // ---- the model ------------------------------------------------------------
  say(abort) {
    return async (prompt, maxTokens, { system = NOTE_SYSTEM, onToken } = {}) => {
      const c = this.settings();
      const quiet = new AbortController();
      const stop = () => quiet.abort();
      abort.signal.addEventListener('abort', stop, { once: true });
      let timer = setTimeout(stop, SILENCE_MS);
      let timedOut = true;
      const heard = (piece) => { clearTimeout(timer); timer = setTimeout(stop, SILENCE_MS); if (onToken) onToken(piece); };
      try {
        const text = await core.streamChat({ host: c.host, model: c.model, numCtx: c.numCtx, temperature: onToken ? c.temperature : 0.1, maxTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], think: false, signal: quiet.signal, onToken: heard });
        timedOut = false;
        return text;
      } catch (e) {
        if (e.name === 'AbortError' && !abort.signal.aborted && timedOut) throw new Error('no word from the model for 4 minutes. Is it too big for this computer?');
        throw e;
      } finally {
        clearTimeout(timer);
        abort.signal.removeEventListener('abort', stop);
      }
    };
  }

  explain(e) {
    const m = String((e && e.message) || e);
    return /fetch failed|ECONNREFUSED/i.test(m) ? `Can't reach Ollama at ${this.settings().host}. Start it and try again.` : m;
  }

  // ---- reading the project --------------------------------------------------
  async read() {
    if (this.learning || !(await this.open())) return;
    const abort = new AbortController();
    this.learning = { abort, percent: 0, left: 0, file: '', part: 0, parts: 0, doing: 'read' };
    this.problem = '';
    this.show();
    const c = this.settings();
    try {
      await learn({ project: this.project, notes: this.notes, numCtx: c.numCtx, model: c.model, say: this.say(abort), signal: abort.signal,
        report: (r) => { Object.assign(this.learning, r); this.show(); },
        // questions and comments go first; reading carries on between them
        wait: async () => { while ((this.asking || this.working()) && !abort.signal.aborted) await new Promise((r) => setTimeout(r, 150)); } });
    } catch (e) {
      if (e.name !== 'AbortError') this.problem = this.explain(e);
    } finally {
      this.learning = null;
      await this.look();
    }
  }

  stopReading() { if (this.learning) this.learning.abort.abort(); }

  // ---- questions ------------------------------------------------------------
  async ask(question, { thorough = false, file = '' } = {}) {
    question = (question || '').trim();
    if (!question || this.asking) return;
    if (!this.learning && !(await this.open())) return;
    const abort = new AbortController();
    this.asking = { abort };
    const turn = { q: question, a: '', sources: [], state: 'run', step: { doing: 'search', percent: 0 } };
    const history = this.chat.filter((t) => t.state === 'done').map((t) => ({ q: t.q, a: t.a }));
    this.chat.push(turn);
    this.show();
    const c = this.settings();
    try {
      const r = await answer({ project: this.project, notes: this.notes, question, file, history, thorough, numCtx: c.numCtx, maxTokens: Math.min(1024, c.maxTokens),
        say: this.say(abort), step: (s) => { turn.step = s; this.show(); },
        onToken: (piece) => { turn.a += piece; this.post({ type: 'token', text: piece }); } });
      if (!r.text) throw new Error('the model returned nothing');
      Object.assign(turn, { a: r.text, sources: r.sources, state: 'done' });
    } catch (e) {
      turn.state = e.name === 'AbortError' ? 'stopped' : 'error';
      if (turn.state === 'error') turn.error = this.explain(e);
    } finally {
      this.asking = null;
      this.show();
    }
    return turn;
  }

  stopAsking() { if (this.asking) this.asking.abort.abort(); }

  /** Choose any file and read it from the first line to the last. */
  async readFile(rel) {
    if (!(await this.open())) return;
    if (!rel) {
      const all = [...this.project.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
        .map((f) => ({ label: f.path, description: `${f.lines.toLocaleString()} lines` }))
        .concat(this.project.skipped.map((p) => ({ label: p, description: 'very large' })));
      const pick = await vscode.window.showQuickPick(all, { placeHolder: 'Which file should Plevel read in full?', matchOnDescription: false });
      if (!pick) return;
      rel = pick.label;
    }
    await this.focus();
    return this.ask(`Summarise ${rel}: what it is for, how it works, and what to know before changing it.`, { file: rel });
  }

  // ---- the view -------------------------------------------------------------
  async focus() {
    try { await vscode.commands.executeCommand('plevel.panel.focus'); } catch (e) { /* the view is not there in tests */ }
  }

  state() {
    const l = this.learning;
    return {
      type: 'state',
      project: this.project && { name: this.project.name, files: this.project.files.size, known: this.notes ? Object.keys(this.notes.files).length : 0,
        guide: ((this.project.guides()[0] || {}).path) || '', overview: this.notes ? this.notes.data.overview : '' },
      learning: l && { percent: l.percent, left: l.left, file: l.file, part: l.part, parts: l.parts, doing: l.doing, waiting: !!this.asking || this.working() },
      todo: this.todo, model: this.settings().model, problem: this.problem, asking: !!this.asking, chat: this.chat,
    };
  }

  show() { this.post(this.state()); }
  post(m) { if (this.view) this.view.webview.postMessage(m); }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.file(path.join(this.context.extensionPath || __dirname, 'media'));
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = page(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.hear(m).catch((e) => { this.problem = this.explain(e); this.show(); }));
    if (view.onDidChangeVisibility) view.onDidChangeVisibility(() => { if (view.visible) this.look().catch(() => {}); });
    if (view.onDidDispose) view.onDidDispose(() => { this.view = null; });
  }

  async hear(m) {
    if (m.type === 'ready') { this.show(); await this.look(); }
    else if (m.type === 'read') await this.read();
    else if (m.type === 'stopReading') this.stopReading();
    else if (m.type === 'ask') await this.ask(String(m.text), { thorough: !!m.thorough });
    else if (m.type === 'stopAsking') this.stopAsking();
    else if (m.type === 'readFile') await this.readFile();
    else if (m.type === 'open') await this.openAt(String(m.path), m.from, m.to);
    else if (m.type === 'notes') await this.openNotes();
    else if (m.type === 'model') await vscode.commands.executeCommand('plevel.pickModel');
    else if (m.type === 'folder') await vscode.commands.executeCommand('vscode.openFolder');
    else if (m.type === 'clear') { if (!this.asking) { this.chat = []; this.show(); } }
    else if (m.type === 'copy') await vscode.env.clipboard.writeText(String(m.text));
    else if (m.type === 'insert') {
      const ed = vscode.window.activeTextEditor;
      if (ed) await ed.edit((b) => b.replace(ed.selection, String(m.text)));
      else vscode.window.showInformationMessage('Plevel: open a file and put the cursor where the code should go.');
    }
  }

  /** Show a place in a file. The path may come from the model, so it has to lie inside the project. */
  async openAt(rel, from, to) {
    if (!this.project) return;
    const full = path.resolve(this.project.root, rel);
    if (!full.startsWith(this.project.root + path.sep) || !fs.existsSync(full)) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
    const a = Math.max(0, (Number(from) || 1) - 1);
    const b = Math.max(a, Math.min((Number(to) || a + 1) - 1, doc.lineCount - 1));
    await vscode.window.showTextDocument(doc, { selection: from ? new vscode.Range(a, 0, b, 0) : undefined, preview: true });
  }

  async openNotes() {
    if (!(await this.open()) || !this.notes.exists) return;
    const f = this.notes.writeReadable(this.project);
    await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(f));
  }

  async forget() {
    if (this.learning || !(await this.open()) || !this.notes.exists) return;
    const yes = await vscode.window.showWarningMessage(`Forget everything Plevel noted about ${this.project.name}? Your files stay as they are.`, { modal: true }, 'Forget');
    if (yes !== 'Forget') return;
    this.notes.forget();
    await this.look();
  }
}

function page(webview, media) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const uri = (f) => webview.asWebviewUri(vscode.Uri.file(path.join(media.fsPath, f)));
  return fs.readFileSync(path.join(__dirname, 'media', 'panel.html'), 'utf8')
    .replace(/\{\{nonce\}\}/g, nonce).replace(/\{\{source\}\}/g, webview.cspSource).replace('{{css}}', uri('panel.css')).replace('{{js}}', uri('panel.js'));
}

module.exports = { Panel };
