import test from 'node:test';
import assert from 'node:assert/strict';
import { loadV2fly, regexpToWildcard } from '../scripts/lib/v2fly.mjs';
import { RuleBag, render, covers } from '../scripts/lib/normalize.mjs';

const keys = list => list.map(e => e.key).sort();

test('include 的属性筛选：不带属性的规则只在没有「必须带」的属性时引入，嵌套 include 逐层筛选', () => {
  const v = loadV2fly(new Map([
    ['a', 'a.com\nfull:cn.a.com @cn\nads.a.com @ads @cn\n'],
    ['b', 'include:a @cn @-ads\nb.com\n'],
    ['c', 'include:b @-cn\n'],
  ]));
  assert.deepEqual(keys(v.select('b')), ['domain:b.com', 'full:cn.a.com:@cn']);
  assert.deepEqual(keys(v.select('c')), ['domain:b.com']);
  assert.deepEqual(keys(v.select('a @-cn')), ['domain:a.com']);
});

test('&列表 把规则同时加入另一个列表，即使该列表没有自己的文件', () => {
  const v = loadV2fly(new Map([['a', 'x.com &other-list\n'], ['b', 'include:other-list\n']]));
  assert.deepEqual(keys(v.select('b')), ['domain:x.com']);
});

test('去冗余：被上级 suffix 覆盖的子域名与同名 full 去掉，被大网段包含的 IPv4 网段去掉', () => {
  const b = new RuleBag();
  for (const [k, v] of [['suffix', 'a.com'], ['suffix', 'x.a.com'], ['full', 'a.com'], ['full', 'y.b.com'], ['suffix', 'b.com.cn'],
    ['cidr', '10.0.0.0/8'], ['cidr', '10.1.0.0/16'], ['cidr', '10.0.0.5/24'], ['cidr', '2001:db8::/32']]) b.add(k, v);
  const items = b.finalize();
  assert.deepEqual(render('domainset', { ...items, cidr4: new Set(), cidr6: new Set() }), ['.b.com.cn', '.a.com', 'y.b.com']);
  assert.deepEqual([...items.cidr4], ['10.0.0.0/8']);
  assert.ok(covers(items, 'full', 'z.x.a.com'));
  assert.ok(!covers(items, 'suffix', 'b.com'));
});

test('正则转 DOMAIN-WILDCARD：只转换不含分组、字符类与次数的写法', () => {
  assert.deepEqual(regexpToWildcard('(^|\\.)api-.+\\.example\\.com$'), ['api-*.example.com', '*.api-*.example.com']);
  assert.deepEqual(regexpToWildcard('^chat-\\S+-\\d+\\.example\\.com$'), ['chat-*-*.example.com']);
  assert.equal(regexpToWildcard('(^|\\.)91porn[0-9]?\\.com$'), null);
  assert.equal(regexpToWildcard('(\\w+)-static\\.example\\.net$'), null);
});
