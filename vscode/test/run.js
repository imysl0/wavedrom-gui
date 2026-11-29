'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

/* 换行归一：Windows 检出（autocrlf）会把源文件变成 CRLF，而下面不少断言用带 \n 的正则
   提取函数体 / 围栏；读文本统一归一成 LF，让断言只看内容、不看检出时的换行风格
   （Buffer 二进制读不受影响；CRLF 写回用例走内存文档里的字面 \r\n，同样不受影响）。 */
const _readFileSync = fs.readFileSync.bind(fs);
fs.readFileSync = (p, enc) => {
  const v = _readFileSync(p, enc);
  return typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v;
};

/* ---- 内存文档 + WorkspaceEdit：让 saveBack 能在纯 Node 下跑完整写回 ---- */
const fakeDocs = new Map(); // fsPath -> { text }
function posAt(text, off) {
  let line = 0, lineStart = 0;
  for (let i = 0; i < off && i < text.length; i++) if (text.charCodeAt(i) === 10) { line++; lineStart = i + 1; }
  return { line, character: off - lineStart };
}
function offAt(text, pos) {
  let line = 0, off = 0;
  while (line < pos.line) {
    const nl = text.indexOf('\n', off);
    if (nl < 0) return text.length;
    off = nl + 1; line++;
  }
  return Math.min(off + pos.character, text.length);
}

/* ---- 伪 vscode 模块，让 extension.js 可在纯 Node 环境加载 ---- */
const fakeConfig = {}; // 单测里临时改设置用；键不存在时走扩展自己的默认值
const fakeCommands = []; // 记录 executeCommand 的调用
const contextKeys = {}; // executeCommand('setContext', key, value) 落下的上下文键（标题栏按钮可用态）
const savedDocs = []; // doc.save() 被调过的文档路径（手动档「顺手保存文件」）
let fakeWarnResult = null; // showWarningMessage 的返回值（测试里设成要点的那个按钮标签）
const fakePanels = []; // 记录 createWebviewPanel 的入参
const fakeMessages = []; // 记录 showWarningMessage / showErrorMessage
const statusMessages = []; // 记录 setStatusBarMessage（图片像素落盘的提示时机）
let fakeNewPanelActive = true; // 新建面板是否立即成为活动编辑器（用于测「始终没拿到焦点」）
let fakeUriHandler = null; // registerUriHandler 注册进来的处理器
let fakeConfigChangeHandler = null; // onDidChangeConfiguration 注册进来的处理器（改设置后的联动）
let fakeCodeLensProvider = null;
let fakeCodeLensSelector = null;
let fakeHoverProvider = null;
let fakeSaveDialogOpts = null; // 最近一次 showSaveDialog 的入参（defaultUri / filters）
let fakeSaveDialogResult = null; // showSaveDialog 的返回值（测试用例里设置）
const fakeRegisteredCommands = {}; // id -> handler
const fakeVscode = {
  Uri: { parse: s => ({ fsPath: s, scheme: 'file' }), file: s => ({ fsPath: s, scheme: 'file' }) },
  Range: class { constructor(start, end) { this.start = start; this.end = end; this.line = start; } },
  CodeLens: class { constructor(range, command) { this.range = range; this.command = command; } },
  WorkspaceEdit: class { replace(uri, range, text) { this._uri = uri; this._range = range; this._text = text; } },
  ViewColumn: { Active: -1, Beside: -2 },
  env: { uriScheme: 'vscodium', language: 'en' },
  window: {
    showErrorMessage(m) { fakeMessages.push(['error', m]); },
    showWarningMessage(m, ...items) { fakeMessages.push(['warn', m, items]); return Promise.resolve(fakeWarnResult); },
    showInformationMessage(m) { fakeMessages.push(['info', m]); },
    setStatusBarMessage(m) { statusMessages.push(m); },
    showQuickPick: async p => p[0],
    showSaveDialog: async opts => {
      fakeSaveDialogOpts = opts;
      return fakeSaveDialogResult;
    },
    registerUriHandler(handler) { fakeUriHandler = handler; return { dispose() {} }; },
    createWebviewPanel(viewType, title, column, options) {
      const panel = {
        viewType, title, column, options, active: fakeNewPanelActive, disposed: false, visible: true,
        _disposeCbs: [], _viewStateCbs: [], _posted: [],
        webview: {
          html: '', _onMsg: null,
          onDidReceiveMessage(cb) { this._onMsg = cb; return { dispose() {} }; },
          postMessage(m) { panel._posted.push(m); return Promise.resolve(true); },
        },
        onDidDispose(cb) { this._disposeCbs.push(cb); return { dispose() {} }; },
        onDidChangeViewState(cb) { this._viewStateCbs.push(cb); return { dispose() {} }; },
        fireViewState(visible) { this.visible = visible; this._viewStateCbs.forEach(cb => cb({ webviewPanel: this })); },
        dispose() { this.disposed = true; this._disposeCbs.forEach(cb => cb()); },
      };
      fakePanels.push(panel);
      return panel;
    },
  },
  languages: {
    registerCodeLensProvider(selector, provider) {
      fakeCodeLensSelector = selector;
      fakeCodeLensProvider = provider;
      return { dispose() {} };
    },
    registerHoverProvider(selector, provider) {
      fakeHoverProvider = provider;
      return { dispose() {} };
    },
  },
  MarkdownString: class {
    constructor(value) { this.value = value || ''; this.isTrusted = false; }
    appendMarkdown(s) { this.value += s; }
  },
  Hover: class { constructor(content, range) { this.contents = [content]; this.range = range; } },
  workspace: {
    getConfiguration: () => ({
      get: (key, dflt) => (Object.prototype.hasOwnProperty.call(fakeConfig, key) ? fakeConfig[key] : dflt),
    }),
    onDidChangeConfiguration: h => { fakeConfigChangeHandler = h; return { dispose() {} }; },
    onDidChangeTextDocument: () => ({ dispose() {} }),
    openTextDocument: async p => {
      const rec = fakeDocs.get(p);
      if (!rec) throw new Error('单测未注册的文档: ' + p);
      return {
        uri: { fsPath: p, scheme: 'file' },
        getText: () => rec.text,
        positionAt: off => posAt(rec.text, off),
        /* 真 TextDocument 有 isDirty / save()：手动档提交时「文档本来干净就顺手保存文件」这条
           分支要靠它们跑起来。applyEdit 把干净文档弄脏，save() 再清回去。 */
        get isDirty() { return rec.isDirty === true; },
        save: async () => { rec.isDirty = false; savedDocs.push(p); return true; },
      };
    },
    applyEdit: async we => {
      const rec = fakeDocs.get(we._uri.fsPath);
      const s = offAt(rec.text, we._range.start), e = offAt(rec.text, we._range.end);
      rec.text = rec.text.slice(0, s) + we._text + rec.text.slice(e);
      rec.isDirty = true; // 应用编辑会把干净文档弄脏（与真宿主一致）
      return true;
    },
  },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
  commands: {
    registerCommand: (id, fn) => { fakeRegisteredCommands[id] = fn; return { dispose() {} }; },
    executeCommand: async (cmd, ...args) => {
      /* setContext 只记键值：fakeCommands 断言的是「有没有把别的编辑器搬走」这类命令，
         标题栏按钮可用态那种后台上下文写入不该混进去 */
      if (cmd === 'setContext') { contextKeys[args[0]] = args[1]; return undefined; }
      fakeCommands.push(cmd);
      return undefined;
    },
  },
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return fakeVscode;
  return origLoad.apply(this, arguments);
};

const meta = require('../lib/meta-embed.js');
const ext = require('../extension.js');
const { probeImagePath, makePlugin, findFence, FENCE_RE, saveBack, withCacheBust } = ext.__test;

let passed = 0;
function ok(cond, label) {
  if (!cond) throw new Error('FAIL: ' + label);
  passed++;
  console.log('  ✓ ' + label);
}

/* ---- 1. 元数据：插入 / 提取 / 替换 ---- */
const skeleton = meta.pngMakeFenceSkeleton();
const json1 = JSON.stringify({ signal: [{ name: 'clk', wave: 'p...' }] });
const json2 = JSON.stringify({ signal: [{ name: '数据·中文 <>&', wave: 'x.1.' }] });

const png1 = meta.pngInsertITXt(skeleton, meta.WD_PNG_KEYWORD, json1);
ok(meta.pngExtractWaveJSON(png1) === json1, 'PNG 插入后可提取');
const png2 = meta.pngReplaceITXt(png1, meta.WD_PNG_KEYWORD, json2);
ok(meta.pngExtractWaveJSON(png2) === json2, 'PNG 替换后提取到新值');
let count = 0, off = 8;
while (off + 8 <= png2.length) {
  const len = png2.readUInt32BE(off);
  const type = png2.toString('latin1', off + 4, off + 8);
  if (type === 'IEND') break;
  if (type === 'iTXt' && png2.toString('latin1', off + 8, off + 8 + meta.WD_PNG_KEYWORD.length) === meta.WD_PNG_KEYWORD) count++;
  off += 12 + len;
}
ok(count === 1, '替换后仅剩一个 WaveJSON 文本块');
ok(meta.pngExtractWaveJSON(skeleton) === null, '无元数据 PNG 提取为 null');
/* ---- 1b. 压缩文本块：外部工具（oxipng 之类）重写元数据后仍要读得回 ----
   曾经的两个坑：iTXt 的压缩标志判反（flag 0 = 未压缩，写成「必须 0」等于解压分支永不进），
   以及 zTXt 根本不在块类型白名单里；另外单块解不开时 return null 会放弃整张图的扫描 */
const zlibT = require('zlib');
const crcT = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return buf => { let r = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) r = t[(r ^ buf[i]) & 0xFF] ^ (r >>> 8); return (r ^ 0xFFFFFFFF) >>> 0; };
})();
function tChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crcT(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function injectBeforeIEND(png, chunks) {
  let off = 8;
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off);
    if (png.toString('latin1', off + 4, off + 8) === 'IEND') break;
    off += 12 + len;
  }
  return Buffer.concat([png.subarray(0, off), ...chunks, png.subarray(off)]);
}
const kwNul = Buffer.from(meta.WD_PNG_KEYWORD + '\0', 'latin1'), nulByte = Buffer.from('\0', 'latin1');
const rawJson = Buffer.from(json1, 'utf8'), defJson = zlibT.deflateSync(rawJson);
const chITxtPlain = tChunk('iTXt', Buffer.concat([kwNul, Buffer.from([0, 0]), nulByte, nulByte, rawJson]));
const chITxtComp = tChunk('iTXt', Buffer.concat([kwNul, Buffer.from([1, 0]), nulByte, nulByte, defJson]));
const chZTxt = tChunk('zTXt', Buffer.concat([kwNul, Buffer.from([0]), defJson]));
const chBroken = tChunk('iTXt', Buffer.concat([kwNul, Buffer.from([1, 0]), nulByte, nulByte, Buffer.from('这不是 zlib 流', 'utf8')]));
ok(meta.pngExtractWaveJSON(injectBeforeIEND(skeleton, [chITxtPlain])) === json1, '未压缩 iTXt 提取');
ok(meta.pngExtractWaveJSON(injectBeforeIEND(skeleton, [chITxtComp])) === json1, '压缩 iTXt（标志 1 + 方法 0）解压提取');
ok(meta.pngExtractWaveJSON(injectBeforeIEND(skeleton, [chZTxt])) === json1, 'zTXt 解压提取');
ok(meta.pngExtractWaveJSON(injectBeforeIEND(skeleton, [chBroken, chITxtComp])) === json1, '坏块在前后有真块：跳过坏块继续扫');
ok(meta.pngExtractWaveJSON(injectBeforeIEND(skeleton, [chBroken])) === null, '只有坏块：返回 null 而不是抛异常');
const dims = meta.pngGetSize(png1);
ok(dims && dims.width === 4 && dims.height === 4, 'pngGetSize 读出 IHDR 尺寸');
ok(meta.pngGetSize(Buffer.from('not a png')) === null, '非 PNG 返回 null');


const svg0 = '<svg xmlns="x" width="1"><rect/></svg>';
const svg1 = meta.svgWithMeta(svg0, json1);
const svg2 = meta.svgWithMeta(svg1, json2);
ok(meta.svgExtractWaveJSON(svg1) === json1, 'SVG 插入后可提取');
ok(meta.svgExtractWaveJSON(svg2) === json2 && (svg2.match(/data-wavedrom/g) || []).length === 1, 'SVG 重复嵌入自动替换为单个 metadata');
/* 导出来源标记与识别（wavedrom / editor） */
ok(meta.svgDetectExportKind(meta.svgWithMeta(svg0, json1, 'editor')) === 'editor', 'SVG data-export 标记：editor');
ok(meta.svgDetectExportKind(meta.svgWithMeta(svg0, json1, 'wavedrom')) === 'wavedrom', 'SVG data-export 标记：wavedrom');
ok(meta.svgWithMeta(svg0, json1).indexOf('data-export') < 0, '不带 kind 时维持旧格式（与 skill 导出互通）');
ok(meta.svgDetectExportKind('<svg><metadata data-wavedrom="1">eHg=</metadata><g id="waves_0"/></svg>') === 'wavedrom', '无标记旧 SVG：waves_0 指纹判官方渲染');
ok(meta.svgDetectExportKind('<svg xmlns:xlink="u"><metadata data-wavedrom="1">eHg=</metadata></svg>') === 'skill-modern', '无标记旧 SVG：xlink/style 归现代模式 skill 导出');
ok(meta.svgDetectExportKind('<svg data-editor-export="1"><metadata data-wavedrom="1">eHg=</metadata></svg>') === 'editor', '无标记旧 SVG：根元素 data-editor-export 指纹判编辑区');
ok(meta.svgDetectExportKind('<svg><metadata data-wavedrom="1">eHg=</metadata><rect/></svg>') === 'editor', '无标记旧 SVG：无任何官方特征判编辑区导出');
ok(meta.svgDetectExportKind(meta.svgWithMeta(svg0, json1, 'skill-modern')) === 'skill-modern', 'SVG data-export 标记：skill-modern');
const pngSm = meta.pngInsertITXt(png1, meta.WD_EXPORT_KEYWORD, 'export=skill-modern');
ok(meta.pngDetectExportKind(pngSm) === 'skill-modern', 'PNG WaveDromGui 标记：skill-modern');
const pngMark = meta.pngInsertITXt(meta.pngInsertITXt(skeleton, meta.WD_PNG_KEYWORD, json1), meta.WD_EXPORT_KEYWORD, 'export=editor');
ok(meta.pngDetectExportKind(pngMark) === 'editor', 'PNG WaveDromGui iTXt 标记可识别');
ok(meta.pngDetectExportKind(png1) === null, '无标记 PNG 返回 null（调用侧按 skill-modern 兜底）');
ok(meta.svgDetectExportKind('<svg/>') === 'skill-modern' && meta.svgDetectExportKind('<svg><metadata></metadata></svg>') === 'skill-modern', '标记与指纹全失败时兜底 skill-modern（无 WaveJSON 元数据等不可判定输入）');
const pngReplaced = meta.pngReplaceITXt(pngMark, meta.WD_PNG_KEYWORD, json2);


/* ---- 2. probeImagePath ---- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wdvscode-'));
fs.writeFileSync(path.join(tmp, 'wave.png'), png2);
fs.writeFileSync(path.join(tmp, 'plain.png'), skeleton);
fs.writeFileSync(path.join(tmp, 'wave.svg'), svg2);

const docFs = path.join(tmp, 'doc.md'); // 探测以文档所在目录解析相对路径
const probe1 = probeImagePath(docFs, './wave.png');
ok(probe1 && probe1.text === json2, '相对路径探测 PNG 元数据');
ok(probeImagePath(docFs, './plain.png') === null, '无元数据图片返回 null');
ok(probeImagePath(docFs, 'https://a.com/x.png') === null, '跳过 http 图片');
ok(probeImagePath(docFs, './nofile.png') === null, '不存在的文件返回 null');
const probeSvg = probeImagePath(docFs, 'wave.svg');
ok(probeSvg && probeSvg.text === json2, 'SVG 探测');
ok(probe1 && Number.isFinite(probe1.mtimeMs) && probe1.mtimeMs > 0, 'PNG 探测返回文件 mtimeMs（供预览缓存破除用）');

/* ---- 2b. withCacheBust（预览刷新破缓存的 URL 版本参数） ---- */
ok(withCacheBust('./a.png', 12345.6) === './a.png?wdv=12346', '无查询串时追加 ?wdv=<四舍五入 mtime>');
ok(withCacheBust('./a.png?wdv=1', 999) === './a.png?wdv=1', '已有 wdv= 时幂等、不重复追加');
ok(withCacheBust('./a.png?x=1', 50) === './a.png?x=1&wdv=50', '已有查询串用 & 追加');
ok(withCacheBust('./a.png#frag', 7) === './a.png?wdv=7#frag', '保留结尾 #fragment');
ok(withCacheBust('', 7) === '', '空 src 原样返回');

/* ---- 3. findFence（写回定位） ---- */
const mdText = '# t\n\n```wavedrom\n{"signal":[{}]}\n```\n\ntext\n\n```wavedrom\n{"signal":[{"name":"b","wave":"1."}]}\n```\n';
const second = '{"signal":[{"name":"b","wave":"1."}]}';
const hit = findFence(mdText, [second]);
ok(hit && hit[1].trim() === second, '按内容定位到第二个代码块');
ok(findFence(mdText, ['不存在的']) === null, '匹配不到返回 null');
FENCE_RE.lastIndex = 0;
ok(mdText.match(FENCE_RE).length >= 1, 'FENCE_RE 可用');

/* 3b. 标题里的 ```wavedrom 不得被误认成围栏开头（回归：曾导致写回错位） */
const trapMd = '## 标题（```wavedrom 围栏）\n\n```wavedrom\n{"signal":[{}]}\n```\n';
const trapHit = findFence(trapMd, ['{"signal":[{}]}']);
ok(trapHit && trapHit[1].trim() === '{"signal":[{}]}', '行首锚定：标题内反引号不再干扰围栏定位');
ok((trapMd.match(FENCE_RE) || []).length === 1, '锚定后仅匹配真实围栏');

/* ---- 4. markdown-it 集成（插件 + 真实 env） ---- */
(async function main() {
  const MarkdownIt = require('markdown-it');
  const ctx = {
    subscriptions: [],
    extensionUri: { fsPath: path.join(__dirname, '..') },
    extension: { id: 'wavedrom-gui.wavedrom-gui-vscode' },
  };
  const api = await require('../extension.js').activate(ctx);
  const md = api.extendMarkdownIt(new MarkdownIt({ html: false }));
  ok(typeof md.render === 'function', 'extendMarkdownIt 返回正常');

  const docMd = path.join(tmp, 'doc.md');
  const jsonSrc = '{ "signal": [ { "name": "clk", "wave": "p..." } ] }';
  fs.writeFileSync(path.join(tmp, 'embedded.png'), png2);
  const env = { currentDocument: { fsPath: docMd } };

  const htmlFence = md.render('```wavedrom\n' + jsonSrc + '\n```\n', env);
  ok(htmlFence.includes('class="wavedrom-block"'), 'fence 渲染为 wavedrom 块');
  const mF = /data-json="([^"]+)"/.exec(htmlFence);
  ok(mF && Buffer.from(mF[1], 'base64').toString('utf8') === jsonSrc, 'fence JSON 完整携带');

  /* ---- 4a. 预览 → 扩展改走产品 scheme 深链接（不再用回环 http 信标） ---- */
  const uriF = /data-edit-uri="([^"]+)"/.exec(htmlFence);
  ok(uriF, 'fence 携带 data-edit-uri');
  const parsedUri = new URL(uriF[1]);
  ok(parsedUri.protocol === 'vscodium:' && parsedUri.host === 'wavedrom-gui.wavedrom-gui-vscode', '深链接用产品 scheme（vscode.env.uriScheme）与扩展 id 作 authority');
  ok(parsedUri.pathname === '/edit' && /^[0-9a-f]{12}$/.test(parsedUri.searchParams.get('k') || ''), '深链接指向 /edit 且带不透明键 k');
  ok(!/data-port|data-token|data-doc=/.test(htmlFence), '渲染结果里不再有回环桥的端口/token/文档路径');

  /* ---- 4b. 编辑入口形式设置（wavedrom-gui.previewEditAffordance，默认 menu） ---- */
  const { editAffordance } = ext.__test;
  ok(/data-edit-mode="menu"/.test(htmlFence), '默认入口形式为 menu（右键菜单，不加可见入口）');
  fakeConfig.previewEditAffordance = 'block';
  ok(editAffordance() === 'block', '设置为 block 时读到 block');
  const htmlBlockMode = md.render('```wavedrom\n' + jsonSrc + '\n```\n', env);
  ok(/data-edit-mode="block"/.test(htmlBlockMode), 'block 设置写进渲染结果（点波形即编辑）');
  fakeConfig.previewEditAffordance = 'button';
  ok(/data-edit-mode="button"/.test(md.render('```wavedrom\n' + jsonSrc + '\n```\n', env)), 'button 设置写进渲染结果（右上角铅笔按钮）');
  fakeConfig.previewEditAffordance = '不认识的取值';
  ok(editAffordance() === 'menu' && /data-edit-mode="menu"/.test(md.render('```wavedrom\n' + jsonSrc + '\n```\n', env)), '取值非法时回退 menu');
  delete fakeConfig.previewEditAffordance;
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const prop = pkg.contributes.configuration.properties['wavedrom-gui.previewEditAffordance'];
  ok(prop && prop.default === 'menu' && prop.enum.join(',') === 'menu,button,block', 'package.json 声明了该设置，默认 menu、可选 menu/button/block');

  const htmlImg = md.render('![波形](./embedded.png)\n', env);
  ok(htmlImg.includes('data-wd="image"'), '带元数据图片被识别包装');
  ok(/data-edit-mode="menu"/.test(htmlImg), '图片块同样携带入口形式设置');
  ok(/data-edit-uri="vscodium:\/\/wavedrom-gui\.wavedrom-gui-vscode\/edit\?k=[0-9a-f]{12}"/.test(htmlImg), '图片块同样携带深链接');
  ok(!/data-json=/.test(htmlImg), '图片块不再携带 data-json（预览显示原图，不再拿元数据重绘）');
  ok(/<img[^>]*src="\.\/embedded\.png\?wdv=\d+"/.test(htmlImg), '图片 src 追加随 mtime 的缓存破除参数，写回后刷新能拿到新图');
  ok(/<img[^>]*src="\.\/embedded\.png\?wdv=\d+"[^>]*alt="波形"/.test(htmlImg), '原图 <img> 保留在包装块内（显示图片本身）');

  /* ---- 4c. URI 处理器：深链接回来落到正确的编辑目标 ---- */
  const { editTargets, handleUri } = ext.__test;
  ok(typeof fakeUriHandler === 'object' && typeof fakeUriHandler.handleUri === 'function', 'activate 注册了 URI 处理器');
  /* 真机上扩展收到的是 vscode.Uri，关键字段是 path 与不带 ? 的 query */
  const uriOf = s => { const u = new URL(s); return { scheme: u.protocol.replace(':', ''), authority: u.host, path: u.pathname, query: u.search.replace(/^\?/, '') }; };
  const kFence = parsedUri.searchParams.get('k');
  ok(editTargets.get(kFence) && editTargets.get(kFence).docPath === docMd, '渲染时登记的 k 指向该文档');

  fakePanels.length = 0; fakeMessages.length = 0;
  fakeUriHandler.handleUri(uriOf(uriF[1]));
  ok(fakePanels.length === 1 && fakePanels[0].title.includes('doc.md'), '深链接命中：打开对应文件的可视化编辑器');

  fakePanels.length = 0; fakeMessages.length = 0;
  fakeUriHandler.handleUri(uriOf('vscodium://wavedrom-gui.wavedrom-gui-vscode/edit?k=deadbeef0123'));
  ok(fakePanels.length === 0 && /stale/.test(fakeMessages[0][1] || ''), 'k 不在注册表（预览过期 / 构造的链接）时只提示、不打开');

  fakePanels.length = 0; fakeMessages.length = 0;
  fakeUriHandler.handleUri(uriOf('vscodium://wavedrom-gui.wavedrom-gui-vscode/other?k=' + kFence));
  ok(fakePanels.length === 0 && fakeMessages.length === 0, '其它 path 一律忽略');
  fakeUriHandler.handleUri(uriOf('vscodium://wavedrom-gui.wavedrom-gui-vscode/edit'));
  ok(fakePanels.length === 0 && /stale/.test(fakeMessages[fakeMessages.length - 1][1] || ''), '缺少 k 时只提示、不打开');

  /* ---- 4d. 预览右键菜单「编辑波形」（webview/context，CSP-clean） ---- */
  const editFromPreview = fakeRegisteredCommands['wavedrom-gui.editFromPreview'];
  ok(typeof editFromPreview === 'function', 'activate 注册了右键菜单用的命令');
  const menuItem = pkg.contributes.menus['webview/context'][0];
  ok(menuItem.command === 'wavedrom-gui.editFromPreview' && /webviewSection == 'wavedrom'/.test(menuItem.when), '贡献了 webview/context 菜单项，条件是我们的块');
  ok(/webviewId == 'markdown\.preview'/.test(menuItem.when), '菜单项限定在内置 Markdown 预览里');
  ok(pkg.contributes.menus.commandPalette.some(m => m.command === 'wavedrom-gui.editFromPreview' && m.when === 'false'), '该命令不进命令面板');

  fakePanels.length = 0; fakeMessages.length = 0;
  editFromPreview({ webviewSection: 'wavedrom', k: kFence });   // 扩展收到的正是 data-vscode-context 的 JSON
  ok(fakePanels.length === 1 && fakePanels[0].title.includes('doc.md'), '右键菜单：命中 k 时打开对应文件的编辑器');
  fakePanels.length = 0; fakeMessages.length = 0;
  editFromPreview({ webviewSection: 'wavedrom', k: 'nope' });
  ok(fakePanels.length === 0 && /stale/.test(fakeMessages[0][1] || ''), '右键菜单：k 过期时只提示、不打开');
  fakePanels.length = 0; fakeMessages.length = 0;
  editFromPreview(undefined);
  ok(fakePanels.length === 0 && fakeMessages.length === 1, '右键菜单：上下文缺失时也只提示');

  const htmlPlain = md.render('![普通](./plain.png)\n', env);
  ok(!htmlPlain.includes('wavedrom-block'), '普通图片不被包装');

  const htmlJson = md.render('```json\n{"a":1}\n```\n', env);
  ok(!htmlJson.includes('wavedrom-block'), '普通 json 围栏不拦截');

  /* ---- 5. saveBack 写回（回归：闭合围栏粘连 / 重复块定位 / 大小写 / CRLF） ---- */
  const A = '{\n  "signal": [\n    { "name": "clk", "wave": "p..." }\n  ]\n}';
  const B = '{\n  "signal": [\n    { "name": "dat", "wave": "x.1." }\n  ]\n}';
  const A2 = '{"signal":[{"name":"clk","wave":"p......."}]}';
  const mdPath = path.join(tmp, 'writeback.md');
  const setDoc = t => { fakeDocs.set(mdPath, { text: t }); return t; };
  const getDoc = () => fakeDocs.get(mdPath).text;
  const fenceCount = t => { FENCE_RE.lastIndex = 0; return (t.match(FENCE_RE) || []).length; };
  const firstFenceBody = t => { FENCE_RE.lastIndex = 0; const m = FENCE_RE.exec(t); return m ? m[1].trim() : null; };

  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n\n正文\n\n```wavedrom\n' + B + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2);
  ok(fenceCount(getDoc()) === 2, '写回后仍是 2 个可闭合的 wavedrom 围栏块');
  ok(getDoc().includes('正文') && getDoc().includes(B), '写回未吞掉正文与后续代码块');
  let parsed = null;
  try { parsed = JSON.parse(firstFenceBody(getDoc())); } catch (e) { /* 留作断言失败 */ }
  ok(parsed && parsed.signal[0].wave === 'p.......', '写回后块内容是可解析的新 JSON');
  ok(/^ {0,3}```[ \t]*$/m.test(getDoc()), '闭合围栏独占一行（不再粘在 JSON 末行）');

  /* 5b. 内容相同的两个块：靠行号写到第二个，第一个不动 */
  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n\n中间\n\n```wavedrom\n' + A + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 12 }, A2);
  ok(getDoc().indexOf('p.......') > getDoc().indexOf('中间'), '重复内容块：改动落在第二个块');
  ok(getDoc().indexOf('p.......') === getDoc().lastIndexOf('p.......'), '重复内容块：第一个块保持不变');

  /* 5c. 大写围栏（预览认、旧版写回不认） */
  setDoc('# t\n\n```WaveDrom\n' + A + '\n```\n');
  ok(findFence(getDoc(), [A]) !== null, '大写 ```WaveDrom 也能定位');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2);
  ok(fenceCount(getDoc()) === 1 && getDoc().includes('p.......'), '大写围栏写回后仍闭合');

  /* 5d. CRLF 文件：换行风格保持，且围栏仍闭合 */
  setDoc('# t\r\n\r\n```wavedrom\r\n' + A.replace(/\n/g, '\r\n') + '\r\n```\r\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2);
  ok(!/(^|[^\r])\n/.test(getDoc()), 'CRLF 文件写回后不混入裸 LF');
  ok(fenceCount(getDoc()) === 1, 'CRLF 写回后围栏仍闭合');

  /* 5e. 空代码块：内容插到围栏内，闭合围栏保持独立行 */
  setDoc('# t\n\n```wavedrom\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: '', line: 2 }, A2);
  ok(fenceCount(getDoc()) === 1 && getDoc().includes('p.......'), '空代码块写回后内容在围栏内且仍闭合');

  /* 5f. 定位失败时先问用户，不再自动改写唯一候选 */
  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n');
  let asked = 0;
  const origPick = fakeVscode.window.showQuickPick;
  fakeVscode.window.showQuickPick = async () => { asked++; return undefined; }; // 用户取消
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: '完全对不上的内容', line: undefined }, A2);
  fakeVscode.window.showQuickPick = origPick;
  ok(asked === 1 && getDoc().includes(A), '定位失败时先询问用户，取消则不写回');

  /* 5g. FENCE_RE 的分块与 markdown-it 一致（粘连残骸下也不能停在下一块的开头围栏） */
  const glued = '```wavedrom\n' + A + '```\n\n正文\n\n```wavedrom\n' + B + '\n```\n';
  const mdFenceCount = t => new MarkdownIt({ html: false }).parse(t, {})
    .filter(tk => tk.type === 'fence' && /^wave(?:drom|json)\b/i.test((tk.info || '').trim())).length;
  ok(fenceCount(glued) === mdFenceCount(glued), '粘连文档下 FENCE_RE 分块数与 markdown-it 一致');
  ok(fenceCount('# t\n\n```wavedrom\n' + A + '\n```\n\n```wavedrom\n' + B + '\n```\n') === mdFenceCount('# t\n\n```wavedrom\n' + A + '\n```\n\n```wavedrom\n' + B + '\n```\n'), '正常文档下 FENCE_RE 分块数与 markdown-it 一致');

  /* 5i. 波浪线围栏：markdown-it 同样产出 fence token、预览同样给编辑入口，写回必须定位得到
     （旧版只认反引号，预览里能编辑、写回永远「找不到代码块」） */
  setDoc('# t\n\n~~~wavedrom\n' + A + '\n~~~\n\n正文\n\n~~~wavedrom\n' + B + '\n~~~\n');
  ok(fenceCount(getDoc()) === 2 && mdFenceCount(getDoc()) === 2, '波浪线围栏分块数与 markdown-it 一致');
  ok(firstFenceBody(getDoc()) === A, '波浪线围栏正文捕获正确');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2);
  ok(fenceCount(getDoc()) === 2 && getDoc().includes('p.......') && getDoc().includes('正文'), '波浪线围栏写回后仍闭合、不吞正文');

  /* ---- 5h. 写回文本跟随编辑器显示模式（紧凑模式不再被强制展开成 2 空格缩进） ---- */
  const { writeText } = ext.__test;
  const compactText = '{\n  "signal": [\n    { "name": "clk", "wave": "p......." }\n  ]\n}';
  const prettyText = JSON.stringify(JSON.parse(A2), null, 2);
  ok(compactText !== prettyText, '用例前提：紧凑文本与默认缩进不同');

  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2, compactText);
  ok(firstFenceBody(getDoc()) === compactText, '紧凑模式：写回内容按显示文本原样保留，不被展开');
  ok(fenceCount(getDoc()) === 1 && getDoc().includes('clk'), '紧凑模式：写回后围栏仍闭合且内容正确');

  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2);
  ok(firstFenceBody(getDoc()) === prettyText, '未提供显示文本时退回默认 2 空格缩进');

  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2, '{"signal":[{"name":"与状态不符"}]}');
  ok(firstFenceBody(getDoc()) === prettyText, '显示文本与状态 JSON 不一致时退回默认缩进（不写坏内容）');
  ok(firstFenceBody(getDoc()).includes('p.......'), '退回默认缩进时写的仍是新状态');

  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2, '这不是 JSON');
  ok(firstFenceBody(getDoc()) === prettyText, '显示文本不可解析时退回默认缩进');

  ok(writeText(A2, compactText) === compactText, 'writeText：显示文本与状态等价时采用显示文本');

  setDoc('# t\r\n\r\n```wavedrom\r\n' + A.replace(/\n/g, '\r\n') + '\r\n```\r\n');
  await saveBack({ kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A2, compactText);
  ok(firstFenceBody(getDoc()) === compactText.replace(/\n/g, '\r\n'), 'CRLF 文件：紧凑文本按文件换行风格写回');
  ok(!/(^|[^\r])\n/.test(getDoc()), 'CRLF 文件：紧凑写回后不混入裸 LF');

  /* ---- 6. 编辑器面板：每个编辑目标独立的自动保存键（避免两个面板互相串写） ---- */
  const { buildEditorHtml, panelDocKey } = ext.__test;
  const tgtA = { kind: 'fence', docPath: '/tmp/x.md', fenceRaw: A, line: 2 };
  const tgtB = { kind: 'fence', docPath: '/tmp/x.md', fenceRaw: B, line: 12 };
  const keyA = panelDocKey(tgtA), keyB = panelDocKey(tgtB);
  const h1 = buildEditorHtml('{"signal":[]}', keyA);
  ok(/^wdgui-doc-v1:/.test(keyA) && keyA !== keyB, '同一文件不同代码块派生出不同的保存键');
  ok(panelDocKey(Object.assign({}, tgtA)) === keyA, '同一目标重复打开复用同一个键（不无限累积）');
  ok(!/localStorage\.(get|set)Item\('wdgui-doc-v1'\)/.test(h1), '注入的 index.html 不再读写共享键');
  ok(h1.includes(keyA) && /var KEY = /.test(h1), '轮询脚本使用该面板自己的键');
  ok(/location\.hash = "%7B%22signal/.test(h1), '初始文档仍经 location.hash 注入');
  ok(/window\.wdFormatDoc/.test(h1) && /postMessage\(\{ type: 'save', json: v, text: displayText\(v\) \}\)/.test(h1), '轮询脚本随文档带上显示模式的写回文本');
  ok(/try \{ JSON\.parse\(v\); \} catch \(e\) \{ return; \}/.test(h1), '写回文本丢失时不会连带丢掉 JSON 校验');

  /* ---- 6b. 界面钩子 × 轮询脚本对接：文档一变，消息文本即为当前显示模式的风格 ---- */
  const vm = require('vm');
  const editorSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const hookSrc = editorSrc.slice(editorSrc.indexOf('let codeCompact'), editorSrc.indexOf('function renderCode('));
  const pollerSrc = /\(function \(\) \{\s*var vs = acquireVsCodeApi\(\);[\s\S]*?\}\)\(\);/.exec(h1);
  ok(pollerSrc, '能从面板 HTML 中取出轮询脚本');

  const openDoc = JSON.parse(A2);
  /* 带 data 数组的通道：紧凑模式下整条单行，舒缓模式下会展开——刚好区分两种模式 */
  const nextDoc = {
    signal: [{ name: 'clk', wave: 'p....' }, { name: 'bus', wave: 'x.=..', data: ['hdr', '1', '2', '3'] }],
  };
  /* 按指定显示模式跑一遍真实轮询脚本：armed() 模拟面板打开，tick() 模拟一次改动 */
  const runPoller = mode => {
    const store = { 'wdgui-code-compact': mode };
    let armed = null, tick = null;
    const posted = [];
    const listeners = {};
    const timers = [];          // 除 1200ms 武装定时器以外的 setTimeout（胶囊那 3 秒收起就算在这里）
    const liveRef = { doc: nextDoc };  // 模拟编辑器的实时文档：buildJSON 每次都读它
    /* style 得按真 DOM 的语义来：整条 cssText 赋值会把已有属性全冲掉。先前这里是个普通对象，
       「赋完 cssText 又把 display 清成空串」这种写法在测试里照样绿，真浏览器里胶囊却退回块级、
       gap 失效——所以这里补一个会解析 cssText 的代理，样式行为对齐浏览器。 */
    const mkStyle = () => {
      const p = {};
      const apply = v => {
        for (const k of Object.keys(p)) delete p[k];
        String(v).split(';').forEach(s => {
          const i = s.indexOf(':');
          if (i > 0) p[s.slice(0, i).trim().replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = s.slice(i + 1).trim();
        });
      };
      return new Proxy(p, {
        get: (t, k) => (k === 'cssText' ? Object.keys(t).map(x => x + ':' + t[x]).join(';')
          : (typeof k === 'string' && !(k in t) ? '' : t[k])),
        set: (t, k, v) => { if (k === 'cssText') apply(v); else t[k] = v; return true; },
      });
    };
    /* parentNode 与两个宽度是给 pillFit 量位置用的：内容宽按「可见子元素的 offsetWidth 之和
       加 gap」近似，弹性区实宽由用例直接改 clientWidth，这样极窄面板的两级降级也能在单测里跑到 */
    const mkEl = () => ({ style: mkStyle(), children: [], handlers: {}, textContent: '',
      parentNode: null, clientWidth: 1e5, offsetWidth: 0, pad: 0,
      get scrollWidth() {
        let w = this.pad;
        this.children.forEach(c => { if (c.style.display !== 'none') w += c.offsetWidth + 8; });
        return w;
      },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
      fire(type) { (this.handlers[type] || []).forEach(fn => fn()); } });
    const spacer = mkEl(); // .topbar .spacer：保存状态胶囊就挂在这条空的弹性区里
    const doc = {
      querySelector: sel => (sel === '.topbar .spacer' ? spacer : null),
      createElement: mkEl,
    };
    const sandbox = {
      window: { addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); } },
      document: doc,
      JSON, encodeURIComponent, decodeURIComponent, console,
      location: { hash: '' },
      /* index.html 的存储读写已统一走安全助手，沙箱里接到同一 store 上 */
      tryGet: k => (k in store ? store[k] : null),
      storeSet: (k, v) => { store[k] = v; },
      localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
      acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) }),
      /* 轮询脚本现在有两类延时定时器（1200ms 武装、3000ms 收起），只能按延时分开收，
         否则后注册的那个会把武装函数覆盖掉；触发与撤销都把它从队列里摘走，更接近真浏览器 */
      setTimeout: (fn, ms) => {
        if (ms === 1200) { armed = fn; return 0; }
        const t = { fn, ms, id: timers.length + 1 };
        timers.push(t);
        return t.id;
      },
      clearTimeout: id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
      setInterval: fn => { tick = fn; return 2; },
      /* 真页面上 buildJSON 就是编辑器的实时状态，胶囊那颗按钮靠它抢在落盘去抖之前取到最新内容 */
      buildJSON: () => liveRef.doc,
    };
    vm.createContext(sandbox);
    vm.runInContext(hookSrc, sandbox);
    vm.runInContext(pollerSrc[0], sandbox);
    if (typeof armed !== 'function' || typeof tick !== 'function') return { posted, ok: false };
    store[keyA] = JSON.stringify(openDoc);
    armed();                                   // 面板打开：记下初始文档，之后不回写
    store[keyA] = JSON.stringify(nextDoc);      // 用户改动
    tick();
    const runTimer = t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); t.fn(); };
    return { posted, ok: true, spacer, listeners, doc, timers, liveRef, runTimer, tick: () => tick() };
  };

  const compactRun = runPoller('1');
  ok(compactRun.ok && compactRun.posted.length === 1 && compactRun.posted[0].type === 'save', '紧凑模式：改动后发出一封保存消息');
  ok(compactRun.posted[0].json === JSON.stringify(nextDoc), '消息仍带原始状态 JSON（供图片元数据与校验使用）');
  ok(compactRun.posted[0].text.split('\n').some(l => /^ +\{ "name": "bus", "wave": "x\.=\.\.", "data": \["hdr", "1", "2", "3"\] \},?$/.test(l)), '紧凑模式：通道对象连 data 保持单行');
  ok(JSON.stringify(JSON.parse(compactRun.posted[0].text)) === JSON.stringify(nextDoc), '紧凑模式：消息文本与状态 JSON 等价');

  const relaxRun = runPoller('0');
  ok(relaxRun.ok && relaxRun.posted.length === 1, '舒缓模式：改动后发出一封保存消息');
  ok(relaxRun.posted[0].text.split('\n').some(l => /^ +"name": "bus",$/.test(l)), '舒缓模式：对象展开为多行（写回风格确实跟随模式）');

  /* 手动档的保存状态胶囊：宿主发三态进来（dirty / saved / idle），界面在顶栏弹性区挂一颗。
     脏态是警示色 + 描边的「保存」按钮，保存态是绿勾、停 3 秒自己收起。话术全由宿主给。 */
  const pillRun = runPoller('1');
  const fireState = m => (pillRun.listeners.message || []).forEach(fn => fn({ data: m }));
  ok(pillRun.listeners && (pillRun.listeners.message || []).length === 1, '轮询脚本监听了宿主发来的消息');
  fireState({ type: 'dirty', on: true }); // 旧协议
  ok(pillRun.spacer.children.length === 0, '旧的 dirty 消息不再被认，界面只认 saveState 三态');
  const DIRTY_MSG = { type: 'saveState', state: 'dirty', text: '有改动没写进文件', btn: '保存' };
  fireState(DIRTY_MSG);
  const pill = pillRun.spacer.children[0];
  ok(pill && pill.children.length === 3, '脏时顶栏挂出胶囊：状态符号 + 文案 + 保存按钮');
  ok(pill.children[0].textContent === '!' && pill.children[1].textContent === '有改动没写进文件', '脏态前缀是 ! 而不是那颗点');
  ok(pill.children[2].textContent === '保存' && pill.children[2].style.display !== 'none',
    '脏态把「保存」按钮露在文案右侧（原先只挂标签栏，实测太隐蔽）');
  ok(/--warn-/.test(pill.style.cssText) && /--warn-/.test(pill.children[2].style.cssText)
    && /background:transparent/.test(pill.children[2].style.cssText), '脏态与按钮都走警示色 token，按钮是描边不是实心');
  /* 回归：cssText 里的 display 不能被随后清成空串——清了就退回块级，图标与文案挤在一起（headless 量到的） */
  ok(pill.style.display === 'inline-flex' && /gap:8px/.test(pill.style.cssText),
    '胶囊是带 gap 的 flex（cssText 里的 display 没被后续清空抹掉）');
  ok(pillRun.spacer.style.display === 'flex' && pillRun.spacer.style.minWidth === '0',
    '胶囊仍挂在不占布局的 .spacer 里，且弹性区允许收缩（不顶开顶栏右侧那排按钮）');
  ok(pill.children[1].style.minWidth === '0' && /flex:none/.test(pill.children[2].style.cssText),
    '窄到放不下时省略的是文案，按钮 flex:none 保住');

  /* 极窄面板的两级降级：文案先让位，连图标 + 按钮都放不下就整颗收起（标签上的 ! 还在） */
  [pill.children[0], pill.children[1], pill.children[2]].forEach((c, i) => { c.offsetWidth = [6, 92, 47][i]; });
  pill.pad = 17;                                   // 左右内边距 11 + 4 加两条 1px 边框
  pillRun.spacer.clientWidth = 90;                 // 弹性区只剩 90px：图标 + 按钮要 86px
  fireState(DIRTY_MSG);
  ok(pill.children[1].style.display === 'none' && pill.style.display === 'inline-flex',
    '放不下文案时省略号都不够，直接收掉文案，只留图标 + 按钮');
  pillRun.spacer.clientWidth = 60;                 // 连图标 + 按钮都塞不进去
  fireState(DIRTY_MSG);
  ok(pill.style.display === 'none' && pill.children[1].style.display === '',
    '连图标 + 按钮都放不下时整颗收起（文案恢复待用，状态仍由标签前缀 ! 承担）');
  pillRun.spacer.clientWidth = 1e5;
  fireState(DIRTY_MSG);
  ok(pill.style.display === 'inline-flex' && pill.children[2].style.display === '',
    '位置又够了：同一颗胶囊回来，按钮重新露出');

  /* 那颗按钮：就地取编辑器实时文档，连 commit 一起发一封，不等 400ms 落盘去抖 + 250ms 轮询 */
  pillRun.liveRef.doc = { signal: [{ name: 'now', wave: '3..', data: ['click'] }] };
  const postedBefore = pillRun.posted.length;
  pill.children[2].fire('click');
  const clickMsg = pillRun.posted[postedBefore];
  ok(pillRun.posted.length === postedBefore + 1, '点「保存」只发一封消息（上报当前文档与提交合并成一次）');
  ok(clickMsg && clickMsg.type === 'save' && clickMsg.commit === true, '这封消息带 commit：宿主收到即提交');
  ok(clickMsg && clickMsg.json === JSON.stringify(pillRun.liveRef.doc), '按钮送的是编辑器实时文档，不是轮询里那份旧的');
  const afterClick = pillRun.posted.length;
  pillRun.tick();
  ok(pillRun.posted.length === afterClick, '按钮已同步 last 与 localStorage：轮询不会把同一份内容再报一次（标签不翻回脏）');

  /* saved / idle */
  fireState({ type: 'saveState', state: 'saved', text: '已保存' });
  ok(pill.children[0].textContent === '\u2713' && /--acc-/.test(pill.style.cssText), '提交后胶囊换成绿色 ✓「已保存」');
  ok(pill.children[2].style.display === 'none', '已保存态收起按钮（此刻没有待提交的东西）');
  const hide = pillRun.timers.find(t => t.ms === 3000);
  ok(hide, '「已保存」挂一个自动收起的计时器，不长期占着顶栏');
  pillRun.runTimer(hide);
  ok(pill.style.display === 'none', '计时器到点：胶囊自己收起');
  fireState(DIRTY_MSG);
  ok(pill.style.display === 'inline-flex' && pill.children[0].textContent === '!', '再次改动：同一颗胶囊复用，立刻回到脏态');
  ok(pillRun.timers.length === 0, '脏态不带自动收起的计时器');
  fireState({ type: 'saveState', state: 'saved', text: '已保存' });
  ok(pillRun.timers.length === 1, '保存态挂一个收起计时器');
  fireState(DIRTY_MSG);
  ok(pillRun.timers.length === 0, '保存后又改动：旧计时器撤下，否则它会把新的脏态胶囊提前收起');
  fireState({ type: 'saveState', state: 'idle' });
  ok(pill.style.display === 'none', 'idle：宿主让撤就立刻撤');

  /* 顶栏结构找不到（界面改版）时只放弃胶囊，不该抛错、更不该带停轮询 */
  const noDomRun = runPoller('1');
  noDomRun.doc.querySelector = () => null;
  (noDomRun.listeners.message || []).forEach(fn => fn({ data: DIRTY_MSG }));
  ok(noDomRun.spacer.children.length === 0, '顶栏结构变了就静默跳过，挂不出胶囊也不报错');

  /* ---- 6c. 图片目标：轮询脚本把当前画面随 pixels 消息上报（PNG 按原图宽对齐比例） ---- */
  ok(/var IMG = null;/.test(h1), '代码块目标不注入画面上报（IMG = null）');
  ok(/var IMG = \{"ext":"png","pxW":150\};/.test(buildEditorHtml('{"signal":[]}', keyA, { ext: 'png', pxW: 150 })), 'PNG 目标注入 ext 与原图像素宽');
  ok(/var IMG = \{"ext":"svg"\};/.test(buildEditorHtml('{"signal":[]}', keyA, { ext: 'svg' })), 'SVG 目标注入 ext=svg');
  ok(/var IMG = \{"ext":"png","pxW":150,"kind":"editor"\};/.test(buildEditorHtml('{"signal":[]}', keyA, { ext: 'png', pxW: 150, kind: 'editor' })), 'IMG 注入携带 kind=editor');
  const smHtml = buildEditorHtml('{"signal":[]}', keyA, { ext: 'png', kind: 'skill-modern' });
  ok(/var IMG = \{"ext":"png","kind":"skill-modern"\};/.test(smHtml) && smHtml.includes('wavedrom-renderer-ready'), 'kind=skill-modern：面板内联无浏览器渲染器（含就绪事件广播）');
  ok(!buildEditorHtml('{"signal":[]}', keyA, { ext: 'png', kind: 'wavedrom' }).includes('wavedrom-renderer-ready'), '其它来源不内联渲染器（面板保持轻量）');

  const runPollerImg = (imgCfg, preview) => {
    const html = buildEditorHtml('{"signal":[]}', keyA, imgCfg);
    const src = /\(function \(\) \{\s*var vs = acquireVsCodeApi\(\);[\s\S]*?\}\)\(\);/.exec(html)[0];
    const store = {};
    const timers = [];
    const posted = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ fillRect: () => { calls.fill++; }, drawImage() {} }), toBlob: cb => cb({}) };
    const calls = { getExportSvg: 0, buildEditorSvg: 0, fill: 0 };
    let tick = null;
    const sandbox = {
      JSON, Math, console,
      location: { hash: '' },
      localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
      acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) }),
      setTimeout: fn => { timers.push(fn); return timers.length; },
      setInterval: fn => { tick = fn; return 2; },
      document: { querySelector: () => preview, createElement: () => canvas },
      getExportSvg: () => { calls.getExportSvg++; return { str: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', w: 100, h: 40 }; },
      buildEditorSvg: () => {
        calls.buildEditorSvg++;
        return { getAttribute: k => (k === 'width' ? 120 : k === 'height' ? 88 : null) };
      },
      XMLSerializer: class { serializeToString() { return '<svg data-editor-export="1"></svg>'; } },
      window: { addEventListener: () => {}, WaveDromModern: { renderModern: () => ({ svg: '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"></svg>' }) } },
      cssVar: name => (name === '--bg' ? '#101418' : ''),
      Image: class { set src(v) { if (this.onload) this.onload(); } },
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
      Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      FileReader: class { readAsDataURL() { this.result = 'data:image/png;base64,QUJD'; this.onload && this.onload(); } },
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    timers.shift()();                            // 1200ms 的武装定时器
    store[keyA] = JSON.stringify(nextDoc);
    tick();                                      // 改动 → save 消息 + sendPixels
    while (timers.length) timers.shift()();      // 排队的宏任务（画面渲染的 setTimeout(0)）
    return { posted, canvas, calls };
  };

  const pxRun = runPollerImg({ ext: 'png', pxW: 150 }, {});
  ok(pxRun.posted.length === 2 && pxRun.posted[0].type === 'save', 'PNG 目标：改动先发 save，再上报画面');
  ok(pxRun.posted[1].type === 'pixels' && pxRun.posted[1].png === 'QUJD' && pxRun.posted[1].json === JSON.stringify(nextDoc), 'pixels 消息带 base64 PNG 与渲染完成后的文档 JSON');
  ok(pxRun.canvas.width === 150 && pxRun.canvas.height === 60, '栅格尺寸按原图宽对齐（100×40 → 150×60，1.5×）');
  ok(runPollerImg({ ext: 'png', pxW: 1000 }, {}).canvas.width === 400, '放大比例夹到上限 4×');
  ok(runPollerImg({ ext: 'png', pxW: 50 }, {}).canvas.width === 100, '缩到不足 1× 时夹到下限 1×（不渲染模糊图）');
  const pxDef = runPollerImg({ ext: 'png' }, {});
  ok(pxDef.canvas.width === 200 && pxDef.canvas.height === 80, '原图读不到宽度时退回默认 2×（与导出按钮一致）');
  const pxSvg = runPollerImg({ ext: 'svg' }, {});
  ok(pxSvg.posted.length === 2 && pxSvg.posted[1].svg === '<svg xmlns="http://www.w3.org/2000/svg"></svg>' && pxSvg.posted[1].png === undefined, 'SVG 目标：直接上报矢量文本，不经光栅化');
  ok(runPollerImg({ ext: 'png' }, null).posted.length === 1, '预览还没内容（空文档）时静默跳过，不误触 getExportSvg 的提示');

  /* 6c-2. 原图是哪种导出（wavedrom / editor）就按哪种重绘 */
  const edRun = runPollerImg({ ext: 'png', pxW: 150, kind: 'editor' }, {});
  ok(edRun.calls.buildEditorSvg === 1 && edRun.calls.getExportSvg === 0, 'kind=editor：走 buildEditorSvg（编辑区矢量重建），不碰官方渲染');
  ok(edRun.canvas.width === 150 && edRun.canvas.height === 110, '编辑区导出同样按原图宽对齐比例（120×88 → 150×110）');
  const edSvgRun = runPollerImg({ ext: 'svg', kind: 'editor' }, {});
  ok(edSvgRun.posted[1].svg === '<svg data-editor-export="1"></svg>', '编辑区导出的矢量文本来自 buildEditorSvg 序列化');
  const smRun = runPollerImg({ ext: 'png', pxW: 600, kind: 'skill-modern' }, {});
  ok(smRun.calls.getExportSvg === 0 && smRun.calls.buildEditorSvg === 0, 'kind=skill-modern：走内联的无浏览器渲染器，不碰另外两条路');
  ok(smRun.canvas.width === 600 && smRun.canvas.height === 300, 'skill-modern：尺寸从渲染输出的根属性解析（300×150 → 2× = 600×300）');
  ok(smRun.calls.fill === 0, 'skill-modern：保持透明底（原导出未经填充）');
  const smSvgRun = runPollerImg({ ext: 'svg', kind: 'skill-modern' }, {});
  ok(smSvgRun.posted[1].svg.indexOf('<svg xmlns="http://www.w3.org/2000/svg"') === 0, 'skill-modern SVG：上报时已剥掉 XML 声明');
  const smFallback = runPollerImg({ ext: 'png', kind: 'skill-modern' }, {});
  ok(smFallback.posted.length === 2, 'skill-modern：渲染器在时正常出图');

  const wdRun = runPollerImg({ ext: 'png', pxW: 150, kind: 'wavedrom' }, {});
  ok(wdRun.calls.getExportSvg === 1 && wdRun.calls.buildEditorSvg === 0, 'kind=wavedrom（默认）：维持官方渲染路径');

  /* ---- 7. 界面格式化钩子与打包副本同步（VSIX 里的 editor.html 由 index.html 拷贝而来） ---- */
  ok(/window\.wdFormatDoc = function \(jsonStr\)/.test(editorSrc), 'index.html 暴露写回格式化钩子（复用 fmtJSON）');
  ok(/fmtJSON\(JSON\.parse\(jsonStr\), 0, codeCompact\)/.test(editorSrc), '钩子跟随代码页紧凑/舒缓模式');
  const builtEditor = path.join(__dirname, '..', 'media', 'editor.html');
  if (fs.existsSync(builtEditor)) {
    ok(fs.readFileSync(builtEditor, 'utf8').includes('window.wdFormatDoc'), 'media/editor.html 已随 npm run build 同步');
  }

  /* ---- 8. 预览工具栏：无「源码」按钮，只有一个铅笔编辑按钮 ---- */
  const previewSrc = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.js'), 'utf8');
  const previewCss = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.css'), 'utf8');
  ok(!/源码/.test(previewSrc) && !/源码/.test(previewCss), '源码按钮已从预览工具栏移除');
  ok(!/wd-bar|wd-btn/.test(previewCss), 'preview.css 不再残留源码按钮时代的样式');
  ok(/\.wd-figure/.test(previewCss) && /\.wd-actions/.test(previewCss) && /a\.wd-edit/.test(previewCss), 'preview.css 含图形容器、操作行与图标按钮样式');
  ok(/\.wd-figure\s*\{[^}]*display:\s*inline-block/.test(previewCss), '图形容器收缩到图形自身宽度（窄图时按钮贴图形右上角）');
  ok(/a\.wd-blocklink/.test(previewCss) && /text-decoration:\s*none/.test(previewCss), 'block 模式的整块链接有对应样式且去掉了下划线');
  ok(!/wd-toast/.test(previewCss) && !/beacon|data-port|127\.0\.0\.1/.test(previewSrc), '回环信标与其提示已彻底移除');
  const testUri = 'vscodium://wavedrom-gui.wavedrom-gui-vscode/edit?k=0123456789ab';

  /* 极简伪 DOM：只提供 preview.js 用到的那几个接口，把工具栏结构跑出来 */
  const fakeEl = tag => {
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(), children: [], dataset: {}, attrs: {}, style: {}, listeners: {},
      className: '', textContent: '', title: '', _html: '',
      get firstChild() { return this.children[0] || null; },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v); this.children = v ? [fakeEl('svg')] : []; },
      appendChild(c) { this.children.push(c); return c; },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      querySelector(sel) {
        const want = String(sel).trim().toUpperCase();
        const walk = n => {
          for (const c of n.children) {
            if (c.tagName === want) return c;
            const hit = walk(c); if (hit) return hit;
          }
          return null;
        };
        return walk(this);
      },
      addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle() {} },
      remove() {},
    };
    return node;
  };
  /* 收集整棵树上的文本（断言不再出现「源码」字样） */
  const texts = node => [node.textContent].concat(...node.children.map(texts));
  const find = (node, cls) => {
    if (node.className === cls) return node;
    for (const c of node.children) { const hit = find(c, cls); if (hit) return hit; }
    return null;
  };
  let fakeI18nNode = null; // 模拟扩展渲染进去的 #wd-i18n（null = 缺失，测英文回退）
  let lastWin = null; // 最近一次 runPreview 用的伪 window（用于触发就绪事件）
  /* 伪 window：带最小事件系统，模拟渲染库「稍后才到」的情况 */
  const makeWin = (renderModern, noRenderer) => {
    const listeners = {};
    const win = {
      addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
      emit: t => (listeners[t] || []).forEach(fn => fn()),
    };
    if (!noRenderer) win.WaveDromModern = { renderModern };
    return win;
  };
  const runPreview = (renderModern, editMode, editUri, opts) => {
    const o = opts || {};
    const block = fakeEl('div');
    block.dataset.wd = o.wd || 'fence';
    if (editMode) block.dataset.editMode = editMode;
    if (editUri !== null) {
      block.dataset.editUri = editUri === undefined ? testUri : editUri;
      block.dataset.k = testUri.replace(/^.*k=/, ''); // 真渲染里 data-k 与 data-edit-uri 同时存在
    }
    if (block.dataset.wd === 'image') {
      const img = fakeEl('img');
      if (o.imgContext) img.setAttribute('data-vscode-context', o.imgContext);
      block.appendChild(img); // 扩展渲染出的 <img> 直接是块的子节点
    } else {
      block.dataset.json = Buffer.from(JSON.stringify({ signal: [{ name: 'clk', wave: 'p...' }] }), 'utf8').toString('base64');
    }
    const doc = {
      createElement: fakeEl,
      body: fakeEl('body'),
      getElementById: id => (id === 'wd-i18n' ? fakeI18nNode : null),
      querySelectorAll: sel => (String(sel).indexOf('.wavedrom-block') === 0 ? [block] : []),
      addEventListener() {}, // 预览脚本在捕获阶段注册 contextmenu 兜底监听器
    };
    lastWin = makeWin(renderModern, o.noRenderer);
    const ctx = {
      document: doc, window: lastWin, MutationObserver: class { observe() {} },
      setTimeout: () => 0, clearTimeout: () => {}, btoa, atob, unescape, escape, console,
    };
    vm.createContext(ctx);
    vm.runInContext(previewSrc, ctx);
    return block;
  };

  /* menu 模式（默认）：不渲染可见入口，但右键上下文照旧，波形照常渲染 */
  const menuBlock = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'menu');
  ok(!find(menuBlock, 'wd-edit') && !find(menuBlock, 'wd-actions') && !find(menuBlock, 'wd-blocklink'), 'menu 模式：不渲染任何可见入口');
  ok(find(menuBlock, 'wd-svg'), 'menu 模式：波形照常渲染');
  const menuCtx = menuBlock.getAttribute('data-vscode-context');
  ok(menuCtx && JSON.parse(menuCtx).webviewSection === 'wavedrom' && JSON.parse(menuCtx).k, 'menu 模式：右键菜单上下文仍在（这模式下唯一的预览入口）');
  ok(!menuBlock.listeners.click, 'menu 模式：块本身不带点击处理');

  /* ---- 图片块：直接显示原图 <img>（不重绘）；上下文用 wdImage 而非 webviewSection ---- */
  const shouldNotRender = () => { throw new Error('图片不该走渲染器重绘'); };
  /* 预览脚本给每个 <img> 写的上下文（`$e()`，按 data-src 判 image/localImage） */
  const previewImgCtx = JSON.stringify({
    webviewSection: 'localImage', id: 'image-0', preventDefaultContextMenuItems: true,
    resource: { fsPath: '/tmp/a.md' }, imageSource: './embedded.png',
  });
  const imgBlock = runPreview(shouldNotRender, 'menu', undefined, { wd: 'image' });
  const imgNode = imgBlock.querySelector('img');
  ok(imgNode, '图片块保留原图 <img>（不拿元数据重绘）');
  const blockCtx = JSON.parse(imgBlock.getAttribute('data-vscode-context'));
  ok(blockCtx.wdImage === '1' && blockCtx.k, '图片：块上下文带 wdImage + k（菜单 when 认它）');
  ok(!('webviewSection' in blockCtx),
    '图片：块上不许出现 webviewSection——合并是键的并集，祖先带上它会顶掉预览的 localImage');
  const imgCtx = JSON.parse(imgNode.getAttribute('data-vscode-context'));
  ok(imgCtx.wdImage === '1' && imgCtx.k, '图片：上下文同时烙到实际命中的 <img> 上（目标自洽）');
  const imgBlock2 = runPreview(shouldNotRender, 'menu', undefined, { wd: 'image', imgContext: previewImgCtx });
  const merged = JSON.parse(imgBlock2.querySelector('img').getAttribute('data-vscode-context'));
  ok(merged.wdImage === '1' && merged.k, '图片：与预览已写的上下文合并，补上我们自己的键');
  ok(merged.webviewSection === 'localImage' && merged.preventDefaultContextMenuItems === true &&
    merged.imageSource === './embedded.png',
    '图片：保留预览的 webviewSection / preventDefaultContextMenuItems / imageSource（复制、打开图片靠它们）');
  /* 菜单 when 必须同时认两种键：只改一边就会静默丢掉右键入口 */
  const menuWhen = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    .contributes.menus['webview/context'][0].when;
  ok(/webviewSection == 'wavedrom'/.test(menuWhen) && /wdImage == '1'/.test(menuWhen),
    'package.json：菜单 when 同时匹配代码块（webviewSection）与图片（wdImage）');

  const block = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'button');
  ok(block.children.length === 1 && block.children[0].className === 'wd-figure', '块内只有一层 .wd-figure');
  const figure = block.children[0];
  const actions = figure.children[0], holder = figure.children[1];
  ok(actions.className === 'wd-actions' && holder.className === 'wd-svg', 'button 模式：结构为 .wd-actions + .wd-svg');
  ok(actions.children.length === 1 && actions.children[0].className === 'wd-edit', '操作行内只有编辑入口');
  const edit = actions.children[0];
  ok(edit.tagName === 'A' && edit.getAttribute('href') === testUri, 'button 模式：入口是真锚点，href 即扩展给的深链接');  ok(edit.getAttribute('aria-label') === 'Edit' && /Edit/.test(edit.title || ''), '编辑入口有无障碍名与悬停提示（缺 i18n 元素时回退英文）');
  ok(!/<text|✏/.test(edit.innerHTML) && /<svg/.test(edit.innerHTML), '入口用内联描边图标，不用 emoji 字形');
  ok(texts(block).join(' ').indexOf('源码') < 0, '预览块内不再出现「源码」按钮文字');
  ok(!edit.listeners.click, '不再靠脚本点击事件（深链接要真实用户点击）');
  const ctxAttr = block.getAttribute('data-vscode-context');
  ok(ctxAttr && JSON.parse(ctxAttr).webviewSection === 'wavedrom' && JSON.parse(ctxAttr).k, '块上写了右键菜单上下文（webviewSection + k）');

  /* block 模式：无按钮，整块就是一个锚点 */
  const clickable = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'block');
  const blockLink = find(clickable, 'wd-blocklink');
  ok(blockLink && blockLink.tagName === 'A' && blockLink.getAttribute('href') === testUri, 'block 模式：整块包在一个指向深链接的锚点里');
  ok(!find(clickable, 'wd-edit') && !find(clickable, 'wd-actions'), 'block 模式：不渲染按钮，也不留空操作行');
  ok(find(blockLink, 'wd-figure') && find(blockLink, 'wd-svg'), 'block 模式：锚点里是完整的图形结构');
  ok(/Edit/.test(blockLink.title || ''), 'block 模式：有悬停提示说明可点');
  ok(!clickable.listeners.click && !clickable.listeners.keydown, 'block 模式：不需要手写点击/键盘处理（锚点原生支持）');

  /* 没有深链接（例如未保存的 untitled 文档）：不渲染任何入口 */
  const noUri = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'button', null);
  ok(!find(noUri, 'wd-edit') && !find(noUri, 'wd-actions') && find(noUri, 'wd-svg'), '无 data-edit-uri 时只渲染波形，不渲染入口');
  const noUriBlock = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'block', null);
  ok(!find(noUriBlock, 'wd-blocklink') && find(noUriBlock, 'wd-svg'), 'block 模式在无 data-edit-uri 时也不包锚点');

  const broken = runPreview(() => { throw new Error('坏 JSON'); }, 'button');
  ok(broken.children[0].children.some(c => c.className === 'wd-code'), '渲染失败时仍回退显示 WaveJSON 原文');

  /* ---- 8c. 回归：VS Code 用 <script async> 注入预览脚本，渲染库可能后到（曾报
     「Cannot read properties of undefined (reading 'renderModern')」） ---- */
  const svg = () => ({ svg: '<svg width="10" height="10"><g/></svg>' });
  const late = runPreview(svg, 'button', undefined, { noRenderer: true });
  ok(!find(late, 'wd-figure'), '渲染库未就绪：先不初始化块（不渲染成错误框）');
  ok(!late.dataset.wdInit, '渲染库未就绪：块未被标记为已初始化（就绪后会补扫）');
  lastWin.WaveDromModern = { renderModern: svg };
  lastWin.emit('wavedrom-renderer-ready');
  ok(find(late, 'wd-figure') && find(late, 'wd-svg') && !find(late, 'wd-code'), '渲染库就绪事件到达后补扫并正常渲染');

  /* load 事件兜底与「渲染库始终没到」的提示 */
  const late2 = runPreview(svg, 'button', undefined, { noRenderer: true });
  lastWin.WaveDromModern = { renderModern: svg };
  lastWin.emit('load');
  ok(find(late2, 'wd-figure'), 'load 事件也能补扫（async 脚本到 load 时都已执行完）');
  const never = runPreview(svg, 'button', undefined, { noRenderer: true });
  lastWin.emit('wavedrom-renderer-ready');   // 库始终没到，事件里也没有 renderer
  ok(!find(never, 'wd-figure') && !find(never, 'wd-code'), '渲染库始终没到：不渲染错误框，等下次事件');
  ok(/renderer-not-loaded|Waveform renderer not loaded/.test(previewSrc), '渲染库缺失时的提示文案是明确说明（不是原始 TypeError）');
  const builtRenderer = fs.readFileSync(path.join(__dirname, '..', 'media', 'modern-render.browser.js'), 'utf8');
  ok(/dispatchEvent\(new Event\('wavedrom-renderer-ready'\)\)/.test(builtRenderer), '渲染库构建产物会广播就绪事件（npm run build 已同步）');
  ok(/wavedrom-renderer-ready/.test(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build.js'), 'utf8')), 'build.js 里生成了就绪事件广播');

  /* ---- 8b. 编辑器 CodeLens：不经过预览的稳定入口 ---- */
  const { makeCodeLensProvider, editFenceCommand, editImageCommand } = ext.__test;
  ok(fakeCodeLensSelector && fakeCodeLensSelector.language === 'markdown', 'CodeLens 注册在 markdown 文档上');
  const lensDoc = {
    languageId: 'markdown',
    uri: { fsPath: mdPath },
    getText: () => '# t\n\n```wavedrom\n' + A2 + '\n```\n\n正文\n\n```wavedrom\n' + B + '\n```\n',
  };
  const lenses = makeCodeLensProvider().provideCodeLenses(lensDoc);
  ok(lenses.length === 4, '每个 wavedrom 围栏给两个 CodeLens（预览 + 编辑）');
  ok(lenses[0].range.line === 2 && lenses[1].range.line === 2 && lenses[2].range.line === 8 && lenses[3].range.line === 8, 'CodeLens 落在各围栏的首行');
  ok(lenses[0].command.title === 'Preview' && lenses[0].command.command === 'wavedrom-gui.previewFence', '围栏第一条镜头是预览（指向 previewFence）');
  ok(lenses[0].command.arguments[0].docPath === mdPath && lenses[0].command.arguments[0].line === 2, '预览镜头参数带文档路径与行号');
  ok(lenses[1].command.title === 'Edit waveform' && lenses[1].command.command === 'wavedrom-gui.editFence', '围栏第二条镜头指向 editFence（文案取自 l10n 源串）');
  ok(lenses[1].command.arguments[0].docPath === mdPath && lenses[1].command.arguments[0].line === 2, '编辑镜头参数带文档路径与行号');
  ok(makeCodeLensProvider().provideCodeLenses({ languageId: 'markdown', uri: { fsPath: mdPath }, getText: () => '# 无围栏\n' }).length === 0, '没有 wavedrom 围栏时不给 CodeLens');
  fakeConfig.showCodeLens = false;
  ok(makeCodeLensProvider().provideCodeLenses(lensDoc).length === 0, 'showCodeLens=false 时不给 CodeLens');
  delete fakeConfig.showCodeLens;

  /* CodeLens 点击：行号漂了要能按内容兜底定位 */
  setDoc('# t\n\n前置段落\n\n```wavedrom\n' + A2 + '\n```\n');
  fakePanels.length = 0;
  await editFenceCommand({ kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 });
  ok(fakePanels.length === 1, 'editFence：行号漂了仍按内容找到代码块并打开');
  setDoc('# t\n\n```wavedrom\n' + B + '\n```\n');
  fakePanels.length = 0; fakeMessages.length = 0;
  await editFenceCommand({ kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 });
  ok(fakePanels.length === 0 && /Cannot find this code block/.test(fakeMessages[0][1] || ''), 'editFence：内容也对不上时提示而不是打开错块');

  /* ---- 8c. 预览镜头：侧边预览面板（toggle / 关闭 / 渲染进面板） ---- */
  const { previewFenceCommand, makeHoverProvider, findFenceAtLine, parseLoose, renderSvg } = ext.__test;
  const lensDoc2 = {
    languageId: 'markdown',
    uri: { fsPath: mdPath },
    getText: () => '# t\n\n```wavedrom\n' + A2 + '\n```\n\n正文\n\n```wavedrom\n' + B + '\n```\n',
  };
  setDoc(lensDoc2.getText());
  fakePanels.length = 0;
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 });
  ok(fakePanels.length === 1 && fakePanels[0].viewType === 'wavedromPreview', 'previewFence：点击预览镜头打开侧边预览面板');
  ok(fakePanels[0].column === -2 /* ViewColumn.Beside */, 'previewFence：面板开在 Beside 分栏');
  ok(/data:image\/svg\+xml;base64,/.test(fakePanels[0].webview.html) && !/class="err"/.test(fakePanels[0].webview.html), 'previewFence：面板内是渲染出的波形 SVG');
  ok(/postMessage\(\{type:'close'\}\)/.test(fakePanels[0].webview.html), 'previewFence：面板内含关闭按钮');
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 });
  ok(fakePanels[0].disposed && fakePanels.length === 1, 'previewFence：再点同一镜头关闭面板');
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 8 });
  ok(fakePanels.length === 2 && fakePanels[1].disposed === false, 'previewFence：点另一块换面板');
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 });
  ok(fakePanels[0].disposed && fakePanels[1].disposed, 'previewFence：点第三块时旧面板让位');

  /* ---- 8d. hover 悬浮预览：围栏行出波形图，离开由 VS Code 原生关闭 ---- */
  const hover = fakeHoverProvider.provideHover(lensDoc2, { line: 2, character: 0 });
  ok(hover && hover.contents[0].value.includes('data:image/svg+xml;base64,'), 'hover：围栏行返回渲染波形（data URI SVG）');
  ok(/command:wavedrom-gui\.previewFence\?/.test(hover.contents[0].value), 'hover：内含「固定预览」command 链接');
  ok(hover.contents[0].isTrusted === true, 'hover：isTrusted 开启（command 链接可点）');
  ok(fakeHoverProvider.provideHover(lensDoc2, { line: 0, character: 0 }) === null, 'hover：非围栏行不返回内容');
  const hoverErr = fakeHoverProvider.provideHover(
    { languageId: 'markdown', uri: { fsPath: mdPath }, getText: () => '```wavedrom\n{ signal\n```\n' },
    { line: 0, character: 0 });
  ok(hoverErr && /Failed to parse WaveJSON/.test(hoverErr.contents[0].value), 'hover：坏 JSON 显示解析错误而不是抛异常');

  /* ---- 8f. 资源管理器右键「使用 WaveDrom-Gui 编辑器打开」：PNG/SVG 打开前探测内嵌 WaveJSON ---- */
  const { openImageCommand, readImageTarget } = ext.__test;
  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const ctxMenu = pkgJson.contributes.menus['explorer/context'];
  const openImageDecl = ctxMenu && ctxMenu.find(mi => mi.command === 'wavedrom-gui.openImage');
  ok(openImageDecl && openImageDecl.when === 'resourceExtname == .png || resourceExtname == .svg', 'package.json：右键菜单挂在 PNG/SVG 上');
  ok((pkgJson.contributes.menus.commandPalette || []).some(mi => mi.command === 'wavedrom-gui.openImage' && mi.when === 'false'), 'openImage 不出现在命令面板（依赖 uri 参数）');
  ok(!pkgJson.contributes.customEditors, 'package.json：不再注册自定义编辑器（改走右键菜单 + 临时面板）');
  ok(pkg.icon === 'icon.png' && fs.existsSync(path.join(__dirname, '..', 'icon.png')), '扩展图标已声明且文件存在');
  ok(fakeRegisteredCommands['wavedrom-gui.openImage'], 'openImage 命令已注册');
  // 有内嵌 WaveJSON 的 PNG：走 openEditor 临时面板（与 md 预览同一路径）
  const withData = path.join(tmp, 'open-with.png');
  fs.writeFileSync(withData, png2);
  fakePanels.length = 0; fakeMessages.length = 0;
  await openImageCommand({ fsPath: withData });
  ok(fakePanels.length === 1 && fakePanels[0].viewType === 'wavedromGuiEditor' && /wdgui-doc-v1:/.test(fakePanels[0].webview.html), 'openImage：含 WaveJSON 的图片进入编辑面板（md 预览同款路径）');
  ok(fakeMessages.length === 0, 'openImage：正常打开时无警告');
  // 无元数据的 PNG：一次性警告，不打开任何面板
  const plainImg = path.join(tmp, 'open-with-plain.png');
  fs.writeFileSync(plainImg, skeleton);
  fakePanels.length = 0; fakeMessages.length = 0;
  await openImageCommand({ fsPath: plainImg });
  ok(fakePanels.length === 0 && fakeMessages.length === 1 && fakeMessages[0][0] === 'warn' && /No WaveDrom waveform data/.test(fakeMessages[0][1]), 'openImage：无 WaveJSON 只警告，不开面板');
  // 读不到的文件：同样只警告
  fakePanels.length = 0; fakeMessages.length = 0;
  await openImageCommand({ fsPath: path.join(tmp, 'not-exist.png') });
  ok(fakePanels.length === 0 && fakeMessages.length === 1 && fakeMessages[0][0] === 'warn', 'openImage：文件读不到也只警告');
  // readImageTarget：SVG 与坏文件
  const svgWith = meta.svgWithMeta('<svg xmlns="http://www.w3.org/2000/svg"></svg>', json1, 'editor');
  const svgPathTmp = path.join(tmp, 'open-with.svg');
  fs.writeFileSync(svgPathTmp, svgWith);
  ok(readImageTarget(svgPathTmp).jsonText === json1 && readImageTarget(svgPathTmp).kind === 'editor', 'readImageTarget：SVG 提取元数据与导出来源');
  ok(readImageTarget(plainImg) === null, 'readImageTarget：无元数据返回 null');

  /* ---- 8g. 面板导出：保存框默认定位到来源文件所在目录 ---- */
  const { setupEditorPanel } = ext.__test;
  const outDir = path.join(tmp, 'export-out');
  fs.mkdirSync(outDir, { recursive: true });
  // 图片目标：默认路径 = 原图目录 / 导出名
  fakePanels.length = 0;
  const expPanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(expPanel, { kind: 'image', docPath: withData, imgPath: withData }, json1, 100, 'editor');
  ok(/__wdDownloadHook/.test(expPanel.webview.html), '编辑面板注入了导出钩子（download 交宿主保存）');
  fakeSaveDialogOpts = null; fakeSaveDialogResult = { fsPath: path.join(outDir, 'my.png') };
  await expPanel.webview._onMsg({ type: 'export', name: 'my.png', b64: Buffer.from('PNGDATA').toString('base64') });
  await new Promise(r => setTimeout(r, 50));
  ok(fakeSaveDialogOpts && fakeSaveDialogOpts.defaultUri.fsPath === path.join(path.dirname(withData), 'my.png'), '导出保存框默认原图目录与导出名');
  ok(fakeSaveDialogOpts.filters && fakeSaveDialogOpts.filters.PNG && fakeSaveDialogOpts.filters.PNG[0] === 'png', '导出保存框按扩展名给出过滤器');
  ok(fs.readFileSync(path.join(outDir, 'my.png'), 'utf8') === 'PNGDATA', '导出内容正确落盘');
  // 代码块目标：默认目录 = markdown 文档所在目录
  fakeSaveDialogOpts = null; fakeSaveDialogResult = { fsPath: path.join(outDir, 'doc.svg') };
  await expPanel.webview._onMsg({ type: 'export', name: 'doc.svg', b64: Buffer.from('<svg/>').toString('base64') });
  await new Promise(r => setTimeout(r, 50));
  ok(fakeSaveDialogOpts.defaultUri.fsPath === path.join(path.dirname(mdPath), 'doc.svg'), '代码块面板导出默认 md 文档目录');
  // 用户取消：不写盘不报错
  fakeSaveDialogResult = undefined;
  await expPanel.webview._onMsg({ type: 'export', name: 'cancel.png', b64: Buffer.from('X').toString('base64') });
  await new Promise(r => setTimeout(r, 50));
  ok(!fs.existsSync(path.join(outDir, 'cancel.png')), '取消保存对话框时不写盘');

  /* ---- 8h. 图片输出主题设置：auto 保真 / 强制 modern / 强制 traditional ---- */
  const { imageExportTheme } = ext.__test;
  ok(imageExportTheme() === 'auto', 'imageExportTheme：未设置时默认 auto（原风格保真）');
  const mkImgPanel = () => {
    const p = fakeVscode.window.createWebviewPanel('x', 'x', 1);
    setupEditorPanel(p, { kind: 'image', docPath: withData, imgPath: withData }, json1, 100, 'editor');
    return p;
  };
  // auto（默认）：跟随检测值 editor
  fakePanels.length = 0;
  const autoPanel = mkImgPanel();
  ok(autoPanel.webview.html.includes('"kind":"editor"'), 'auto：面板按图片自身来源（editor）重绘');
  // 强制 modern / traditional：无视来源
  fakeConfig.imageExportTheme = 'modern';
  fakePanels.length = 0;
  const modernPanel = mkImgPanel();
  ok(modernPanel.webview.html.includes('"kind":"skill-modern"'), 'modern：面板强制按现代渲染重绘');
  fakeConfig.imageExportTheme = 'traditional';
  fakePanels.length = 0;
  const tradPanel = mkImgPanel();
  ok(tradPanel.webview.html.includes('"kind":"wavedrom"'), 'traditional：面板强制按官方传统渲染重绘');
  // 非法值回退 auto
  fakeConfig.imageExportTheme = 'nope';
  ok(imageExportTheme() === 'auto', 'imageExportTheme：非法取值回退 auto');
  delete fakeConfig.imageExportTheme;
  // fence 目标不涉及像素风格：IMG 恒为 null，设置不影响
  fakeConfig.imageExportTheme = 'modern';
  fakePanels.length = 0;
  const fencePanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(fencePanel, { kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 }, A2, null, null);
  ok(fencePanel.webview.html.includes('var IMG = null'), 'fence 目标无像素风格概念（IMG=null），不受该设置影响');
  delete fakeConfig.imageExportTheme;
  const ce2 = pkgJson.contributes.configuration.properties['wavedrom-gui.imageExportTheme'];
  ok(ce2 && ce2.enum.join() === 'auto,modern,traditional' && ce2.default === 'auto', 'package.json：设置声明三档枚举、默认 auto');

  /* ---- 8g-2. 像素落盘保留来源标记（回归：传统图第二轮编辑漂成现代） ---- */
  /* 8g-2 与 9b 测的是「自动实时保存」那一档的写盘时机；默认档现在是「手动保存」，
     所以这里显式开 live，9b 结束再关掉，另由 9c 覆盖手动档。 */
  fakeConfig.saveMode = 'live';
  const tradPath = path.join(tmp, 'open-loop.png');
  fs.writeFileSync(tradPath, meta.pngInsertITXt(meta.pngInsertITXt(meta.pngMakeFenceSkeleton(), 'WaveJSON', json1), 'WaveDromGui', 'export=wavedrom'));
  fakePanels.length = 0;
  const loopPanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(loopPanel, { kind: 'image', docPath: tradPath, imgPath: tradPath }, json1, 100, 'wavedrom');
  const editedJson = '{"signal":[{"name":"a","wave":"10"}]}';
  await loopPanel.webview._onMsg({ type: 'save', json: editedJson });
  await loopPanel.webview._onMsg({ type: 'pixels', json: editedJson, png: meta.pngMakeFenceSkeleton().toString('base64') });
  loopPanel.fireViewState(false); // 切走面板 → flushPixels 落盘
  let buf = fs.readFileSync(tradPath);
  ok(meta.pngDetectExportKind(buf) === 'wavedrom', '落盘后 export=wavedrom 标记保留（不再丢失）');
  ok(meta.pngExtractWaveJSON(buf) === editedJson, '落盘后内嵌 WaveJSON 更新为编辑后的内容');
  ok(readImageTarget(tradPath).kind === 'wavedrom', '第二轮打开仍判为传统来源（闭环保真）');
  // 无标记的图落盘后固化 skill-modern 标记（下次打开不再依赖兜底）
  const barePath = path.join(tmp, 'open-bare.png');
  fs.writeFileSync(barePath, meta.pngMakeFenceSkeleton());
  fakePanels.length = 0;
  const barePanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(barePanel, { kind: 'image', docPath: barePath, imgPath: barePath }, json1, 100, 'skill-modern');
  await barePanel.webview._onMsg({ type: 'save', json: editedJson });
  await barePanel.webview._onMsg({ type: 'pixels', json: editedJson, png: meta.pngMakeFenceSkeleton().toString('base64') });
  barePanel.fireViewState(false);
  ok(meta.pngDetectExportKind(fs.readFileSync(barePath)) === 'skill-modern', '无标记图落盘后固化 skill-modern 标记');
  // SVG 元数据更新同样保留来源标记（saveBack 不带 kind 会重写 metadata 块、剥掉 data-export）
  const svgTradPath = path.join(tmp, 'save-loop.svg');
  fs.writeFileSync(svgTradPath, meta.svgWithMeta('<svg xmlns="http://www.w3.org/2000/svg"><g id="waves_0"/></svg>', json1, 'wavedrom'));
  fakePanels.length = 0;
  const svgEditPanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(svgEditPanel, { kind: 'image', docPath: svgTradPath, imgPath: svgTradPath }, json1, null, 'wavedrom');
  await svgEditPanel.webview._onMsg({ type: 'save', json: editedJson });
  const svgAfter = fs.readFileSync(svgTradPath, 'utf8');
  ok(/data-export="wavedrom"/.test(svgAfter), 'SVG 元数据更新保留来源标记');
  ok(meta.svgExtractWaveJSON(svgAfter) === editedJson, 'SVG 元数据更新为编辑后的内容');

  /* ---- 8g-3. 预览面板跟随行号漂移（行号优先、内容兜底，定位后演进记录） ---- */
  const { pinRefresh } = ext.__test;
  fakePanels.forEach(p => { if (!p.disposed) p.dispose(); }); // 清掉 8g 遗留的预览面板（dispose 同步清 pinnedPreview）
  fakePanels.length = 0;
  setDoc('# t\n\n```wavedrom\n' + A2 + '\n```\n\n正文\n');
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 }); // 关闭 8g 遗留的预览面板（遗留对象可能已不在数组，只能 toggle）
  fakePanels.length = 0; fakeMessages.length = 0;
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 }); // 打开待测面板
  const driftPanel = fakePanels[0];
  ok(driftPanel && driftPanel.webview.html.includes('data:image/svg+xml;base64,'), '预览面板正常打开');
  // 文档前部插 2 行：围栏漂到 line 5（旧行号 2 处已是正文）
  setDoc('# t\n\n新插入的一行\n再插一行\n\n```wavedrom\n' + A2 + '\n```\n\n正文\n');
  pinRefresh();
  await new Promise(r => setTimeout(r, 400));
  ok(!driftPanel.disposed && /data:image\/svg\+xml;base64,/.test(driftPanel.webview.html) && !/Cannot find/.test(driftPanel.webview.html), '前部插行后按内容跟随渲染，不显示「找不到」');
  ok(fakeMessages.length === 0, '跟随成功时不弹警告');
  // toggle key 已演进：再点新位置（line 5）的预览镜头 = 关闭同一面板
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 5 });
  ok(driftPanel.disposed, '定位演进后 toggle 按新行号关闭同一面板');
  // 行号与内容都变化：打开时文档就位（记录 fenceRaw=B、line=2），随后 B 内容消失且 line 2 不再是围栏
  setDoc('# t\n\n```wavedrom\n' + B + '\n```\n\n正文\n');
  fakePanels.length = 0;
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 2 });
  const p2 = fakePanels[0];
  setDoc('# t\n\n正文挪动\n\n```wavedrom\n' + A2 + '\n```\n');
  pinRefresh();
  await new Promise(r => setTimeout(r, 400));
  ok(/Cannot find this code block/.test(p2.webview.html), '行号与内容都对不上时提示找不到（不静默错位）');
  // 内容兜底：旧行号找不到、但记录的内容仍在文档另一处（多围栏按内容区分）
  setDoc('# t\n\n前置段落\n\n```wavedrom\n' + B + '\n```\n\n后置\n\n```wavedrom\n' + A2 + '\n```\n');
  fakePanels.length = 0;
  await previewFenceCommand({ kind: 'fence', docPath: mdPath, line: 14 }); // A2 的新位置（B 是 5 行多行 JSON，A2 围栏在 0 基 line 14）
  const p3 = fakePanels[0];
  setDoc('# t\n\n前部\n插了几行\n\n\n```wavedrom\n' + B + '\n```\n\n后置\n\n```wavedrom\n' + A2 + '\n```\n'); // 前部插行，A2 继续后漂
  pinRefresh();
  await new Promise(r => setTimeout(r, 400));
  ok(/data:image\/svg\+xml;base64,/.test(p3.webview.html) && !/Cannot find/.test(p3.webview.html), '行号漂移后内容兜底仍跟随（多围栏按内容区分）');

  /* ---- 8e. 宿主渲染与宽松解析 ---- */
  const svg1 = renderSvg('{ signal: [{ name: "clk", wave: "p..." }] }');
  ok(svg1.svg && svg1.svg.includes('<svg'), 'renderSvg：渲染出 SVG');
  ok(renderSvg('not json').err, 'renderSvg：坏输入返回 err');
  ok(parseLoose("{ signal: [ { name: 'a', wave: '01' } ] } // 注释\n").signal.length === 1, 'parseLoose：单引号/免尾逗号/注释均可');
  ok(findFenceAtLine(lensDoc2.getText(), 2)[1].trim() === A2 && findFenceAtLine(lensDoc2.getText(), 8)[1].trim() === B, 'findFenceAtLine：按行号定位各围栏');
  ok(findFenceAtLine(lensDoc2.getText(), 0) === null, 'findFenceAtLine：非围栏行返回 null');

  /* ---- 8e-2. 总线数据块衔接档（wavedrom-gui.busJoin）---- */
  /* 设置项是「起始偏好」：宿主自己渲染 hover/预览时直接用它，面板则在建立时把它种进
     localStorage 一次。文档钉了档（config.busJoin）由渲染器压过两者，两个方向都要覆盖，
     否则容易只改一边生效、另一边悄悄不一致。 */
  const { busJoinPref, renderSvgCached, svgCache } = ext.__test;
  ok(busJoinPref() === 'split', 'busJoin：未设置时默认分开成框（与编辑器默认一致）');
  fakeConfig.busJoin = 'joined';
  ok(busJoinPref() === 'joined', 'busJoin：设成 joined 时读到 joined');
  fakeConfig.busJoin = '乱填的';
  ok(busJoinPref() === 'split', 'busJoin：非法取值回退 split');
  delete fakeConfig.busJoin;
  const BUSJSON = '{ "signal": [ { "name": "addr", "wave": "2345", "data": ["A0", "A1", "A2", "A3"] } ] }';
  const busSplit = renderSvg(BUSJSON).svg;
  fakeConfig.busJoin = 'joined';
  const busJoined = renderSvg(BUSJSON).svg;
  delete fakeConfig.busJoin;
  ok(busSplit.includes('rx="2.5"') && !busSplit.includes('stroke-linejoin'), 'renderSvg：默认档画独立圆角框，不出斜切');
  ok(busJoined.includes('stroke-linejoin="round"') && !busJoined.includes('rx="2.5"'), 'renderSvg：joined 档改画斜切相连路径');
  const DOC_SPLIT = '{ "config": { "busJoin": "split" }, "signal": [ { "wave": "2345", "data": ["A", "B", "C", "D"] } ] }';
  const DOC_JOIN = '{ "config": { "busJoin": "joined" }, "signal": [ { "wave": "2345", "data": ["A", "B", "C", "D"] } ] }';
  fakeConfig.busJoin = 'joined';
  ok(renderSvg(DOC_SPLIT).svg.includes('rx="2.5"'), 'renderSvg：文档钉 split 压过设置项的 joined');
  fakeConfig.busJoin = 'split';
  ok(renderSvg(DOC_JOIN).svg.includes('stroke-linejoin="round"'), 'renderSvg：文档钉 joined 压过设置项的 split');
  delete fakeConfig.busJoin;
  fakePanels.length = 0;
  const joinPanel = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(joinPanel, { kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 }, A2, null, null);
  ok(joinPanel.webview.html.includes(`localStorage.setItem('wdgui-bus-join', "split")`),
    'buildEditorHtml：默认档作为面板 localStorage 起始偏好种进去（仅未设置过时）');
  fakeConfig.busJoin = 'joined';
  fakePanels.length = 0;
  const joinPanel2 = fakeVscode.window.createWebviewPanel('x', 'x', 1);
  setupEditorPanel(joinPanel2, { kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 }, A2, null, null);
  ok(joinPanel2.webview.html.includes(`localStorage.setItem('wdgui-bus-join', "joined")`), 'buildEditorHtml：joined 时种 joined');
  delete fakeConfig.busJoin;
  const bjProp = pkgJson.contributes.configuration.properties['wavedrom-gui.busJoin'];
  ok(bjProp && bjProp.enum.join(',') === 'split,joined' && bjProp.default === 'split', 'package.json：busJoin 声明两档、默认 split');
  ok(!!pkgJson.contributes.configuration.properties['wavedrom-gui.busJoin'].markdownDescription, 'package.json：busJoin 有说明文案');
  /* 改设置后的联动：hover 按围栏内容缓存 SVG，缓存不清就会一直顶着旧档 */
  renderSvgCached(BUSJSON);
  ok(svgCache.size > 0, 'renderSvgCached：同一段代码渲染一次后进缓存');
  fakeMessages.length = 0;
  fakeConfigChangeHandler({ affectsConfiguration: k => k === 'wavedrom-gui.busJoin' });
  ok(svgCache.size === 0, '改 busJoin 后清空 hover 的 SVG 缓存（否则旧档一直顶着）');
  ok(fakeMessages.some(([kind, msg]) => kind === 'info' && /bus box style/.test(msg)), '改 busJoin 后提示「已打开的面板需重开」');
  renderSvgCached(BUSJSON);
  fakeMessages.length = 0;
  fakeConfigChangeHandler({ affectsConfiguration: () => false });
  ok(svgCache.size > 0 && fakeMessages.length === 0, '无关配置变更不动缓存也不提示');

  /* 8b-2. 图片引用的 CodeLens：只有内嵌 WaveJSON 的图片才有 */
  const imgLensDoc = {
    languageId: 'markdown',
    uri: { fsPath: mdPath },
    getText: () => '# t\n\n![波形](./wave.png)\n\n![普通图](./plain.png)\n\n![远程](https://a.com/x.png)\n\n![带标题](./wave.svg "标题")\n',
  };
  const imgLenses = makeCodeLensProvider().provideCodeLenses(imgLensDoc);
  ok(imgLenses.length === 2, '图片引用：内嵌 WaveJSON 的 PNG 与 SVG 各给一个 CodeLens，普通图/远程图不给');
  ok(imgLenses[0].range.line === 2 && imgLenses[0].command.command === 'wavedrom-gui.editImage'
    && imgLenses[0].command.arguments[0].src === './wave.png', '图片 CodeLens 落在引用行，指向 editImage，参数带原始引用路径');
  ok(imgLenses[1].range.line === 8 && imgLenses[1].command.arguments[0].src === './wave.svg', '带 title 的 SVG 引用同样命中（路径取到空白为止）');

  /* CodeLens 点击：打开前重新探测，文件没了/元数据没了要提示而不是打开错图 */
  fakePanels.length = 0; fakeMessages.length = 0;
  await editImageCommand({ kind: 'image', docPath: mdPath, src: './wave.png' });
  ok(fakePanels.length === 1, 'editImage：命中内嵌 WaveJSON 时打开编辑器');
  fakePanels.length = 0; fakeMessages.length = 0;
  await editImageCommand({ kind: 'image', docPath: mdPath, src: './plain.png' });
  await editImageCommand({ kind: 'image', docPath: mdPath, src: './nofile.png' });
  await editImageCommand({ kind: 'fence', docPath: mdPath, fenceRaw: 'x' });
  ok(fakePanels.length === 0 && fakeMessages.length === 2, 'editImage：无元数据/文件不存在时提示，非法参数静默忽略');

  /* 8b-3. 引用式图片 CodeLens + 围栏内排除 */
  const refLensDoc = {
    languageId: 'markdown',
    uri: { fsPath: mdPath },
    getText: () => '# t\n\n![波形][pic]\n\n![别名][]\n\n```text\n![波形](./wave.png)\n```\n\n[pic]: ./wave.png\n[别名]: <./wave.svg> "标题"\n',
  };
  const refLenses = makeCodeLensProvider().provideCodeLenses(refLensDoc);
  ok(refLenses.length === 2, '引用式图片：完整式与折叠式各给一个 CodeLens，定义行与围栏内的行内引用不给');
  ok(refLenses[0].range.line === 2 && refLenses[0].command.arguments[0].src === './wave.png', '引用式：定义出现在使用之后也能解析（label 大小写/空白折叠）');
  ok(refLenses[1].range.line === 4 && refLenses[1].command.arguments[0].src === './wave.svg', '折叠式引用回退用 alt 作 label，<尖括号路径> 带标题的定义可解析');

  /* 8b-4. preview.js 宽松解析：与 CLI/编辑器同一覆盖面，且不做任何求值 */
  const previewSrcFull = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.js'), 'utf8');
  const looseSrc = /function parseLoose\(text\) \{[\s\S]*?return JSON\.parse\(out\);\n  \}/.exec(previewSrcFull);
  ok(looseSrc, 'preview.js 内置无求值的宽松解析器');
  const sb = { JSON };
  vm.createContext(sb);
  vm.runInContext(looseSrc[0], sb);
  const lenient = '{ // 行注释\n  /* 块注释 */\n  signal: [ // 行尾注释\n    { name: \'clk\', wave: \'p...\', },\n  ],\n}';
  ok(JSON.stringify(sb.parseLoose(lenient)) === JSON.stringify({ signal: [{ name: 'clk', wave: 'p...' }] }), '宽松解析：注释/免引号键/单引号/尾逗号与 CLI 同覆盖面');
  ok(sb.parseLoose('{"a": "http://x //b"}').a === 'http://x //b', '字符串内的 // 不当注释');
  ok(sb.parseLoose('{"a": "值, }"}').a === '值, }', '字符串内的「, }」不被当尾逗号');
  ok(sb.parseLoose("{a: 'x\"y'}").a === 'x"y', '单引号串转双引号时内部双引号补转义');
  ok((() => { try { sb.parseLoose('{a: process.mainModule.require("child_process")}'); return false; } catch (e) { return true; } })(), '宽松解析不求值：JS 表达式只会解析失败而非执行');

  /* 8b-5. P0 收敛：hash 链接与文件导入走无求值解析，eval 只留给用户亲手输入 */
  const editorSrcFull = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const edLoose = /function parseLoose\(text\) \{[\s\S]*?return JSON\.parse\(out\);\n\}/.exec(editorSrcFull);
  ok(edLoose, 'index.html 里有 parseLoose');
  /* 双副本逐字同步（去除全部空白后比较，兼容缩进差异） */
  const squash = x => x.replace(/\s+/g, '');
  ok(squash(edLoose[0]) === squash(looseSrc[0]), 'index.html 与 preview.js 的 parseLoose 逐字同步');
  const ldBody = /function loadDocFromHash\(\) \{[\s\S]*?\n\}/.exec(editorSrcFull)[0];
  ok(ldBody.includes('parseLoose(') && !ldBody.includes('parseWaveJSON('), 'hash 导入（含 #LZ 压缩链）只用 parseLoose，不触碰 eval');
  const imStart = editorSrcFull.indexOf('function importFile');
  const imCall = editorSrcFull.indexOf('applyDocJSON(', imStart);
  ok(imStart >= 0 && imCall > imStart && !editorSrcFull.slice(imStart, imCall).includes('parseWaveJSON('), '文件导入只用 parseLoose');
  ok((editorSrcFull.match(/parseWaveJSON\(/g) || []).length === 3, 'parseWaveJSON（求值）全库仅 3 处：定义 + 代码框 + 粘贴框');
  const sb2 = { JSON };
  vm.createContext(sb2);
  vm.runInContext(edLoose[0], sb2);
  ok(JSON.stringify(sb2.parseLoose("{ signal: [ { name: 'clk', wave: 'p...', }, ], } // 尾注")) === JSON.stringify({ signal: [{ name: 'clk', wave: 'p...' }] }), 'index.html 的 parseLoose 同样吃宽松写法');

  /* 8b-6. 字体偏好：旧配置迁移、系统模式零请求、在线字体回退/成功/失败/迟到回调 */
  const fontCoreStart = editorSrcFull.indexOf('const ONLINE_FONTS =');
  const fontCoreSrc = editorSrcFull.slice(
    fontCoreStart,
    editorSrcFull.indexOf('\napplyFonts();', fontCoreStart) + '\napplyFonts();'.length
  );
  ok(fontCoreSrc.includes('function ensureOnlineFont') && fontCoreSrc.includes('function applyFonts'), '能取出完整的字体加载核心');
  const makeFontSandbox = (initial = {}, faces = [{}]) => {
    const store = Object.assign({}, initial), vars = {}, links = [], timers = new Map();
    let timerId = 0;
    const mkNode = (tag, attrs) => ({
      tag, attrs: attrs || {}, handlers: {}, children: [], style: {}, removed: false,
      addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
      appendChild(child) { this.children.push(child); return child; },
      remove() { this.removed = true; },
    });
    const sandbox = {
      console, Promise,
      tryGet: k => (k in store ? store[k] : null),
      storeSet: (k, v) => { store[k] = v; },
      i18n: s => s,
      h: mkNode,
      appReady: false,
      resetLabelWidths() {},
      document: {
        documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } },
        querySelectorAll: () => [],
        head: { appendChild: link => { links.push(link); return link; } },
        fonts: { load: () => Promise.resolve(faces) },
      },
      setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; },
      clearTimeout: id => timers.delete(id),
    };
    vm.createContext(sandbox);
    vm.runInContext(fontCoreSrc, sandbox);
    return {
      store, vars, links, timers, sandbox,
      run: code => vm.runInContext(code, sandbox),
      flush: async () => { await Promise.resolve(); await Promise.resolve(); },
    };
  };

  const migrated = makeFontSandbox({
    'wdgui-uifont': 'custom', 'wdgui-uifont-custom': 'Legacy Mono', 'wdgui-datafont-size': '99',
  });
  ok(migrated.run("state_font.uiSource === 'system' && state_font.uiSystem === 'Legacy Mono'"), '旧 custom 字体偏好迁移为系统字体');
  ok(migrated.run('state_font.dataSize') === 22, '旧字号超出上限时收敛到 22px');

  const systemOnly = makeFontSandbox({
    'wdgui-uifont-source': 'system', 'wdgui-datafont-source': 'system',
  });
  ok(systemOnly.links.length === 0, '系统字体模式不创建在线字体样式表');

  const onlineOk = makeFontSandbox();
  ok(onlineOk.vars['--font-ui'] === '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif'
    && onlineOk.links.length === 1, '在线字体加载前先使用系统回退栈');
  onlineOk.links[0].handlers.load.forEach(fn => fn());
  await onlineOk.flush();
  ok(onlineOk.vars['--font-ui'].startsWith('"LXGW WenKai Mono"')
    && onlineOk.run("fontStatus.ui === 'ready'"), '字体真实可用后才切换为在线字体');

  const onlineFail = makeFontSandbox({}, []);
  onlineFail.links[0].handlers.load.forEach(fn => fn());
  await onlineFail.flush();
  ok(onlineFail.links[0].removed && onlineFail.run("onlineFontCache.get('lxgw-mono').status") === 'failed'
    && onlineFail.vars['--font-ui'].startsWith('"PingFang SC"'), '字体不可用时移除样式表并保留系统回退');

  const stale = makeFontSandbox();
  stale.run("setSystemFont('ui', 'Stale Safe')");
  stale.links[0].handlers.load.forEach(fn => fn());
  await stale.flush();
  ok(stale.vars['--font-ui'].startsWith('"Stale Safe"'), '迟到在线字体不会覆盖用户新选系统字体');

  /* 系统字体枚举被拒绝/不支持时，手动输入入口始终可用 */
  const fontPickerSrc = editorSrcFull.slice(editorSrcFull.indexOf('let fontPop = null;'), editorSrcFull.indexOf('/* 语言菜单：'));
  const makePickerSandbox = queryLocalFonts => {
    const mkNode = (tag, attrs, ...children) => ({
      tag, attrs: attrs || {}, children, style: {}, handlers: {}, textContent: '', offsetWidth: 280, offsetHeight: 320,
      addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
      appendChild(child) { this.children.push(child); return child; },
      remove() {}, focus() {},
    });
    const sandbox = {
      console, Promise, Set, Map,
      i18n: s => s,
      h: mkNode,
      closeFontPop() {}, closeSetPop() {},
      state_font: { uiSystem: '', dataSystem: '' },
      FONT_SAMPLE: '永东灵式 Aa Bb 012',
      FONT_FALLBACKS: { ui: 'system-ui, sans-serif', mono: 'monospace' },
      cleanFontFamily: s => String(s || '').trim().replace(/["'\\,;{}]/g, '').slice(0, 80),
      setSystemFont() {},
      document: { body: { appendChild() {} } },
      window: { innerWidth: 1000, innerHeight: 800, queryLocalFonts },
    };
    vm.createContext(sandbox);
    vm.runInContext(fontPickerSrc, sandbox);
    return sandbox;
  };
  const pickerDenied = makePickerSandbox(() => Promise.reject(new Error('denied')));
  pickerDenied.openFontPop({ getBoundingClientRect: () => ({ left: 10, right: 40, top: 10 }) }, 'ui');
  await Promise.resolve(); await Promise.resolve();
  ok(vm.runInContext('fontPop', pickerDenied).el.children[2].textContent.includes('可手动输入字体族名'), '系统字体权限被拒时保留手动输入兜底');

  /* 字号只进入自有渲染/导出：官方预览函数不读字体偏好，编辑区导出从真实计算样式取字号 */
  const previewFnSrc = /function renderPreview\(prebuilt\) \{[\s\S]*?\n\}/.exec(editorSrcFull)[0];
  ok(!previewFnSrc.includes('state_font') && !previewFnSrc.includes('--font-'), '右侧官方 WaveDrom 预览不注入字号或字体偏好');
  const exportSrc = editorSrcFull.slice(editorSrcFull.indexOf('function buildEditorSvg()'), editorSrcFull.indexOf('/* ---------- 导出 drawio'));
  ok(exportSrc.includes('const fsTime = fsOf(') && exportSrc.includes("'font-size': fsTime")
    && exportSrc.includes("replaceAll('var(--font-mono)', mono)"), '编辑区 SVG 导出跟随计算字号并解析字体变量');
  ok(/setAttribute\('font-size', String\(state_font\.dataSize/.test(editorSrcFull)
    && /state_font\.dataSize \/ 15/.test(editorSrcFull), '自有画布文字与节点几何共同跟随数据字号');
  ok(editorSrcFull.includes('async function buildEditorDrawio') && editorSrcFull.includes('function buildEditorExcalidraw')
    && (editorSrcFull.match(/const svg = buildEditorSvg\(\);/g) || []).length >= 2, 'drawio 与 Excalidraw 共用同一棵编辑区 SVG');

  /* ---- 9. 编辑面板位置设置（wavedrom-gui.editorPanelPosition，默认 beside） ---- */
  const { editorPanelPosition, openEditor } = ext.__test;
  const openWith = async pos => {
    fakePanels.length = 0; fakeCommands.length = 0;
    if (pos === undefined) delete fakeConfig.editorPanelPosition;
    else fakeConfig.editorPanelPosition = pos;
    openEditor({ kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 });
    await new Promise(r => setTimeout(r, 30)); // 等 placePanel 的异步判断
    const p = fakePanels[0];
    return { column: p && p.column, width: p && p.webview.html.length, commands: fakeCommands.slice() };
  };
  const MOVE_BELOW = 'workbench.action.moveEditorToBelowGroup';
  const MOVE_NEW_WINDOW = 'workbench.action.moveEditorToNewWindow';

  ok(editorPanelPosition() === 'current', '未配置时入口位置为 current');
  const def = await openWith(undefined);
  ok(def.column === fakeVscode.ViewColumn.Active && def.commands.length === 0, 'current（默认）：开在当前栏里作标签页，不新增分栏、不调用移动命令');
  ok(def.width > 1000, '默认位置：面板载入了编辑器界面');

  const beside = await openWith('beside');
  ok(beside.column === fakeVscode.ViewColumn.Beside && beside.commands.length === 0, 'beside：在右侧新开一栏，不调用任何移动命令');

  const below = await openWith('below');
  ok(below.column === fakeVscode.ViewColumn.Active, 'below：先落在当前栏');
  ok(below.commands.join(',') === MOVE_BELOW, 'below：随后交给「移动到下方组」命令（VS Code 会按需新建该组）');

  const win = await openWith('newWindow');
  ok(win.column === fakeVscode.ViewColumn.Active, 'newWindow：先落在当前栏');
  ok(win.commands.join(',') === MOVE_NEW_WINDOW, 'newWindow：随后交给「移动到新窗口」命令');

  fakeConfig.editorPanelPosition = '乱填的';
  const bad = await openWith('乱填的');
  ok(editorPanelPosition() === 'current' && bad.column === fakeVscode.ViewColumn.Active && bad.commands.length === 0, '取值非法时回退 current');
  delete fakeConfig.editorPanelPosition;

  /* 面板始终没拿到焦点时不许执行移动命令：那两个命令作用于活动编辑器，否则会把预览搬走 */
  fakePanels.length = 0; fakeCommands.length = 0;
  fakeConfig.editorPanelPosition = 'below';
  fakeNewPanelActive = false;
  openEditor({ kind: 'fence', docPath: mdPath, fenceRaw: A2, line: 2 });
  await new Promise(r => setTimeout(r, 700));
  fakeNewPanelActive = true;
  ok(fakeCommands.length === 0, '面板未取得焦点时不执行移动命令（不搬走别的编辑器）');
  delete fakeConfig.editorPanelPosition;

  const posProp = pkg.contributes.configuration.properties['wavedrom-gui.editorPanelPosition'];
  ok(posProp && posProp.default === 'current' && posProp.enum.join(',') === 'current,beside,below,newWindow', 'package.json 声明了面板位置设置，默认 current、四个可选值');

  /* ---- 9b. 图片像素写回：关闭/切走面板立即落盘，不同源的像素不写 ---- */
  const pxDoc1 = JSON.stringify({ signal: [{ name: 'p1', wave: '1.' }] });
  const pxDoc2 = JSON.stringify({ signal: [{ name: 'p2', wave: '0.' }] });
  const pxDoc3 = JSON.stringify({ signal: [{ name: 'p3', wave: '1.' }] });
  const pxPath = path.join(tmp, 'px.png');
  fs.writeFileSync(pxPath, png2); // 初始内容：png1 之外的像素 + json2 元数据
  const openImg = () => {
    fakePanels.length = 0; fakeCommands.length = 0;
    openEditor({ kind: 'image', docPath: docMd, imgPath: pxPath });
    return fakePanels[0];
  };

  /* 关闭面板：宿主手里的像素 + 最新元数据一次落盘，并刷新预览 */
  let pxPanel = openImg();
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc1, text: null });
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDoc1, 'save 消息即时更新图片元数据（像素不动）');
  ok(pxPanel.webview.html.includes('"kind":"skill-modern"'), '无标记 PNG 打开即注入 skill-modern 渲染器（兜底默认）');
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc1, png: png1.toString('base64') });
  pxPanel.dispose();
  /* 落盘 = 光栅化像素 + 来源标记固化（skill-modern，兜底判定的来源）+ 最新元数据。
     标记必须随像素重新嵌入：canvas 产物不含原文件 iTXt，丢标记会让第二轮编辑漂成现代 */
  ok(fs.readFileSync(pxPath).equals(meta.pngReplaceITXt(
    meta.pngInsertITXt(png1, meta.WD_EXPORT_KEYWORD, 'export=skill-modern'),
    meta.WD_PNG_KEYWORD, pxDoc1)), '关闭面板：像素按上报内容重写，固化来源标记并嵌入最新元数据');
  ok(fakeCommands.includes('markdown.preview.refresh'), '像素落盘后主动刷新 Markdown 预览');
  ok(!fs.existsSync(pxPath + '.wdtmp'), '临时文件已清理（临时文件 + rename 原子写）');

  /* 像素与当前元数据不同源（渲染没跟上）时不写：保持「元数据新、像素旧」的现状语义 */
  pxPanel = openImg();
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc2, text: null });
  const beforeStale = fs.readFileSync(pxPath);
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc1, png: png1.toString('base64') });
  pxPanel.dispose();
  ok(fs.readFileSync(pxPath).equals(beforeStale), '不同源的迟到像素不落盘（不覆盖刚写回的新元数据）');

  /* 切走面板标签同样立即落盘（placePanel 搬动面板时 pendingPx 为空，自然跳过） */
  pxPanel = openImg();
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc3, text: null });
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc3, png: png1.toString('base64') });
  pxPanel.fireViewState(false);
  ok(fs.readFileSync(pxPath).equals(meta.pngReplaceITXt(
    meta.pngInsertITXt(png1, meta.WD_EXPORT_KEYWORD, 'export=skill-modern'),
    meta.WD_PNG_KEYWORD, pxDoc3)), '切走标签：像素立即落盘（含固化的来源标记）');
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDoc3, '落盘内容内嵌的元数据与像素同源');

  /* 去抖落盘与提示时机：停手 250ms 后自动写盘，且这一轮不弹状态栏提示（面板可见时画面本身
     就在变）；提示只在切走 / 关闭那次弹。去抖窗口内的第二次改动会把写盘整体后移（合并成一次），
     这正是突发编辑不被放大成多次写盘的机制 */
  const pxDoc4 = JSON.stringify({ signal: [{ name: 'p4', wave: '1.' }] });
  const pxDoc5 = JSON.stringify({ signal: [{ name: 'p5', wave: '0.' }] });
  const pxPixels = () => fs.readFileSync(pxPath);
  const pxWritten = (doc) => pxPixels().equals(meta.pngReplaceITXt(
    meta.pngInsertITXt(png1, meta.WD_EXPORT_KEYWORD, 'export=skill-modern'), meta.WD_PNG_KEYWORD, doc));
  const FLUSH_MS = 250; // 与 extension.js 的 FLUSH_MS 对齐（这里只用来摆等待时间的余量）
  const toastBase = statusMessages.length;
  pxPanel = openImg();
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc4, text: null });
  const toastAfterSave4 = statusMessages.length; // 元数据写回自己会提示一条（saveBack，与本次改动无关）
  const pxAfterSave4 = pxPixels(); // save 只动元数据，像素要等去抖
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc4, png: png1.toString('base64') });
  ok(pxPixels().equals(pxAfterSave4), '去抖到期前只更新元数据，像素保持上一版');
  /* 窗口内再来一次改动：计时器重置，第一次的到期时间（FLUSH_MS）已过也不该落盘 */
  await new Promise(r => setTimeout(r, FLUSH_MS / 2));
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc5, text: null });
  const toastAfterSave5 = statusMessages.length;
  const pxAfterSave5 = pxPixels();
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc5, png: png1.toString('base64') });
  await new Promise(r => setTimeout(r, FLUSH_MS * 3 / 4)); // 已越过第一次的到期点，仍未到第二次
  ok(pxPixels().equals(pxAfterSave5), '去抖窗口内的第二次改动把写盘整体后移（合并成一次，不中途落盘）');
  await new Promise(r => setTimeout(r, FLUSH_MS * 3 / 4)); // > 第二次的到期点
  ok(pxWritten(pxDoc5), '停手后去抖自动落盘并写入最后一次的像素（不必关闭面板）');
  ok(statusMessages.length === toastAfterSave5, '去抖那一轮不弹「已重绘并保存」（面板可见，画面自己就在变）');
  pxPanel.fireViewState(false); // 切走面板：本轮已落盘、pendingPx 为空，自然跳过（也证明不会重复写）
  ok(pxWritten(pxDoc5), '切走标签：无待写内容时不重复落盘，文件内容不变');
  ok(statusMessages.length === toastAfterSave5, '没有实际写盘就不弹提示（提示与写盘同源）');
  /* 又改一次再切走：这次有待写内容 → 立即落盘 + 提示一次 */
  const pxDoc6 = JSON.stringify({ signal: [{ name: 'p6', wave: '1.' }] });
  pxPanel.webview._onMsg({ type: 'save', json: pxDoc6, text: null });
  const toastAfterSave6 = statusMessages.length;
  pxPanel.webview._onMsg({ type: 'pixels', json: pxDoc6, png: png1.toString('base64') });
  pxPanel.fireViewState(false);
  ok(pxWritten(pxDoc6), '切走标签立即落盘（不等去抖）');
  ok(statusMessages.length === toastAfterSave6 + 1, '「已重绘并保存」只在切走 / 关闭那次弹');
  ok(toastBase >= 0 && toastAfterSave4 > toastBase, '（前提）图片元数据写回本身会提示一条，基线取在它之后');
  delete fakeConfig.saveMode; // 9b 测完 live 档，下面回到「不设任何配置」的默认档

  /* ---- 9c. 手动保存档（默认）：改动先攒在宿主，提交才碰磁盘 ---- */
  ok(ext.__test.saveMode() === 'button', 'saveMode：未设置时默认手动保存（button）');
  fakeConfig.saveMode = 'nope';
  ok(ext.__test.saveMode() === 'button', 'saveMode：非法取值回退 button');
  delete fakeConfig.saveMode;

  const pxDocA = JSON.stringify({ signal: [{ name: 'pa', wave: '1.' }] });
  const pxDocB = JSON.stringify({ signal: [{ name: 'pb', wave: '0.' }] });
  const pxDocC = JSON.stringify({ signal: [{ name: 'pc', wave: '1.' }] });
  const saveViaTitle = () => fakeRegisteredCommands['wavedrom-gui.savePanel']();

  /* 改动到手不碰文件，但三处状态都要跟上：标题前缀 !、按钮可用态、面板顶栏胶囊 */
  fs.writeFileSync(pxPath, png2);
  const mPanel = openImg();
  const mTitle0 = mPanel.title;
  ok(/^WaveDrom Editor — |^WaveDrom 编辑 — /.test(mTitle0), '面板标题未加脏标记时保持原样');
  mPanel.webview._onMsg({ type: 'save', json: pxDocA, text: null });
  ok(fs.readFileSync(pxPath).equals(png2), '手动档：save 消息不写文件');
  ok(mPanel.title === '! ' + mTitle0, '手动档：标题前缀 ! ——比那颗点更像「有事没处理」，也不会被当成文件名（webview 拿不到原生脏点，只能自绘）');
  ok(contextKeys.wavedromGuiDirty === true, '手动档：脏时点亮标题栏那颗按钮（setContext wavedromGuiDirty）');
  ok(mPanel._posted.some(m => m.type === 'saveState' && m.state === 'dirty' && m.btn), '手动档：面板顶栏收到脏态（连按钮文案一起给）');
  ok(/\.topbar \.spacer/.test(mPanel.webview.html), '面板注入了顶栏状态胶囊的挂载代码（按钮就在胶囊里）');
  mPanel.webview._onMsg({ type: 'pixels', json: pxDocA, png: png1.toString('base64') });
  ok(fs.readFileSync(pxPath).equals(png2), '手动档：像素到手也不自动写盘（live 档才会）');
  await new Promise(r => setTimeout(r, FLUSH_MS));
  ok(fs.readFileSync(pxPath).equals(png2), '手动档：去抖计时器不会替用户写盘（只有提交会）');

  /* 提交：元数据 + 同源像素一次落盘，脏标记三处一起撤 */
  await saveViaTitle();
  ok(fs.readFileSync(pxPath).equals(meta.pngReplaceITXt(
    meta.pngInsertITXt(png1, meta.WD_EXPORT_KEYWORD, 'export=skill-modern'),
    meta.WD_PNG_KEYWORD, pxDocA)), '提交：像素与元数据一起写回，来源标记照旧固化');
  ok(mPanel.title === '\u2713 ' + mTitle0, '提交后标题前缀换成 ✓：落盘这件事留在标签上，不只是撤掉标记');
  ok(contextKeys.wavedromGuiDirty === false, '提交后按钮回到淡显（位置不动）');
  ok(mPanel._posted.slice(-1)[0].type === 'saveState' && mPanel._posted.slice(-1)[0].state === 'saved', '提交后顶栏胶囊切到「已保存」');

  /* 胶囊那颗「保存」是同一命令的另一条入口：文档随 commit 一起送来，宿主立刻落盘 */
  mPanel.webview._onMsg({ type: 'save', json: pxDocC, text: null, commit: true });
  await new Promise(r => setTimeout(r, 0));
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDocC, '带 commit 的 save 消息：立刻写回它带来的那份文档');
  ok(mPanel.title === '\u2713 ' + mTitle0, '那颗按钮不会先标脏再翻回来（标题一直停在 ✓）');
  ok(mPanel._posted.filter(m => m.state === 'dirty').length === 1, '全程只发过一次脏态（按钮那次提交没把它抖出来）');
  /* 按钮取不到文档时的兜底：只发 commit，宿主按手里已有的那份提交 */
  mPanel.webview._onMsg({ type: 'save', json: pxDocA, text: null });
  mPanel.webview._onMsg({ type: 'commit' });
  await new Promise(r => setTimeout(r, 0));
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDocA, '兜底的 commit 消息：按宿主手里已有的 pending 提交');

  /* 像素比提交晚到手：先写元数据，那一帧到了立刻补写（提交不必干等画面）。
     这里不能用「文件字节变没变」判断补写：png1 / png2 像素相同、只差 iTXt，补写后的
     字节序列与只写元数据的结果恰好一致，所以改看落盘的副作用（刷新 Markdown 预览）。 */
  const mPanel2 = openImg();
  mPanel2.webview._onMsg({ type: 'save', json: pxDocB, text: null });
  await saveViaTitle();
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDocB, '提交时像素还没跟上：元数据先写回');
  ok(!fakeCommands.includes('markdown.preview.refresh'), '那一帧还没到手时不写像素（也就不会刷预览）');
  mPanel2.webview._onMsg({ type: 'pixels', json: pxDocB, png: png2.toString('base64') });
  ok(fakeCommands.includes('markdown.preview.refresh'), '晚到的一帧像素到手后立刻补写（提交不必干等画面）');
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDocB, '补写仍带上刚提交的那份元数据');
  /* 提交后又改了：脏标记重新亮起，晚到的旧帧不许再写盘 */
  mPanel2.webview._onMsg({ type: 'save', json: pxDocC, text: null });
  ok(mPanel2.title.indexOf('! ') === 0, '提交后再改动：前缀从 ✓ 换回 !');

  /* 关面板：不写盘，改成事后补救（VS Code 不给 WebviewPanel 关闭前否决的钩子） */
  const mPanel3 = openImg();
  const beforeClose = fs.readFileSync(pxPath);
  mPanel3.webview._onMsg({ type: 'save', json: pxDocA, text: null });
  mPanel3.webview._onMsg({ type: 'pixels', json: pxDocA, png: png1.toString('base64') });
  fakeMessages.length = 0;
  fakeWarnResult = 'Save anyway';
  mPanel3.dispose();
  ok(fs.readFileSync(pxPath).equals(beforeClose), '手动档：关面板不写盘');
  ok(fakeMessages.length === 1 && fakeMessages[0][0] === 'warn' && /unsaved|没保存/.test(fakeMessages[0][1]), '关面板时提示还有未保存的改动');
  ok(fakeMessages[0][2].includes('Save anyway') && fakeMessages[0][2].includes('Discard'), '通知给出「仍然保存 / 丢弃」两颗按钮');
  await new Promise(r => setTimeout(r, 20));
  ok(meta.pngExtractWaveJSON(fs.readFileSync(pxPath)) === pxDocA, '点「仍然保存」：宿主手里的最后一份文档照常落盘');

  /* 选丢弃：什么都不写；此时没有活动面板，命令只提示一句 */
  const mPanel4 = openImg();
  const beforeDiscard = fs.readFileSync(pxPath);
  mPanel4.webview._onMsg({ type: 'save', json: pxDocB, text: null });
  fakeWarnResult = 'Discard';
  fakeMessages.length = 0;
  mPanel4.dispose();
  await new Promise(r => setTimeout(r, 20));
  ok(fs.readFileSync(pxPath).equals(beforeDiscard), '点「丢弃」：绝不悄悄写文件');
  fakeWarnResult = null;
  fakeMessages.length = 0;
  await saveViaTitle();
  ok(fakeMessages.length === 1 && fakeMessages[0][0] === 'info' && /No WaveDrom editor panel/.test(fakeMessages[0][1]), '没有活动面板时保存命令只提示、不写任何东西');

  /* 代码块目标：文档本来干净 → 提交顺手保存文件；文档已被用户改脏 → 只应用编辑 */
  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n\n正文\n');
  const mFence = fakeVscode.window.createWebviewPanel('x', 'WaveDrom Editor — writeback.md', 1);
  setupEditorPanel(mFence, { kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A, null, null);
  mFence.webview._onMsg({ type: 'save', json: A2, text: null });
  ok(getDoc().indexOf('p.......') < 0, '手动档：代码块改动没写进文档（不再实时改 buffer）');
  savedDocs.length = 0;
  await saveViaTitle();
  ok(JSON.parse(firstFenceBody(getDoc())).signal[0].wave === 'p.......', '提交：改动写进 markdown 文档');
  ok(savedDocs.includes(mdPath), '干净文档：提交顺手把文件也保存（一步到位）');
  // 用户自己在文档里有未保存编辑时，不代按 Ctrl+S
  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n\n正文\n');
  fakeDocs.get(mdPath).isDirty = true;
  const mFence2 = fakeVscode.window.createWebviewPanel('x', 'WaveDrom Editor — writeback.md', 1);
  setupEditorPanel(mFence2, { kind: 'fence', docPath: mdPath, fenceRaw: A, line: 2 }, A, null, null);
  mFence2.webview._onMsg({ type: 'save', json: A2, text: null });
  savedDocs.length = 0;
  await saveViaTitle();
  ok(JSON.parse(firstFenceBody(getDoc())).signal[0].wave === 'p.......', '脏文档：提交仍把改动应用到 buffer');
  ok(savedDocs.length === 0, '脏文档：不代用户 save()，免得把他没保存的内容一起落盘');
  mFence2.dispose();

  /* Ctrl+S 被面板接走了，「没有待提交改动」时它也别空转：live 档的写回只到 buffer，
     键位就替用户把那份文档落盘；文档已经干净时什么都不做。 */
  setDoc('# t\n\n```wavedrom\n' + A + '\n```\n\n正文\n');
  fakeConfig.saveMode = 'live';
  const mLiveFence = fakeVscode.window.createWebviewPanel('x', 'WaveDrom Editor — writeback.md', 1);
  setupEditorPanel(mLiveFence, { kind: 'fence', docPath: mdPath, line: 2, fenceRaw: A }, A, null, null);
  savedDocs.length = 0;
  mLiveFence.webview._onMsg({ type: 'save', json: A2, text: null });
  await new Promise(r => setTimeout(r, 20));              // saveBack 是异步的，等它跑完
  ok(JSON.parse(firstFenceBody(getDoc())).signal[0].wave === 'p.......', 'live 档：改动实时进 buffer');
  ok(savedDocs.length === 0, 'live 档：只改 buffer，文件仍等用户保存');
  await saveViaTitle();
  ok(savedDocs.includes(mdPath), 'live 档按 Ctrl+S：没有待提交改动时替用户把文档落盘');
  savedDocs.length = 0;
  await saveViaTitle();
  ok(savedDocs.length === 0, '文档已干净：不再空转一次保存');
  mLiveFence.dispose();
  delete fakeConfig.saveMode;

  /* 贡献点：命令 / 标题栏按钮 / 键位 / 设置声明 */
  const saveCmd = pkg.contributes.commands.find(c => c.command === 'wavedrom-gui.savePanel');
  ok(saveCmd && saveCmd.category === 'WaveDrom' && saveCmd.icon === '$(save)', 'package.json：注册了带 $(save) 图标的保存命令');
  const titleMenu = pkg.contributes.menus['editor/title'].find(m => m.command === 'wavedrom-gui.savePanel');
  ok(titleMenu && titleMenu.when.includes('activeWebviewPanelId == wavedromGuiEditor'), 'package.json：按钮只出现在波形编辑面板的标签栏');
  ok(titleMenu.enablement === 'wavedromGuiDirty', 'package.json：干净时按钮淡显（enablement 走脏标记）');
  const saveKb = pkg.contributes.keybindings.find(k => k.command === 'wavedrom-gui.savePanel');
  ok(saveKb && saveKb.key === 'ctrl+s' && saveKb.mac === 'cmd+s' && saveKb.when === titleMenu.when, 'package.json：面板聚焦时 Ctrl/Cmd+S 走这颗保存');
  ok(pkg.contributes.menus.commandPalette.some(m => m.command === 'wavedrom-gui.savePanel' && m.when === 'false'), 'package.json：命令面板里不露这条（没有面板时它无意义）');
  const smProp = pkg.contributes.configuration.properties['wavedrom-gui.saveMode'];
  ok(smProp && smProp.enum.join(',') === 'button,live' && smProp.default === 'button', 'package.json：saveMode 两档、默认 button');
  ok(smProp.enumItemTitles.length === 2 && smProp.enumDescriptions.length === 2, 'package.json：选项名与说明各两条（老版本靠说明行兜住中文名）');
  mPanel.dispose(); mPanel2.dispose();

  /* ---- 10. 中英双语：扩展宿主 l10n 包 + package.nls 包 ---- */
  const readJson = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
  const l10nEn = readJson('l10n/bundle.l10n.json');
  const l10nZh = readJson('l10n/bundle.l10n.zh-cn.json');
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');

  /* 源语言是英文：从 extension.js 里把 t('…') 与 EXPIRED 用到的串全数抽出 */
  const tKeys = new Set([...extSrc.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map(m => m[1]));
  const expiredKey = /const EXPIRED = '((?:[^'\\]|\\.)*)'/.exec(extSrc);
  if (expiredKey) tKeys.add(expiredKey[1]);
  ok(tKeys.size >= 18, '扩展里的运行时文案都走 t()（共 ' + tKeys.size + ' 条）');
  const missingZh = [...tKeys].filter(k => !(k in l10nZh));
  ok(missingZh.length === 0, 'zh 语言包覆盖全部运行时文案' + (missingZh.length ? '（缺：' + missingZh.join(' / ') + '）' : ''));
  const unusedZh = Object.keys(l10nZh).filter(k => !tKeys.has(k));
  ok(unusedZh.length === 0, 'zh 语言包没有多余键' + (unusedZh.length ? '（多：' + unusedZh.join(' / ') + '）' : ''));
  ok(Object.values(l10nZh).every(v => /[\u4e00-\u9fa5]/.test(v)), 'zh 语言包的值都是中文');
  ok(!Object.keys(l10nEn).length, '默认语言包为空（源语言即英文，无需翻译）');
  ok(l10nZh[expiredKey[1]] === 'WaveDrom: 预览里的图表已过期，重新打开预览后再试', '关键提示（预览过期）有中文译文');

  /* package.json 的贡献点用 %key% 占位符，两个 nls 包都要有 */
  const pkgRaw = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
  const nlsKeys = [...new Set([...pkgRaw.matchAll(/%([a-zA-Z0-9._-]+)%/g)].map(m => m[1]))];
  const nlsEn = readJson('package.nls.json');
  const nlsZh = readJson('package.nls.zh-cn.json');
  ok(nlsKeys.length >= 12, '命令/设置文案改用 %key% 占位符（共 ' + nlsKeys.length + ' 个）');
  ok(nlsKeys.every(k => k in nlsEn && k in nlsZh), 'package.nls.json 与 zh-cn 覆盖全部占位符');
  ok(Object.keys(nlsEn).sort().join(',') === Object.keys(nlsZh).sort().join(','), 'en / zh 两份 nls 的键集合一致');
  ok(Object.values(nlsZh).every(v => /[\u4e00-\u9fa5]/.test(v)), 'nls zh 包的值都是中文');
  ok(Object.values(nlsEn).every(v => !/[\u4e00-\u9fa5]/.test(v)), 'nls en 包不含中文');
  ok(pkg.l10n === './l10n', 'package.json 声明了 l10n 目录');
  ok(!/[\u4e00-\u9fa5]/.test(pkg.contributes.commands.map(c => c.title).join('')), '命令标题里不再硬编码中文');

  /* zh 显示语言下，扩展宿主消息与预览里的文案都走中文包（webview 文案由扩展渲染进去） */
  fakeVscode.l10n = {
    t: (msg, ...args) => args.reduce((s, a, i) => s.replace('{' + i + '}', String(a)), l10nZh[msg] || msg),
  };
  const zhPreview = md.render('```wavedrom\n' + jsonSrc + '\n```\n', env);
  ok(/data-edit-label="编辑"/.test(zhPreview) && /data-edit-title="编辑（在可视化编辑器中打开）"/.test(zhPreview), 'zh：预览入口文案按语言渲染进 HTML');
  ok((zhPreview.match(/id="wd-i18n"/g) || []).length === 1, 'zh：文案元素每次渲染只插一份');
  ok(/data-edit-label="编辑"/.test(md.render('```wavedrom\n' + jsonSrc + '\n```\n', env)), 'zh：env 被复用时仍会插入文案元素（core 规则重置标记）');
  fakeMessages.length = 0;
  fakeUriHandler.handleUri(uriOf('vscodium://wavedrom-gui.wavedrom-gui-vscode/edit?k=deadbeef0123'));
  ok(/已过期/.test(fakeMessages[0][1] || ''), 'zh：宿主提示走中文语言包（带占位符替换）');
  fakeMessages.length = 0;
  await editFenceCommand({ kind: 'fence', docPath: mdPath, fenceRaw: '对不上的内容', line: 0 });
  ok(/找不到这个代码块/.test(fakeMessages[0][1] || ''), 'zh：错误消息同样翻译');
  delete fakeVscode.l10n;

  const enPreview = md.render('```wavedrom\n' + jsonSrc + '\n```\n', env);
  ok(/data-edit-label="Edit"/.test(enPreview), 'en：无语言包时预览入口文案为英文源串');

  /* preview.js：读到 zh 文案元素时用中文，缺失时回退英文 */
  fakeI18nNode = fakeEl('div');
  fakeI18nNode.dataset.editLabel = '编辑';
  fakeI18nNode.dataset.editTitle = '编辑（在可视化编辑器中打开）';
  const zhBtn = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'button');
  const zhEdit = find(zhBtn, 'wd-edit');
  ok(zhEdit.getAttribute('aria-label') === '编辑' && /编辑（在可视化编辑器中打开）/.test(zhEdit.title || ''), 'zh：预览按钮读扩展给的文案');
  fakeI18nNode = null;
  const enBtn = runPreview(() => ({ svg: '<svg width="10" height="10"><g/></svg>' }), 'button');
  ok(find(enBtn, 'wd-edit').getAttribute('aria-label') === 'Edit', 'en：缺文案元素时回退英文');

  /* 编辑器面板（index.html）按 VS Code 语言初始化，且不覆盖用户选过的语言 */
  const zhPanel = buildEditorHtml('{"signal":[]}', 'k1');  ok(/localStorage\.getItem\('wdgui-lang'\)/.test(zhPanel) && /localStorage\.setItem\('wdgui-lang'/.test(zhPanel), '编辑器界面打开时按 VS Code 语言写入初始语言');
  ok(/localStorage\.getItem\('wdgui-lang'\)/.test(zhPanel) && zhPanel.indexOf("getItem('wdgui-lang')") < zhPanel.indexOf("setItem('wdgui-lang'"), '先判断是否已有语言偏好，有则不覆盖');

  /* ---- 11. 编辑器面板的视图模式（wavedrom-gui.editorViewMode，默认 auto） ---- */
  const { editorViewMode } = ext.__test;
  /* 只取扩展注入的那段初始化脚本——index.html 自己也有 wdgui-viewmode 字样，不能全串匹配 */
  const initScript = html => {
    const m = /<script>(try \{ if \(!localStorage\.getItem\('wdgui-lang'\)[\s\S]*?<\/script>)/.exec(html);
    return m ? m[1] : '';
  };
  ok(editorViewMode() === 'auto', '未配置时视图模式为 auto（默认）');
  const initDefault = initScript(buildEditorHtml('{"signal":[]}', 'k1'));
  ok(!/wdgui-viewmode/.test(initDefault), '默认（auto）：不碰布局偏好，沿用界面自己的设置');
  ok(/setItem\('wdgui-show-preview', '0'\)/.test(initDefault) && /setItem\('wdgui-show-code', '0'\)/.test(initDefault), '默认（auto）：「实时预览 / WaveJSON」右侧窗写入收起');
  ok(initDefault.indexOf('hash = ') > initDefault.indexOf("setItem('wdgui-show-preview'"), '右侧窗显隐写入发生在界面按 hash 启动之前');
  fakeConfig.editorViewMode = 'simple';
  const initSimple = initScript(buildEditorHtml('{"signal":[]}', 'k1'));
  ok(editorViewMode() === 'simple' && /setItem\('wdgui-viewmode', 'simple'\)/.test(initSimple) && !/wdgui-show-preview/.test(initSimple), 'simple：强制简约布局，不碰右侧窗显隐（手机布局本就收起）');
  fakeConfig.editorViewMode = '乱填的';
  ok(editorViewMode() === 'auto' && /setItem\('wdgui-show-preview', '0'\)/.test(initScript(buildEditorHtml('{"signal":[]}', 'k1'))), '取值非法时回退 auto');
  delete fakeConfig.editorViewMode;
  const vmProp = pkg.contributes.configuration.properties['wavedrom-gui.editorViewMode'];
  ok(vmProp && vmProp.default === 'auto' && vmProp.enum.join(',') === 'simple,auto', 'package.json 声明了视图模式设置，默认 auto、可选 simple/auto');

  /* ---- 11b. 「通道与分组」左栏（wavedrom-gui.editorSidePanel，默认展开） ---- */
  const { editorSidePanel } = ext.__test;
  ok(editorSidePanel() === 'shown', '未配置时左栏为 shown');
  ok(/setItem\('wdgui-side-dock', '1'\)/.test(initScript(buildEditorHtml('{"signal":[]}', 'k1'))), '默认：打开面板时把「通道与分组」左栏写成展开（界面自身默认是隐藏）');
  fakeConfig.editorSidePanel = 'auto';
  ok(editorSidePanel() === 'auto' && !/wdgui-side-dock/.test(initScript(buildEditorHtml('{"signal":[]}', 'k1'))), 'auto：注入脚本里不碰左栏显隐，沿用界面偏好');
  fakeConfig.editorSidePanel = '乱填的';
  ok(editorSidePanel() === 'shown' && /setItem\('wdgui-side-dock', '1'\)/.test(initScript(buildEditorHtml('{"signal":[]}', 'k1'))), '取值非法时回退 shown');
  delete fakeConfig.editorSidePanel;
  const spProp = pkg.contributes.configuration.properties['wavedrom-gui.editorSidePanel'];
  ok(spProp && spProp.default === 'shown' && spProp.enum.join(',') === 'shown,auto', 'package.json 声明了左栏设置，默认 shown、可选 shown/auto');
  /* 两项面板布局偏好互不影响 */
  fakeConfig.editorSidePanel = 'auto';
  const onlyView = initScript(buildEditorHtml('{"signal":[]}', 'k1'));
  ok(/setItem\('wdgui-show-preview', '0'\)/.test(onlyView) && !/wdgui-side-dock/.test(onlyView) && !/wdgui-viewmode/.test(onlyView), '视图模式与左栏两项设置各自独立生效');
  delete fakeConfig.editorSidePanel;

  /* ---- 12. 语言设置与中文保底（wavedrom-gui.language，默认 auto） ---- */
  const { languageSetting, uiLang, zhStrings, t } = ext.__test;
  ok(languageSetting() === 'auto' && uiLang() === 'en', '默认 language=auto（此断言时 env.language=en，故判定英文）');
  ok(Object.keys(zhStrings()).length >= 24, '自带中文表已从 l10n 包读入（' + Object.keys(zhStrings()).length + ' 条）');

  /* auto + 界面中文 + VS Code 本地化管道「什么都没翻出来」→ 仍走中文表（这就是用户报的故障场景） */
  fakeVscode.env.language = 'zh-cn';
  delete fakeVscode.l10n; // 模拟 l10n 缺失 / 管道静默返回源串
  ok(languageSetting() === 'auto' && uiLang() === 'zh', 'auto：env.language=zh-cn 判定为中文');
  ok(t('Edit waveform') === '编辑波形', 'auto + 中文界面 + 无 l10n：文案仍为中文（内置表兜底）');
  ok(t('WaveDrom: Failed to read the diagram — {0}', 'x') === 'WaveDrom: 读取图表失败 — x', '兜底路径下占位符替换正确');

  /* auto + 界面英文 → 英文源串 */
  fakeVscode.env.language = 'en-US';
  ok(uiLang() === 'en' && t('Edit waveform') === 'Edit waveform', 'auto：英文界面用英文源串');

  /* 语言信息拿不到 → 中文保底 */
  fakeVscode.env.language = '';
  ok(uiLang() === 'zh' && t('Edit waveform') === '编辑波形', 'auto：拿不到界面语言时中文保底');
  delete fakeVscode.env.language;
  ok(uiLang() === 'zh', 'auto：env.language 缺失同样中文保底');
  fakeVscode.env.language = 'en';

  /* 强制 zh / en 覆盖界面语言 */
  fakeConfig.language = 'zh';
  ok(uiLang() === 'zh' && t('Edit waveform') === '编辑波形', 'language=zh：英文界面下也强制中文');
  fakeVscode.l10n = { t: msg => msg }; // 管道只回源串，也不影响强制中文
  ok(t('Edit waveform') === '编辑波形', 'language=zh：不依赖 VS Code 管道');
  fakeConfig.language = 'en';
  fakeVscode.env.language = 'zh-cn';
  ok(uiLang() === 'en' && t('Edit waveform') === 'Edit waveform', 'language=en：中文界面下也强制英文');
  delete fakeVscode.l10n; delete fakeConfig.language;
  fakeVscode.env.language = 'en';

  /* 语言设置还会驱动编辑器界面的初始语言（两处一致） */
  fakeConfig.language = 'zh';
  ok(/setItem\('wdgui-lang', "zh"\)/.test(initScript(buildEditorHtml('{"signal":[]}', 'k1'))), 'language=zh：编辑器界面初始语言也写 zh');
  delete fakeConfig.language;

  const langProp = pkg.contributes.configuration.properties['wavedrom-gui.language'];
  ok(langProp && langProp.default === 'auto' && langProp.enum.join(',') === 'auto,zh,en', 'package.json 声明了语言设置，默认 auto、可选 auto/zh/en');

  /* zh-hans 兼容别名（万一宿主报的语言 id 不是 zh-cn） */
  const zhHansNls = readJson('package.nls.zh-hans.json');
  const zhHansBundle = readJson('l10n/bundle.l10n.zh-hans.json');
  ok(JSON.stringify(zhHansNls) === JSON.stringify(nlsZh), 'package.nls.zh-hans.json 与 zh-cn 内容一致');
  ok(JSON.stringify(zhHansBundle) === JSON.stringify(l10nZh), 'l10n/bundle.l10n.zh-hans.json 与 zh-cn 内容一致');

  /* ---- 13. 桌面端原格式保存：元数据替换 + JSON/SVG/PNG 保存路径与另存为默认格式 ---- */
  const desktopMetaStart = editorSrcFull.indexOf('const PNG_SIG =');
  const desktopMetaEnd = editorSrcFull.indexOf('/* 文件导入：', desktopMetaStart);
  const pngMetaStart = editorSrcFull.indexOf('async function pngWithMeta');
  const pngMetaEnd = editorSrcFull.indexOf('\nfunction download(', pngMetaStart);
  const desktopMeta = {
    i18n: s => s, TextEncoder, TextDecoder, Uint8Array, DataView, btoa, atob,
    Blob, Response, DecompressionStream, console,
  };
  vm.createContext(desktopMeta);
  vm.runInContext(editorSrcFull.slice(desktopMetaStart, desktopMetaEnd) + '\n' + editorSrcFull.slice(pngMetaStart, pngMetaEnd), desktopMeta);
  const svgSaved = desktopMeta.svgWithMeta('<svg xmlns="http://www.w3.org/2000/svg"><g id="waves_0"/></svg>', json1, 'wavedrom');
  const svgResaved = desktopMeta.svgWithMeta(svgSaved, json2, 'editor');
  ok(desktopMeta.svgExtractWaveJSON(svgResaved) === json2 && (svgResaved.match(/data-wavedrom/g) || []).length === 1, '桌面 SVG：重复保存只保留一份最新 WaveJSON');
  ok(desktopMeta.svgDetectExportKind(svgResaved) === 'editor', '桌面 SVG：保存后仍能识别编辑区渲染来源');
  let pngSaved = Uint8Array.from(desktopMeta.pngInsertITXt(Uint8Array.from(skeleton), desktopMeta.WD_PNG_KEYWORD, json1));
  pngSaved = desktopMeta.pngInsertITXt(pngSaved, desktopMeta.WD_EXPORT_KEYWORD, 'export=editor');
  pngSaved = desktopMeta.pngInsertITXt(pngSaved, desktopMeta.WD_PNG_KEYWORD, 'stale');
  const pngResavedBlob = await desktopMeta.pngWithMeta(new Blob([pngSaved]), json2, 'editor');
  const pngResaved = new Uint8Array(await pngResavedBlob.arrayBuffer());
  const pngChunkCount = keyword => {
    let count = 0, off = 8;
    while (off + 8 <= pngResaved.length) {
      const len = new DataView(pngResaved.buffer).getUint32(off);
      const type = String.fromCharCode(...pngResaved.subarray(off + 4, off + 8));
      if (type === 'IEND') break;
      if (type === 'iTXt' && new TextDecoder('latin1').decode(pngResaved.subarray(off + 8, off + 8 + keyword.length)) === keyword) count++;
      off += 12 + len;
    }
    return count;
  };
  ok(desktopMeta.pngExtractWaveJSON(pngResaved) === json2 && pngChunkCount('WaveJSON') === 1, '桌面 PNG：重复保存移除旧块并只保留一份最新 WaveJSON');
  ok(desktopMeta.pngDetectExportKind(pngResaved) === 'editor' && pngChunkCount('WaveDromGui') === 1, '桌面 PNG：来源标记唯一且可回读');

  const desktopStateStart = editorSrcFull.indexOf('let desktopFilePath =');
  const desktopStateEnd = editorSrcFull.indexOf('/* 应用语言：', desktopStateStart);
  const desktopFnStart = editorSrcFull.indexOf('/* ---------- Windows 原生文件打开 / 保存 ---------- */');
  const desktopFnEnd = editorSrcFull.indexOf('/* ---------- WaveJSON 元数据', desktopFnStart);
  const desktopCalls = [], desktopBlobs = [];
  let desktopSelection = null, desktopImported = null;
  const desktopSandbox = {
    IS_DESKTOP: true, console, Promise, Blob, TextEncoder, Uint8Array, btoa, atob,
    window: {
      confirm: () => true,
      __TAURI__: { core: { invoke: async (cmd, args) => {
        desktopCalls.push({ cmd, args });
        if (cmd === 'choose_save_document') return desktopSelection;
        if (cmd === 'save_document') return { path: args.currentPath, name: args.defaultName };
        if (cmd === 'open_document') return { path: 'D:/tmp/opened.png', name: 'opened.png', dataBase64: btoa('{}') };
        return null;
      } } },
    },
    document: { title: '' }, effLang: () => 'zh', i18n: s => s, toast: () => {},
    $: selector => selector === '#codeArea' ? { value: '{}', blur() {} } : { className: '', textContent: '' },
    fmtJSON: () => '{}', buildJSON: () => ({}), codeCompact: false,
    exportBaseName: () => 'newdoc', importSourceName: null,
    desktopDocumentBlobMock: async (format, kind) => { desktopBlobs.push({ format, kind }); return new Blob([format]); },
    File: class { constructor(parts, name) { this.parts = parts; this.name = name; } },
    importFile: async () => desktopImported,
  };
  vm.createContext(desktopSandbox);
  vm.runInContext(editorSrcFull.slice(desktopStateStart, desktopStateEnd) + '\n' + editorSrcFull.slice(desktopFnStart, desktopFnEnd), desktopSandbox);
  vm.runInContext('desktopDocumentBlob = desktopDocumentBlobMock;', desktopSandbox);
  for (const [format, kind] of [['json', 'wavedrom'], ['svg', 'editor'], ['png', 'editor']]) {
    desktopCalls.length = 0; desktopBlobs.length = 0;
    desktopSandbox.setDesktopDocument('D:/tmp/chart.' + format, 'chart.' + format, true, { format, kind });
    const saved = await desktopSandbox.desktopSaveFile(false);
    const write = desktopCalls.find(call => call.cmd === 'save_document');
    ok(saved && write && write.args.currentPath === 'D:/tmp/chart.' + format
      && write.args.defaultName === 'chart.' + format && write.args.saveAs === false
      && desktopBlobs.length === 1 && desktopBlobs[0].format === format && desktopBlobs[0].kind === kind
      && !desktopCalls.some(call => call.cmd === 'choose_save_document'), '桌面保存：' + format.toUpperCase() + ' 写回原路径、保持格式与渲染来源');
  }
  desktopCalls.length = 0; desktopBlobs.length = 0;
  desktopSandbox.setDesktopDocument('D:/tmp/chart.svg', 'chart.svg', false, { format: 'svg', kind: 'editor' });
  desktopSelection = { path: 'D:/tmp/copy.json', name: 'copy.json' };
  await desktopSandbox.desktopSaveFile(true);
  const chooseCall = desktopCalls.find(call => call.cmd === 'choose_save_document');
  const asWrite = desktopCalls.find(call => call.cmd === 'save_document');
  ok(chooseCall && chooseCall.args.defaultName === 'chart.svg' && asWrite
    && asWrite.args.currentPath === 'D:/tmp/copy.json' && asWrite.args.defaultName === 'copy.json'
    && desktopBlobs[0].format === 'json', '桌面另存为：默认沿用 SVG 文件名，切换 JSON 时生成 JSON 内容');
  desktopCalls.length = 0; desktopBlobs.length = 0;
  desktopSandbox.setDesktopDocument('D:/tmp/chart.png', 'chart.png', false, { format: 'png', kind: 'editor' });
  desktopSelection = { path: 'D:/tmp/copy.png', name: 'copy.png' };
  await desktopSandbox.desktopSaveFile(true);
  ok(desktopCalls.find(call => call.cmd === 'choose_save_document')?.args.defaultName === 'chart.png'
    && desktopBlobs[0].format === 'png', '桌面另存为：PNG 默认保持 PNG 格式');
  desktopCalls.length = 0;
  desktopImported = { format: 'png', kind: 'editor' };
  await desktopSandbox.desktopOpenFile();
  ok(vm.runInContext('desktopFilePath', desktopSandbox) === 'D:/tmp/opened.png'
    && vm.runInContext('desktopFileFormat', desktopSandbox) === 'png'
    && vm.runInContext('desktopFileKind', desktopSandbox) === 'editor', '桌面打开：PNG 保留原路径、格式与渲染来源，随后可直接保存');

  console.log('\n全部 ' + passed + ' 项断言通过');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

