# Plevel Watcher

A local Ollama model (default `qwen2.5-coder:1.5b`) that **reads your whole project**, answers questions about it, and writes code where you type a comment. Fully offline, any language, no cloud.

```python
# plevel: write a program that prints the first 10 primes     ← press Enter
```

Three ways to use it. They share one engine and can run together.

| | What it does |
|---|---|
| **VS Code side bar** | Click the eye on the left. **Read this project** goes through every file part by part; then ask anything. |
| **VS Code comments** | Type `# plevel: <task>` and press **Enter**. A diff opens; click **Apply** (or Discard). Works with `#`, `//`, `--`, `/* */`, `<!-- -->`. |
| **Terminal watcher** | `plevel-watch` runs in your project (VS Code terminal) until you press **Ctrl+C**. When any file is saved with a `# plevel:` comment, it asks the model, prints a colored diff and asks `Apply? [y/n]`. |

If you have both running, the extension creates `.plevel/busy` while it works so the watcher stays out of its way.

## Reading a whole project

![The side bar: reading a project, what it found, an answer with its sources (sample data)](docs/side-bar.png)

A 4 GB graphics card can look at a few hundred lines at once, never at a codebase. So Plevel reads the way you would read a thick book: in parts, with notes.

1. Every file is cut into parts that fit, at the start of a function or class where possible.
2. The model writes a short note about each part, then about each file, then about the project.
3. The rules in `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` or `.cursorrules` are collected first. Long ones are read in parts too.

You see the percentage, the file and the time left. **Stop whenever you like**: what was read is kept, and the next time it carries on. After you change something, **Read the changes** reads only the parts that are different.

Then, in the box at the bottom:

- **Ask anything.** It finds the passages that matter in all files and answers from them. *Read for this* lists where it looked; click to go there.
- **Name a file** ("what does AGENTS.md say about commits?") and it reads that file. If the file is too big for one look, it reads every part of it with your question in mind.
- **Read a file** does that for any file you pick, also one of ten thousand lines. It is in the right-click menu of the file list too.
- **Thorough** reads up to 24 passages one by one before it answers. Slower, better when the answer is spread over many files.

You can ask before the project was read; it then only has the search to go by. Once it was read, `# plevel:` comments, the terminal watcher and the [Plevel desktop app](https://github.com/pankqx/plevel) all use the same notes and rules.

**Where the notes are:** in `.plevel/` in your project (it ignores itself in git). **See the notes** shows them in plain words, so you can check what the model understood. *Plevel: Forget the notes about this project* deletes them.

**What it leaves out:** anything git ignores, `node_modules` and other build folders, lock files, pictures, data files over 100 KB, and files that hold secrets (`.env`, keys, certificates). Large data files are read only when you name them.

**How long it takes:** the first time is slow. As a rough guess, a project of 60 files takes 5 to 15 minutes with the 1.5B model on a GTX 1650. The side bar shows its own estimate, which gets better once it has measured your computer.

## Install (Ubuntu)

```bash
cd ~/Projects
git clone https://github.com/pankqx/plevel-watcher
cd plevel-watcher
./install.sh
ollama pull qwen2.5-coder:1.5b
```
`install.sh` adds the `plevel-watch` terminal command and installs the VS Code extension (it builds a `.vsix` and runs `code --install-extension`). **Fully quit VS Code and open it again.** You should see **✨ Plevel** in the bottom-right status bar.

Check it: `code --list-extensions | grep plevel` prints `pankqx.plevel-watcher`.
Needs Python 3.9+ (standard library only). Node is not needed to use it.

If the `code` command is missing, the script prints a `.vsix` path: in VS Code open Extensions → `⋯` menu → **Install from VSIX…** and pick it.
If it still does not load, use the no-install fallback: `~/Projects/plevel-watcher/code-plevel.sh ~/Projects/my-project` (opens VS Code with Plevel loaded straight from the folder; the window is labelled "Extension Development Host").

## Update
```bash
cd ~/Projects/plevel-watcher && git pull && ./install.sh
```
Then restart VS Code.

## The ON/OFF button (bottom-right status bar)
Plevel starts **OFF** and does nothing until you switch it on, so it never surprises you.
- **○ Plevel OFF** → click it to turn **ON** (**✨ Plevel ON**, highlighted). Click again to turn OFF.
- While it is answering the button shows **Plevel thinking… (click to STOP)**. Click it to stop immediately.
- Turning OFF or pressing STOP cancels the request **and tells Ollama to unload the model**, which frees your GPU memory at once.
- Shortcuts: **Ctrl+Alt+O** on/off, **Ctrl+Alt+X** stop, **Ctrl+Alt+P** run on the current line.
- A request that gets no answer for 3 minutes is stopped automatically, and answers are capped at 1024 tokens (`plevel.maxTokens`).
- Other ways: Extensions panel → Plevel Watcher → **Disable** (or **Disable (Workspace)**). Terminal watcher: **Ctrl+C** or close its terminal.
- If it ever seems stuck, run `ollama stop qwen2.5-coder:1.5b`, or `sudo systemctl restart ollama`.
- Nothing runs when idle. Ollama frees the model about 5 minutes after the last answer.

## Uninstall (delete)
```bash
cd ~/Projects/plevel-watcher && ./uninstall.sh     # removes the extension and the terminal commands
rm -rf ~/Projects/plevel-watcher                    # optional: delete the source
```
Or by hand: Extensions panel → Plevel Watcher → **Uninstall**; `code --uninstall-extension pankqx.plevel-watcher`. Quit and reopen VS Code afterwards. Your projects are never modified by uninstalling; you may delete leftover `.plevel/` folders.

## Troubleshooting
| Symptom | Fix |
|---|---|
| Status bar says **Plevel OFF** | That is the default. Click it once to turn ON. |
| No Plevel item at all in the status bar | Run `./install.sh`, fully quit VS Code (not just reload), reopen. Check `code --list-extensions \| grep plevel`. Use `code-plevel.sh` as a fallback. |
| Enter does nothing | The comment must start the line: `# plevel: task`. If the suggestion popup is open, press **Ctrl+Alt+P** on the line. Make sure the status bar does not say "Plevel off". |
| "Is Ollama running?" error | `sudo systemctl start ollama`, then try again. `ollama list` must show your model. |
| Code appears with Tab, no diff | That is Continue's ghost-text autocomplete, not Plevel. Plevel always shows "thinking…" and a diff. |
| Slow first answer | The model is loading into the GPU. Later answers are faster. |

## Use

**In the editor:** open any file, type `# plevel: add a function that reverses a string`, press Enter. Status bar shows *Plevel thinking…* (click to cancel). If the Enter key accepts an autocomplete suggestion instead, press **Ctrl+Alt+P** on the comment line.

**In the terminal:** open your project, then
```bash
plevel-watch                       # default model, asks before writing
plevel-watch --model qwen2.5-coder:7b
plevel-watch --yes                 # apply without asking (use git as your undo)
plevel-watch --keep-comment        # keep your comment above the generated code
```
Or Command Palette → **Plevel: Start project watcher in terminal**.

### Settings (VS Code → Settings → "plevel")
`plevel.model`, `plevel.host`, `plevel.approval` (`diff` or `direct`), `plevel.keepComment`, `plevel.temperature`, `plevel.numCtx` (8192; lower it to 4096 if the model gets slow), `plevel.enabled` (default off, only for comments), `plevel.maxTokens`. Command **Plevel: Choose model** lists your installed models.

## How it decides what to write
It sends the model your file (the comment is marked, big files are windowed), the rules of the project, what the project is, the passages of other files that fit your task, and a list of files, as much as fits into the window. Nothing leaves your machine.

## Honest limits
- A 1.5B model writes small functions and scripts well; it can invent functions that do not exist and gets lost across many files. **Review every diff and run the code.**
- "Reading the whole project" means every part was seen once and noted down, not that the model holds all of it at once. Answers are as good as the notes and the passages it finds: check the places under *Read for this*. A 7B model takes much better notes and needs several times longer.
- It replaces one comment with code; it does not refactor several files at once.
- The extension logic is tested against a mock of the VS Code API; real-editor quirks (autocomplete swallowing Enter, other extensions) may appear. Open an issue with what happened.

## Develop
```bash
./run_tests.sh      # Python core + watcher + extension (needs python3 and node 18+)
```
Reading a project is `files.js` (find, outline, cut), `project.js` (search), `notes.js` (read and remember), `answer.js` (answer) and `panel.js` with `media/` (the side bar). The Python engine (`plevel_watcher/agent.py`) and the JavaScript one (`vscode-extension/core.js`) are twins, checked against the same cases in `tests/vectors/comments.json`. See `AGENTS.md` before changing anything.

Companion project: [Plevel](https://github.com/pankqx/plevel), the desktop chat app for the same local models.
