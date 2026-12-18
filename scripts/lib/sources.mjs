/**
 * 上游数据：下载与解析。rulesets.json 里的来源写法：
 *   v2fly:<列表名> [@属性] [@-属性]   v2fly/domain-list-community 的列表，属性筛选与其 include 相同；
 *                                      正则能转换时写作 DOMAIN-WILDCARD（仅 RULE-SET），否则跳过
 *   china-list                         felixonmars/dnsmasq-china-list 的 accelerated-domains
 *   geoip:<名称>                       Loyalsoldier/geoip 的 text/<名称>.txt
 *   telegram-cidr                      Telegram 官方公布的 IP 段
 *   gfw                                Loyalsoldier/v2ray-rules-dat 的 gfw.txt（被墙域名）
 *   local:<路径>                       本仓库 source/<路径>.list，写法与手写规则集相同
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTarGz } from './tar.mjs';
import { loadV2fly, regexpToWildcard } from './v2fly.mjs';

const UPSTREAM = {
  v2fly: {
    url: 'https://codeload.github.com/v2fly/domain-list-community/tar.gz/refs/heads/master',
    home: 'https://github.com/v2fly/domain-list-community', license: 'MIT',
  },
  'china-list': {
    url: 'https://raw.githubusercontent.com/felixonmars/dnsmasq-china-list/master/accelerated-domains.china.conf',
    home: 'https://github.com/felixonmars/dnsmasq-china-list', license: 'WTFPL',
  },
  geoip: {
    url: name => 'https://raw.githubusercontent.com/Loyalsoldier/geoip/release/text/' + name + '.txt',
    home: 'https://github.com/Loyalsoldier/geoip', license: 'CC BY-SA 4.0',
  },
  gfw: {
    url: 'https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/gfw.txt',
    home: 'https://github.com/Loyalsoldier/v2ray-rules-dat', license: 'GPL-3.0',
  },
  'telegram-cidr': {
    url: 'https://core.telegram.org/resources/cidr.txt',
    home: 'https://core.telegram.org/resources/cidr.txt', license: 'Telegram 官方公布',
  },
};

const sourceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../source');

export function parseSpec(spec) {
  const m = /^([a-z0-9-]+)(?::(.+))?$/.exec(spec.trim());
  if (!m) throw new Error('无法识别的来源：' + spec);
  const [, kind, arg] = m;
  if (kind !== 'local' && !UPSTREAM[kind]) throw new Error('未知的来源：' + spec);
  if ((kind === 'v2fly' || kind === 'geoip' || kind === 'local') && !arg) throw new Error('来源缺少名称：' + spec);
  return { kind, arg: arg ? arg.trim() : '' };
}

async function download(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      last = e;
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw new Error(url + ' 下载失败：' + last.message);
}

/**
 * china-list 的本意是「这些域名用国内 DNS 解析」，不等于网站在国内。其中的整个顶级域只收中国的国家与中文顶级域，
 * 通用顶级域（如 .top、.wang）下也有大量境外网站，跳过并提示。
 */
const CHINA_TLDS = new Set(['cn', 'xn--fiqs8s', 'xn--fiqz9s', 'xn--55qx5d', 'xn--io0a7i']);

const textLines = buf => String(buf).split(/\r?\n/).map(s => s.trim()).filter(s => s && !/^(#|\/\/|;)/.test(s));

/**
 * 本仓库手写文件（source/*.list）的写法：每行一条域名类 Surge 规则，只有类型和值，不带策略与参数。
 * 只接受域名类规则，因为手写规则集排在 IP 规则之前，其中的 IP 规则会提前触发 DNS 解析。
 */
export const LOCAL_TYPES = { DOMAIN: 'full', 'DOMAIN-SUFFIX': 'suffix', 'DOMAIN-KEYWORD': 'keyword', 'DOMAIN-WILDCARD': 'wildcard' };

export function parseLocal(text, file) {
  return textLines(text).map(line => {
    const fields = line.split(',').map(s => s.trim());
    const kind = LOCAL_TYPES[fields[0].toUpperCase()];
    if (!kind || fields.length !== 2 || !fields[1]) throw new Error(file + '：无法识别「' + line + '」');
    return [kind, fields[1]];
  });
}

/** 按需下载全部上游，返回取条目的函数：(spec) → { entries: [[种类, 值]], skipped: {regexp, keyword} }。 */
export async function loadSources(specs) {
  const kinds = new Set(specs.map(s => parseSpec(s).kind));
  const cache = new Map();
  const fetchOnce = url => { if (!cache.has(url)) cache.set(url, download(url)); return cache.get(url); };

  let v2fly = null;
  if (kinds.has('v2fly')) {
    const files = new Map();
    for (const [p, data] of readTarGz(await fetchOnce(UPSTREAM.v2fly.url))) {
      const m = /^[^/]+\/data\/([^/]+)$/.exec(p);
      if (m) files.set(m[1], data.toString('utf8'));
    }
    if (files.size < 100) throw new Error('v2fly 数据不完整：只有 ' + files.size + ' 个列表');
    v2fly = loadV2fly(files);
  }
  // 先把所有网络请求发出去，后面按需取用
  await Promise.all(specs.map(s => {
    const { kind, arg } = parseSpec(s);
    if (kind === 'geoip') return fetchOnce(UPSTREAM.geoip.url(arg));
    if (kind === 'china-list' || kind === 'telegram-cidr' || kind === 'gfw') return fetchOnce(UPSTREAM[kind].url);
    return null;
  }));

  return async function entriesOf(spec, type) {
    const { kind, arg } = parseSpec(spec);
    const skipped = { regexp: 0, keyword: 0 };
    let entries;
    if (kind === 'v2fly') {
      entries = [];
      for (const e of v2fly.select(arg)) {
        if (e.type === 'regexp') {
          const w = type === 'non_ip' && regexpToWildcard(e.value);
          if (w) for (const p of w) entries.push(['wildcard', p]);
          else skipped.regexp++;
        } else if (e.type === 'keyword' && type === 'domainset') skipped.keyword++;
        else entries.push([{ domain: 'suffix', full: 'full', keyword: 'keyword' }[e.type], e.value]);
      }
    } else if (kind === 'china-list') {
      entries = [];
      for (const l of textLines(await fetchOnce(UPSTREAM['china-list'].url))) {
        const m = /^server=\/([^/]+)\//.exec(l);
        if (!m) throw new Error('china-list 中无法识别的行：' + l);
        if (m[1].includes('.') || CHINA_TLDS.has(m[1])) entries.push(['suffix', m[1]]);
        else console.warn('提示：china-list 含整个顶级域 .' + m[1] + '，未收录');
      }
    } else if (kind === 'gfw') {
      entries = textLines(await fetchOnce(UPSTREAM.gfw.url)).map(l => ['suffix', l]);
    } else if (kind === 'geoip' || kind === 'telegram-cidr') {
      const url = kind === 'geoip' ? UPSTREAM.geoip.url(arg) : UPSTREAM[kind].url;
      entries = textLines(await fetchOnce(url)).map(l => ['cidr', l]);
    } else {
      const file = 'source/' + arg + '.list';
      entries = parseLocal(fs.readFileSync(path.join(sourceDir, arg + '.list'), 'utf8'), file);
    }
    if (!entries.length) throw new Error(spec + ' 没有任何条目');
    return { entries, skipped };
  };
}

/** 文件头里展示的来源说明。 */
export function describeSpec(spec) {
  const { kind, arg } = parseSpec(spec);
  if (kind === 'local') return '本仓库 source/' + arg + '.list';
  const u = UPSTREAM[kind];
  const name = kind === 'v2fly' ? 'v2fly/domain-list-community ' + arg
    : kind === 'geoip' ? 'Loyalsoldier/geoip ' + arg
    : kind === 'china-list' ? 'felixonmars/dnsmasq-china-list accelerated-domains'
    : kind === 'gfw' ? 'Loyalsoldier/v2ray-rules-dat gfw' : 'Telegram CIDR';
  return name + '（' + u.license + '，' + u.home + '）';
}
