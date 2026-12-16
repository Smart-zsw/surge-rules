/**
 * 检查手写规则集（source/*.list）中已不存在的域名，经 Google 与 Cloudflare 的 DoH 查询，两边都返回 NXDOMAIN 才算：
 *   DOMAIN         主机名本身不存在；
 *   DOMAIN-SUFFIX  只在整个域名未注册时算（NXDOMAIN 的授权区是注册局一级）。部分权威 DNS 对「自身没有记录、
 *                  只有下级在用」的名称也返回 NXDOMAIN（如 steam.nsclouds.cn），这类不算。
 * 结果只做提示；指定 --report 且有不存在的域名时写成 Markdown。
 *
 * 用法：node scripts/check-domains.mjs [--report <报告文件>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseLocal } from './lib/sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({ options: { report: { type: 'string' } } });
const RESOLVERS = ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query'];
const CONCURRENCY = 16;

/** 注册局一级的区：顶级域，或 com.cn、co.uk 这类二级公共后缀。 */
const isRegistry = zone => {
  const labels = zone.replace(/\.$/, '').split('.');
  return labels.length === 1 || (labels.length === 2 && /^(com|net|org|gov|edu|ac|co|or|ne)$/.test(labels[0]));
};

/** 查询 A 记录，返回 {status, zone}（status 3 为 NXDOMAIN，zone 为授权区）；查询失败时重试，仍失败返回 null。 */
async function lookup(resolver, name) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(resolver + '?name=' + encodeURIComponent(name) + '&type=A', {
        headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const j = await res.json();
        const soa = (j.Authority || []).find(r => r.type === 6);
        return { status: j.Status, zone: soa ? soa.name : '' };
      }
    } catch {}
    await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
  return null;
}

async function isDead(name, kind) {
  for (const resolver of RESOLVERS) {
    const r = await lookup(resolver, name);
    if (!r || r.status !== 3 || (kind === 'suffix' && !isRegistry(r.zone))) return false;
  }
  return true;
}

async function main() {
  const defs = JSON.parse(fs.readFileSync(path.join(root, 'rulesets.json'), 'utf8'));
  const names = new Map();
  for (const [name, def] of Object.entries(defs.non_ip)) {
    const file = 'source/' + def.source + '.list';
    for (const [kind, value] of parseLocal(fs.readFileSync(path.join(root, file), 'utf8'), file)) {
      if (kind === 'full' || kind === 'suffix') names.set(value.toLowerCase(), { list: name, kind });
    }
  }
  const queue = [...names.keys()], dead = [];
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let d; (d = queue.shift());) {
      if (await isDead(d, names.get(d).kind)) dead.push(d);
    }
  }));
  console.log('检查了 ' + names.size + ' 个域名，' + dead.length + ' 个不存在');
  if (!dead.length) return;
  const byList = new Map();
  for (const d of dead.sort()) byList.set(names.get(d).list, [...(byList.get(names.get(d).list) || []), d]);
  const md = ['## 不存在的域名', '', '确认失效后从对应的 `source/<名称>.list` 中删掉。', ''];
  for (const [list, ds] of byList) {
    console.log('\n' + list + '：\n  ' + ds.join('\n  '));
    md.push('### ' + list + '（' + ds.length + ' 条）', '', '```', ...ds, '```', '');
  }
  if (args.report) fs.writeFileSync(args.report, md.join('\n'));
}

main().catch(e => { console.error(e.message); process.exit(1); });
