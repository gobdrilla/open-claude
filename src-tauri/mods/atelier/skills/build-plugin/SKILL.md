---
name: build-plugin
description: Build an extension (plugin) for L'Atelier de Claude - commands, editor panels, settings, languages or tools for Claude. Use when the user says "Bau mir X als Plugin", "erstell eine Erweiterung", "schreib ein Atelier-Plugin", "build me X as a plugin/extension" for this app. Not for Claude Code plugins, VS Code or browser extensions.
---

# Build an extension

An extension is a folder with a `manifest.json` and usually one JavaScript file. No build. The user installs it in the app; you only write the folder.

## 1. The reference

It is already attached to this skill: the whole API (`atelier-editor.d.ts`, the only truth), the documentation pages and the template's `manifest.json` and `main.js`. Do not read those files again. The pages are written in German; answer in the user's language. Links inside them are relative to the files under `ref/` in this skill's base directory.

Use only what the d.ts declares. If the API lacks something, say so plainly. Never import app modules or packages, never call `invoke` or app internals, never bundle CodeMirror (use `ctx.cm`).

Show foreign Markdown with `ctx.ui.markdown` (the app sanitizes it); never bring your own renderer. There is no function for rendering foreign HTML safely: show it with `textContent`, say that the app has no function for it and offer the plain-text version.

## 2. Target folder

- Where the user says. Otherwise `<id>` next to the current project (its parent folder).
- Never inside the app's own folders (app data, its `plugins/` or `extensions/`, the app's source).
- Never overwrite or reuse an existing folder. If it exists, pick another name or ask.

## 3. Write it

- Start from the two template files: write `manifest.json` and `main.js` into the target yourself. Leave out `$schema`: it points to a `manifest.schema.json` that is not in the target.
- Only if the user wants type hints in their editor or will keep developing the code: copy `jsconfig.json` and `atelier-editor.d.ts` (for `$schema` also `manifest.schema.json`) from `ref/docs/plugins/template/` with a shell command (Claude Code asks for permission).
- Smallest solution that does the job. Delete unused parts in the manifest **and** in `main.js`. No `package.json`, no `npm install`, no build.
- Set your own `id` (at most 16 characters, `a-z 0-9 -`, starts with a letter) and `name` (at most 32).
- Everything is declared in `contributes` **and** registered in `activate`. A panel needs a command that calls `ctx.panels.reveal`.
- Nothing at module top level (no listeners, timers, DOM). Panel `mount` returns a cleanup that disposes its listeners.
- Never `innerHTML` with file names, file contents or any other foreign text.
- `permissions.process` only if it really starts programs.

## 4. Check

1. Call the `extension_check` tool with the folder's absolute path. Fix every finding, warnings too. If the tool is not available, say that the folder was not checked against the app's rules and ask the user to run *Ordner prüfen …* (Check folder) under *Einstellungen* > *Erweiterungen*.
2. `node --check main.js`.
3. Non-trivial pure logic: one small `node --test` file, if Node is there.

These checks do not run the extension. You cannot see it run or see its runtime errors. Never say it works or was tested in the app; say exactly what you checked.

## 5. Hand over

Never install, enable or approve it yourself, and never write into the app's data. Give the folder path and these steps (German UI, English in brackets):

1. *Einstellungen* (gear) > *Erweiterungen* (Extensions).
2. *Aus Ordner entwickeln* (Develop from folder) > *Ordner wählen …* (Choose folder …), pick the folder.
3. In the window, *Entwickeln* (Develop).
4. Switch it on under *Installiert* (Installed). It is still off until then.
5. How to use it: the command name (open a project in the editor, `Ctrl+Shift+P`, macOS `Cmd+Shift+P`), its shortcut, its setting.

Say as far as it applies: changes to the folder are taken over after a second or two; new rights ask again; a tool for Claude appears only in a new session. If something fails, the user pastes you the message from the bar at the top.

## Reference

@"${CLAUDE_SKILL_DIR}/ref/src/lib/plugins/atelier-editor.d.ts"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/quickstart.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/tutorial-markdown.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/manifest.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/contributions.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/panels.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/permissions.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/languages-vsix.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/publishing.md"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/template/manifest.json"
@"${CLAUDE_SKILL_DIR}/ref/docs/plugins/template/main.js"
