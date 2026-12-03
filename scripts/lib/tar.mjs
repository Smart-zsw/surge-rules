/**
 * 读取 .tar.gz 中的普通文件，返回 Map<路径, Buffer>。
 * 只支持 GitHub 归档用到的格式：ustar 头（含 prefix 字段）与 pax 扩展头中的 path。
 */
import { gunzipSync } from 'node:zlib';

const str = (buf, start, len) => {
  const s = buf.subarray(start, start + len);
  const end = s.indexOf(0);
  return s.subarray(0, end < 0 ? len : end).toString('utf8');
};

/** pax 扩展头：每条记录为「长度 key=value\n」。 */
function paxPath(buf) {
  let i = 0, path = null;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(i, sp).toString(), 10);
    if (!len) break;
    const rec = buf.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (rec.slice(0, eq) === 'path') path = rec.slice(eq + 1);
    i += len;
  }
  return path;
}

export function readTarGz(gz) {
  const buf = gunzipSync(gz);
  const files = new Map();
  let off = 0, nextPath = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    const size = parseInt(str(h, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 0x30);
    const data = buf.subarray(off + 512, off + 512 + size);
    if (type === 'x') nextPath = paxPath(data);
    else if (type !== 'g') {
      if (type === '0') {
        const prefix = str(h, 345, 155);
        const name = nextPath || (prefix ? prefix + '/' : '') + str(h, 0, 100);
        files.set(name, data);
      }
      nextPath = null;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
