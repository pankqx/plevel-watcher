# AGENTS.md: guide for AI assistants working on Plevel Watcher

Owner: Pank (GitHub `pankqx`). Goal: a local, offline helper for VS Code and the terminal, using Ollama: it reads a whole project part by part, answers questions about it, and writes code for `# plevel: <task>` comments.

## Hard rules
- Commit as `pankqx <pankqx@gmail.com>` only. No `Co-Authored-By` trailers, no AI names in commits. Commit small and often.
- Offline only: the single network target is Ollama (`127.0.0.1:11434`). No telemetry.
- Python side: standard library only. Extension: plain JavaScript, no build step, no npm dependencies.
- Nothing is written to the user's files without approval unless they chose `--yes` / `plevel.approval = direct`.
- Target hardware: GTX 1650 4 GB; default model `qwen2.5-coder:1.5b`.

## Layout
| Path | Job |
|---|---|
| `plevel_watcher/agent.py` | Engine: comment regex, prompt, `extract_code`, `apply_code`, diff, Ollama streaming, lock helper. |
| `plevel_watcher/cli.py` | `plevel-watch`: polling watcher, diff + approve loop. |
| `plevel_watcher/context.py` | Project indexing and keyword retrieval (copied from the Plevel chat app, which only runs git differently; keep in sync by hand). Reads `.plevel/notes.json` and `AGENTS.md`. |
| `vscode-extension/core.js` | JS twin of the engine (pure functions, no `vscode` import). |
| `vscode-extension/extension.js` | VS Code glue: Enter detection, status bar, diff view, apply, commands. |
| `vscode-extension/files.js` | Lists files (git first), refuses secrets, outlines definitions, `splitParts`. No vscode, no model. |
| `vscode-extension/project.js` | `Project`: files in memory, reading order, `named()` files in a question, `search()` for passages. |
| `vscode-extension/notes.js` | `Notes` (`.plevel/notes.json`, one hash per part) and `learn()`: reads what is new, resumable, reports percent and time left. |
| `vscode-extension/answer.js` | `answer()`: whole file, file in parts, or best passages; `forComment()` for `# plevel:` comments. |
| `vscode-extension/panel.js`, `media/` | The side bar. The page only draws the state it gets and sends clicks back. |
| `tests/vectors/comments.json` | Shared cases. Any change to comment parsing, code extraction or apply behaviour must pass in BOTH languages. |
| `tools/make_vsix.py` | Builds `dist/plevel-watcher-<version>.vsix` with the standard library (no vsce/npm). |
| `install.sh` / `uninstall.sh` | Install or update: `plevel-watch` command + `code --install-extension <vsix>`. Uninstall reverses it. |
| `watch.sh` | Launcher for the terminal watcher. |
| `code-plevel.sh` | Fallback: opens VS Code with the extension loaded from the folder (`--extensionDevelopmentPath`). |

## Test
`./run_tests.sh` must end with all passes. The extension test (`vscode-extension/test/extension.test.js`) loads the real `extension.js` against a mock `vscode` module and a fake Ollama server; extend it when you change behaviour.

## Gotchas
- Enter detection: a change with empty range and text `"\n"` plus indent, `e.reason` unset (set means undo/redo), while no request is running.
- The comment line may move while the model is thinking; apply re-finds it by exact text and refuses if it changed.
- `.plevel/busy` is the lock the extension holds; the watcher skips work while it is fresh (5 min TTL).
- Every request uses `plevel.numCtx`. Two different window sizes make Ollama load the model again each time.
- `learn()` waits while a question or a comment is being answered (`wait`), and saves after every part, so stopping never loses work.
- Never put secrets in the notes: file names that hold them are refused in `files.js` (`SECRET`). Add new ones there, with a test.
- `media/panel.js` runs in a browser page: build everything with `textContent`, never `innerHTML`, because the text comes from a model that read somebody's files. Paths a model names go through `openAt`, which refuses anything outside the project.
- To look at the side bar without VS Code, open `media/panel.html` in Chrome with a stub for `acquireVsCodeApi` and post it a state (see `state()` in `panel.js`).
- Only the first fenced block of a reply is used; unclosed fences are accepted.

## Install, update, disable, remove (users and assistants should give these exact steps)
- **Install / update:** `cd ~/Projects/plevel-watcher && git pull && ./install.sh`, then fully quit and reopen VS Code. Verify with `code --list-extensions | grep plevel` and the **✨ Plevel** status-bar item.
- **Do not install by symlinking into `~/.vscode/extensions`.** Recent VS Code ignores unregistered folders; always go through a `.vsix` (`./install.sh`) or `code-plevel.sh`.
- **Deactivate temporarily:** click **Plevel** in the status bar (Plevel is OFF by default; turning it OFF also cancels any running request and unloads the model), or Ctrl+Alt+O, or Command Palette → "Plevel: Turn on/off", or `plevel.enabled` = false, or Extensions panel → Disable. **Stuck while thinking:** click the status bar item (STOP), Ctrl+Alt+X, or `ollama stop <model>`. Stop the terminal watcher with Ctrl+C.
- **Delete:** `./uninstall.sh` (or `code --uninstall-extension pankqx.plevel-watcher`), then `rm -rf ~/Projects/plevel-watcher` if the source should go too.
- **Try changes without installing:** `./code-plevel.sh ~/some-project`, edit, then Command Palette → "Developer: Reload Window" in that window.

## How to make common changes
- **New comment syntax** (e.g. `%` or `REM`): extend the regex in BOTH `agent.py` (`COMMENT_RE`) and `core.js` (`COMMENT_RE`), add cases to `tests/vectors/comments.json`, run `./run_tests.sh`.
- **Better prompt:** edit `SYSTEM_PROMPT` in both `agent.py` and `core.js` (keep them identical) and `build_messages` in both. Try it on real comments before committing; small models are sensitive to wording.
- **New setting:** add it to `contributes.configuration` in `vscode-extension/package.json`, read it in `cfg()` in `extension.js`, document it in README.
- **New command:** add it to `contributes.commands`, register it with `reg('plevel.xxx', ...)` in `activate`, and add a test in `extension.test.js`.
- **Version bump:** change `version` in `vscode-extension/package.json` and `plevel_watcher/__init__.py`, run `./run_tests.sh` (the vsix test expects the file name to match), tell the user to run `./install.sh`.
- Never edit files outside this repo, and never commit `dist/`.

## Owner rules (same in every one of Pankaj's repos)

### Git identity: hard rule
- Author every commit as the owner only:
  ```bash
  git config user.name "pankqx"
  git config user.email "pankqx@gmail.com"
  ```
- Never commit with `17rhytms@gmail.com` or any other email.
- No `Co-Authored-By` lines, no "Generated with ..." lines, no AI or tool names and no session links in commit messages, PR titles or PR descriptions.
- Small commits with plain messages that say what changed. Never push a broken build to `main`.

### Safety
- Never commit secrets: `.env` files, API keys, tokens, service-role keys, passwords. Keep `.env.example` (if any) up to date with the names only.
- Do not commit `node_modules/`, build output, caches or editor junk.
- Do not add a dependency without saying what it does and why it is needed.

### Working with Pankaj
- Pankaj rebuilds and extends these projects himself with his private build guides. When he asks how something works or asks for help with a step, explain it in plain English and give a hint first. Write the full solution only when he asks for it.
- Prefer readable code over clever code. Add a short comment where the reason is not obvious.
- Update the README when setup or behaviour changes.
