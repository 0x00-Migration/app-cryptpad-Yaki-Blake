# CryptPad

协作套件在 Dopame OS 上的应用：注册登录、云盘、富文本、电子表格、看板，改动在两个窗口之间实时同步。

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

## 五项验收

| 项 | 做法 |
| --- | --- |
| 注册登录、重登后文档仍在 | `/api/register` `/api/login` 返回 token；文档按 `owner` 归属，重开页面用 token 拉 `/api/docs` |
| 富文本加粗与列表、重开仍在 | `contenteditable` + `execCommand`，内容以 HTML 存进 `content.html` |
| 两窗口同文档实时同步 | 保存时后端把文档推给该文档的 SSE 订阅者，`origin` 用来忽略自己的回显 |
| 表格公式、重开仍在 | `tokenize` + 递归下降求值器：`+ - * / ( )`、单元格引用、`SUM/AVG/MIN/MAX` 范围 |
| 看板加列加卡、拖到别列 | HTML5 拖放，落点改写 `content.columns` 后立即保存并广播 |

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

