---
name: tfbox-project
description: Maintain the TFBox Electron video workstation in E:\Code\CodexProject\TFBox_Main, including its HTML interface, FFmpeg IPC, crop templates, configuration persistence, updater, stability fixes, packaging, and releases. Use when changing, debugging, testing, packaging, or reviewing this project.
---

# TFBox Project

Work in `E:\Code\CodexProject\TFBox_Main`. Read the current files and Git state before editing; this repository often contains unrelated generated or experimental changes.

## Product Shape

TFBox is a Windows Electron video workstation. Its active architecture is deliberately small:

- `index.html`: single-page UI, CSS, state, previews, and renderer-side interaction.
- `main.js`: Electron lifecycle, FFmpeg jobs, configuration files, dialogs, updater, and privileged IPC.
- `preload.js`: the only renderer-to-main API surface exposed as `window.electronAPI`.
- `package.json`: version, Electron Builder targets, icon, artifact names, and GitHub publishing.
- `resource/TFBOX.ico` and `resource/TFBOX.png`: packaged and window icons.
- `ffmpeg.exe`: external runtime copied through `extraResources`; it may be absent from Git because `*.exe` is ignored.

The visible product name is **TeeWee Factory BOX** and the window title is **TFBox**. Preserve the established compact dark slate/blue interface instead of introducing a separate design language.

## Current Modules

### Three-version export

This is a working FFmpeg flow. It creates three aspect-ratio outputs, supports blurred or black fallback backgrounds, offsets, custom backgrounds, and naming modes. Keep the renderer task schema synchronized with the `ffmpeg-convert` handler in `main.js`.

### Multi-version crop export

The multi-version crop flow has a renderer editor and a real `ffmpeg-crop-convert` IPC pipeline:

- A and B are independent optional slots; each can import its own reference video and be deleted.
- Slot layout supports negative coordinates, four-corner resizing, Shift aspect locking, Alt nearest-corner resizing, scale, rotation, and crop offsets.
- Templates, material libraries, combinations, naming, intro clips, masks, audio levels, and background choices are modeled in the renderer.
- `preload.js` exposes `convertCropVideo`; `main.js` validates the task and builds the FFmpeg composition graph.

When extending crop rendering, keep the structured task contract synchronized across `index.html`, `preload.js`, and `main.js`. Continue validating paths and numeric bounds in the main process, use the existing progress and cancellation conventions, and do not construct FFmpeg commands by concatenating shell strings.

### Intelligent watermark

This has a dedicated `ffmpeg-watermark-convert` IPC flow. Keep watermark state serializable; do not store live image or video objects in JSON.

### Cursor / “金手指” experiments

Treat `_待整合_金手指`, `cursor-helper`, `native-cursor`, and related build output as inactive experiments unless the user explicitly asks to resume that work. Do not package, stage, or reconnect them by accident.

## Stability Invariants

The machine has experienced `VIDEO_SCHEDULER_INTERNAL_ERROR` after closing TFBox. Preserve these safeguards unless the user explicitly requests a controlled investigation:

- Keep `app.disableHardwareAcceleration()` and the Chromium GPU-disabling switches at the top of `main.js`, before `app.whenReady()`.
- Do not re-enable the native cursor overlay or add DirectX/GPU overlay resources to the normal shutdown path.
- Keep one idempotent `cleanupBeforeQuit()` path that stops the active FFmpeg process, unregisters shortcuts, and prevents IPC sends to destroyed web contents.
- Keep `safeSend()` guards around main-to-renderer events during shutdown.
- Do not trade these safeguards for preview speed. Chromium rendering acceleration and FFmpeg hardware encoding are separate decisions; test either change independently.

Any change touching Electron window creation, GPU flags, FFmpeg lifetime, native modules, or shutdown requires an unpackaged close/reopen test and a packaged close test after the app has remained open with video previews.

## Configuration Contract

Temporary runtime configuration lives under Electron `userData/config.json`.

User-facing tab configuration lives under:

```text
%USERPROFILE%\Documents\TFBOX配置\
```

Tab JSON files live in `选项卡配置`, while reusable crop schemes live in `多版导出方案`. The main process migrates legacy files from `Documents\TFBOX_Config` once. Use `readTabConfig` and `writeTabConfig`; keep browser-only `localStorage` as a preview fallback, not as the packaged app’s source of truth.

Configuration must contain serializable values and file paths, not blob URLs or DOM objects. When adding a control, update all of the following together:

1. Initial state/default value.
2. UI-to-state event binding.
3. Config serialization.
4. Config restoration and visual refresh.
5. Auto-save or the top-right manual save flow, as appropriate.

Do not save default state over an existing file before asynchronous startup loading completes.

## Electron Boundaries

Keep `contextIsolation: true` and `nodeIntegration: false`. Renderer code must not call Node APIs directly. Add privileged operations as narrowly scoped `ipcMain.handle` methods and expose only the matching preload method.

For long FFmpeg work:

- Store the active command in `currentFFmpeg` so shutdown can terminate it.
- Send progress through `safeSend`.
- Clear the active reference on completion and failure.
- Ensure output directories exist.
- Pass argument arrays or Fluent FFmpeg filters rather than invoking a shell.

## UI Conventions

- Extend the CSS and component patterns already in `index.html`.
- Keep operational screens dense, quiet, and easy to scan; avoid marketing-page composition.
- Use existing Font Awesome icons and bundled local assets. Do not introduce network-only UI dependencies.
- Use explicit `type="button"` on non-submit buttons.
- Keep stage and preview dimensions stable with aspect-ratio and bounded sizing.
- Make active, loading, empty, disabled, success, and error states visible.
- Preserve keyboard modifiers and pointer capture for crop interactions; save state after pointer edits complete.

The direct `file:///.../index.html` preview cannot reproduce every Electron API or retain browser-selected file access across restarts. Validate configuration files, updater behavior, FFmpeg, dialogs, and shutdown in Electron.

## Updates And Releases

The updater uses `electron-updater` with GitHub repository `FrankRongAman/TFBox`. `autoDownload` is off: the user checks, downloads, and then installs through the UI.

Before producing any release:

1. Read the current version and build targets from `package.json`.
2. Bump the version for every new release; do not silently overwrite an existing release version.
3. Confirm whether the user wants portable only or both portable and NSIS. The current package configuration is the source of truth, not old conversation history.
4. Build and test locally before publishing.
5. Confirm artifact names include product name, version, and target type.
6. Publish only with explicit authorization. Never put a GitHub token in source, commands shown to the user, logs, or committed files.

Useful commands:

```powershell
npm start
npm run build
npx electron-builder --win portable --x64
npm run release
```

`npm run release` can publish externally. Do not run it merely to test packaging.

## Validation

Scale verification to the edited area. At minimum:

```powershell
node --check main.js
node --check preload.js
git diff --check
git status --short
```

For `index.html`, extract every inline `<script>` block to a temporary `.js` file and run `node --check` on each. Check new static IDs for duplicates and verify referenced controls exist. Then inspect the interface at desktop and narrow widths, including text overflow and preview sizing.

For FFmpeg changes, run a short representative video through every affected background or layout branch and inspect the generated dimensions, duration, audio, and filename. For update or packaging changes, test the packaged artifact rather than relying on `npm start`.

## Git Hygiene

The worktree may contain user changes and generated native build files. Never reset or revert them. Stage only files belonging to the current request. In particular, avoid staging `native-cursor/build`, `cursor-helper/bin`, `cursor-helper/obj`, `_待整合_金手指/bin`, or `_待整合_金手指/obj` unless the user explicitly asks for that subsystem.

Before committing, show a concise summary of the exact files and behaviors being committed. Use a focused commit message and leave unrelated modifications untouched.
