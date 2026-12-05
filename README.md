# CryptPad

协作套件在 Dopame OS 上的应用：注册登录、云盘、富文本、电子表格、看板，改动在两个窗口之间实时同步。

## Upstream（来源与许可证）

迁移自 [CryptPad](https://github.com/xwiki-labs/cryptpad)，上游版本标识 `2026.10.2`（本次迁移按该版本规格实现；未随迁移包保留上游 commit）。上游为 AGPL-3.0。平台不给页面嵌套 iframe 的 `contentDocument`，
上游的 sframe（外层页 + `inner.html` iframe）架构在这里跑不起来，因此本应用是**重写实现**：
编辑器、账号、存储和同步都重新写成了单页应用，**未包含任何上游源码**。随包不带外部服务，
后端 `server.js` 与数据全部在应用自己的目录里。许可证见 [LICENSE](LICENSE)（AGPL-3.0-only）。

## Changes

本应用是**重写实现**：没有 `upstream/` 子模块，也没有 `patches/` 或对上游源码的 patch。原因是平台不提供嵌套 iframe 的
`contentDocument`，上游 sframe 架构无法在此运行，只能按上游功能规格重写。相对上游的关键改动（含原因）：

| 改动 | 为什么 | 对应实现 |
| --- | --- | --- |
| sframe iframe 架构 → 单页应用 | 平台页面拿不到 iframe 的 `contentDocument` | `static/index.html` + `static/app.js`；对应迁移提交 `8e68419` |
| 多窗口 iframe 消息同步 → 后端 SSE 广播 | 同上，跨窗口改走服务端 | `server.js` 的 `/api/stream`，`origin` 忽略自身回显；对应迁移提交 `ae4dd20` |
| 富文本工具栏 → 直接操作 DOM 选区 | 运行时不支持 `execCommand`（`queryCommandSupported` 与 `execCommand` 均返回 false） | `static/app.js`；对应修复提交 `55e8c1f` |
| 数据 → `ACDE_APP_DATA` 的 JSON 文件 | 平台只提供该持久目录，应用要自带数据层 | `server.js` 的 `users.json` / `sessions.json` / `docs/`；对应迁移提交 `ae4dd20` |

## Services

- **随包服务**：无。应用服务为自带 `server.js`（Node `node:http`；项目工具链固定 Bun `1.4.5`，guest 运行时使用 Dopame OS 提供的 Node），账号、文档、SSE 广播均由它提供；页面通过同源 `/api/*` 与 `EventSource` 连接，后端由平台映射到 AF_UNIX socket。
- **现场安装服务**：无。不需要数据库、缓存或外部服务；数据落 `ACDE_APP_DATA`（见“数据”章节），只依赖 Dopame OS 自带的 Node/Bun 运行时。

## 形态

平台给应用页一个 document，且页面内的 iframe 拿不到 `contentDocument`，所以客户端跑成**单页**（`static/`），由应用自己的后端在 `server.js` 里提供：

```
server.js        node:http 后端：账号、文档、SSE 广播、静态文件
static/index.html  单页骨架：登录卡、云盘、三个编辑器
static/app.js      前端：视图切换、富文本、公式求值、看板拖放、订阅
static/app.css     样式
```

`entry` 是 `/`，后端 `listen()` 由平台改写成 unix socket，页面用同源 `/api/*` 访问；`backend.files` 把 `static/` 三个文件复制进包内，后端从 `import.meta.dir` 旁边的 `static/` 读。

## 数据

全部落在 `ACDE_APP_DATA`：

```
users.json       用户名 → { salt, password(scrypt), createdAt }
sessions.json    token → { user, createdAt }
docs/<id>.json   文档：type、title、owner、content
```

登录成功后后端返回 token，前端存在 `localStorage`，每次请求走 `x-cp-token` 头（平台页面不保留后端下发的 cookie）；事件流 `EventSource` 不能带头，所以订阅改用 `?t=`。

## Checking the core features（五项验收）

| 项 | 步骤 | 应看到什么 |
| --- | --- | --- |
| 注册登录、重登后文档仍在 | 注册 `agenttest1` → 退出 → 同账号重登 | 进云盘；此前建的文档按 `owner` 归属，重开后标题/类型不变 |
| 富文本加粗与列表、重开仍在 | 新建 pad，用工具栏加粗与列表，保存后重开 | 内容以 HTML 存进 `content.html`；`read_pad` 回读同样的 `<b>` 与 `<ul>`，重开仍在 |
| 两窗口同文档实时同步 | 两个窗口打开同一文档，其中一个写入 | 另一窗口经 SSE 收到并更新，无需刷新；`origin` 忽略自身回显 |
| 表格公式、重开仍在 | 行0列0=1、列1=2、列2=`=SUM(A1:B1)`，重开 | `get_cell` 返回 `raw:=SUM(A1:B1)`、`display:"3"`；重开后仍显示 3 |
| 看板加列加卡、拖到别列 | 建看板 → 加卡 → 拖到别的列 → 重开 | 卡片出现在目标列，`board_state` 复核落位，重开后仍在 |

## New features

本应用按上游 CryptPad 的五项核心功能规格重写，未增加上游之外的用户可见功能。
平台适配差异（单页化、后端 SSE 同步、DOM 选区替代 `execCommand`、数据落 `ACDE_APP_DATA`）属于 Changes 中的适配，不是新功能。

## 开发

```sh
acdev check          # 配置自检
acdev dev            # 起运行时，改文件自动重建
acdev build          # 出包
acdev test           # 五项验收，一条命令
```

`acdev test` 跑 `acceptance.e2e.ts`：注册、富文本、表格、看板、同步各一条，每条开自己的账号，
所以能并行也能单独跑（`-t "rich text"`）。断言走页面本身，点按钮、打字、读 DOM，不绕过界面直接调接口。

`acdev eval <web> -` 可以从 stdin 读脚本，排查时比命令行拼引号稳。

## Manager AI（应用动作：总管可操作 / 可调用）

总管的屏幕工具看不到第三方应用的控件，所以五项功能都声明成了「应用动作」，总管把它们当工具调用。
动作在 `acde.config.jsonc` 的 `actions` 中声明，页面用 `acde:actions` 的 `handle()` 实现，走的是和人
点界面时同一套状态与函数。本地自测：`acdev action cryptpad <动作> '<参数 JSON>'`。

| 动作 | 对应核心任务 | 测试数据 | 预期结果 |
| --- | --- | --- | --- |
| `register` | ①注册登录 | `{"name":"agenttest1","password":"secret123"}` | `{"ok":true,"output":{"user":"agenttest1"}}`，界面进云盘 |
| `login` / `logout` | ①退出再登录 | `{"name":"agenttest1","password":"secret123"}` / `{}` | 登录后 `user=agenttest1`；退出后 `user=null`，回到登录页 |
| `list_documents` | ①重登后文档仍在 | 退出再登录后 `{}` | 返回此前建的 3 个文档，标题/类型不变 |
| `create_document` | ②④⑤建文档 | `{"type":"pad"}` / `sheet` / `kanban` | 返回新文档 id，并打开对应编辑器 |
| `write_pad` / `read_pad` | ②加粗与列表重开仍在 | `{"html":"<b>粗体字</b><ul><li>列表项</li></ul>"}` | 写入后 `read_pad` 回读同样的 `<b>` 与 `<ul>`，退出重开后仍在 |
| `set_cell` / `get_cell` | ④公式重开仍在 | 行0列0=1、列1=2、列2=`=SUM(A1:B1)` | `get_cell` 返回 `raw:=SUM(A1:B1)`、`display:"3"`，重开后仍是 3 |
| `board_state` | ⑤看板列与卡片 | 建看板后 `{}` | 返回两个初始列（To do / Done）及其卡片 |
| `add_card` / `move_card` | ⑤加卡并拖到别列 | 加卡取返回的 card.id，`move_card` 带 `toColumn` | 卡片出现在目标列，`board_state` 复核落位，重开后仍在 |
| `broadcast_note` | ③两窗口实时同步 | `{"html":"<b>另一窗口写入</b>"}` | 以另一身份写当前文档，本窗口的 SSE 订阅收到并更新（origin=`manager-agent`） |
| `open_document` / `get_state` | 辅助：按标题/类型/ id 打开、查当前用户与文档 | `{"title":"新富文本文档"}` / `{}` | 打开目标文档；`get_state` 报当前 user/view/doc |

以上 15 个动作已在 `acdev action` 下逐条实测通过。

## AI tools（用了哪些 AI 工具）

- 编码与排障：DeepSeek Harness（DSH）作为主会话框架，配合其多模型路由（Trae / WorkBuddy 侧的模型）做代码生成与推理。
- 平台工具链：`acdev` 1.2.3（`check` / `dev` / `build` / `test` / `action` / `eval`）。
- 说明：以上为本应用实际使用的工具，可按会话记录核对；未使用超出上述范围的服务。

## 运行环境

Windows 的 acdev 用 Bun 跑后端，Dopame OS 的 guest 用 Node。静态目录的定位走
`import.meta.dir || import.meta.dirname || dirname(fileURLToPath(import.meta.url))`，
所以两边都能找到 `static/`——只用 `import.meta.dir` 会在 Node 下拿到 `undefined`。

还有一处是运行时行为差异：acde 的页面不支持 `execCommand`（`queryCommandSupported('bold')`
和 `execCommand('bold')` 都返回 `false`），所以工具栏的加粗、斜体、下划线、列表都是直接操作
DOM 与选区实现的，没有依赖那个 API。

## 验收状态

`acdev test` 连跑三轮，每轮 5/5。写测试的过程中它抓到了两个真实缺陷，都已修：

- 工具栏原来用 `execCommand`，在这个运行时里静默失败——按钮点了没反应，也不报错。
- 电子表格重开后公式单元格显示的是 `=SUM(A1:B1)` 而不是结果，因为渲染后没有触发重算。

## 未在 guest 中验证

五项功能在 Windows 运行时通过 `acdev test` 逐项验过，`acdev build` 通过，CI 绿。
**Dopame OS guest 里的同一套流程没跑成**，原因在宿主侧：`acdev vm start` 报
`the guest CPU lacks avx, avx2, fma, xsave, which the guest kernel (x86-64-v3) needs`。
WHPX 下 QEMU 无法设置 CPUID leaf 7，这几项只能从宿主 CPU 取；`acdev vm` 在 Windows 把加速器
写死为 `whpx`，没有 TCG 开关。手动 `-accel tcg -cpu max` 能到 `dopame login:`，
但 guest 还没被 `provision` 过（`tester` 账号不存在），而 `provision` 依赖 `acdev vm start` 建立的连接，
所以这条也停在登录页。

试过的平台都是容器型，架构上不给 `/dev/kvm`：本机 WHPX 与 TCG、魔搭 DSW（`vmx|svm` 计数为 0）、
InstaBox（`/dev/kvm` 不存在）。换镜像、换规格都改变不了这一点。

要补上这一步，需要一台 CPU 能透传 AVX2 的 Linux 宿主（KVM）：裸金属、独立服务器，
或宿主开了嵌套虚拟化的 KVM 机器。判据只有一条 —— `ls -l /dev/kvm` 要有设备节点。
装环境用的离线包在 `F:\devenv\cpad-linux-kit`（Bun、acdev CLI、原生运行时、Dopame 镜像，
带 `install-kit.sh`），到那台机器上 `sh install-kit.sh` 即可，不用再下载。

