#!/usr/bin/env node
/* 打 Windows 发行产物：NSIS 安装包改名 + 精简便携包 zip + sha256 清单。
   用法：
     node scripts/package-windows.mjs --exe <wavedrom-gui-desktop.exe> \
       --setup <*-setup.exe> --tag <vXXXXXX.N> [--out <输出目录，默认仓库根>]

   产物（与 .cnb.yml 的 Windows 任务同名、同目录结构）：
     WaveDrom-Gui-<tag>-x64-setup.exe     安装包（原样改名）
     WaveDrom-Gui-<tag>-x64-portable.zip  WaveDrom-GUI/{WaveDrom GUI.exe, portable.flag, 使用说明.txt}
     WaveDrom-Gui-<tag>-x64-sha256.txt    上面两个的 sha256

   zip 是手写的，不用系统 zip：GitHub 的 windows runner 没有 zip 命令，
   Compress-Archive 的条目分隔符在不同 PowerShell/.NET 版本下不受控（可能写成反斜杠）。
   这里用 Node 自带的 zlib 直接写 zip，Linux / Windows 产物字节一致——与
   kodbox/scripts/build.js 的 --zip 是同一套写法。 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const exePath = opt('exe');
const setupPath = opt('setup');
const tag = opt('tag');
const outDir = path.resolve(opt('out', '.'));

if (!exePath || !setupPath || !tag) {
  console.error('用法：node scripts/package-windows.mjs --exe <exe> --setup <setup.exe> --tag <tag> [--out <dir>]');
  process.exit(1);
}
for (const p of [exePath, setupPath]) {
  if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
    console.error('[package] 找不到或为空：' + p);
    process.exit(1);
  }
}

const base = `WaveDrom-Gui-${tag}-x64`;
const setupOut = path.join(outDir, `${base}-setup.exe`);
const portableOut = path.join(outDir, `${base}-portable.zip`);
const sumOut = path.join(outDir, `${base}-sha256.txt`);

/* 读写拷贝而不是 copyFileSync：跨设备/受限沙箱下 copyFile 偶发 EPERM，读写最稳 */
const copyFile = (src, dst) => fs.writeFileSync(dst, fs.readFileSync(src));

/* ---------- 精简便携包 ---------- */
const PORTABLE_README = `WaveDrom GUI Windows x64 精简便携包

直接运行 WaveDrom GUI.exe，无需安装本程序。
运行需要 Microsoft Edge WebView2 Runtime。Windows 11 已自带；Windows 10 若未安装，请先从微软官网安装 WebView2 Runtime。
设置和浏览器数据保存在同目录 app-data；删除该目录会重置设置。
请将整个文件夹放在可写入的本地磁盘目录。
`;

const stageRoot = fs.mkdtempSync(path.join(outDir, '.portable-'));
const stageDir = path.join(stageRoot, 'WaveDrom-GUI');
fs.mkdirSync(stageDir, { recursive: true });
copyFile(exePath, path.join(stageDir, 'WaveDrom GUI.exe'));
fs.writeFileSync(path.join(stageDir, 'portable.flag'), '');
fs.writeFileSync(path.join(stageDir, '使用说明.txt'), PORTABLE_README, 'utf8');

/* ---------- 手写 zip（deflate，UTF-8 文件名） ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function listFiles(dir, rel, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, ent.name);
    const name = rel + ent.name;
    if (ent.isDirectory()) listFiles(full, name + '/', out);
    else if (ent.isFile()) out.push({ full, name });
  }
  return out;
}
function makeZip(dir, rootName, mtime) {
  const files = listFiles(dir, '', []);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const raw = fs.readFileSync(f.full);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const time = ((mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)) & 0xffff;
    const date = (((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()) & 0xffff;
    const crc = crc32(raw);
    const name = Buffer.from(rootName + '/' + f.name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);            // 文件名按 UTF-8 声明
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, body);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE((3 << 8) | 20, 4);      // 由 unix 制作
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(useDeflate ? 8 : 0, 10);
    head.writeUInt16LE(time, 12);
    head.writeUInt16LE(date, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE((0o100644 << 16) >>> 0, 38);   // 权限 644
    head.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([head, name]));

    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

const zipBuf = makeZip(stageDir, 'WaveDrom-GUI', new Date());
fs.writeFileSync(portableOut, zipBuf);

/* ---------- 安装包改名 + 校验清单 ---------- */
copyFile(setupPath, setupOut);

const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const lines = [setupOut, portableOut].map(p => `${sha(p)}  ${path.basename(p)}`);
fs.writeFileSync(sumOut, lines.join('\n') + '\n');

fs.rmSync(stageRoot, { recursive: true, force: true });

const kb = n => (n / 1024 / 1024).toFixed(1) + ' MB';
console.log('[package] ' + path.basename(setupOut) + '  ' + kb(fs.statSync(setupOut).size));
console.log('[package] ' + path.basename(portableOut) + '  ' + kb(zipBuf.length));
console.log('[package] ' + path.basename(sumOut));
console.log(lines.join('\n'));
