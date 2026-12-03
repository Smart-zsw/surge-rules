/**
 * 规则条目的统一表示、校验、去重与输出。
 * 条目种类：full（精确域名）、suffix（域名及其子域名）、keyword、wildcard、cidr（加入时按地址区分为 cidr4、cidr6）。
 * 生成的规则集只有两种输出：
 *   domainset → DOMAIN-SET：精确域名原样，suffix 写作 .example.com
 *   ip        → RULE-SET：IP-CIDR / IP-CIDR6
 */
import net from 'node:net';
import { validDomain } from './v2fly.mjs';

const KINDS_OF = {
  domainset: new Set(['full', 'suffix']),
  ip: new Set(['cidr4', 'cidr6']),
};

const v4ToInt = ip => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
const intToV4 = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');

/** 校验并规范 CIDR，主机位清零；不带前缀长度的单个地址按 /32、/128 处理。返回 [种类, 值] 或抛错。 */
function normalizeCidr(s) {
  const [ip, len] = String(s).trim().split('/');
  if (net.isIPv4(ip)) {
    const n = len === undefined ? 32 : Number(len);
    if (!Number.isInteger(n) || n < 0 || n > 32 || (len !== undefined && !/^\d+$/.test(len))) throw new Error('无效的 CIDR：' + s);
    const size = 2 ** (32 - n);
    return ['cidr4', intToV4(Math.floor(v4ToInt(ip) / size) * size) + '/' + n];
  }
  if (net.isIPv6(ip)) {
    const n = len === undefined ? 128 : Number(len);
    if (!Number.isInteger(n) || n < 0 || n > 128 || (len !== undefined && !/^\d+$/.test(len))) throw new Error('无效的 CIDR：' + s);
    return ['cidr6', ip.toLowerCase() + '/' + n];
  }
  throw new Error('无效的 CIDR：' + s);
}

/** 校验并规范一个条目，返回 [种类, 值]；cidr 按地址区分为 cidr4、cidr6。 */
export function normalizeEntry(kind, value) {
  const v = String(value).trim().toLowerCase().replace(/\.$/, '');
  if (kind === 'full' || kind === 'suffix') {
    if (!validDomain(v)) throw new Error('无效的域名：' + value);
  } else if (kind === 'keyword') {
    if (!/^[a-z0-9.-]+$/.test(v)) throw new Error('无效的关键词：' + value);
  } else if (kind === 'wildcard') {
    if (!/^[a-z0-9.*?-]+$/.test(v)) throw new Error('无效的通配符：' + value);
  } else if (kind === 'cidr') {
    return normalizeCidr(value);
  } else throw new Error('未知的条目种类：' + kind);
  return [kind, v];
}

/** 域名是否已被某个 suffix 覆盖；self 为 true 时只看上级域名。 */
const underSuffix = (suffix, d, self) => {
  if (!self && suffix.has(d)) return true;
  for (let i = d.indexOf('.'); i >= 0; i = d.indexOf('.', i + 1)) if (suffix.has(d.slice(i + 1))) return true;
  return false;
};

/** 规范后的条目是否已包含在另一组条目（finalize 的结果）中。 */
export function covers(items, kind, v) {
  if (kind === 'full') return items.full.has(v) || underSuffix(items.suffix, v, false);
  if (kind === 'suffix') return underSuffix(items.suffix, v, false);
  return items[kind].has(v);
}

/** 条目是否被同一组里的另一个 suffix 覆盖；suffix 不算覆盖它自己。 */
export function shadowedWithin(items, kind, v) {
  if (kind === 'full') return underSuffix(items.suffix, v, false);
  return kind === 'suffix' && underSuffix(items.suffix, v, true);
}

/** 一个规则集的条目收集器。 */
export class RuleBag {
  constructor() { this.items = { full: new Set(), suffix: new Set(), keyword: new Set(), wildcard: new Set(), cidr4: new Set(), cidr6: new Set() }; }

  add(kind, value) {
    const [k, v] = normalizeEntry(kind, value);
    this.items[k].add(v);
  }

  /** 去掉重复与被覆盖的条目：被某个 suffix 覆盖的子域名、与 suffix 同名的 full、被更大网段包含的 IPv4 网段。 */
  finalize() {
    const { full, suffix } = this.items;
    const out = { ...this.items };
    out.suffix = new Set([...suffix].filter(d => !underSuffix(suffix, d, true)));
    out.full = new Set([...full].filter(d => !underSuffix(suffix, d, false)));
    out.cidr4 = new Set(dropCoveredV4([...this.items.cidr4]));
    return out;
  }
}

function dropCoveredV4(list) {
  const nets = list.map(c => { const [ip, n] = c.split('/'); const start = v4ToInt(ip); return { c, start, end: start + 2 ** (32 - Number(n)) - 1 }; })
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let maxEnd = -1;
  for (const x of nets) {
    if (x.end <= maxEnd) continue;
    out.push(x.c);
    maxEnd = x.end;
  }
  return out;
}

/** 按域名从右往左的层级排序，同一主域的条目排在一起。 */
const domainKey = d => d.split('.').reverse().join('.');
const byDomain = (a, b) => (domainKey(a) < domainKey(b) ? -1 : domainKey(a) > domainKey(b) ? 1 : 0);

/** 生成规则集的正文行。 */
export function render(type, items) {
  const allowed = KINDS_OF[type];
  for (const [kind, set] of Object.entries(items)) {
    if (set.size && !allowed.has(kind)) throw new Error(type + ' 规则集不能包含 ' + kind + ' 条目');
  }
  if (type === 'domainset') {
    return [...[...items.suffix].map(d => ['.' + d, d]), ...[...items.full].map(d => [d, d])]
      .sort((a, b) => byDomain(a[1], b[1]) || (a[0] < b[0] ? -1 : 1)).map(x => x[0]);
  }
  return [...[...items.cidr4].map(c => 'IP-CIDR,' + c), ...[...items.cidr6].sort().map(c => 'IP-CIDR6,' + c)];
}

export const countOf = items => Object.values(items).reduce((a, s) => a + s.size, 0);
