/**
 * 生成规则集与配置，写入 dist/：
 *   dist/non_ip/<名称>.list     手写规则集（source/<名称>.list），校验后原样输出，加上统一的文件头
 *   dist/domainset/<名称>.list  由上游数据与 source/patch/ 中的人工修正生成；domestic_override 由 domestic 与 global 推导
 *   dist/ip/<名称>.list         由上游数据生成
 *   dist/Surge.conf             由 template/Surge.conf 生成，其中的 {{BASE}} 替换为发布地址
 *   dist/index.json             各规则集的条数与 watch 指向的上游条目，下次构建时用于缩水检查与上游对比
 * 规则集定义见 rulesets.json。手写规则集带 watch 时，与上次构建时的上游快照对比，找出上游新增而手写尚未收录、
 * 以及上游已删除而手写仍保留的条目：打印出来，并在用 --report 指定文件时写成 Markdown 报告，只做提示、不影响发布。
 * 以下情况报错退出，不写出任何文件：来源下载失败、规则集为空、手写规则有误或永远不会命中、与模板引用不一致、
 * 哨兵域名不在预期的规则集里、生成的规则集比上次缩水超过 30%。
 *
 * 用法：node scripts/build.mjs [--base <发布地址>] [--previous <上次的 index.json>] [--report <上游变化报告>]
 *   --base 缺省时取 https://raw.githubusercontent.com/$GITHUB_REPOSITORY/release/
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { RuleBag, render, countOf, covers, shadowedWithin, normalizeEntry } from './lib/normalize.mjs';
import { loadSources, describeSpec, parseLocal, parseSpec, LOCAL_TYPES } from './lib/sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHRINK_LIMIT = 0.3;
const TYPE_LABEL = { non_ip: 'RULE-SET', domainset: 'DOMAIN-SET', ip: 'RULE-SET' };

const { values: args } = parseArgs({ options: { base: { type: 'string' }, previous: { type: 'string' }, report: { type: 'string' } } });
const repo = process.env.GITHUB_REPOSITORY;
const base = args.base || (repo ? 'https://raw.githubusercontent.com/' + repo + '/release/' : null);
if (!base) throw new Error('缺少发布地址：请用 --base 指定，或设置 GITHUB_REPOSITORY');

const defs = JSON.parse(fs.readFileSync(path.join(root, 'rulesets.json'), 'utf8'));
const template = fs.readFileSync(path.join(root, 'template', 'Surge.conf'), 'utf8');
const readSource = name => fs.readFileSync(path.join(root, 'source', name + '.list'), 'utf8');

/** 模板里引用的规则集与 rulesets.json 必须一一对应，避免新增分类后忘了写进模板，或模板引用了不存在的文件。 */
function checkTemplate() {
  const used = new Set([...template.matchAll(/\{\{BASE\}\}(non_ip|domainset|ip)\/([a-z0-9_]+)\.list/g)].map(m => m[1] + '/' + m[2]));
  const defined = new Set(Object.entries(defs).flatMap(([t, sets]) => Object.keys(sets).map(n => t + '/' + n)));
  const missing = [...defined].filter(x => !used.has(x));
  const unknown = [...used].filter(x => !defined.has(x));
  if (missing.length) throw new Error('模板没有引用：' + missing.join('、'));
  if (unknown.length) throw new Error('模板引用了未定义的规则集：' + unknown.join('、'));
}

/**
 * 手写规则集：逐行校验，并按 rulesets.json 中的顺序（即规则顺序）检查永远不会命中的行：
 * 同一条目在本文件中出现两次、被本文件里的 DOMAIN-SUFFIX 覆盖（同一规则集内的规则不分先后），
 * 或被更靠前的规则集覆盖。
 */
function readHandwritten() {
  const seen = new RuleBag();
  const byName = new Map();
  const lines = new Set();
  const errors = [];
  for (const [name, def] of Object.entries(defs.non_ip)) {
    const file = 'source/' + def.source + '.list';
    const body = [], entries = [];
    for (const raw of readSource(def.source).split(/\r?\n/)) {
      const line = raw.trim();
      body.push(line);
      if (!line || /^(#|\/\/|;)/.test(line)) continue;
      try { entries.push([line, ...normalizeEntry(...parseLocal(line, file)[0])]); } catch (e) { errors.push(e.message); }
    }
    const own = new RuleBag();
    for (const [, kind, v] of entries) own.add(kind, v);
    const keys = new Set();
    for (const [line, kind, v] of entries) {
      const key = SURGE_TYPE[kind] + ',' + v;
      const by = keys.has(key) || shadowedWithin(own.items, kind, v) ? '本文件' : covers(seen.items, kind, v) ? '前面规则集' : null;
      if (by) errors.push(file + '：「' + line + '」已被' + by + '中的条目覆盖，永远不会命中');
      keys.add(key);
      lines.add(key);
    }
    for (const [, kind, v] of entries) seen.add(kind, v);
    while (body.length && !body[body.length - 1]) body.pop();
    while (body.length && !body[0]) body.shift();
    byName.set(name, { body, count: countOf(own.items) });
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { byName, all: seen.items, lines };
}

const SURGE_TYPE = Object.fromEntries(Object.entries(LOCAL_TYPES).map(([t, k]) => [k, t]));

/** 本次 watch 指向的上游条目（Surge 写法），写入 index.json，供下次构建对比。 */
async function watchSnapshot(entriesOf) {
  const snap = {};
  for (const [name, def] of Object.entries(defs.non_ip)) {
    const set = new Set();
    for (const spec of def.watch || []) {
      for (const [k, v] of (await entriesOf(spec, 'non_ip')).entries) {
        const [kind, val] = normalizeEntry(k, v);
        set.add(SURGE_TYPE[kind] + ',' + val);
      }
    }
    snap[name] = [...set].sort();
  }
  return snap;
}

/**
 * 与上次发布时的上游快照对比：上游新增、且手写规则集尚未覆盖的条目；上游已删除、而手写规则集里仍有的条目。
 * 只比较两次构建之间的变化，所以手写时有意不收录的条目不会反复出现。
 */
function compareUpstream(snap, prevSnap, handwritten) {
  const report = [];
  for (const [name, now] of Object.entries(snap)) {
    const prev = prevSnap[name];
    if (!prev) continue;
    const before = new Set(prev), after = new Set(now);
    const added = now.filter(l => !before.has(l) && !covers(handwritten.all, ...normalizeEntry(...parseLocal(l, name)[0])));
    const removed = prev.filter(l => !after.has(l) && handwritten.lines.has(l));
    if (added.length || removed.length) report.push({ name, added, removed });
  }
  return report;
}

/** 只作 CNAME 目标的区域：客户端不会直接请求，生成的域名集里不收录。 */
const CNAME_ZONES = ['akadns.net', 'akamaiedge.net', 'edgekey.net', 'edgesuite.net', 'cdn.cloudflare.net', 'l.google.com', 'aaplimg.com', 'trafficmanager.net',
  'a-msedge.net', 'c-msedge.net', 'l-msedge.net', 's-msedge.net', 't-msedge.net', 's-dc-msedge.net', 'spo-msedge.net'];
const cnameZones = new RuleBag();
for (const z of CNAME_ZONES) cnameZones.add('suffix', z);

/**
 * 汇总一个上游规则集：合并来源，去掉排除来源覆盖的条目与 CNAME 区域。
 * local: 来源是人工修正，在排除之后加入，不受排除影响。patchUse 记录每条修正是否仍起作用：
 * 加入的条目上游尚未收录、排除的条目在上游中确实去掉了内容，才算起作用。
 */
async function collect(id, type, def, entriesOf, patchUse) {
  const bag = new RuleBag(), ex = new RuleBag(), local = [];
  const exLocal = new Map();
  const skipped = { regexp: 0, keyword: 0 };
  const use = (spec, kind, v, used) => {
    const key = spec + ' ' + SURGE_TYPE[kind] + ',' + v;
    patchUse.set(key, (patchUse.get(key) || false) || used);
  };
  for (const spec of def.from) {
    const r = await entriesOf(spec, type);
    skipped.regexp += r.skipped.regexp;
    skipped.keyword += r.skipped.keyword;
    const isLocal = parseSpec(spec).kind === 'local';
    for (const [kind, value] of r.entries) {
      try {
        if (isLocal) local.push([spec, ...normalizeEntry(kind, value)]); else bag.add(kind, value);
      } catch (e) { throw new Error(id + '（' + spec + '）：' + e.message); }
    }
  }
  for (const spec of def.exclude || []) {
    const isLocal = parseSpec(spec).kind === 'local';
    for (const [kind, value] of (await entriesOf(spec, type)).entries) {
      const [k, v] = normalizeEntry(kind, value);
      ex.add(k, v);
      if (isLocal) exLocal.set(k + ':' + v, { spec, kind: k, v, used: false });
    }
  }
  for (const [kind, set] of Object.entries(bag.items)) {
    if (kind === 'cidr4' || kind === 'cidr6') continue;
    for (const v of set) {
      if (covers(cnameZones.items, kind, v)) { set.delete(v); continue; }
      if (!covers(ex.items, kind, v)) continue;
      set.delete(v);
      for (let d = v; d; d = d.includes('.') ? d.slice(d.indexOf('.') + 1) : '') {
        for (const k of ['suffix:' + d, ...(d === v && kind === 'full' ? ['full:' + d] : [])]) if (exLocal.has(k)) exLocal.get(k).used = true;
      }
    }
  }
  for (const { spec, kind, v, used } of exLocal.values()) use(spec, kind, v, used);
  for (const [spec, kind, v] of local) {
    use(spec, kind, v, !covers(bag.items, kind, v));
    bag.add(kind, v);
  }
  return { items: bag.finalize(), skipped };
}

/**
 * global 排在 domestic 之前，global 的父域会把 domestic 里更细的国内条目遮住（如 PlayStation、Adobe 的国内下载节点）。
 * 这里取出这些条目单独成集，排在 global 之前：
 *   - domestic 中位于某个 global 后缀之下的条目（父域来自 Google 的除外，Google 全部按境外处理）；
 *   - v2fly geolocation-cn 中与 global 完全相同的条目（上游同时归入两边时，以国内为准）。
 * 已被手写规则集覆盖的条目排在本集之前、永远不会命中，不收录。
 */
async function domesticOverride(built, entriesOf, handwritten) {
  const global = built.get('domainset/global').items, domestic = built.get('domainset/domestic').items;
  const google = new RuleBag(), geoCn = new RuleBag();
  for (const [k, v] of (await entriesOf('v2fly:google', 'domainset')).entries) google.add(k, v);
  for (const [k, v] of (await entriesOf('v2fly:geolocation-cn', 'domainset')).entries) geoCn.add(k, v);
  const bag = new RuleBag();
  for (const kind of ['suffix', 'full']) {
    for (const d of domestic[kind]) {
      let under = false;
      for (let i = d.indexOf('.'); i >= 0 && !under; i = d.indexOf('.', i + 1)) {
        const p = d.slice(i + 1);
        if (global.suffix.has(p) && !covers(google.items, 'suffix', p)) under = true;
      }
      const same = global[kind].has(d) && geoCn.items[kind].has(d) && !covers(google.items, kind, d);
      if ((under || same) && !covers(handwritten.all, kind, d)) bag.add(kind, d);
    }
  }
  return { items: bag.finalize(), skipped: { regexp: 0, keyword: 0 } };
}

/** 哨兵：几个确定的域名必须落在预期的规则集里，否则说明上游数据或生成逻辑出了问题。 */
const SENTINELS = { 'domainset/global': ['google.com', 'github.com', 'youtube.com'], 'domainset/domestic': ['baidu.com', 'qq.com', 'taobao.com'] };
function checkSentinels(built) {
  for (const [id, domains] of Object.entries(SENTINELS)) {
    for (const d of domains) if (!covers(built.get(id).items, 'full', d)) throw new Error('哨兵检查失败：' + d + ' 不在 ' + id + ' 中');
  }
}

async function build() {
  checkTemplate();
  const handwritten = readHandwritten();
  const specs = [...new Set(Object.values(defs).flatMap(sets => Object.values(sets).flatMap(d => [...(d.from || []), ...(d.exclude || []), ...(d.watch || [])])))];
  const entriesOf = await loadSources(specs);
  const prevIndex = args.previous && fs.existsSync(args.previous) ? JSON.parse(fs.readFileSync(args.previous, 'utf8')) : {};
  const previous = prevIndex.rulesets || {};
  const updated = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const outputs = [], index = {}, problems = [];

  // 先生成上游部分，派生规则集依赖它们的结果
  const built = new Map(), patchUse = new Map();
  for (const [type, sets] of Object.entries(defs)) {
    for (const [name, def] of Object.entries(sets)) if (def.from) built.set(type + '/' + name, await collect(type + '/' + name, type, def, entriesOf, patchUse));
  }
  for (const [type, sets] of Object.entries(defs)) {
    for (const [name, def] of Object.entries(sets)) if (def.derived) built.set(type + '/' + name, await domesticOverride(built, entriesOf, handwritten));
  }

  for (const [type, sets] of Object.entries(defs)) {
    for (const [name, def] of Object.entries(sets)) {
      const id = type + '/' + name;
      let lines, count, sources, skippedNote = null;
      if (def.source) {
        ({ body: lines, count } = handwritten.byName.get(name));
        sources = ['# 来源：本仓库手写 source/' + def.source + '.list', ...(def.watch || []).map(s => '# 参考：' + describeSpec(s))];
      } else {
        const { items, skipped } = built.get(id);
        lines = render(type, items);
        count = countOf(items);
        sources = def.from
          ? [...def.from.map(s => '# 来源：' + describeSpec(s)), ...(def.exclude || []).map(s => '# 排除：' + describeSpec(s))]
          : ['# 来源：由 domainset/domestic 与 domainset/global 推导'];
        const parts = [skipped.regexp && skipped.regexp + ' 条正则', skipped.keyword && skipped.keyword + ' 条关键词'].filter(Boolean);
        if (parts.length) skippedNote = '# 未收录：上游 ' + parts.join('、') + '（' + TYPE_LABEL[type] + ' 无法表示）';
        const before = previous[id] && previous[id].count;
        if (before && count < before * (1 - SHRINK_LIMIT)) problems.push(id + ' 从 ' + before + ' 条减少到 ' + count + ' 条');
      }
      if (!count) throw new Error(id + ' 为空');
      const header = ['# 名称：' + id, '# 说明：' + def.desc, '# 类型：' + TYPE_LABEL[type], '# 条数：' + count, '# 更新：' + updated, ...sources, skippedNote].filter(Boolean);
      outputs.push({ file: id + '.list', text: header.join('\n') + '\n\n' + lines.join('\n') + '\n' });
      index[id] = { count };
      console.log(id.padEnd(22) + String(count).padStart(7) + ' 条');
    }
  }
  checkSentinels(built);
  if (problems.length) throw new Error('与上次相比缩水超过 ' + SHRINK_LIMIT * 100 + '%，可能是上游出错：\n  ' + problems.join('\n  '));

  const snap = await watchSnapshot(entriesOf);
  if (!prevIndex.watch) console.log('\n没有上次的上游快照，本次只记录，不对比');
  const report = compareUpstream(snap, prevIndex.watch || {}, handwritten);
  const md = [];
  const stale = [...patchUse].filter(([, used]) => !used).map(([key]) => key.replace(/^local:(\S+) /, 'source/$1.list：'));
  if (stale.length) {
    console.log('\n修正已不起作用（上游已正确归类）：\n  ' + stale.join('\n  '));
    md.push('## 修正已不起作用', '', '上游已正确归类，可以从修正文件中删掉。', '', '```', ...stale, '```', '');
  }
  if (report.length) {
    md.push('## 上游变化', '', '新增条目要收录就加到对应的 `source/<名称>.list`；已删除的条目确认失效后从手写文件中删掉。', '');
    for (const { name, added, removed } of report) {
      for (const [label, list] of [['上游新增', added], ['上游已删除、手写文件中仍有', removed]]) {
        if (!list.length) continue;
        console.log('\n' + label + '（' + name + '，' + list.length + ' 条）：\n  ' + list.join('\n  '));
        md.push('### ' + name + '：' + label + '（' + list.length + ' 条）', '', '```', ...list, '```', '');
      }
    }
  } else if (prevIndex.watch) console.log('\n上游没有需要处理的变化');

  outputs.push({ file: 'Surge.conf', text: template.replaceAll('{{BASE}}', base) });
  outputs.push({ file: 'index.json', text: JSON.stringify({ updated, rulesets: index, watch: snap }) + '\n' });

  // 全部成功后再写出，避免一部分是新数据、一部分是旧数据
  const dist = path.join(root, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  for (const { file, text } of outputs) {
    const p = path.join(dist, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  if (args.report && md.length) fs.writeFileSync(args.report, md.join('\n'));
}

build().catch(e => { console.error(e.message); process.exit(1); });
