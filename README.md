# surge-rules

Surge 专用的分流规则集与策略组。

- 服务类规则集逐条手写，只收录服务实际使用的域名；国内外域名与 IP 每天从上游生成。
- 策略组与规则通过 Surge 的远程引用导入，之后随本仓库自动更新。
- 只使用 Surge 原生、无需 MITM 的规则类型；域名规则全部排在 IP 规则之前。

## 使用

配置地址：

```
https://raw.githubusercontent.com/Smart-zsw/surge-rules/release/Surge.conf
```

**新建配置**：在 Surge 中「从 URL 安装配置」（Surge Mac 6.0 / iOS 6.1 及以上），只勾选同步 `[Proxy Group]` 与 `[Rule]`。`[General]` 与 `[Proxy]` 不勾选，复制为本地内容：前者是可自行修改的基本设置，后者用于存放节点。节点可手动添加，也可由订阅工具写入，例如 [Aether](https://github.com/Smart-zsw/Aether)。

**已有配置**：在两段中引用上述地址，自己的规则写在 `#!include` 之上：

```ini
[Proxy Group]
#!include https://raw.githubusercontent.com/Smart-zsw/surge-rules/release/Surge.conf

[Rule]
DOMAIN-SUFFIX,example.com,DIRECT
#!include https://raw.githubusercontent.com/Smart-zsw/surge-rules/release/Surge.conf
```

- 引用的 `[Rule]` 以 `FINAL` 结尾，写在 `#!include` 之后的规则不会被匹配。
- 本地内容与 `#!include` 混写需要 Surge Mac 6.9 / iOS 5.22 及以上。
- smart 策略组在 Surge iOS 上需要功能订阅。

**单独引用规则集**：`non_ip/`、`ip/` 用 `RULE-SET`，`domainset/` 用 `DOMAIN-SET`；`ip/` 规则集放在所有域名规则之后。

## 策略组

| 分组 | 类型 | 默认 | 用途 |
|---|---|---|---|
| Proxy | select | Auto | 总出口，可选地区或单个节点 |
| Auto | smart | — | 全部节点自动选择 |
| Stable | fallback | — | 固定出口：按 US、JP、SG、TW 顺序取第一个可用节点，不含港澳俄 |
| HK、TW、JP、SG、US | smart | — | 按节点名称筛选的地区组 |
| AI | select | Stable | 境外 AI 服务，不含港澳俄节点 |
| YouTube、Netflix、Disney+、HBO Max、Prime Video、Spotify | select | Proxy | 按地区或单个节点切换 |
| Google | select | Proxy | 搜索、账号、Gmail、Play 等，不含 AI 与 YouTube；可切 Stable，与 AI 的默认出口一致 |
| TikTok | select | Stable | 不含港澳俄节点 |
| Bahamut | select | TW | 仅限台港 |
| Bilibili | select | DIRECT | 港澳台限定内容时切换 |
| Steam | select | Proxy | 商店与社区；下载走直连规则 |
| Apple | select | DIRECT | 可切 Proxy |
| Microsoft | select | Proxy | 可切 DIRECT |
| OneDrive | select | DIRECT | 个人版文件传输，可切 Proxy |
| Final | select | Proxy | 未命中规则的流量 |

## 规则

按匹配顺序：

| 规则集 | 策略 | 说明 |
|---|---|---|
| `non_ip/ai` | AI | |
| `non_ip/youtube`、`google`、`netflix`、`disney`、`hbo`、`primevideo`、`tiktok`、`spotify`、`bahamut`、`bilibili` | 同名分组 | |
| `non_ip/steam_cn` → `steam` | DIRECT → Steam | 国区站点、下载 CDN 与连接服务器直连 |
| `non_ip/apple_cn` → `apple` | DIRECT → Apple | 国内可直连的 Apple 服务 |
| `non_ip/microsoft_cn` → `onedrive` → `microsoft` | DIRECT → OneDrive → Microsoft | 世纪互联运营的服务与系统更新下载直连 |
| `domainset/domestic_override` | DIRECT | 境外服务在国内的节点，先于 global 匹配 |
| `domainset/global` | Proxy | 其余境外服务 |
| `domainset/domestic` | DIRECT | 国内服务 |
| `ip/telegram`、`ip/netflix` | Proxy、Netflix | `no-resolve` |
| `IP-ASN,32590` | DIRECT | Valve，`no-resolve` |
| `LAN`、`ip/china`、`GEOIP,CN` | DIRECT | 局域网与中国大陆 IP |
| `FINAL` | Final | `dns-failed` |

## 数据来源

| 规则集 | 来源 | 许可证 |
|---|---|---|
| `non_ip/*` | 本仓库手写，参考 [v2fly/domain-list-community](https://github.com/v2fly/domain-list-community) | GPL-3.0 |
| `domainset/global` | v2fly `geolocation-!cn`（不含 `@cn`）与 `google`；去除 `source/patch/domestic.list` 中的域名 | MIT |
| `domainset/domestic` | v2fly `geolocation-cn`、`geolocation-!cn @cn`，[dnsmasq-china-list](https://github.com/felixonmars/dnsmasq-china-list)；去除 [v2ray-rules-dat](https://github.com/Loyalsoldier/v2ray-rules-dat) gfw 列表中的域名；加入 `source/patch/domestic.list` | MIT、WTFPL、GPL-3.0 |
| `domainset/domestic_override` | 由 domestic 与 global 推导 | — |
| `ip/china`、`ip/netflix` | [Loyalsoldier/geoip](https://github.com/Loyalsoldier/geoip) | CC BY-SA 4.0 |
| `ip/telegram` | [Telegram](https://core.telegram.org/resources/cidr.txt) | — |

## 维护

需要 Node.js 26.14 及以上，无其他依赖。

```bash
node --test
node scripts/build.mjs --base https://example.com/release/
```

- **手写规则集**：`source/<名称>.list`，每行一条 `DOMAIN`、`DOMAIN-SUFFIX`、`DOMAIN-KEYWORD` 或 `DOMAIN-WILDCARD`，不带策略，按 `# 名称` 分段。
- **修正上游归类**：上游归为境外、实际在国内的域名写入 `source/patch/domestic.list`，构建时加入 domestic 并从 global 去掉。上游改正后，构建会提示该条修正可以删除。
- **新增规则集**：在 `rulesets.json` 中定义，并在 `template/Surge.conf` 中引用。
- **构建检查**：以下情况报错且不发布：
  - 来源下载失败或规则集为空；
  - 手写规则无法识别或永远不会命中；
  - 模板与 `rulesets.json` 不一致；
  - 哨兵域名不在预期的规则集里；
  - 生成的规则集比上次发布缩水超过 30%。
- **上游跟进**：手写规则集的 `watch` 指定对照的上游列表，构建时与上次发布的快照对比，上游的新增与删除，以及已不起作用的修正，记入仓库的「规则待处理」Issue。
- **失效检查**：每周查询 `source/` 下所有文件中的域名，已不存在的同样记入该 Issue。
- **自动发布**：GitHub Actions 每天北京时间 3:17 运行，也可手动触发，main 分支有推送时同样运行；结果以单个提交推送到 `release` 分支。

## 许可证

[GPL-3.0](LICENSE)。`ip/china`、`ip/netflix` 按 CC BY-SA 4.0 提供。
