/**
 * 解析 v2fly/domain-list-community 的 data 目录，语义与其 main.go 一致：
 *   - 行内 # 之后为注释；无前缀的行等同 domain:；
 *   - 规则可带 @属性，以及 &列表（把该规则同时加入另一个列表）；
 *   - include:列表 @a @-b 只引入带 @a 且不带 @b 的规则；不带属性的规则只在没有「必须带」的属性时被引入；
 *   - 循环引用报错。
 */

const DOMAIN_CHARS = /^[a-z0-9.-]+$/;
const ATTR_CHARS = /^[a-z0-9!]+$/;
const NAME_CHARS = /^[A-Z0-9!-]+$/;
const TYPES = new Set(['domain', 'full', 'keyword', 'regexp']);

export function validDomain(d) {
  if (!DOMAIN_CHARS.test(d) || d.length > 253) return false;
  return d.split('.').every(l => l && l.length <= 63 && l[0] !== '-' && l[l.length - 1] !== '-');
}

function parseLine(raw) {
  const line = raw.split('#')[0].trim();
  if (!line) return null;
  const colon = line.indexOf(':');
  let type = 'domain', rule = line;
  if (colon >= 0) { type = line.slice(0, colon).toLowerCase(); rule = line.slice(colon + 1); }
  const parts = rule.trim().split(/\s+/);
  if (type === 'include') {
    const inc = { source: parts[0].toUpperCase(), must: [], ban: [] };
    if (!NAME_CHARS.test(inc.source)) throw new Error('无效的列表名：' + parts[0]);
    for (const p of parts.slice(1)) {
      if (p[0] !== '@') throw new Error('include 只能带属性：' + p);
      const a = p.slice(1).toLowerCase();
      if (a[0] === '-') inc.ban.push(a.slice(1)); else inc.must.push(a);
    }
    return { inc };
  }
  if (!TYPES.has(type)) throw new Error('未知的规则类型：' + type);
  const value = type === 'regexp' ? parts[0] : parts[0].toLowerCase();
  if ((type === 'domain' || type === 'full') && !validDomain(value)) throw new Error('无效的域名：' + parts[0]);
  if (type === 'keyword' && !DOMAIN_CHARS.test(value)) throw new Error('无效的关键词：' + parts[0]);
  const attrs = [], affs = [];
  for (const p of parts.slice(1)) {
    if (p[0] === '@') {
      const a = p.slice(1).toLowerCase();
      if (!ATTR_CHARS.test(a)) throw new Error('无效的属性：' + p);
      attrs.push(a);
    } else if (p[0] === '&') {
      const t = p.slice(1).toUpperCase();
      if (!NAME_CHARS.test(t)) throw new Error('无效的附属列表：' + p);
      affs.push(t);
    }
    else throw new Error('无法识别的字段：' + p);
  }
  const sorted = [...new Set(attrs)].sort();
  return { entry: { type, value, attrs: sorted, key: type + ':' + value + (sorted.length ? ':@' + sorted.join(',@') : '') }, affs };
}

const matches = (e, inc) => e.attrs.length === 0
  ? inc.must.length === 0
  : inc.must.every(a => e.attrs.includes(a)) && !inc.ban.some(a => e.attrs.includes(a));

/** 读入 data 目录的全部文件（Map<文件名, 文本>），返回可按名称查询的解析器。 */
export function loadV2fly(files) {
  const lists = new Map();
  const get = name => {
    if (!lists.has(name)) lists.set(name, { entries: [], incs: [], resolved: null, resolving: false });
    return lists.get(name);
  };
  for (const [file, text] of files) {
    const name = file.toUpperCase();
    if (!NAME_CHARS.test(name)) throw new Error('无效的列表名：' + file);
    const pl = get(name);
    String(text).split(/\r?\n/).forEach((raw, i) => {
      let r;
      try { r = parseLine(raw); } catch (e) { throw new Error(file + ' 第 ' + (i + 1) + ' 行：' + e.message); }
      if (!r) return;
      if (r.inc) pl.incs.push(r.inc);
      else {
        pl.entries.push(r.entry);
        for (const aff of r.affs) get(aff).entries.push(r.entry);
      }
    });
  }

  /** 展开 include 后的全部规则（未去冗余，按 key 去重）。 */
  function resolve(name) {
    const pl = lists.get(name);
    if (!pl) throw new Error('v2fly 中没有列表 ' + name.toLowerCase());
    if (pl.resolved) return pl.resolved;
    if (pl.resolving) throw new Error('v2fly 列表循环引用：' + name.toLowerCase());
    pl.resolving = true;
    const out = new Map();
    for (const e of pl.entries) out.set(e.key, e);
    for (const inc of pl.incs) {
      const full = !inc.must.length && !inc.ban.length;
      for (const e of resolve(inc.source).values()) if (full || matches(e, inc)) out.set(e.key, e);
    }
    pl.resolving = false;
    pl.resolved = out;
    return out;
  }

  /** 按「列表名 @a @-b」取规则，属性筛选与 include 相同。 */
  function select(spec) {
    const [name, ...attrs] = spec.trim().split(/\s+/);
    const inc = { source: name.toUpperCase(), must: [], ban: [] };
    for (const a of attrs) { const v = a.replace(/^@/, '').toLowerCase(); if (v[0] === '-') inc.ban.push(v.slice(1)); else inc.must.push(v); }
    const all = [...resolve(inc.source).values()];
    return inc.must.length || inc.ban.length ? all.filter(e => matches(e, inc)) : all;
  }

  return { select };
}

/**
 * 把常见写法的正则转换为 Surge 的 DOMAIN-WILDCARD。
 * 只接受：开头的 ^ 或 (^|\.)，结尾的 $，转义的点，字母数字与连字符，以及 .+ .* \S+ \S* \w+ \d+，后几种都转为 *。
 * Surge 的 * 可以为空、可以跨越点号，所以转换结果可能比原正则略宽，但不会漏掉原正则能匹配的域名。
 * 含分组、字符类、次数等其他写法时返回 null。
 */
export function regexpToWildcard(re) {
  let s = re, prefixes;
  if (s.startsWith('(^|\\.)')) { s = s.slice(6); prefixes = ['', '*.']; }
  else if (s.startsWith('^')) { s = s.slice(1); prefixes = ['']; }
  else prefixes = ['*'];
  let suffix = '*';
  if (s.endsWith('$') && !s.endsWith('\\$')) { s = s.slice(0, -1); suffix = ''; }
  let body = '';
  for (let i = 0; i < s.length;) {
    const two = s.slice(i, i + 3);
    if (/^(\.[+*]|\\[Sw][+*]|\\d\+)/.test(two)) { body += '*'; i += two[0] === '\\' ? 3 : 2; continue; }
    if (s.startsWith('\\.', i)) { body += '.'; i += 2; continue; }
    if (/[a-z0-9-]/i.test(s[i])) { body += s[i].toLowerCase(); i += 1; continue; }
    return null;
  }
  if (!/[a-z0-9]/.test(body)) return null;
  return prefixes.map(p => (p + body + suffix).replace(/\*+/g, '*'));
}
