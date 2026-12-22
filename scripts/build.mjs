import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

const DOS_TIME_FIXED = 0x0000; // 00:00:00
const DOS_DATE_FIXED = 0x0021; // 1980-01-01
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY_UNIX = 0x0314; // Unix (3) + ZIP 2.0 (20)
const UNIX_REGULAR_FILE_ATTRS = (0o100644 << 16) >>> 0; // 0x81a40000

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizePosixPath(name) {
  return name.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Pure zero-dependency deterministic ZIP32 packager.
 * Sorts entries by canonical POSIX path, normalizes string entries from CRLF to LF,
 * preserves Buffer entries verbatim, and uses fixed DOS timestamp 1980-01-01 00:00:00.
 */
export function createDeterministicZip(entries) {
  const normalized = entries.map((entry) => {
    const posixName = normalizePosixPath(entry.name);
    const uncompressed =
      typeof entry.content === 'string'
        ? Buffer.from(entry.content.replace(/\r\n/g, '\n'), 'utf8')
        : Buffer.from(entry.content);
    return { name: posixName, uncompressed };
  });

  normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of normalized) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const crc = computeCrc32(item.uncompressed);
    const compressed = zlib.deflateRawSync(item.uncompressed);

    // Local File Header (30 bytes + nameBuf.length)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(VERSION_NEEDED, 4);
    lfh.writeUInt16LE(FLAG_UTF8, 6);
    lfh.writeUInt16LE(METHOD_DEFLATE, 8);
    lfh.writeUInt16LE(DOS_TIME_FIXED, 10);
    lfh.writeUInt16LE(DOS_DATE_FIXED, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(item.uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    // Central Directory File Header (46 bytes + nameBuf.length)
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    cdfh.writeUInt16LE(VERSION_NEEDED, 6);
    cdfh.writeUInt16LE(FLAG_UTF8, 8);
    cdfh.writeUInt16LE(METHOD_DEFLATE, 10);
    cdfh.writeUInt16LE(DOS_TIME_FIXED, 12);
    cdfh.writeUInt16LE(DOS_DATE_FIXED, 14);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(compressed.length, 20);
    cdfh.writeUInt32LE(item.uncompressed.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(UNIX_REGULAR_FILE_ATTRS, 38);
    cdfh.writeUInt32LE(offset, 42);

    centralParts.push(cdfh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function isDirectExecution() {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const entryPath = fs.realpathSync(entryArg);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return entryPath.toLowerCase() === selfPath.toLowerCase();
    }
    return entryPath === selfPath;
  } catch {
    return false;
  }
}

async function buildBundleAndZip() {
  const esbuild = await import('esbuild');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const distDir = path.join(repoRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const cliOutPath = path.join(distDir, 'cli.mjs');
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'src', 'cli.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: cliOutPath,
  });

  const require = createRequire(import.meta.url);
  const bergamotPkgDir = path.dirname(
    require.resolve('@browsermt/bergamot-translator/package.json')
  );
  const bergamotAssets = [
    'bergamot-translator-worker.js',
    'bergamot-translator-worker.wasm',
  ];
  const distBergamotDir = path.join(distDir, 'bergamot');
  fs.mkdirSync(distBergamotDir, { recursive: true });
  const bergamotZipEntries = [];
  for (const fileName of bergamotAssets) {
    const srcPath = path.join(bergamotPkgDir, 'worker', fileName);
    const buf = fs.readFileSync(srcPath);
    fs.writeFileSync(path.join(distBergamotDir, fileName), buf);
    bergamotZipEntries.push({
      name: `dist/bergamot/${fileName}`,
      content: buf,
    });
  }

  const zipEntries = [
    { name: 'LICENSE', content: fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8') },
    { name: 'manifest.json', content: fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8') },
    { name: 'dist/cli.mjs', content: fs.readFileSync(cliOutPath, 'utf8') },
    ...bergamotZipEntries,
  ];

  const zipBuf = createDeterministicZip(zipEntries);
  const zipFileName = `rpgm-pretranslator-v${pkg.version}.zip`;
  const zipPath = path.join(distDir, zipFileName);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

  fs.writeFileSync(zipPath, zipBuf);
  fs.writeFileSync(`${zipPath}.sha256`, `${sha256}  ${zipFileName}\n`, 'utf8');

  process.stdout.write(`Built ${zipFileName} (${zipBuf.length} bytes, sha256: ${sha256})\n`);
}

if (isDirectExecution()) {
  await buildBundleAndZip();
}
