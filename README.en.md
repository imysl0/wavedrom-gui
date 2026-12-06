# WaveDrom-Gui

[简体中文](./README.md) | **English**

A WaveDrom timing-diagram toolkit with four products: a click-to-edit **web visual editor**, a browser-free **command-line rendering Skill**, a **VS Code extension** (beta), and a **kodbox plugin** (beta). They are wired together through image metadata — **SVGs/PNGs exported by the Skill embed the WaveJSON, and the web editor's "Open file" restores them into an editable diagram**. Zero build, works offline. The code was written in collaboration with GLM-5.3-flash, Qwen3.8-max, deepseek-v4-flash-exp, mimo-v25-pro and claude-opus-4.8 — a spare-time project. Feel free to use it, file issues, send PRs, or star it!

![Screenshot](./images/wavedrom-gui.png)

## Product 1: WaveDrom web editor

A single-file HTML app (~650 KB): click and drag to edit WaveDrom timing diagrams, with the official engine rendering live on the right and WaveJSON generated in sync. Open `index.html` directly in a browser (works over `file://`, no server needed), or use the [demo site](https://wave.rtlyes.cn/) (free hosting, availability not guaranteed).

Highlights:

- **Point-and-click + brushes**: 24 waveform states, paint by dragging, drag right to hold, right-click to erase; the brush bar folds through five layouts and supports direct keyboard shortcuts; auto de-glitch is off by default (toggle it in the preview footer or in Settings; same-level runs normalize to "run head + holds"), and the preview footer offers a one-click de-glitch that sweeps the whole diagram and reports how many glitches were removed; cycle-level insert/remove — hover a gap in the time ruler for whole-column edits (on touch, tap a header column to toggle the same capsule), and per-lane edits from the cell popup
- **Official engine, live preview**: ships WaveDrom v3.5.0 with the default/narrow skins — what you see is what you get
- **Groups, nodes and arrows**: nested groups with synchronized collapse, every official arrow notation, full period/phase/hscale/hbounds support
- **Wide labels, never squeezed**: an over-long data-frame label is elided (start…end character) instead of being compressed, and auto scale (off by default; switch it under Settings → Brushes or Chart → Waveform, with a configurable limit defaulting to 4×) grows the horizontal scale to fit the widest label; importing or first typing a wide label asks once whether to enable it
- **Import/export loop**: exported SVG/PNG embed WaveJSON metadata (re-import the image to restore the diagram; interoperable with the Skill) plus the **export source** (SVG `data-export` / PNG `WaveDromGui` iTXt chunk: official render / editor vector rebuild / skill-modern) — the VS Code extension uses it to redraw write-backs in the original style, so editing rounds never wash the style away; lenient WaveJSON parsing (`//` comments, unquoted keys, matching the official editor), JSON / kroki snippet / share link; a `.drawio` and an `.excalidraw` export are also available in two tiers each (as-shown, or no background — fills, separator lines and lane dots left out), where every cell is a native editable drawio / Excalidraw shape (both are snapshots — they embed no WaveJSON and cannot be re-imported here)
- **Deeply configurable**: light/dark themes, per-lane colour picking (the palette is filtered by contrast against the current canvas background; bus data-box borders recolour with it while the fills keep the official per-box palette (on the dark canvas each fill gets a wash of the background to tame its brightness), and it follows the editor and the editor exports, while the official engine preview keeps its skin colours), a custom waveform background (36 curated tints or any hex you like — canvas ink is re-derived by contrast on cross-side backgrounds, and it too only affects the editor and the editor exports), bus data boxes that either stay separate rounded boxes or join with the official chamfered seam (separate by default; an appearance preference plus a per-document override), draggable split layout, editor display zoom (uniform 10%–200%; the "↔" horizontal-only mode squeezes/stretches just the timeline — name column and fonts stay put, ticks and ruler separators thin out automatically; "=" fits the width in one press, 10%–500% — a control group at the right end of the editor toolbar on desktop, folded into a "🔍 percentage" chip with a popover on phones so the toolbar stays a single row; the horizontal squeeze is carried into editor-image exports by default and can be switched off under Settings → Export), independent UI and code fonts, 100-step undo/redo, all preferences persisted
- **Bilingual UI**: follows your system language by default (Chinese or English), switchable from the globe button in the top bar

👉 Detailed feature guide: [EDITOR.en.md](./EDITOR.en.md).

## Product 2: wavedrom-render Skill

A command-line tool that renders WaveJSON (AI-generated or hand-written) into timing diagrams as SVG / PNG, designed for AI agents and scripts: **no browser, no index.html** — just Node.js (PNG output needs any rasterizer).

- **Modern mode** (default): the same self-drawn style as the web editor — light theme, colored per-signal traces, node arrows, full period/phase/hscale/hbounds support; the geometry is ported line by line from `index.html`
- **Traditional mode**: drives the official WaveDrom v3.5.0 engine directly, producing the official black-and-white style with the default / narrow skins
- **Embeddable fonts**: optionally downloads LXGW WenKai, subsets it per character and embeds it in the SVG via `@font-face` — self-contained, only a few hundred KB
- **Interoperates with the web editor**: exported SVG/PNG embed WaveJSON metadata (without affecting display); open them in wavedrom-gui to restore and keep editing; `--no-meta` turns this off. Exports also carry an **export-source marker** (modern → `skill-modern`, traditional → `wavedrom`) that the VS Code extension uses to pick the matching renderer on write-back
- **Built-in generation guide**: SKILL.md includes a "WaveJSON generation guide" (hold rules, no data-frame characters on single-bit lanes, basic syntax cheat sheet) so an AI can produce well-formed code

```bash
cd SKILL/wavedrom-render
node render.js wave.json                                            # modern mode PNG
node render.js wave.json --mode traditional --skin narrow --format svg   # traditional mode SVG
```

👉 Full usage and the "WaveJSON generation guide": [SKILL/wavedrom-render/SKILL.md](./SKILL/wavedrom-render/SKILL.md) (Chinese).

## Product 3: VS Code extension (beta)

> 🧪 **A beta build is published — testing and feedback welcome.** Download the latest `wavedrom-gui-vscode.vsix` from [Releases](https://cnb.cool/linshi-2026/wavedrom-gui/-/releases) and install it via the command palette's "Extensions: Install from VSIX..." in VS Code / VSCodium; or build it locally with `cd vscode && npx @vscode/vsce package`. It is still iterating quickly, so behaviour may change — issues are welcome.

Brings wavedrom-gui into VS Code: render ```` ```wavedrom ```` code blocks (modern theme) and images with embedded WaveJSON (shown as-is, keeping their exported style) right inside the built-in Markdown preview, jump into the visual editor, and write the result back to the source file.

- **Preview rendering**: turns wavedrom code blocks into waveform diagrams in the Markdown preview (redrawn with the modern renderer), while SVG/PNG images with embedded WaveJSON are **shown as-is** (not redrawn from their metadata, so they keep the theme and colors they were exported with); **right-click the diagram → "编辑波形"** opens the editor — it works under the default *Strict* preview security level with **no security setting to relax** (the `wavedrom-gui.previewEditAffordance` setting switches to a top-right pencil button or click-the-diagram instead)
- **Source and Explorer entry points**: every wavedrom code block gets two CodeLenses (`Preview` opens a side preview panel, `Edit waveform` opens the editor), and hovering the fence line shows an inline preview; any PNG / SVG can be opened from the Explorer context menu ("Open with WaveDrom-Gui Editor") — **not limited to images referenced in Markdown**, and the embedded WaveJSON is probed first (a plain warning is shown for other images)
- **Visual editing, written back**: the editor reuses `index.html`; **saving is manual by default** — edits pile up in the panel until you click the save icon in its tab bar (or press `Ctrl+S` with the panel focused) to write them to the target. The `wavedrom-gui.saveMode` setting can switch back to **automatic live save**, where every change is written as it happens: code blocks take the editor's code display mode (compact / relaxed) for the fence body, while images get their embedded WaveJSON metadata updated first (the UI persists it about 0.4 s after you stop, then the ≤250 ms poll writes it to the file) and their pixels redrawn by the editor (flushed about 1 s after you stop: UI autosave 0.4 s + poll + redraw + 250 ms debounce; or immediately when the panel closes or loses focus); **write-backs keep the original style** (`wavedrom-gui.imageExportTheme`, default `auto`: official render / editor vector rebuild / modern render are each redrawn in kind, so editing rounds never wash the style away)
- **Interoperable with the other two**: same WaveJSON metadata spec and export-source marker, so images exported by the Skill / editor are recognized here, editable, and written back in the same style
- **English / Chinese UI**: texts follow VS Code's display language by default (Chinese is the fallback when it cannot be determined), and the `wavedrom-gui.language` setting can pin either one

👉 See [vscode/README.md](./vscode/README.md) (bilingual — Chinese first, English after). Implementation notes: [vscode/design.md](./vscode/design.md) (Chinese).

## Product 4: kodbox plugin (beta)

> 🧪 **First release — testing and feedback welcome.** Install it by downloading `wavedrom-kodbox-plugin.zip` from [Releases](https://cnb.cool/linshi-2026/wavedrom-gui/-/releases) and extracting it into kodbox's `plugins/` directory (the archive already contains the `wavedrom/` folder and a prebuilt editor), then enable it in the admin panel; or build it from source with `cd kodbox && node scripts/build.js --zip ../wavedrom-kodbox-plugin.zip`. Developed against kodbox 1.69.03 — no core patches, no database, no external dependencies.

The waveform editor inside your own kodbox: timing-diagram files in the drive are **created, opened by double-click and saved back in place** — no download-and-reupload round trip.

- **Three file types**: `.wave` (WaveJSON source), `.wave.svg` and `.wave.png` (the image *is* the source) — the embedded WaveJSON is decoded for editing and, on save, the picture is redrawn **in the style it was exported with**, so repeated edits never wash the style out and never degrade it
- **Create and go**: the file list's "New" menu offers timing-diagram entries for all three kinds; the two image kinds start as an empty file and the editor immediately renders a valid starter diagram into it
- **Plain images untouched**: `.wave.png` / `.wave.svg` are matched on the whole filename, so ordinary `.png` / `.svg` still open in the image viewer; claiming, open mode (inline / dialog / new window), auto-save, extra extensions and priority are all admin settings
- **Saving and permissions**: toolbar Save or `Ctrl+S`, with a status readout (loading / unsaved changes / saved); write-back honours kodbox's own write permission (read-only users get a disabled button), and the plugin's save endpoint validates the extension whitelist against the server-side filename, the content shape (PNG signature, `<svg` marker) and the CSRF token — with a same-origin fallback — so it can't become an arbitrary file write
- **Interoperable with the other three**: same WaveJSON metadata spec and export-source marker, so images from the Skill / web editor / VS Code extension are recognized, editable and written back in the same style

👉 Install, settings, security notes and troubleshooting: [kodbox/README.md](./kodbox/README.md) (Chinese).

## Technical notes

- Embeds the official [WaveDrom](https://wavedrom.com/) v3.5.0 renderer with the default/narrow skins (sourced from wavedrom.com)
- The editor's mini waveforms are self-drawn SVG; the generation logic follows the official sources (`gen-wave-brick.js` etc.): paired state transitions, half-cycle transition marks, level-clock half-brick fusion (xclude table), `.`/`|` repeaters, period/phase/hscale scaling — all per official semantics
- Exported images embed WaveJSON metadata: SVG `<metadata>` / PNG `iTXt` text chunk (pure JS, zero dependencies, hand-written CRC32); import sniffs the file header and reads it back automatically, without affecting how the image displays. They also store an **export-source marker** (`data-export` attribute / `WaveDromGui` iTXt keyword) so importers can redraw in the same style
- Fonts: UI and data/code fonts can independently use system or online families. Online fonts paint with a system fallback first and switch only after a successful load; failures can be retried. UI size is 11–18px and data size 12–22px. **Official-render** SVG/PNG exports always use the light original palette and are independent of UI font, size and theme, while **editor vector-rebuild** exports follow the current theme background, font and size (what you see is what you get)

## Versioning and releases

Release tags follow `vYYMMDD.N`:

- `YYMMDD`: release date; for example, `261129` means 2026-11-29.
- `N`: release number for that day, starting at `0` and incrementing by `1` for each additional release on the same day.

For example, the first release on a day is `v261129.0`, and the second is `v261129.1`. Pushing a tag triggers the CNB release pipeline.

## Credits

- [WaveDrom](https://wavedrom.com/) — the official rendering engine, skins and examples
- [LXGW WenKai](https://github.com/lxgw/LxgwWenKai) — default UI and code font
- [npmmirror](https://npmmirror.com/) — font CDN slices
- The entire codebase was written in collaboration with AI: GLM-5.3-flash, Qwen3.8-max, deepseek-v4-flash-exp, mimo-v25-pro, claude-opus-4.8

## Contact & support

Follow me on Xiaohongshu (RED):
![Xiaohongshu](./images/xhs.png)

If you find it useful, a WeChat tip is welcome — but the tool is free and open source either way. Enjoy!

![WeChat tip](./images/wxzsm.png)
