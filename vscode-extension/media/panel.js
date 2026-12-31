'use strict';
// Runs inside the side bar. It only draws what panel.js in the extension sends, and sends clicks back.
/* global acquireVsCodeApi */
(() => {      // names like `top` already belong to the page, so keep ours inside
const api = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const button = (text, type, cls, extra) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = () => api.postMessage({ type, ...extra }); return b; };
let state = null;
let live = '';          // the answer that is being written

function span(s) {
  if (s < 50) return 'less than a minute';
  if (s < 100) return 'about a minute';
  if (s < 3300) return `about ${Math.round(s / 60)} minutes`;
  const h = Math.round(s / 1800) / 2;
  return h === 1 ? 'about an hour' : `about ${h} hours`;
}
const base = (p) => (p || '').split('/').pop();
const files = (n) => `${n.toLocaleString()} file${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------ Markdown
// Built with textContent only: nothing a model writes can become markup or a script.
const PATH = /^[\w@.()[\]-]+(?:\/[\w@.()[\]-]+)*\.\w{1,8}(?::(\d+)(?:-(\d+))?)?$/;
function inline(parent, text) {
  for (const bit of text.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (/^`[^`]+`$/.test(bit)) {
      const code = bit.slice(1, -1);
      const m = PATH.exec(code);
      if (m) { const a = link(code, code.replace(/:.*$/, ''), m[1], m[2]); const c = el('code'); c.append(a); parent.append(c); } else parent.append(el('code', '', code));
    } else if (/^\*\*[^*]+\*\*$/.test(bit)) parent.append(el('strong', '', bit.slice(2, -2)));
    else if (bit) parent.append(bit);
  }
}
function link(text, path, from, to) {
  const a = el('a', '', text);
  a.href = '#';
  a.title = path;
  a.onclick = (e) => { e.preventDefault(); api.postMessage({ type: 'open', path, from, to }); };
  return a;
}
function markdown(text) {
  const out = el('div', 'a');
  let list = null;
  let para = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    let m;
    if ((m = /^\s*(`{3,}|~{3,})/.exec(ln))) {
      const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(m[1])) body.push(lines[i]);
      const code = body.join('\n');
      const block = el('div', 'block');
      const pre = el('pre');
      pre.append(el('code', '', code));
      const bar = el('div');
      bar.append(button('Copy', 'copy', 'quiet', { text: code }), button('Put at cursor', 'insert', 'quiet', { text: code }));
      block.append(pre, bar);
      out.append(block);
      list = para = null;
    } else if ((m = /^#{1,6}\s+(.*)/.exec(ln))) { const h = el('h3'); inline(h, m[1]); out.append(h); list = para = null; }
    else if ((m = /^\s*(?:([-*•])|\d+[.)])\s+(.*)/.exec(ln))) {
      const tag = m[1] ? 'UL' : 'OL';
      if (!list || list.tagName !== tag) { list = el(tag.toLowerCase()); out.append(list); }
      const li = el('li');
      inline(li, m[2]);
      list.append(li);
      para = null;
    } else if (!ln.trim()) { para = null; if (!/^\s*(?:[-*•]|\d+[.)])\s/.test(lines[i + 1] || '')) list = null; }
    else { if (!para) { para = el('p'); out.append(para); } else para.append(' '); inline(para, ln.trim()); list = null; }
  }
  return out;
}

// ------------------------------------------------------------------ drawing
function doing(s) {
  if (!s) return '';
  if (s.doing === 'search') return 'Looking through the project';
  if (s.doing === 'answer') return 'Thinking';
  if (s.doing === 'overview') return 'Putting it all together';
  const part = s.parts > 1 ? `, part ${s.part} of ${s.parts}` : '';
  return `${s.doing === 'sum' ? 'Summing up' : 'Reading'} ${base(s.file)}${part}`;
}

function top() {
  const { project: p, learning: l, todo, asking } = state;
  const turn = state.chat[state.chat.length - 1];
  $('weed').setAttribute('class', l && !l.waiting ? (l.doing === 'overview' || l.doing === 'sum' ? 'think' : 'read')
    : asking ? (turn && turn.step.doing !== 'answer' ? 'read' : 'think') : '');
  $('name').textContent = p ? p.name : 'Plevel';
  $('status').textContent = !p ? 'Open a folder and Plevel can read it.' : l ? `${p.known.toLocaleString()} of ${files(p.files)} read`
    : !p.known ? `${files(p.files)}, not read yet` : todo && todo.files ? `Knows ${files(p.known)}, ${todo.files.toLocaleString()} new or changed` : `Knows all ${files(p.known)}`;
  $('reading').hidden = !l;
  if (l) {
    $('pct').textContent = `${Math.floor(l.percent)}%`;
    $('left').textContent = l.percent >= 99 ? 'nearly done' : `${span(l.left)} left`;
    $('vine').setAttribute('aria-valuenow', Math.floor(l.percent));
    $('done').firstElementChild.style.transform = `scaleX(${l.percent / 100})`;
    $('doing').textContent = l.waiting ? 'Waiting while your question is answered' : doing(l);
    $('doing').title = l.file || '';
  }
  $('problem').hidden = !state.problem;
  $('problem').textContent = state.problem;

  const box = $('actions');
  box.replaceChildren();
  if (!p) box.append(button('Open a folder', 'folder'));
  else if (l) box.append(button('Stop reading', 'stopReading', 'quiet'), el('span', 'note', 'You can keep working and ask questions meanwhile.'));
  else if (todo && todo.files && !p.known) box.append(button('Read this project', 'read'), el('span', 'note', `Takes ${span(todo.seconds)} with ${state.model}. You can stop at any time; it keeps what it has read.`));
  else {
    if (todo && todo.files) box.append(button(p.overview ? 'Read the changes' : 'Carry on reading', 'read', '', {}), el('span', 'note', `Takes ${span(todo.seconds)}.`));
    if (p.known) box.append(button('See the notes', 'notes', 'quiet'));
    if (state.chat.length) box.append(button('Clear the chat', 'clear', 'quiet'));
  }
}

function sources(turn) {
  const w = el('div', 'where');
  w.append(el('span', '', 'Read for this:'));
  for (const s of turn.sources) w.append(link(`${base(s.path)}:${s.from}-${s.to}`, s.path, s.from, s.to));
  return w;
}

function chat() {
  const box = $('chat');
  const low = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.replaceChildren();
  const p = state.project;
  if (!state.chat.length && p) {
    if (p.overview) box.append(markdown(p.overview));
    const h = el('div', 'hello');
    const ideas = [p.overview ? '' : 'What does this project do?', 'Where should I start reading?', p.guide ? `What are the rules in ${base(p.guide)}?` : 'How do I run it?'];
    for (const q of ideas.filter(Boolean)) { const b = el('button', 'quiet', q); b.type = 'button'; b.onclick = () => ask(q); h.append(b); }
    box.append(h);
  }
  for (const t of state.chat) {
    box.append(el('div', 'q', t.q));
    if (t.state === 'run') { live = t.a; box.append(running(t)); continue; }
    if (t.a) box.append(markdown(t.a));
    if (t.state === 'stopped') box.append(el('p', 'note', 'Stopped.'));
    if (t.state === 'error') box.append(el('p', 'note', t.error));
    if (t.sources.length) box.append(sources(t));
  }
  if (low || state.asking) box.scrollTop = box.scrollHeight;
}

function running(t) {
  const d = t.a ? markdown(t.a) : el('p', 'step', `${doing(t.step)}${t.step.parts > 1 ? `, ${Math.floor(t.step.percent)}%` : ''}`);
  d.id = 'live';
  return d;
}

function draw() {
  top();
  chat();
  $('send').textContent = state.asking ? 'Stop' : 'Ask';
  $('file').disabled = !!state.asking;
  $('ask').hidden = !state.project;
}

// -------------------------------------------------------------------- events
let drawn = '';
let frame = 0;
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'state') {
    state = m;
    // while it reads, the chat stays as it is: a selection in it would be lost otherwise
    const now = JSON.stringify([m.chat, m.project && [m.project.name, m.project.overview, m.project.guide], m.asking]);
    if (now === drawn) top(); else draw();
    drawn = now;
  } else if (m.type === 'token') {
    live += m.text;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      const old = $('live');
      if (!old) return;
      const box = $('chat');
      const low = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      const d = markdown(live);
      d.id = 'live';
      old.replaceWith(d);
      $('weed').setAttribute('class', 'think');
      if (low) box.scrollTop = box.scrollHeight;
    });
  }
});

function ask(text) {
  if (!text.trim() || state.asking) return;
  live = '';
  api.postMessage({ type: 'ask', text, thorough: $('thorough').checked });
}
const grow = () => { const b = $('box'); b.style.height = 'auto'; b.style.height = `${b.scrollHeight}px`; };
$('box').addEventListener('input', grow);
$('box').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!state.asking) $('ask').requestSubmit(); } });
$('ask').addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.asking) { api.postMessage({ type: 'stopAsking' }); return; }
  ask($('box').value);
  $('box').value = '';
  grow();
});
$('file').onclick = () => api.postMessage({ type: 'readFile' });
api.postMessage({ type: 'ready' });
})();
