'use strict';
// Finds the files of a project, outlines them and cuts them into parts. No vscode, no model.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.venv', 'venv', 'env', 'dist', 'build', 'out', 'target',
  '__pycache__', '.plevel', '.next', '.nuxt', '.cache', 'coverage', 'vendor', '.idea', '.vscode', '.gradle', 'Pods',
  'bower_components', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.dart_tool']);
// written by tools, not by people: nothing to learn from them
const SKIP_FILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|cargo\.lock|composer\.lock|gemfile\.lock|uv\.lock|go\.sum)$|\.(min\.(js|css)|map|lock|svg)$/i;
// never read these, not even for a model on the same computer: notes about them would be a second copy
const SECRET = /(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(pem|key|p12|pfx|jks|keystore)|credentials(\.json)?|secrets?\.(json|ya?ml|toml|ini)|service-?account[^/]*\.json)$/i;
const NOT_SECRET = /(^|\/)\.env\.(example|sample|template)$/i;
const BINARY = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|psd|pdf|docx?|xlsx?|pptx?|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|exe|dll|so|dylib|o|a|lib|bin|dat|db|sqlite3?|pyc|wasm|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|flac|mov|avi|mkv|webm|gguf|onnx|pt|pth|h5|npy|npz|pkl|parquet|vsix|apk|aab|ipa|iso)$/i;
const DATA = /\.(json|jsonl|csv|tsv|xml|log|txt|geojson|ipynb)$/i;
const MAX_DATA = 100 * 1024;            // bigger data files are not code: read them only when somebody asks for them by name
const MAX_FILE = 3 * 1024 * 1024;
const MAX_TOTAL = 80 * 1024 * 1024;

const GUIDES = /(^|\/)(agents|claude|gemini|contributing|architecture)\.md$|(^|\/)\.(cursorrules|windsurfrules)$|(^|\/)\.github\/copilot-instructions\.md$/i;
const README = /(^|\/)readme(\.\w+)?$/i;

const tokens = (text) => Math.ceil(text.length / 3.5);
const hash = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
const extOf = (file) => (/\.([\w+]+)$/.exec(path.basename(file)) || ['', ''])[1].toLowerCase();

function wanted(rel) {
  if (SECRET.test(rel) && !NOT_SECRET.test(rel)) return false;
  return !SKIP_FILES.test(rel) && !BINARY.test(rel) && !rel.split('/').slice(0, -1).some((d) => SKIP_DIRS.has(d));
}

function gitFiles(root) {
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(root, '.git'))) { resolve(null); return; }
    // fsmonitor off: a repository from a stranger must not get to start a program through its git settings
    execFile('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-co', '--exclude-standard', '-z'],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 20000, windowsHide: true },
      (err, out) => resolve(err ? null : out.split('\0').filter(Boolean)));
  });
}

function walk(root) {
  const found = [];
  const todo = [''];
  while (todo.length && found.length < 50000) {
    const dir = todo.pop();
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) todo.push(rel); }
      else if (e.isFile()) found.push(rel);
    }
  }
  return found;
}

/** Every file worth reading, as paths with forward slashes, sorted. */
async function listFiles(root) {
  const all = (await gitFiles(root)) || walk(root);
  return [...new Set(all.map((p) => p.replace(/\\/g, '/')))].filter(wanted).sort();
}

/** The text of a file, or null when it is not text or not there. */
function readText(full) {
  let raw;
  try { raw = fs.readFileSync(full); } catch (e) { return null; }
  if (raw.subarray(0, 8000).includes(0)) return null;
  return raw.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

// ------------------------------------------------------------------ outline
// [what it is, pattern with (indent) and (name)]
const JS = [
  ['function', /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/],
  ['class', /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)/],
  ['function', /^(\s*)(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/],
  ['type', /^(\s*)(?:export\s+)?(?:declare\s+)?(?:interface|type|enum|namespace)\s+([\w$]+)/],
  ['value', /^()export\s+(?:const|let|var)\s+([\w$]+)/],
  ['method', /^(\s+)(?:(?:public|private|protected|static|async|get|set|readonly|override)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|function\b|return\b|with\b)([\w$#]+)\s*\([^;]*\)\s*(?::[^{;]+)?\{\s*$/],
];
const C_LIKE = [
  ['class', /^(\s*)(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|open|data|export)\s+)*(?:class|interface|enum|struct|record|object|trait|protocol|extension|namespace|union)\s+(\w+)/],
  ['function', /^(\s*)(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|open|suspend|inline|constexpr|extern|unsafe|mutating)\s+)*(?:fun|func)\s+(?:<[^>]+>\s*)?(?:\w+\.)?(\w+)\s*[(<]/],
  ['function', /^(\s*)(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|inline|extern|synchronized|const|unsigned)\s+)*[\w:<>,[\]*&?.]+(?:\s+[*&]*|\s*[*&]+\s*)(?!if\b|for\b|while\b|switch\b|catch\b|return\b|new\b|else\b)([\w~]+(?:::[\w~]+)?)\s*\([^;=]*\)\s*(?:const\s*)?(?:throws [\w, .]+)?\{?\s*$/],
];
const OUTLINES = {
  py: [['function', /^(\s*)(?:async\s+)?def\s+(\w+)/], ['class', /^(\s*)class\s+(\w+)/], ['value', /^()([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/]],
  js: JS, mjs: JS, cjs: JS, jsx: JS, ts: JS, tsx: JS, vue: JS, svelte: JS,
  java: C_LIKE, kt: C_LIKE, kts: C_LIKE, cs: C_LIKE, c: C_LIKE, h: C_LIKE, cpp: C_LIKE, cc: C_LIKE, hpp: C_LIKE, swift: C_LIKE, dart: C_LIKE, scala: C_LIKE,
  go: [['function', /^()func\s+(?:\([^)]*\)\s*)?(\w+)/], ['type', /^()type\s+(\w+)/]],
  rs: [['function', /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+(\w+)/], ['type', /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod|type)\s+(\w+)/], ['type', /^()impl(?:<[^>]*>)?\s+([\w:<> ]+?)\s*(?:where|\{)/]],
  rb: [['function', /^(\s*)def\s+([\w.?!]+)/], ['class', /^(\s*)(?:class|module)\s+([\w:]+)/]],
  php: [['function', /^(\s*)(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+(\w+)/], ['class', /^(\s*)(?:(?:final|abstract)\s+)?(?:class|interface|trait)\s+(\w+)/]],
  sh: [['function', /^(\s*)(?:function\s+)?([\w-]+)\s*\(\)\s*\{?/]],
  sql: [['table', /^(\s*)create\s+(?:or\s+replace\s+)?(?:table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([\w."`]+)/i]],
  md: [['heading', /^()#{1,4}\s+(.+?)\s*#*$/]],
  css: [['rule', /^()([.#:@][\w-][^{]{0,60}?)\s*\{/]],
  toml: [['section', /^()\[([^\]]+)\]/]], ini: [['section', /^()\[([^\]]+)\]/]],
  yml: [['key', /^()([\w.-]+):/]], yaml: [['key', /^()([\w.-]+):/]],
};
OUTLINES.bash = OUTLINES.sh; OUTLINES.scss = OUTLINES.less = OUTLINES.css; OUTLINES.markdown = OUTLINES.mdx = OUTLINES.md;

/** Names defined in a file: [{line, name, kind, depth, text}]. Lines count from 1. */
function outline(text, ext) {
  const rules = OUTLINES[ext];
  if (!rules) return [];
  const out = [];
  let fence = false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < 2000; i++) {
    const ln = lines[i];
    if (ln.length > 400) continue;
    if (rules === OUTLINES.md && /^\s{0,3}(```|~~~)/.test(ln)) { fence = !fence; continue; }
    if (fence) continue;
    for (const [kind, re] of rules) {
      const m = re.exec(ln);
      if (!m) continue;
      const depth = kind === 'heading' ? /^#+/.exec(ln)[0].length - 1 : m[1].replace(/\t/g, '    ').length;
      out.push({ line: i + 1, name: m[2], kind, depth, text: ln.trim().replace(/\s*[{:]\s*$/, '').slice(0, 120) });
      break;
    }
  }
  return out;
}

/** What a file imports, as the last names in each path. Good enough to see which files are used most. */
function imports(text, ext) {
  const out = new Set();
  const last = (s) => { const t = s.replace(/\.(m?[jt]sx?|py|css|scss|vue|h|hpp)$/, '').split(/[/.\\:]+/).filter(Boolean).pop(); if (t) out.add(t); };
  if (ext === 'py') {
    for (const m of text.matchAll(/^\s*from\s+([.\w]+)\s+import\s+\(?([^)\n#]+)/gm)) { last(m[1]); m[2].split(',').forEach((n) => last(n.trim().split(' ')[0])); }
    for (const m of text.matchAll(/^\s*import\s+([\w., ]+)/gm)) m[1].split(',').forEach((n) => last(n.trim().split(' ')[0]));
  } else {
    for (const m of text.matchAll(/(?:from|import|require\(|import\(|include|use)\s*['"<]([^'"<>\n]+)['">]/g)) last(m[1]);
    for (const m of text.matchAll(/^\s*(?:import|using|use)\s+(?:static\s+)?([\w.:\\]+)/gm)) last(m[1]);
  }
  return out;
}

// -------------------------------------------------------------------- parts
/** Cut a text into parts of at most `max` tokens, before a definition or at an empty line where
 * possible. Returns [{from, to, text}]; line numbers count from 1 and nothing is lost between parts. */
function splitParts(text, max, marks = []) {
  const limit = Math.max(200, Math.floor(max * 3.5));
  const lines = text.split('\n');
  const starts = new Map(marks.map((m) => [m.line - 1, m.depth]));
  const parts = [];
  let from = 0;
  while (from < lines.length) {
    if (lines[from].length > limit) {                   // one endless line, as in minified code
      for (let i = 0; i < lines[from].length; i += limit) parts.push({ from: from + 1, to: from + 1, text: lines[from].slice(i, i + limit) });
      from++;
      continue;
    }
    let size = 0;
    let to = from;
    while (to < lines.length && size + lines[to].length + 1 <= limit) size += lines[to++].length + 1;
    if (to < lines.length) {
      let best = to;
      let score = Infinity;
      for (let i = to; i > from + (to - from) * 0.45; i--) {
        const s = starts.has(i) ? starts.get(i) / 4 : !(lines[i - 1] || '').trim() ? 6 : Infinity;
        if (s < score) { score = s; best = i; }         // the last good place wins among equals
      }
      to = Math.max(best, from + 1);
    }
    parts.push({ from: from + 1, to, text: lines.slice(from, to).join('\n') });
    from = to;
  }
  return parts.filter((p) => p.text.trim());
}

module.exports = { listFiles, readText, outline, imports, splitParts, tokens, hash, extOf, wanted, GUIDES, README, DATA, MAX_DATA, MAX_FILE, MAX_TOTAL };
