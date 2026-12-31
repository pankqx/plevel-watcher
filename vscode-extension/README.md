# Plevel for VS Code

A local Ollama model that reads your whole project and answers questions about it. Nothing leaves your computer.

- **Read this project** (the eye in the activity bar) goes through every file part by part, keeps notes, and later reads only what changed. Stop and carry on whenever you like.
- **Ask** about the project, or let it read one file from the first line to the last, however long it is.
- Type `# plevel: <what you want>` (any language: `//`, `--`, `<!-- -->` also work) and press Enter. You review a diff and click Apply.

Needs [Ollama](https://ollama.com) with a model, for example `ollama pull qwen2.5-coder:1.5b`.

See the main README in the repository for setup.
