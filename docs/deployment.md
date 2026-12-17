# 部署说明（私有书架，草案）

> 仅使用占位配置。请在仓库之外管理实际站点参数。

## 1. 前置条件

- Node.js 24（开发机实测 Node 24.22.3；使用原生 TS 类型剥离、`node:sqlite`、
  `node:test`，服务端在 `server/` 执行 `npm ci --ignore-scripts` 安装文档解析依赖）。
- 客户端构建：`corepack prepare pnpm@11.1.1 --activate`；Web 静态导出路径
  **不需要 Rust**（Rust 仅用于 Tauri 壳与 `check:rust`）。
- 两个进程：后端 API（默认 `:8787`）与静态前端（默认 `:3001`）。

## 2. 部署与后台配置

只更新 Web 时，构建本地静态页面后运行 `deploy/private-bookshelf/deploy.sh --web-only`。脚本先在网关保存 `out.before-web-<UTC 时间>`，再依次同步静态资源和 HTML，保留旧页面加载所需的资源，两个容器均保持运行。

完整部署在同步源码前和重建容器前检查媒体进程、播放租约、即时合成及播放质量记录。检测到近期播放时每 10 秒复查，等待近 90 秒的活动消退、在途即时请求结束和播放租约释放或到期。锁屏可能延迟上报，最后一次检查后也可能开始新会话，因此仍应尽量选择无人收听的时间重建服务。

发布脚本用远端目录锁串行执行。先暂存静态文件，完整发布还会将服务端暂存到独立目录，空闲检查后再替换源码目录，避免旧进程启动新版 Worker。新 API 的健康与能力接口通过后，检查静态服务和 nginx，先同步带指纹资源，最后更新 HTML。公开指纹脚本、样式缓存一年，入口重新验证。私有 API 和正文仍使用 `no-store`。若进程被强制终止，先确认没有发布进程并检查远端 `.deploy-lock` 与 `server.before-*`，不要覆盖运行数据。

使用站点专用 Compose 配置时，将 `PBS_COMPOSE_DIR` 指向仓库外的配置目录，内含 `docker-compose.vm.yml`。按运行时顺序用 `PBS_COMPOSE_OVERRIDES` 指定逗号分隔的附加文件名，例如 `docker-compose.media.yml,docker-compose.local.yml`。两项均应在部署环境长期保存，更新前与当前运行配置对照。脚本不会复制站点凭据。

```bash
cd server
cp .env.example .env        # 不要提交 .env；模板只有占位值
```

关键项：

| 变量 | 说明 |
| --- | --- |
| `HOST` / `PORT` | 监听地址，默认 `127.0.0.1:8787` |
| `PBS_DB_PATH` | SQLite 文件路径；`:memory:` 仅供测试，生产用仓库外的绝对路径 |
| `PBS_ADMIN_USERNAME` / `PBS_ADMIN_PASSWORD` | **部署前必须改掉** PoC 默认口令 |
| `PBS_CORS_ORIGINS` | 精确 http(s) origin 白名单，逗号分隔；禁止通配符/路径/凭据 |
| `PBS_TRUSTED_PROXIES` | 可选。登录限流信任其 `X-Real-IP`/`X-Forwarded-For` 的反向代理 IP，逗号分隔，只接受字面 IP；loopback 代理（默认部署）始终可信，无需设置。见下「登录限流与反向代理信任」 |
| `PBS_SOURCE_URL` | AGPL §13 的源码入口，客户端设置页展示 "Source" 链接 |
| `PBS_TTS_PROVIDER` | `mock`（默认，可解码 WAV 正弦波）或 `azure` |
| `PBS_AZURE_SPEECH_KEY` / `PBS_AZURE_SPEECH_REGION` | 仅 `azure` 模式需要，**只放本地 `.env`**，永不进仓 |
| `PBS_TTS_MONTHLY_CHAR_LIMIT` | 每用户 UTC 月度字符上限。跨供应商合计，派发时预约，成功时按派发月记账。`0` 为不限，仍记录用量 |
| `PBS_ANALYZER_VERSION` | 服务端分析器版本，参与按书缓存键（当前 `rules-1`） |

凭据红线：任何 `.env`、`tts.env`、`tokens.json`、`usage.jsonl`、密钥、
订阅地址、书源、示例书、封面、模型权重、真实用户数据都**不提交**
（见 `.gitignore` 与 `CONTRIBUTING.md`）。误提交按 `SECURITY.md` 轮换处理。

### 登录限流与反向代理信任

`POST /api/auth/login` 有失败限流：同一（来源 IP、用户名）连续失败 5 次后，
后续尝试在密码验证前以 `429` + `Retry-After` 拒绝，延迟逐次加倍（上限
15 分钟）；同一用户名跨 IP 失败 15 次、同一 IP 跨用户名失败 30 次也会触发
各自较短／相同的延迟。成功登录清除该（IP、用户名）与用户名计数。被拒绝的
尝试不写审计；本功能**不裁剪、不删除任何既有审计记录**，审计保留多久是
另行决定的部署策略。

限流的「来源 IP」必须是读者本人的地址，否则反向代理后所有读者会共用
代理的限额。规则如下：

- API 的直连对端是 loopback（`127.0.0.0/8`、`::1`，即本文默认的
  「API 绑 loopback、TLS 反向代理在同一台主机」部署）时，信任代理写入的
  `X-Real-IP`；没有 `X-Real-IP` 时取 `X-Forwarded-For` 的**最后一项**
  （代理追加的那项，前面的可能是客户端伪造的）。仓库的
  `deploy/nginx.example.conf` 与 `deploy/private-bookshelf/nginx.conf`
  已按此设置（`X-Real-IP $remote_addr` 覆写、`$proxy_add_x_forwarded_for`
  追加）。
- 代理从非 loopback 地址连入 API（例如容器网桥地址）时，必须把该代理的
  字面 IP 写入 `PBS_TRUSTED_PROXIES`（逗号分隔，只接受字面 IP，不接受
  主机名、网段或通配符），否则转发头会被忽略、所有读者共用代理地址的
  限额。
- 直连对端既非 loopback 也未配置时，`X-Real-IP`／`X-Forwarded-For`
  一律忽略，限流键就是直连地址——直接暴露 API 时客户端无法伪造转发头
  绕过或嫁祸限流。
- 代理前面还有一层 CDN／代理时，`$remote_addr` 是那一层的地址，所有
  读者仍会共用限额；需在最内层代理用其真实 IP 模块（如 nginx
  `real_ip`）还原读者地址后再覆写 `X-Real-IP`。同一 NAT 出口后的读者
  本就共用来源 IP，（IP、用户名）与用户名维度仍按账号隔离，IP 维度
  阈值（30 次）较高。

部署后验证（用两个不同来源网络，或在代理后以两个读者地址模拟）：

1. 从地址 A 对同一账号连续输错密码 5 次：前 5 次回 `401`，第 6 次
   （即使密码正确）回 `429` 并带 `Retry-After`。
2. 立刻从地址 B 对同一账号输错一次：应回 `401` 而非 `429`，输对密码应能
   登录——证明 A、B 不共用（IP、用户名）限额。若 B 也回 `429`，说明
   代理没有正确传递读者地址，或 `PBS_TRUSTED_PROXIES` 未包含代理的
   连入地址。
3. 从地址 A 登录另一个账号（正确密码）：应成功，证明限流按账号隔离。
4. 绕过代理直连 API 端口并伪造 `X-Real-IP` 重复步骤 1：限流键应是
   直连地址而非伪造值（换一个伪造值仍被拒），证明转发头只在受信任
   代理后生效。

### TTS 多账号与音色组

在后台新增 TTS 账号或设置 `PBS_TTS_ACCOUNTS` 可启用托管目录。目录支持 Qwen、Azure、Fish Audio、Speechify 和用于本地验证的 mock。托管目录未配置时沿用单供应商配置。每个账号和音色需要稳定的 ID。TTS 地址、凭据及供应商原始音色名由服务端保存。管理员可启停账号和音色、选择独立可见或仅组内使用，并创建音色组。启用账号和音色后，具备书籍访问权限的读者可以直接使用。

```dotenv
PBS_TTS_ACCOUNTS='[{"id":"local-qwen","label":"本地 Qwen","provider":"qwen","base_url":"http://127.0.0.1:8001","local":true,"max_parallel":2,"billing":"auto","voices":[{"id":"warm-narrator","label":"温柔旁白","language":"zh-CN","gender":"female","provider_voice_id":"Serena"}]}]'
```

Qwen 按音色的语言标签选择中、英、德、意、葡、西、日、韩、法或俄语，其他标签请求自动检测。Qwen 的 `base_url` 对应 `/api/synthesis` 上一级路径。本地账号用 `localhost` 或私有 IP，外部账号用 HTTPS。Azure 使用 `region` 和 `api_key_env`。如果后台需要展示型号，可为账号填写公开的 `model_label`。`api_key_env` 是服务端凭据环境变量的名称。账号计费方式采用 `auto`、`plan` 或 `payg`。`quota_file` 可指定服务端生成的额度快照 JSON 文件，按账号读取。例如 `as_of` 记录本次读取时间，`valid_until` 可标明有效期限，`windows` 可同时记录多个用量窗口，窗口字段包括 `period`、`unit`、`used`、`limit` 和 `reset_at`。按量余额可提供 `balance.currency` 和 `balance.remaining`。字段和单位以供应商读数为准，缺少有效快照时显示未知。

字符额度窗口在发请求前计入在途预约和快照之后已发生的用量。资金或秒数余额显示原值。供应商状态会影响组内选择，成功合成按实际账号记账。短期限流按等待时间避让，结果未知的请求保留在本站用量中。

托管 Azure 的公开独立音色可在原 Reader 的单音色模式使用原生流。反向代理需逐块转发 `/api/tts/stream` 响应，应用会发送 `X-Accel-Buffering: no`，网关示例已关闭 `/api/` 响应缓冲。iPhone 和 iPad 优先使用原生媒体元素播放同章内合并的 WAV 块，其他支持 Web Audio 的浏览器将单音色朗读计划、即时角色对白和共享录音按顺序排入同一音频时间轴。网络仍分段请求，按当前倍速下剩余的可播秒数补充，以 18 秒为目标，最多排入 24 个音频片段。最后一个片段可能使总时长超出目标。已派发的预取可能在用户听到对应句子前计费。暂停会冻结当前队列，停止或切换音色会丢弃未播放的音频，不自动重发合成请求。浏览器未能解锁音频上下文时保留媒体元素播放和停滞恢复。原 Reader 的两种听书模式都按已授权正文的位置请求音频。

大目录可用 `PBS_TTS_ACCOUNTS_FILE` 指向只读 JSON 文件。共享录音需要账号明确允许保存。

分角色朗读在收到可恢复的 503 或 429 `rate_limit` 响应且已有朗读计划和音频清单时，最多约 24 秒内查询同一片段的共享库存。网关须向 `GET /api/books/{id}/book-cast/available-audio` 转发 `Authorization` 和 `X-PBS-Cast-Range`，不记录其内容。未命中返回 204，命中返回 200 和共享音频。该接口不派发合成。退出登录、撤权、内容或计划变更时终止原音频的恢复。没有后台补货或可共享音频时，可能仍需用户手动重试。

### 开发测试站整章播放

网关 Compose 直接启用 `PBS_CONTINUOUS_PLAYBACK_ENABLED` 和 `PBS_VIRTUAL_AUDIO_ENABLED`。所有有阅读权限的登录都可使用。浏览器需要支持 Web Locks。完整预生成的章节通过 Bearer 授权加载为单条 WAV，单章最大 96 MiB。同源 HTTPS 的阅读页先用 `/readest/reader-audio-sw.js` 做无缓存媒体转发。浏览器先读取两个探测字节，确认 206、长度和 WAV 签名后直接播放。若 Service Worker、媒体转发或探测不可用，回退为整章 Blob，需等该章下载完毕。最多预取下一章，预取未完成时不等待。跨章时重新鉴权并核对音频指纹。不缓存到离线书库，已交付的字节无法远程收回。

网关应透传 Authorization、Range、If-Match、206、Content-Range 和 X-Playback-Revision，禁止媒体缓存及压缩改写，脱敏媒体路径。手机验收见[连续音频方案](continuous-audio-playback-plan.md#72-手机真机对照)。

已有对象按需索引。在本地副本上可用 `node server/scripts/index-audio.mjs --db <已有库路径>` 只读预览。备份后显式追加 `--apply --batch-size 20 --delay-ms 100` 写入一批，按返回的 `next_cursor` 配合 `--cursor` 续跑。索引不会触发合成。发现损坏先核实原始对象，修复后重做校验，不自动调用供应商。数据库和录音迁移到新文件系统后要重新校验文件身份。

回退时关闭任一开关，按现有本地构建和人工发布流程重新加载配置，重新打开阅读器。避免删除音频和会话表。已发送的音频不会被撤回。旧部署无法识别新增的登录族记录，降级前按现有恢复手册验证数据兼容性。

### 共享语音存储

新导入的 TXT 和 EPUB 在首批章节分析完成后自动发布默认配音并登记首章需求。服务端选择与书籍主语言一致、允许保存音频且可用于该书的音色，优先使用本地或免费候选。自动合成可能消耗供应商额度。未找到合适音色时等待配置更新或管理员手动发布。自动发布跳过已有草稿或已发布配音的书，后台审计记录 `tts.cast.auto_publish`。首次升级会接续当前版本仍在排队、运行或等待额度的分析任务。

「音频库存」显示最近实播位置、连续可播量、目标、实际分配、优先级与下一候选章。暂停和恢复按书控制自动补货，独立的指定范围补齐、纠音和角色重录仍可用。旧全书任务保留历史及成品，升级不会沿生成游标继续生产。背景合成只使用托管 TTS 中已通过 `allow_storage: true` 明确允许保存和复用的账号。可用 `background_reserve_chars` 保留一部分字符额度供实时朗读。并发上限大于一的账号给实时朗读留一个位置。并发上限为一的账号仍受单槽约束，即时请求优先，最近一次即时派发后预留 10 秒。需要严格隔离时请使用独立资源。即时通道不会等待后台文件租约。两路同时缺段仍可能产生两次真实请求，只有符合版本与声线要求的成品能发布。

共享语音默认写入 SQLite 文件旁的 `<db>.audio` 目录，可用 `PBS_AUDIO_DIRECTORY` 指向持久目录。`PBS_AUDIO_MAX_BYTES` 指定共享缓存容量，默认取音频所在卷总容量的 10%。`PBS_AUDIO_MIN_FREE_BYTES` 指定宿主卷最小保留空间，默认 512 MiB。容量达到 85% 时暂停后台写入并尝试回收，目标为 70%。后台「音频存储与回收」提供候选预览和手动操作。共享对象按实际引用计入容量。回收保护在听章节、分配的库存、写入与回滚等对象。容量不足时先保活跃书的近端需求，缺失文件可按需补齐。

预生成固定本章每个角色的实际音色。遇到明确的供应商失败或额度不足并且有符合权限、存储许可和额度要求的替补时，任务会把该角色在本章的片段全部生成后一次切换，任务列表显示重做进度。暂存期间已生成的旧片段仍可听。暂存默认保留 24 小时，过期后可手动重试，并沿用已选替补。一次自动切换后再次失败需要管理员处理。超时或连接中断后，后台先检查已有音频，仅对缺段退避重试，最多自动重试 10 轮，每个后台目标从首次尝试到有效提交最多派发 11 次，包含组内替补。并发、额度和空间等待不消耗失败轮次。若上一次请求已被供应商处理，重试可能额外消耗额度。客户端不会自动重发合成请求。

库存页按目录序号展示原书标题，目录中的序言、公告等也占序号。临近窗口按实有音频核验，超过窗口的连续截止位置按存储索引判断。升级后需要重新载入阅读页，旧标签页不会发送新的逐段实播位置。

跳入不完整的章节时，即时通道负责当前及下一片段，后台按实播位置补充更前方约 24 秒的内容。分角色缓冲合成遇到临时服务故障时，可在同一请求内短暂等待、复查成品，并按原音色最多重试一次。供应商可能已执行第一次请求，重试可能额外消耗额度。实际收听事件驱动缺货评估。每条有效告警加一，同分书籍按章轮转，下一次按最新位置选章。新书首章、活跃窗口和容量分配见[库存设计](tts-audio-inventory.md)。用量页可按即时朗读、后台生产或试听查看实际请求。

标准备份包含任务及章节索引。可重建的音频对象独立于书籍原件目录，恢复后缺段可实时补齐或重新安排预生成。

### 在后台配置供应商

管理后台的「AI 供应商」和「TTS 供应商」支持新增账号、编辑连接设置和轮换凭据。TTS 音色可逐条维护。AI 模型由供应商目录提供，在「人物分析设置」搜索并选择。设置生效后，正在运行的分析也会从下一次调用开始使用新模型。Fish Audio 和 Speechify 使用各自的官方地址，Azure 填区域，Qwen 可填写自有服务地址。

已有部署配置仍用于初始化目录。后台编辑按账号 ID 覆盖相应字段并保留既有绑定。凭据输入留空时沿用原凭据，新输入的凭据加密保存。带凭据的账号更换目标地址时需要重新填写凭据。Qwen 的现有地址与 TTS 音色的原始供应商 ID 只支持填写或替换。账号和音色的启停使用原有控制。

### 按书查看任务

「任务中心」和「音频库存」都提供「统一任务总览」，按入库时间从新到旧排列。后台合成和补货与正在播放的会话分别显示。只有播放活动时，页面会标明质量明细未上报。租约或活动过期时，先检查任务和客户端的最后更新时间，锁屏可能延迟上报。管理员接口 `GET /api/admin/tasks/books` 支持 `book_id`、`offset` 和 `limit`，只读取状态，不触发合成。

### 播放体验报表

在管理后台「播放体验」查看体验总览、实时播放、收听记录和卡顿分析。总览按 UTC 自然日显示，起播及交接分位数由每日直方图估算。客户端重新加载后，使用新会话实际听书才会产生监测数据。旧标签页、个人试听和仅有后台生产的时段可能没有样本。实时页显示最近上报，锁屏期间可能延迟，不能据此认定断播。

默认启用。可在受管服务环境设置 `PBS_PLAYBACK_QUALITY_ENABLED=false` 并按原流程更新服务，暂停采集、后台分析及报表访问。关闭不会删除历史数据，定期清理在启用时运行。详细事件和交付关联保留 14 天，会话保留 30 天，匿名日汇总保留 180 天。监测未初始化时本站不声明 `playback_quality_v1`，原播放流程仍可使用。排查顺序和验收方法见[播放体验说明](playback-quality.md)。

### 个人用量和供应商限制

个人月额度覆盖读者朗读、读者固定试听、书内配音试听与朗读计划试听。管理员固定连接试听归管理用量，自动生产归公共用量。试听来源和预算归属分别记录。命中已有音频不会重复计量。派发和个人预约在同一个 SQLite 事务内完成，未结束的请求占用余量。成功按派发月结算一次。拒绝、取消、超时或租约失效会释放个人预约，供应商侧仍保留真实尝试及不确定结果。

Fish 的免费和付费模型分开处理 402，鉴权和限流继续共用账号状态。旧记录缺少模型时，升级会将尚有效的 402 归入当时配置的计费类型。更换模型不会自动解除原类型的封锁。最快策略只利用真实请求补充延迟样本，遵守已选声线和账号限制。

### 供应商额度和费用

后台自动读取已启用账号的供应商用量。正常情况下每五分钟更新一次，失败时延后检查。也可从账号详情或「TTS 用量」立即刷新。页面显示读数时间和来源，读取失败时保留最近一次有值的快照并标为过期。本站 Token、字符数、请求次数及结果未知的请求独立保留。

- **用量网关**默认使用 `/v1/gateway/` 下的 `quotas` 与 `usage` 接口。使用其他路径时，将 `PBS_USAGE_NAMESPACE` 设置为替代 `gateway` 的单个路径段。此值也用于识别旧版已保存的同名用量来源。通过 AI 账号的服务地址读取网关额度和汇总。先在该账号配置「用量网关」，建议录入具备只读权限的专用 gateway key。各账号的用量窗口单独展示，费用标为 Gateway 的估算，可能包含其他客户端。
- **自定义 JSON**适用于自行部署的账号额度接口。返回 `as_of`、`windows`、`balance` 或 `spend`。窗口使用 `period`（`1h`、`5h`、`day`、`week`、`month`、`other`）、`unit` 以及可用的 `used`、`limit`、`used_percent`、`starts_at`、`reset_at`。余额使用 `remaining` 和 `currency` 或 `unit`，费用使用 `amount`、`currency` 和可选的 `period`。Bearer 令牌可单独填写。
- **Fish Audio**读取钱包余额和套餐用量，免费 `s3-pro-free` 继续按实际可用性路由。**Speechify**读取余额、月度费用、按模型字符数和套餐并发。两者沿用合成账号的凭据，由书架直接调用官方接口。
- **Azure Monitor**在 Azure 账号详情独立配置租户、客户端、Speech 资源 ID 和读取密钥。显示官方当月累计字符数。可选的本站字符上限参与路由，官方费用仍从 Azure 账单核对。**Qwen**展示本站合成记录。

部署端提供的 `quota_file` 继续优先用于路由。没有该文件时，路由只采用仍新鲜、适配器明确支持的官方额度。已有音频的播放量不重复计入合成请求。

### AI 人物分析供应商

`PBS_AI_ACCOUNTS` 可供现有部署保留 OpenAI-compatible 账号及模型初始目录。新账号可以直接从后台添加。`base_url` 应指向接口前缀，例如 `/v1`。本地账号使用 `localhost`、回环 IP 或私有网络 IP，可以通过 HTTP 或 HTTPS 连接。外部账号须使用 HTTPS。`api_key_env` 填写凭据环境变量的名称，凭据只保存在部署环境。没有配置账号时，管理后台会显示空状态。

```dotenv
PBS_AI_ACCOUNTS='[{"id":"local-model","label":"本地小说分析","base_url":"http://127.0.0.1:8000/v1","local":true,"models":[{"id":"local-chat","label":"本地模型","structured":true}]}]'
```

网关 Compose 可从 `/srv/private-bookshelf/.ai.env` 加载临时的 AI 接入配置。该文件由维护者保管，包含 `PBS_AI_ACCOUNTS` 及对应凭据变量。服务启动后，从「AI 供应商」测试连接，从「人物分析设置」添加模型，调整顺序和启用状态后点击「保存分析模型」。旧的单模型设置自动成为列表第一项。每次分段调用前重新选择首个可用模型，已发出的请求继续完成。模型故障时从未完成的分段切换，限流、额度不足和认证失败会跳过整个账号。所有候选都在冷却时，任务等待最早可用的模型，增加可用模型可以提前恢复。后台显示当前生效模型、冷却原因和最近使用的模型。导入的书籍会自动加入分析队列。启用的 AI 模型直接处理书籍，无需逐书授权。连接测试会检查目录。选定该供应商的分析模型后，测试会用固定短句验证所选模型的结构化输出。后台用量显示本系统收到的输入和输出 Token 与调用数。接入独立用量源后，还会展示该用量源提供的读数。

## 3. 构建与启动

```bash
# 后端（终端 1）
cd server && node --env-file-if-exists=.env src/main.ts

# 前端（终端 2）
cd client
corepack pnpm install --frozen-lockfile
corepack pnpm setup:vendors
corepack pnpm build            # 静态导出到 client/out/readest
READEST_READER_DIST=out node scripts/serve-reader.mjs
```

打开 `http://127.0.0.1:3001/readest/`。生产环境请用 TLS 反向代理同时暴露
前端与 `/api/*`，并保持 `PBS_CORS_ORIGINS` 与浏览器实际 origin 一致；
客户端用 `Authorization: Bearer`，**不用 Cookie**，服务端也不允许
`Access-Control-Allow-Credentials`。

会话已持久化到 SQLite：只存 token 的 SHA-256 哈希，access/refresh 有过期时间，
refresh 单次轮换且重放会撤销整族 token；`POST /api/auth/logout` 主动撤销。
重启服务不会让已登录用户失效。启动时 `Sessions.prune()` 清理过期记录。
`GET /api/health` 是公开存活探针（只返回状态/版本，不含配置或供应商信息），
适合做反向代理健康检查。

## 4. 验收

```bash
cd server && node --test test/*.test.ts
cd client && corepack pnpm typecheck && corepack pnpm test:contract
cd client && corepack pnpm --filter @readest/readest-app exec vitest run
node client/tests/boundary.test.mjs   # 从仓库根跑
# 浏览器端到端（需先起两个本地进程）
node client/tests/e2e/own-protocol.mjs
node client/tests/e2e/foliate-render.mjs
node client/tests/e2e/analysis-cast.mjs
node client/tests/e2e/admin-crud.mjs
node client/tests/e2e/media-session.mjs
```

## 5. 运维

### 初始化持久实例

持久数据库首次启动时，用 `PBS_ADMIN_USERNAME` 和 `PBS_ADMIN_PASSWORD` 创建管理员，书架为空。`PBS_DEMO_MODE=1` 用于明确启用本地演示。旧库沿用原账号，开放给家庭前检查并重置或停用演示账号。

持久实例未配置供应商时，`PBS_TTS_PROVIDER` 默认为 `disabled`。已有 Qwen3-TTS 推理服务时，设置 `PBS_TTS_PROVIDER=qwen`、`PBS_QWEN_URL`（该服务的推理基础路径）与 `PBS_QWEN_TOKEN`（推理服务 Bearer 凭据）。私有书架后端会请求该路径下的 `/api/synthesis`，请让该地址从后端容器可达。Azure 仍可通过已有配置接入。配置后使用普通读者账户，从原 Reader 试听小说原句并核对用量。`mock` 用于本地回归。

### 备份

```bash
node server/scripts/backup.mjs "$PBS_DB_PATH" ./backups
```

脚本用 SQLite `VACUUM INTO` 生成一致性快照，再按快照引用复制上传原件和阅读文件。
一份备份包括 `.db`、`.db.manifest.json`，以及有导入书籍时的 `.db.files/`。
清单记录数据库和各文件的 SHA-256。所有产物输出到 gitignored 的 `backups/`，默认保留最近 14 份
（`PBS_BACKUP_KEEP` 只接受正十进制安全整数）。同一目录的并发备份会被拒绝。快照通过 SQLite 完整性、文件摘要及必要密钥校验后才发布清单。轮换遇到残缺组会保留并告警。快照含用户数据与审计日志，**保持私有、绝不提交**。
可放到 cron/systemd timer，但不要让它写入仓库内或推送到远端。

### 后台管理

管理员登录后从书架页进入 `/readest/admin.html`：管理书名/作者/简介/适龄/
章节正文，以及用户与 `all` / `age` / `allowlist` 三种策略。
对应接口 `GET|POST /api/admin/books`、`PUT|DELETE /api/admin/books/{id}`、
`GET|POST /api/admin/users`、`PUT /api/admin/users/{id}`，**全部仅管理员**。
章节变更会更新 `content_hash` 并失效该书分析缓存；停用书籍会清理派生的
分析、配音与进度数据。只录入自有或已授权书籍，不提供书源/订阅/示例内容。

「书库 → 书籍详情 → 资料 → 永久删除书籍」需要输入完整书名。删除会立即移除在线书籍和关联记录，停止本书的后台分析与预生成。阅读原件和历史 EPUB 在最后一个引用移除后至少保留一小时，给已经开始的备份留出复制时间。回收队列随 SQLite 保留，重启后继续检查。已有备份按原保留策略处理。

### 任务、审计与用量

「任务中心」汇总导入、正文修订、人物分析、音频预生成和文件回收。可按类别和状态筛选，暂停、重试和发布仍在相应详情页操作。临时预览限当前管理员会话对应的账号和本次服务运行期间。

「TTS 用量」可按书、供应商、账号、音色组和 UTC 账期统计实际发出的合成请求。老记录缺少书籍标识时显示「未归属」。供应商汇总快照用于判断可用额度，不能逐笔推断请求结果。本站保留结果未知的请求并按原有配额规则估算消耗，生成任务无需人工确认。

在「TTS 供应商」或「音色与分组」执行停用、隐藏或删除前，可核对受影响的书籍旁白、角色和组内候选。已生成的共享音频仍按书籍权限和版本校验提供。

管理员可打开「操作记录」，按操作类别、结果、时间和账号或目标查询。系统显示操作元数据并记录每次成功查询。旧记录中未经核实的登录名、拒绝请求中的未知书籍标识和不符合月份格式的用量查询参数会隐藏，也不会参与搜索。

- `GET /api/admin/audit`（仅管理员）：登录、越权、合成、cast、分析等动作，
  只记元数据（不含书正文、口令、Token、供应商凭据）；`pruneAudit()` 可限制条数。
- `GET /api/tts/usage?month=YYYY-MM`（仅管理员）：明细 + 按用户/供应商/月份汇总。
  本地 `usage.jsonl` 不进仓，用量以 SQLite 为准。

### 恢复

先选定同一时间生成的快照及清单，核对 `.db` 和文件目录内各文件的 SHA-256。
停掉后端并备份当前数据。将快照数据库复制到 `PBS_DB_PATH`，将快照的 `.db.files/`
复制到与目标数据库同名并加 `.files` 后缀的目录。例如目标是 `/data/bookshelf.db`，文件目录为
`/data/bookshelf.db.files/`。从空目录恢复或先移走目标数据库原有的 WAL、SHM 和文件目录，
若清单包含 `provider_key`，将对应密钥文件一并恢复为 `${PBS_DB_PATH}.providers.key`，权限设为 `0600`。后台录入的凭据需要该密钥才能解密。仍来自部署环境的凭据继续在恢复环境配置。启动服务后，用普通读者账户打开一本导入书并核对保存位置。

独立音频不随上述脚本复制。更新前另存 `PBS_AUDIO_DIRECTORY` 或默认 `<db>.audio`，对照快照的 `shared_audio_objects` 核对对象名称、大小与 SHA-256。恢复时先在隔离副本核验媒体引用，缺失时保持后台生成关闭，确认缺失清单后再处理，避免自动补货产生费用。

### 日志与失败处理

- 服务端错误只向客户端返回泛化信息，避免泄漏供应商诊断；详细原因进
  `console.error`，部署者自行收集日志。
- 客户端对幂等 GET 做有界退避重试（429/5xx/网络错误），
  **`/api/tts/speak` 永不自动重试**，避免重复消耗供应商额度。
- Media Session 提供锁屏/通知栏的播放/暂停/停止控制；不使用书籍封面 URL。

## 5a. 自托管示例

设置 `PBS_VM_HOST` 为 SSH 主机，设置 `PBS_SITE_HOST` 为站点域名，`PBS_CERT_NAME` 默认为同一域名。在服务器准备证书和 `/srv/private-bookshelf/.env`，配置管理员密码、`PBS_CORS_ORIGINS` 与 `PBS_SOURCE_URL`。

更新流程（遵循「先改本地源再部署」）：

```bash
# 前端有改动时先在本机重新构建
(cd client && corepack pnpm build)
# 只有静态前端变化时，先同步资源再更新入口，保留正在播放的连接
bash deploy/private-bookshelf/deploy.sh --web-only
# 服务端、Web 服务脚本或部署配置有变化时，改用完整部署
bash deploy/private-bookshelf/deploy.sh
```

`deploy.sh` **不会覆盖或备份 VM 上的 `.env`**（可能含供应商凭据）；
首次部署时若 `.env` 不存在，才从 `.env.example` 复制一份占位模板。
切换真实语音：在 VM 的 `.env` 里填 `PBS_AZURE_SPEECH_KEY` /
`PBS_AZURE_SPEECH_REGION` 并把 `PBS_TTS_PROVIDER` 改为 `azure`，
然后 `cd /srv/private-bookshelf && docker compose -f docker-compose.vm.yml up -d api`。

## 5b. 本地容器与 TLS 反向代理

仓库提供**仅用于本地/自托管构建**的文件，不含任何凭据，也不执行部署：

- `Dockerfile.server`：Node 24 alpine，根据锁文件安装依赖并运行 `src/main.ts`；
  数据卷 `/data` 存 SQLite。
- `client/Dockerfile.static`：两阶段构建，第一阶段用 pnpm 11.1.1 生成
  静态导出，第二阶段用仓库自带的 `scripts/serve-reader.mjs` 提供服务
  （Web 路径不需要 Rust）。
- `docker-compose.yml`：`api` + `web` 两个服务，`PBS_ADMIN_PASSWORD`
  用 `:?` 强制从部署环境提供，拒绝以 PoC 默认口令启动；
  API 只 `expose` 不 `publish`，由反向代理转发。
- `deploy/nginx.example.conf`：TLS 终止 + `/readest/` 与 `/api/` 分离代理
  示例；不记录请求体（可能含书籍正文或凭据）。
- `.dockerignore`：排除 `.env`、`node_modules`、构建产物、数据库、
  书/封面/音频/模型权重，避免把它们打进构建上下文。

```bash
PBS_ADMIN_PASSWORD='一个真实口令' \
PBS_CORS_ORIGINS='https://books.example.org' \
PBS_SOURCE_URL='https://example.org/your-fork' \
docker compose config          # 先验证配置
docker compose up --build      # 需本机 Docker daemon 运行
```

开发机当前 Docker CLI 可用但 **daemon 未运行**，因此 `docker compose config`
已验证通过，`docker build` 需维护者在有 daemon 的机器上执行。
CI 不构建镜像：`.github/workflows/ci.yml` 的 `e2e` job 会启动本地
API + 静态服务并用 Playwright chromium 跑五条 e2e 脚本
（`PBS_E2E_CHANNEL=chromium`，本地默认用系统 Chrome）。

## 6. 明确不在本阶段

- 离线缓存、物理删除 upstream 外部入口、完整 upstream 播放链迁移、
  Tauri 多平台打包：均为**已关闭的正式决策**，理由与重新打开条件见
  [`docs/decisions.md`](decisions.md)。
- 后台播放实机验收已完成（`media-session.mjs`：metadata / artwork /
  `playbackState` / handlers 全部通过）。
- CI 四个 job（`server` / `client` / `e2e` / `hygiene`）只做本地校验，
  不部署、不接触线上服务。
- 仍需人工提供：真实 TTS 凭据、专用联系邮箱（可选）、律师复核、
  真实部署与 Docker daemon 上的镜像构建。逐项见
  [`docs/RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md)。

以上是工程说明，不是法律意见；公开发布前建议由律师复核
`README.md` / `NOTICE.md` / 默认配置。
