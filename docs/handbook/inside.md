# 架构与原理

写给要理解或修改 Workdesk 的伙伴、工程师与 AI。沿一个桌面动作向下追踪接口、数据库、官方工作端与结果版本，再用隔离样例验证改动。文中源码路径除有说明外均从仓库根起算，字段、函数和测试名可直接用于代码检索。

<!-- md-navigation -->

[封面与总导读](../USER_GUIDE.md) · [认识 Workdesk](about.md) · [使用 Workdesk](use.md)

**本卷目录**

- [一、从一个按钮走到正确的源码目录](#source-map)
  - [1. 本机窗口和官网视图为何分开](#source-map-1)
  - [2. React 与旧控制器怎样交接](#source-map-2)
- [二、桌面点了“开始”，谁有权执行](#ownership)
  - [1. 两个本地端口，一个活动库所有者](#ownership-1)
  - [2. 启动身份如何贯穿一次执行](#ownership-2)
- [三、一笔事务如何跨过 Go 与 Python](#transactions)
  - [1. SQLite 的连接、事务与业务对象](#transactions-1)
  - [2. 一条管道为何需要两个方向](#transactions-2)
  - [3. 如何取消等待，并保住已经写了一半的帧](#transactions-3)
  - [4. 谁负责回收进程树](#transactions-4)
- [四、从按钮、命令 UUID 到可以重新找到的回执](#receipts)
  - [1. 一条命令的两个返回路径](#receipts-1)
  - [2. 页面应在什么时候解除“待核对”](#receipts-2)
  - [3. 提交成功后，为什么还有 RESERVED 和 QUEUED](#receipts-3)
- [五、独立工作怎样走到选定的官方伙伴](#native)
  - [1. 先看冻结的连接，再去找执行者](#native-1)
  - [2. Python 任务和 Go 原生运行如何互认](#native-2)
  - [3. 怎样找到真正的工具活动、结果与接续能力](#native-3)
- [六、合作任务怎样把讨论变成有约束的执行](#cooperation-engine)
  - [1. 零轮需求与正式工作有两个协议](#cooperation-engine-1)
  - [2. 固定、负责人和主持人如何选择下一步](#cooperation-engine-2)
  - [3. 修改后的下一轮怎样接回旧记录](#cooperation-engine-3)
- [七、权限、审批和失败恢复怎样指向原回合](#permissions)
  - [1. 保存的权限来自哪里，在哪里生效](#permissions-1)
  - [2. 在维护记录中处理一条官方请求](#permissions-2)
  - [3. 本地停止和远端停止分别可以证明什么](#permissions-3)
- [八、多个任务能否同时推进，取决于什么证据](#concurrency)
  - [1. 项目统筹将领取、准备和提交分开](#concurrency-1)
  - [2. 只读并发是有条件的能力](#concurrency-2)
  - [3. 调度唤醒与用户点击并行发生时](#concurrency-3)
- [九、在隔离样本上做一次可复核的改动](#engineering-practice)
  - [1. 练习一：给“已停在本地”补一行准确说明](#engineering-practice-1)
  - [2. 练习二：延长历史，但只让一个待办触发结算](#engineering-practice-2)
  - [3. 练习三：让维护审批确实只处理当前尝试](#engineering-practice-3)
- [十、文档从输入版本到可验收的交付文件](#documents)
  - [1. 跟一次表格编辑走过三个入口](#documents-1)
  - [2. 看懂“结构保留”和“重算通过”各自验证了什么](#documents-2)
  - [3. 原生工作端交付的文件如何成为结果记录](#documents-3)
- [十一、项目材料是一个版本目录](#materials)
  - [1. 追踪一行清单的来源](#materials-1)
  - [2. 项目目录改位置与资料库搬迁分开读](#materials-2)
- [十二、从资料空间到可复查的知识引用](#knowledge)
  - [1. 一个条目怎样演进](#knowledge-1)
  - [2. 把“搜到一段”还原为属于哪份原文](#knowledge-2)
- [十三、本机记忆的来源、修订和撤回](#memory-engine)
  - [1. 从已保存原文形成一条记录](#memory-engine-1)
  - [2. 启动和取用之间还有一道复核](#memory-engine-2)
  - [3. 删除的传播范围怎样测](#memory-engine-3)
- [十四、用量的归属、重复计算与未知金额](#accounting)
  - [1. 先选记账层，再换算字段](#accounting-1)
  - [2. 总计、明细和价格采用不同证据](#accounting-2)
- [十五、维护候选如何从补丁变成可撤回的程序版本](#maintenance-engine)
  - [1. 请求、构建、安装使用不同身份](#maintenance-engine-1)
  - [2. 真正要改的是哪一种版本比较](#maintenance-engine-2)
- [十六、为一个新界面动作选择合适的权限与回执](#computer-engine)
  - [1. 从项目工具和独立任务的不同入口读起](#computer-engine-1)
  - [2. 用一个问题复核变更范围](#computer-engine-2)
- [十七、为长会话和大文件做一次可解释的性能检查](#performance)
  - [1. 例一：改预览边界，同时保住完整文件](#performance-1)
  - [2. 例二：输入时别让历史重新工作](#performance-2)
- [十八、给接手开发的伙伴留下一条可复核的修改路径](#contribute)
  - [1. 一次端到端修改的交接样式](#contribute-1)
  - [2. 维护这份指南](#contribute-2)

<!-- end-md-navigation -->

<a id="source-map"></a>

## 一、从一个按钮走到正确的源码目录

以「打开成果」为例。用户只点了一下，程序需要回答五个问题：谁打开了哪项工作，眼前是哪次尝试，选择的是哪个版本，字节从哪里读取，预览为何与原件一致。只记住 Go、Python 和 React 的名字，很难据此定位问题。下面这张图按运行中的对象标出阅读入口。

![桌面和浏览器进入本机 UI。Go 核心持有活动资料库，向 Python 桥接或工作端派发，请求和结果回到原记录。](../assets/handbook/architecture.png)

| 先观察什么 | 从哪个位置读 | 这里回答什么 |
| --- | --- | --- |
| 桌面窗口加载了哪个页面 | `workdesk-ui/desktop/WorkdeskHost.cs`、`workdesk-ui/desktop/WorkdeskChatAccounts.cs` | 本机壳、官网视图和登录弹窗分别使用什么来源与用户配置 |
| 是哪个按钮打开了什么 | `workdesk-ui/frontend/main.tsx`、`workdesk-ui/static/ui-modules.js`，再搜按钮的中文文案 | 找到 React 组件、旧控制器或项目工具事件，跟到页面请求 |
| 取数是否完成、回执是否属于本次 | `workdesk-ui/frontend/core/client.ts` | 区分 GET、带身份的命令、丢失回执、页面切换时的取消 |
| 实例能否接受请求 | `core/cmd/workdesk-core/main.go`、`core/internal/app/http.go` | 查所有权、协议、路由，以及由 Go 处理还是转给兼容实现 |
| 工作端或工具真的做了什么 | `src/researchos/workdesk`、`core/internal/app` 中与所选伙伴、工具或命令同名的处理器 | 找派发、进程活动、停止、工具作业和最终结果 |
| 成果是哪个对象 | `core/internal/app/document_tools.go`、`core/internal/app/project_archive.go`、`workdesk-ui/frontend/modules/task-file-preview.tsx` | 追一次作业或任务的条目、摘要、导出与展示来源 |

<a id="source-map-1"></a>

### 1. 本机窗口和官网视图为何分开

桌面主窗口加载本机 UI。宿主在 `EnsureCoreWebView2Async` 后设置允许的导航，并在收到本机页面消息时检查来源、频道和消息类型。打开官网聊天则使用所选供应商的 WebView 与登录配置。远端页面可展示供应商自己的控件；宿主限制远端视图访问本机宿主对象和消息通道。这样，本机页面上“已确认官网登录”、远端网页是否仍有有效登录态，以及 API Key 是否有效，始终有各自的核对路径。

修改网页登录流程时，先把现象归到一个窗口。主壳打不开，需要查本地 UI 和 WebView 初始化；只有某个官网空白，去看该视图的加载状态、站点和登录弹窗；已经完成设备授权但 Work 不能选型号，则继续查相应工作连接的认证轮次与模型目录。让三个窗口共用一份来源或一套消息授权，会抹掉它们之间原本清楚的边界。

<a id="source-map-2"></a>

### 2. React 与旧控制器怎样交接

`frontend/main.tsx` 先注册渲染入口、挂载 Shell，再按顺序加载已有的工作台控制器。相应页面挂载时，`frontend/core/legacy-loader.ts` 依照路由组加载脚本、按名称缓存加载中的 Promise；失败会移除该项，下一次进入有机会重试。React 维护区域由 `frontend/lib/render.tsx` 管理：`renderInto` 复用宿主对应的根，`ownHost` 接住旧控制器对该节点的写入，`release` 在移除宿主前卸载。

项目卡里的 **文档工具** 是一条很短的阅读练习。先在 `workdesk-ui/static/projects-page.js` 搜 `document-tools`，读点击处理如何把项目标识传给 `workdesk-document-tools`。再到 `workdesk-ui/frontend/main.tsx` 搜事件名：这里验证项目、抑制重复开窗、建立 dialog，在懒加载期间显示状态，并在关闭时卸载。最后读 `workdesk-ui/frontend/core/document-tools.tsx` 中对作业的查询和确认。要改按钮可见性，应从卡片条件查起；点击后弹窗停在加载状态，就查模块挂载和读取；已出作业号但没有文件，要继续追作业和持久记录。

这条链给页面维护者一个具体的约束。弹窗开着时修改项目或切换路由，有可能遇到旧请求晚到。让响应携带原查询上下文，只将本次仍有效的结果写回；在组件卸载时取消只读请求并停止定时器。已经提交的写命令有自己的生命周期，页面卸载只结束本地等待。重新进入应先读原对象或回执。

在公开源码中可直接打开本章提到的入口。链接固定到本书核对过的提交，本地读者可按上表的相对路径定位同一文件。

[桌面宿主](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/workdesk-ui/desktop/WorkdeskHost.cs) · [界面挂载](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/workdesk-ui/frontend/main.tsx) · [请求与回执客户端](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/workdesk-ui/frontend/core/client.ts) · [核心入口](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/core/cmd/workdesk-core/main.go) · [本机服务路由](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/core/internal/app/http.go) · [存储与事务](https://github.com/hanamai0930/Workdesk/blob/7e85acc2943b133fe942c6695498dd9ae132b39b/core/internal/storage/store.go)

延伸阅读　[从实际界面打开项目工具](use.md#computer)

<a id="ownership"></a>

## 二、桌面点了“开始”，谁有权执行

有一份预算表副本，需要把数量从 2 改为 3，单价和合计公式保持原样。用户看到的是一条消息和稍后出现的一份工作簿。维护者要沿着四个问题检查这次工作：哪个库收下了请求，哪个任务获得了执行机会，哪个官方工作端真正开始运行，交付对应哪次运行的哪些字节。下文按公开开发分支 `codex/v2-dev` 的 `7e85acc2943b`（对应维护仓收尾记录 `f82b2df`）讲解。请求示例中的尖括号表示应从同一实例读取的值；字段节选用于识别协议，复现实验采用文末列出的夹具。

<a id="ownership-1"></a>

### 1. 两个本地端口，一个活动库所有者

从 `core/cmd/workdesk-core/main.go` 的 `run` 读起。启动参数指定实例配置和程序根，`instance.Load` 解析它们。开发实例还会验证本地仓库标记；隔离测试走 `--fixture` 时会核对配置和用户根都在开发侧检查材料目录内。程序随后对活动资料根调用 `instance.AcquireOwner`，取锁之后才打开 `tasks.sqlite3`，再交给 `app.New`。这条顺序解释了一类看似随机的启动失败：同一配置拉起两次时，第二个进程应该在接管资料前停下。改用空闲端口无助于解决所有权冲突。

锁位于资料库根的 `backend.lock`。`core/internal/instance/owner.go` 和 `core/internal/instance/owner_windows.go` 对文件第一个字节实施进程锁，可同旧 Python 所有者互认。文件存在只说明曾经准备过锁位；进程退出后操作系统会释放锁。判断旧所有者时，使用锁探测和运行身份，保留访问失败这个分支。把“文件还在”直接翻译为“服务正在运行”会使崩溃后无法启动；把“读不到文件”当作可以同时接管则会破坏同库互斥。相应的跨语言验证是 `TestWindowsOwnerLockInteroperatesWithPython`。

Go 核心监听两个回环地址，控制端口由系统分配，UI 端口来自实例配置。服务分别把当前身份写到资料根的 `backend.json` 和用户根的 `runtime/ui/instance-core.json`。这两个文件包含当前访问凭据，核查时只报告实例、进程、端口和版本等所需字段。桌面加载的页面用本次 UI 入口访问本机服务。`core/internal/app/http.go` 的 `UIHandler` 会把相应的 v1/v2 请求交给核心处理，部分兼容页面请求经过 `legacy.ui_request`。追某个按钮时先看实际 route，再找处理函数。同一桌面里，旧业务接口和 Go 原生接口可以操作同一资料库。

<a id="ownership-2"></a>

### 2. 启动身份如何贯穿一次执行

| 身份 | 从何处核实 | 用于回答的问题 |
|---|---|---|
| `instance_id`、`data_root` | `GET /api/v1/instance` | 正在检查哪个实例和活动库？ |
| `process_instance`、`owner_epoch` | 核心身份接口、内部 RPC 绑定 | 是本次持锁的进程在处理，还是旧进程的晚到请求？ |
| `source_revision`、`source_dirty`、`implementation_revision` | 核心身份接口、冻结清单 | 仓库基线是什么，进程实际载入了哪份实现？ |
| `task_id`、`attempt_id`、`run_id` | 命令回执、任务详情、伙伴运行 | 哪项工作、哪次尝试、哪个原生运行？ |

程序提交、可执行文件和冻结实现有各自的指纹。本书引用的 2026 年 12 月 3 日使用质量审计，运行实现的摘要前缀为 `30c0e018f718`，可与实例返回的 `implementation_revision` 对照。`src/researchos/workdesk/core_runtime.py` 的 `freeze` 准备实施清单并生成摘要；`core/internal/app/source.go` 的 `loadSources`、`verifySources` 据此校验派发要依赖的内容。`Store.AdvanceOwnerEpoch` 推进库中的所有者代次。一次受控重启可以保留实例、资料根、任务和历史执行 ID，同时获得新的进程身份与代次。诊断“重启后又跑了一次”时，应比较原任务下尝试数、关联运行和派发事件，不能把代次递增当作重复执行。

数据库兼容也在此处显式决定。`core/internal/storage/store.go` 的 `validate` 检查库结构、已有退役标记和受支持的 schema。新库初始化核心表、显式迁移旧库以及给伙伴对象准备 schema 3 是不同操作。`--migrate-only` 与 `--migrate-partners-only` 是离线入口，也要先取得同一把所有者锁。遇到旧库能读历史却无法管理伙伴时，先核对 `storage_schema` 及 `migration_required`，再按开发或发行实例自己的备份迁移流程处理。直接在用户库补一张表会跳过版本与恢复依据。

<a id="transactions"></a>

## 三、一笔事务如何跨过 Go 与 Python

<a id="transactions-1"></a>

### 1. SQLite 的连接、事务与业务对象

`core/internal/storage/store.go` 的 `Store` 管理数据库连接池；`OpenSession(true)` 先取唯一写许可，再取连接、关闭其只读模式并执行 `BEGIN IMMEDIATE`。`OpenSession(false)` 为读取开启 `query_only`，使用普通 `BEGIN`。连接池上限为 5，写许可和连接池解决两个不同问题：前者让多张业务表的联合修改有明确次序，后者允许另一个读取者取得自己的快照。写者占用期间若进入会再次索取写许可的函数，锁的拥有者就可能等自己。维护业务处理函数时优先沿用传入的 `db` 或 `*storage.Session`，将必须等待原生端的动作留到提交之后。

以“登记一次工作”为例，数据库可能同时有一条任务、一次尝试、一份额度或权限引用、若干事件和一条命令回执。用户只按了一次按钮，理应只看到一种结果：全部登记，或本次修改回滚。Python 的 `src/researchos/workdesk/store.py` 在 `Store.command` 内查同 ID 先前是否使用过；新命令在同一写事务中调用业务 effect，并保存回执。有异常则回滚。Go 自有命令也在写事务里查 `commands(id,kind,payload_hash,receipt,created)` 并写入回执。例如 `core/internal/app/tools.go` 的工具命令同时登记作业和命令；`core/internal/app/partners.go` 的 `partnerCommandWithParent` 同时登记伙伴运行和命令。代码审查时要找到覆盖这些写入的同一提交点。

任务行保存工作定义和 `spec_hash`；`attempts` 记录每次尝试的身份、状态和工作位置。`events` 有可按游标读取的顺序；`collaboration` 用 `kind` 区分合作会话、计划、草稿等带版本业务对象。伙伴目录、账号、连接及运行用 `core_partner_objects` 中的不同类型表示，原生事件写入 `core_partner_events`。SQLite 行和磁盘成果之间通过任务、尝试、版本或摘要联系。编辑界面时如果只读“项目最后一次更新”取一个路径，在同一项目同时有旧版交付和新尝试时就会向用户展示错误文件。

<a id="transactions-2"></a>

### 2. 一条管道为何需要两个方向

Go 在 `core/internal/bridge/rpc.go` 的 `Start` 启动 `python -B -X utf8 -m researchos.workdesk.bridge`，为它设置本次用户根、数据根、实例配置和模块路径。双方交换 UTF-8 的逐行 JSON。请求帧带 `id`、`method`、`params`，回答带同一 `id` 和 `result` 或 `error`。Go 发出的请求 ID 以 `go-` 开头，Python callback 以 `py-` 开头。这个 ID 只用来把管道里乱序到达的回包交给本次等待者。重新连接后追踪一项业务，要找持久命令 UUID 或 `attempt_id`。

以浏览器获取旧业务任务详情为例，Go 发送 `legacy.request`；Python 的 `src/researchos/workdesk/bridge/__main__.py` 在已经初始化的 Service 上执行请求。Service 读取任务时，经 `src/researchos/workdesk/bridge/database.py` 建立一个代理连接，先向 Go 请求 `db.begin`，再发 `db.execute`，最后 `db.commit` 或 `db.rollback`。Python 因而能在一个服务调用中多次访问同一个 Go 事务。它不需要自行打开活动 SQLite。若在 Go 的收包线程上同步等待整个 Python 对端请求，Python 为完成它发来的查库回调就没有消费者，两端会互相等待。`Peer.read` 将接收新方法和投递已有回答分开处理，Python 的 `src/researchos/workdesk/bridge/rpc.py` 也将读取循环与业务线程池分开。

```json
{"id":"py-<rpc-uuid>","method":"db.execute","params":{"session":"<db-session>","sql":"SELECT state FROM attempts WHERE id=?","args":["<attempt-id>"],"process_instance":"<core-process>","owner_epoch":7}}
```

这里的 `session` 是 `db.begin` 返回的短期事务句柄。Go 的 `App.callback` 先对照进程身份和代次，再从活动事务表取出这个句柄。提交或回滚会卸下它；重复使用会收到事务已结束的错误。结果带列名、行、受影响行数、总变化数及事务状态，让依赖 SQLite 行访问和行数的旧代码保持原语义。二进制值有 `$bytes` 编码，数据库错误可以携带 SQLite 错误码。改桥的时候，把“中文字符串、二进制字节、完整整数、SQL NULL、约束错误”分别保真。把所有值先转成 JS 风格的浮点数字或把所有错误压成一段文字，会在金额累计、约束冲突和回滚判断上留下难定位的差异。

<a id="transactions-3"></a>

### 3. 如何取消等待，并保住已经写了一半的帧

发送者能在三个地方等住：等待可写槽、操作系统写管道、等待另一端的回答。`Peer.Call` 为本次调用创建带缓冲的回包通道并登记在 `pending`。`Peer.writeFrames` 独占输出序列化，接受 `outbound` 后检查连接是否已关闭、调用上下文是否已经取消，再写完整的 JSON 帧。调用者可以在 `ctx.Done()` 时离开，清理自己的等待项。晚到的回包没有对应等待项时被略过。读取循环结束、解析失败或子进程退出会触发 `finish` 唤醒等待者；核心对桥离线有单独的 `watchBridge`，以免留下一个表面可连接、实际丧失业务能力的实例。

理解这个实现要区分“停止等候”和“撤销操作”。若操作系统已经接到一部分字节，直接把管道交给第二个写者可能把两条请求粘成坏帧。此时仍由原写线程完成这一帧或等连接断开，前端则可及时显示回执待核。若请求仍在排队且已取消，就没有理由让它在恢复之后继续发出。`core/internal/bridge/rpc_test.go` 的 `TestStoppedReaderHonorsCallDeadline` 令读端暂时不消费，用两个 40 毫秒的有期限调用检验等待是否可结束，并检查待答表归零。它无法证明上游模型已停止，这项结论需要原运行自己的证据。

<a id="transactions-4"></a>

### 4. 谁负责回收进程树

兼容桥的 Python 业务也会创建子进程。`src/researchos/workdesk/bridge/process.py` 的 `CorePopen` 把创建意图、实际启动、退出分别报告给核心。创建失败会以 `FAILED_TO_START` 结束。当前进程诊断保留所有仍活动的意图及最近 128 项结束记录，这个数量上限只约束运行时清单。要查上周的任务，应循 SQLite 的工作记录和原命令回执，依赖清单里最后 128 个子进程会丢失业务上下文。

`core/internal/processowner/command_windows.go` 用 Windows Job Object 管理属于本次启动的进程树。启动过程先建立受控归属再放行，退出证明要包括树内活动进程归零。许多 Python 虚拟环境有一层启动器，启动器的进程结束时其真正的工作进程仍可能存活。`Wait` 核对整棵树，`Terminate` 操作本次所有者持有的句柄。一次停止失败或树内仍有子进程，都不能把“已发停止请求”显示成“所有本地工作已完成”。可用 `TestContextCancellationStopsVenvLauncherAndItsChildOnly` 与 `TestWaitRechecksOwnedChildrenAfterNormalParentExit` 检验改动，测试还关心相邻进程是否继续运行。远端会话和已产生的用量由工作端回执解释，本机进程树归零只能说明本机作用范围。

<a id="receipts"></a>

## 四、从按钮、命令 UUID 到可以重新找到的回执

<a id="receipts-1"></a>

### 1. 一条命令的两个返回路径

在 `workdesk-ui/frontend/core/client.ts`，`command` 为一次用户动作生成 UUID，复制 `id/kind/payload` 后发送 `POST /api/v1/command`。如果动作是改变某个已有对象，payload 还会带所针对的修订。UUID 解决“同一次点击被同样地投递多次”，修订解决“两个窗口分别编辑旧对象”；两种约束缺一不可。新建发起一次换新 UUID 是一次新业务动作；等待原操作结果时继续使用最初那个 UUID。把同一 UUID 搭配改变后的 payload 交给服务会产生身份冲突。

以下是可以在隔离库用现有夹具验证的例子。`draft.save` 先从 `revision: 0` 建立一份本地草稿。回包中节选了调用者实际检查的字段。

```json
{"id":"<command-uuid>","kind":"draft.save","payload":{"id":"<draft-id>","revision":0,"value":{"mode":"work","project":"<project-id>","input":"把副本数量改为 3，保留原公式。"}}}
```

```json
{"replayed":false,"receipt":{"draft":{"id":"<draft-id>","revision":1}}}
```

假设写事务成功而网络恰好中断，页面第一次没有拿到这个回包。服务端的结果仍可能存在。可读接口是 `GET /api/v1/receipt?id=<command-uuid>`，实现见 `src/researchos/workdesk/server.py`。查到时返回 `state: RECORDED`、`kind`、保存的 `receipt` 及时间；查不到时返回 `state: UNKNOWN_OR_NOT_COMMITTED` 和 `no_resend: true`。后者同时覆盖未提交和暂时无法证明已提交。它无法授权客户端立刻重新生成 UUID 再发一遍。读取回执也没有任何创建新作业的权限。`tools/check_core_chain.py` 检查同一草稿命令同值重放返回相同回执、不同命令带过期修订遭拒，并把相同检查应用到真实本地工具作业上。

![合作续作遇到回执未知时，输入区保留原操作与回执编号，并提示尚未自动重发。](../assets/handbook/unknown-receipt.png)

<a id="receipts-2"></a>

### 2. 页面应在什么时候解除“待核对”

发出命令前，核心客户端会按 `instance_id` 与 `data_root` 分区保存待核的命令身份到当前标签页的 `sessionStorage`。网络中断、返回体损坏、成功状态缺少有效回执或回执引用其他命令，都可能落到“本次未知”。所保存的是身份、命令种类及可用的归属提示，草稿正文和账号凭据有另外的保存渠道。用户刷新后，前端核对实例身份，恢复相应库的待核项。旧请求晚于换库返回时，客户端会按原范围更新记录，不能解除新库中另一个操作的等待状态。

HTTP 明确拒绝和未知结果也应呈现不同动作。过期修订收到明确拒绝后，可以刷新对象、展示新版本，再由用户作一次新决定。拒绝时若服务并未证明副作用未发生，就不能以一个友好的通用“重试”按钮替代原操作核对。一次写入超时并不说明服务端没有执行；单纯的 GET 超时则允许重新读取。当前客户端给普通读取和写请求各自设置 30 秒、180 秒边界，覆盖取回正文的阶段。等待时间属于传输层，真正的 20 分钟工作应在提交之后使用任务状态及事件显示进度，无须让提交请求一直悬着。

<a id="receipts-3"></a>

### 3. 提交成功后，为什么还有 RESERVED 和 QUEUED

`src/researchos/workdesk/service.py` 的 `Service.command` 通过 `Store.command` 得到 `receipt,fresh`。当回执中有 `launch_attempt` 或 `launch_attempts` 且本次确实新建时，代码才在事务后创建带停止事件的工作线程。线程启动失败会留下 `FAILED_NO_SEND`、`remote_model_state: NOT_SENT` 等针对这个失败窗口的证据。已知完成登记、但还未进入原生派发的 `RESERVED` 是有意义的状态，系统需要把它与收到原生结果分别展示。Go 的 `partnerCommandWithParent` 同样先登记命令和 `QUEUED` 运行，在获准提交后的后续动作启动 `runPartner`。

理解这点便能定位重复执行的常见误改。假设有人将“启动线程”挪进 effect 函数，线程可能先运行，随后回执因事务失败而没有保存。另一种误改是在收到任意回执后都启动线程，历史命令的每次重读都将再执行一次。维护者可以用一个临时计数器作为隔离夹具中的执行器，提交两次相同身份和内容，观察是否只启动一次；再在写入业务行后、提交回执前注入一次普通异常，检查整笔写入和启动计数。这个练习适用于新加的“导出文件”“调用工具”和“建立下一轮”等所有有副作用的命令。

延伸阅读　[回到用户操作的故障速查](use.md#recovery)

<a id="native"></a>

## 五、独立工作怎样走到选定的官方伙伴

<a id="native-1"></a>

### 1. 先看冻结的连接，再去找执行者

Workdesk 是桌面上的模型客户端。独立 Work 选择具体伙伴的官方工作端，工作端负责自己的原生回合、内部工具及会话。Go 侧登记组件版本、账号或 API 路线、本次模型与运行归属；Workdesk 同时保有项目、任务及成果记录。`core/internal/components/catalog.go` 的 `Catalog` 列出此版识别的 Codex app-server、DeepSeek Harness、Qwen Code、Claude Code、Grok Build、Gemini CLI、Kimi Code CLI 与适配 GLM 的 ZCode Agent。目录说明了可评估的路线，能否在这台机器上启用，要继续核对已安装版本、依赖、可用账号和该连接的实际验证状态。

相同模型名可以出现在不同连接上。例如两个账号都能列出同一模型，但各自的认证代次、待付成本、保留的会话与能访问的项目可能不同。`src/researchos/workdesk/execution_resources.py` 的 `selection` 返回成员、连接和额度来源的 ID 与各自修订，`before` 会从公开 payload 提取 `resource_selection`、核对它并生成内部冻结绑定。公开用例 `tests/test_work_fixed_preparation.py` 的 `setUp` 通过 `self.s.resources.selection(db, member['id'])['reference']` 取得引用。这个操作比手填六项字符串可靠。下面节选同类请求，将要处理的文件换成预算工作簿；其中各项 ID 和修订均应由当前库提供。

```json
{
  "id":"<command-uuid>",
  "kind":"independent.send",
  "payload":{
    "project_id":"<project-id>","provider":"deepseek","model":"<model-id>",
    "effort":"default","tier":"standard","files":["budget.xlsx"],
    "goal":"把副本数量改为 3，保留单价和合计公式。",
    "completion_criteria":"重新打开交付工作簿时数量为 3，合计仍是公式。",
    "deliverable_files":["budget-reviewed.xlsx"],
    "resource_selection":{
      "member_id":"<member-id>","member_revision":"<member-revision>",
      "connection_id":"<connection-id>","connection_revision":"<connection-revision>",
      "quota_id":"<quota-id>","quota_revision":"<quota-revision>"
    }
  }
}
```

`Service.command` 将 `independent.send` 交给 `src/researchos/workdesk/file_inspector.py` 中的 `FileInspector.send`，后者处理必要的材料选择，再到 `src/researchos/workdesk/official_work.py` 的 `send`。新任务的完成条件及交付文件会随定义保存。若传来已有任务身份，代码核对最近尝试 ID、owner、原工作模式和状态；在途及待核会阻止续发。合作成员的继续执行要回到其已有合作授权。新独立任务直接走自己的发送协议，不能为了复用合作页面的按钮验证而给所有独立任务附加一套合作预算。

此时回执中可见 `task_id`、`spec_hash`、`launch_attempt`、`state: RESERVED`，并可能给出续接方式与附注。`launch_attempt` 是刚预留的尝试 ID。这一步已经能打开本地任务记录，原生工具、完整会话 ID 和计费情况随后逐步出现。实现显示“已提交”时可以用这份回执；实现显示“已完成”时还需要对应尝试的终态和交付信息。如果用户下单指定两个输出文件，最终应核对被登记的两份成果及其版本。只看最后一段伙伴回答有“完成”二字不足以证明文件存在。

<a id="native-2"></a>

### 2. Python 任务和 Go 原生运行如何互认

定位 `src/researchos/workdesk/partner_task.py` 的 `run`。当前任务绑定为 `partner_native` 时，它根据本次 spec、基线、项目目录与前次结束证明准备 prompt，调用内部 `partner.task.start`。Go 的 `core/internal/app/partner_tasks.go` 先用 `partnerTaskParent` 将 `tasks` 与 `attempts` 精确连接，核对 task、attempt、spec hash。`boundPartnerTaskRun` 再按父任务和父尝试查唯一 run。若已有一个且 prompt 摘要与续接身份一致，返回这个运行的现状和事件；有多个匹配或内容不同则报错保留证据。即便两个调用几乎同时到达，启动与停止受准入锁保护，普通轮询可独立读取。

首次创建前，Go 还会核对父尝试处于 `SEND_INTENT` 或 `RUNNING`、工作目录与父记录相符、当前所有者仍拥有它、没有先收到停止请求。它把冻结连接的提供方、路线、连接修订、账号、凭据版本、release、型号配置与现在的对象逐项比对。账号重新认证后会有不同的认证代次。发现不同就返回准确错误，不擅自改用另一个同名模型。`taskPartnerCommandID` 用动作及原 task/attempt 派生稳定命令身份。后续由 Python 使用 `partner.task.poll` 请求新增事件，需要停止时使用 `partner.task.stop`。发起端手头那份回执、核心里的原生 run 和 Python 的父尝试由此可交叉核查。

正式运行经过 `core/internal/app/partners.go` 的 `runPartner` 以及 `src/researchos/workdesk/partners/worker.py` 的 `PartnerWorker`。Go 为此次原生适配进程准备冻结的配置，支持的 API 路线可以加载准确版本的密钥引用及提供方快照。`src/researchos/workdesk/partners/launch.py` 的 `build_launch` 按具体工作端生成可执行入口、参数、工作目录、环境和协议；`src/researchos/workdesk/partners/worker.py` 用相应协议与它通信，并把过程事件报告给核心。部分路线会建立本机协议适配或受限网关，需检查该路线代码，不能因设置页出现“API”就把所有原生能力解释成一次 HTTP 对话请求。普通 Chat 自己的 API 发送也不能替代这个带 attempt 和 run 的任务入口。

<a id="native-3"></a>

### 3. 怎样找到真正的工具活动、结果与接续能力

`GET /api/v2/partner-runs/<run-id>` 读原运行，`GET /api/v2/partner-runs/<run-id>/events?after=<seq>` 按序读取原始记录，每页至多 200 个事件，返回下一次可用的 cursor。带 `view=activity` 的同一路径提供面向任务页面的活动视图。`core/internal/app/partner_activity.go` 的 `conversationActivity` 从原生通知中提取工具名、局部路径、完成或失败、可追加文本等信息。将工具阶段、已收正文和耗时显示给用户时，应按事件身份更新既有步骤。轮询一次就追加一次“运行中”会让相同工具在长会话里膨胀；把完整命令参数或登录事件都塞进消息卡片，还可能越过原本的展示范围。

一次接续至少有三层身份：Workdesk 的 task、此次 attempt，以及工作端能否继续的原生 session。`src/researchos/workdesk/partner_task.py` 的 `resume_reference` 和 Go 的 `partnerTaskResume` 负责核对前一尝试的完成证明和原任务绑定。型号预检失败后的替代路线还要有该类失败的证据。没有可用原生会话时，产品能否用上下文接续，要看已实现的具体路线和新回合记录。另建工作副本只改变被操作的材料；显示同一个会话只证明有关联的历史。对文件、程序和网络的实际限制应从本次原生权限回执判断。

<a id="cooperation-engine"></a>

## 六、合作任务怎样把讨论变成有约束的执行

<a id="cooperation-engine-1"></a>

### 1. 零轮需求与正式工作有两个协议

如果只要求改预算表的一个数字，一名伙伴就能处理。若还需要一名成员核对公式、另一名成员整理交付说明，合作流程必须把“刚才建议怎么做”转换成明确的成员和材料关系。`src/researchos/workdesk/cooperation_conversation.py` 定义 `work-item.cooperation-open`、`cooperation-message`、`cooperation-confirm` 等命令，业务记录类型是 `work_cooperation_conversation`。讨论中用户可修正目标。模型返回对话消息与任务说明，系统校验结构、冻结待确认版本，再进入准备。下面是一份合乎 `discussion_reply` 顶层字段约束的示意对象；四项 brief 均为文本。

```json
{
  "protocol":"WORKDESK_COOPERATION_REQUIREMENTS_V1",
  "message":"已有工作簿作为输入，另存一份核算结果。",
  "brief":{
    "goal":"更新样本数量并复核总额",
    "deliverables":"一份工作簿与一份核对说明",
    "constraints":"保留原模板和公式",
    "acceptance":"工作簿重新打开后数量为3、合计为300，说明指向交付版本"
  }
}
```

准备对象与需求对象不能互相代用。`src/researchos/workdesk/work_fixed_preparation.py` 的 `parse_answer` 检查准确的协议名、顶层字段、单元列表和能力请求，使用 `unique_fields` 拒绝重复键，接受符合预期的 JSON 文本或特定围栏。方案可描述单元目标、产物、依赖和成员引用，不能借文本给某个成员换连接或扩大写入范围。收到 `capability_requests` 意味着需要回到能力处理入口，字段真实存在不等于能力已安装。模型前一句说愿意执行，后一句才给结构化字段时，也不能将整段自然语言拆成一串可执行命令。

`src/researchos/workdesk/work_pdca.py` 在准备阶段核对轮次和 P/D/C/A 各阶段成员，能把逐轮设置带入下一层。已经确认需求的负责人或主持人配置可以将首轮计划成员与协调人分开。固定流程选用计划成员准备方案；同一个人可以兼多阶段，但每个阶段仍有自己的身份。若要变更第 3 轮的 P，应该只刷新相应轮次与阶段的成员引用。回写配置时若用“当前下拉框的值”覆盖整个历史数组，就可能连前两轮已发生的工作也改成新人。

<a id="cooperation-engine-2"></a>

### 2. 固定、负责人和主持人如何选择下一步

| 模式 | 准备协议和源码 | 下一次派发所需的证据 |
|---|---|---|
| 固定 | `WORKDESK_FIXED_PLAN_V1`，`src/researchos/workdesk/work_fixed_preparation.py` | 原计划、当前授权、上游单元结果及所需产物就绪。 |
| 负责人 | `WORKDESK_LEADER_PLAN_V1`，`src/researchos/workdesk/work_leader_preparation.py` 和 `src/researchos/workdesk/work_leader.py` | 负责人在冻结候选中明确选择下一单元，或提出暂停、交付；处理路径还要与当前组织协议版本一致。 |
| 主持人—专家 | `WORKDESK_HOST_EXPERTS_PLAN_V1`，`src/researchos/workdesk/work_host_experts_preparation.py` 及 `src/researchos/workdesk/work_host_experts.py` | 主持人按讨论证据收束意见、处理异议或请用户决定，然后再选后续单元。 |

固定准备的 `start` 会冻结可用成员与能力预设。`settle` 在确认准备尝试的准确结果后，把方案中的成员键解析回本地冻结引用。后续 `src/researchos/workdesk/work_units.py` 的 `WorkUnits.send` 处理单元派发，`frontier` 描述已经推进到的单元及版本。为预算表安排“修改 → 复核 → 整合”时，复核需要绑定修改产生的具体输出。依赖门使用结果、文件或已检查的产物有不同含义；上游只发了一段结论时，下游不能拿这个文本当作可读文件的证据。

负责人模式在此基础上显式安排协调机会。`WorkLeaderPreparation.unit_limit` 用剩余授权推算能容纳的普通单元数；其提示和验证要求考虑普通执行、各次执行前协调以及末尾交付协调的成本。对包含 N 个普通单元的这种方案，准备之后还需预留 `2*N+1` 个机会。`leader_coordinate` 属于程序保留的职责，整合单元需能覆盖其他普通工作。维护者若为某阶段再添一次模型检查，应同步计算剩余上限，并在已有累计授权内验证失败和暂停情形。只把一次检查附加到提示词尾部，会令界面原先承诺的可完成轮数失真。

负责人决策由 `WorkLeader.parse` 和实际决策验证处理。同一条“下一步交给复核成员”的文本有三个前提：候选中确有该单元，之前的依赖已经完成，决策引用的资料版本还是当前版本。输入时看到候选但在等待负责人期间被用户暂停，回包到达时应重读当前状态。拓展决策类型还要检查旧版和新版本协议的支持范围；例如部分修订动作只由特定版本处理，不宜让修改后的解析器对历史 JSON 一概添加新必填字段。

主持人模式继承负责人准备基础，进一步要求讨论和执行的关系。尚未完成前置讨论的方案中，专家讨论单元提交意见，不能声明交付文件写入。其他普通单元需要直接或间接等这些意见。已有 `confirmed_discussion` 时则沿已收束的要求开始正式 PDCA。`WorkHostExperts.parse` 单独验证讨论摘要，`validate_decision` 核对 `considered` 是否覆盖原证据，并区分需要 Human 决定的关键取舍。专家提出“可以调整单价”只是一条意见，确定下来才能改写正式约束。前台展示主持人总结时，也不能把所有私下意见不加区分地并入主对话；`test_host_keeps_private_advice_out_of_chat_and_uses_distinct_planner` 覆盖这个边界。

<a id="cooperation-engine-3"></a>

### 3. 修改后的下一轮怎样接回旧记录

`src/researchos/workdesk/cooperation_followup.py` 区分 `work-item.cooperation-followup-preview`、`work-item.cooperation-followup-confirm` 和 `work-item.cooperation-followup-advance`。用户说“第 3 轮让另一伙伴复核”，预览先确定增加的轮数、修改的成员、相应条件与期限，返回可核对的提案。接受提案和轮次真正开始之间，可能还隔着原轮次的交付。排队记录带提案、修订及原实例，调度只在原有约束仍成立时推进。期间账号修改、服务重启或原计划条件改变，需要把问题留在原提案上，不能绕过问题重新建一份貌似相同的任务。

合作模式内的解析失败有独立恢复路径。特定的需求讨论格式错误可以发起受限的一次校正，参与校正的尝试记录会引用需要纠正的前一尝试；再次收到错误或需要用户回答时进入原对话等待。若前次工作已经停止或外部回执未知，就不能把它归类为普通格式错误再提问。这是防重发规则对模型驱动状态机的一个实际约束。`tests/test_cooperation_conversation.py` 同时包含校正一次成功、再次失败等待、未知回合禁止校正，以及两轮独立成员及目标的测试，可用来验证新决策协议的兼容性。

<a id="permissions"></a>

## 七、权限、审批和失败恢复怎样指向原回合

<a id="permissions-1"></a>

### 1. 保存的权限来自哪里，在哪里生效

工作端选择采用什么权限，要沿两条证据核对。`core/internal/app/partner_permissions.go` 中的 `freezePartnerPermission` 依次考虑安全默认值、桌面偏好、连接配置及本次命令覆盖。`resolvePartnerPermission` 在冻结的 `src/researchos/workdesk/partners/permissions.json` 查该伙伴的具体模式，会拒绝官方端无法支持的组合。冻结结果包含伙伴、所选值、原生表示和目录摘要。对直接经过此函数的完全权限请求，还需要本次确认字段。维护任务的服务入口根据自己的授权规则构造原生配置，因此以前某个维护回合已经冻结为工作区权限时，更新界面默认值不会反过来改写它。

第二条证据是本次运行真正使用了什么。适配器发出的 `native_permission_configured` 记录说明生成了什么配置；针对需要进一步证明的路径，还应寻找官方端已应用限制的 `native_permission_applied`。仅在 UI 上把选项改名为“只读”，或在节点计划中声明空写入列表，不足以开启并发读取。若涉及特定窗口或 MCP 工具，继续核对该次运行绑定的实际窗口、传输方式、项目范围以及原生端版本。工作目录、业务附件白名单、官方工作端权限分别限制不同操作，应在错误信息里告诉用户到底是哪一层拒绝了当前动作。

<a id="permissions-2"></a>

### 2. 在维护记录中处理一条官方请求

假设预算表的维护伙伴提出一次读文件请求。`core/internal/app/partners.go` 的 `partnerEvent` 把该运行收到的请求保存进 `pending_requests`，包含请求 ID、类型、提示及可用选项。维护页使用的 `core/internal/app/maintenance_request.go` 将维护记录追到当前 task、attempt 和 run。`populateMaintenanceTask` 只展示与当前尝试相符且仍需处理的请求。若页面只按项目 ID 查最近一次审批，就可能把其他任务甚至上一轮的请求送给正在查看维护记录的人。

用户点击“允许本次操作”会产生普通命令信封。下例给出典型请求与提交回执，运行处于何种状态应读实际值。

```json
{"id":"<command-uuid>","kind":"partner.approve","payload":{"run_id":"<run-id>","request_id":"<request-id>","decision":"allow"}}
```

```json
{"command_id":"<command-uuid>","replayed":false,"receipt":{"run_id":"<run-id>","state":"<recorded-state>"}}
```

Go 查找属于此 run 的活动适配进程、匹配尚待处理的请求和允许的决定值。`partner.input` 处理补充文字，登录敏感回填另有 `account.login-input`，不会让普通输入命令处理敏感登录请求。准确命令回执保存后，服务才将 action 交给原工作端；如果管道发送失败，会把这个 run 留为待核。此处的命令回执证明本机接受了用户决定，工具是否已经运行和文件是否已变更，要查看这个 run 的后续事件。若答复回包丢了，用原命令 UUID 查回执并刷新原请求列表。直接生成新批准，或在另一个 run 上找同名工具弥补，都可能作用于不同的待办。

<a id="permissions-3"></a>

### 3. 本地停止和远端停止分别可以证明什么

`partner.stop` 针对 `run_id`。尚在队列且没有进程的运行可落到 `CANCELLED`。已有活动进程时，先记录 `STOP_REQUESTED` 并向原进程发送停止，之后仍持续核对原句柄；必要时只取消属于这个 run 的进程树。此处存在三个时刻：用户按下停止，服务登记停止意图，本机确认树已退出。远端已开始的模型请求还需要自己的取消或结束证明。实现“已停止”字样时要说清是本地运行还是上游。远端没有回执时仍可显示本地已退出，但不能承诺撤销已有计费。

核心重启时，`App.prepareTables` 寻找之前处于预留、发出意图、运行、等待输入或审批等状态的尝试，登记 `ORPHANED_UNKNOWN` 并处理与旧尝试关联的待办，追加 `restart_requires_reconciliation` 事件。`recoverPartners` 恢复伙伴层的原对象。看到一条已完成和一条需核对的运行时，应依据它们各自的事实，而不是统一变成“失败，请再试”。旧有任务和原生会话可能还带着可接收的结果。`partner.reconcile` 对准确运行判断是否还受当前进程控制，必要时用旧所有者和工作进程的身份、进程树退出证据核对。本地可以有证地接受原已收结果，也可以显式结束本地跟踪并保留远端未知。两者的回执都保持 `no_resend`。

<a id="concurrency"></a>

## 八、多个任务能否同时推进，取决于什么证据

<a id="concurrency-1"></a>

### 1. 项目统筹将领取、准备和提交分开

合作工作项内部组织成员，项目统筹则可以让多个独立任务或合作工作项成为同一项目的节点。`core/internal/app/coord_dispatch.go` 的 `tickCoordination` 按持久节点状态决定操作。`coordClaim` 在写事务内重新读取统筹版本，确认依赖就绪、并行准入及项目预算以后，保存 `command_id`、`owner_epoch`，将节点置为 `DISPATCHING/PREPARING`。此时已经有持久身份，尚未把工作交给 Python。`coordPrepare` 在事务外准备输入，重新读取项目计划、节点阶段、停止标记以及同一命令身份后，才能持久化 `SUBMITTING`、输入及实际 payload。这样耗时的文件准备不会一直占用唯一写许可。

`coordReconcile` 先按 ID 与种类查看已有命令回执。只有当前执行路径刚从准备阶段成功切换而来，且项目仍为活动、没有停止标记，才可以进行一次实际 POST。启动不久就掉电时的两个断点因此有不同的处理。若保存在 `PREPARING`，恢复者可按原 ID 重新核对材料并完成准备。若保存在 `SUBMITTING`，它可能正好已经送达旧核心，接管者只查原回执。明确拒绝会记为阻塞；收到实际回执才能把节点绑定到 task/attempt 或 item；仍无法确认则表现为 `UNKNOWN`。`coordChange` 保存观察前再比对节点状态、派发标记和关联身份，晚到的旧观察不会覆盖后来那一轮。

<a id="concurrency-2"></a>

### 2. 只读并发是有条件的能力

`core/internal/app/coordination_parallel.go` 的 `coordParallelAdmission` 给这版实现设定了可检查的准入条件。候选节点为独立运行、明确选择对应 Codex 连接、请求并行只读，并且没有声明写文件；已经在途的另一成员还要具有同类身份、处于对应运行状态，且能找回本次冻结权限和原生应用只读限制的事件。服务查账号 ID，要求符合条件的成员使用不同账号。如果两条连接只是同一账号的别名，就继续等待。普通写任务仍按项目写入位置排队。这个判断也说明为什么“开了新聊天”或“复制了项目目录”无法替代执行隔离证明。

若新增一类可并发的官方端，应从它的实际权限证据反推准入，而不能只把提供方名加进允许集合。至少需要一条隔离样例证明该端以准确的只读授权运行，一条相同账号仍排队的样例，以及一条缺少原生回执时保持等待的样例。还应检查停止当前节点只影响它的进程，同项目另一成员可以继续完成。参考 `core/internal/app/coordination_test.go` 中的 `TestCoordinationParallelRequiresOriginalNativeRestriction`。当前两个付费账号在所有真实设备上的长期并行表现仍要由相应环境记录。

<a id="concurrency-3"></a>

### 3. 调度唤醒与用户点击并行发生时

`core/internal/app/app.go` 的 `tick` 约每秒唤醒一次，依次检查工具预约、项目统筹和 Python 的 `legacy.tick`。`src/researchos/workdesk/scheduler.py` 再推进符合条件的管理解析、合作会话、讨论室、准备工作和计划队列。自动备份、官方更新及原生进程并不依赖同一条定时循环。改调度时要逐项说明“谁会唤醒哪个待办”，否则一种任务会在看似无关的页面更新后永远停在就绪。

这一版的 `schedulerIdle` 用保守条件处理纯空闲库。资料库只有已知静态记录、讨论及合作历史均无待办、也没有统筹计划时，跳过本次调度轮，下一秒再查。未知类型、查库失败和有待办时回到原有校验和调度。讨论室、合作续作的数据库查询只取待办身份，省去了将所有历史正文每秒传到 Python。隔离样本的 8 个讨论室、8 份合作历史合计 2,560 条消息，约 8 秒空闲时，桥 Python 逻辑读取从 57,306,123 B 降为 0。开发活动库包含会令空闲探测回退的业务记录，不能将这个样本的测量值当作整库的收益。维护仓的实测口径与原始资料位置见 `docs/WORKDESK_QUALITY_WORKFLOWS_20261203.md`。

预约是最直观的反例：即使没人点击，某个时间点也可能到期。`core/internal/app/tool_schedules.go` 按到期时间、预约状态及授权生成准确轮次，`tools/check_stage3_schedule.py` 在一次性实例中验证正常到期、重复预约身份、工作槽被占用、核心被终止以及离线漏跑。重启之后继续查看原队列作业会得到待核，漏跑项保留漏跑状态，原预约与原作业不会凭空多出一轮。把“连续两次内存状态相同”优化成永久放弃轮询，会使这个无需外部点击的场景失效。

<a id="engineering-practice"></a>

## 九、在隔离样本上做一次可复核的改动

以下三个练习各自改一个边界。开发时在自己的开发副本中创建临时材料；以下命令中的 `go` 指项目登记的 Go 工具链，测试只针对相应夹具。交付前检查实际部署的核心和前端资产与源码一致。这样才可以把“源码中的修复”同“桌面用户已经得到修复”区分开。

<a id="engineering-practice-1"></a>

### 1. 练习一：给“已停在本地”补一行准确说明

从 `core/internal/app/partners.go` 的 `partner.reconcile` 处理分支开始。在 `resolution=close_local_tracking` 得到本机退出证明时，记录会保存 `STOPPED_RUNTIME`、`remote_state=UNKNOWN`、`result_acceptance=NOT_INFERRED`。在临时分支给读取这个状态的页面加一行说明，让用户知道仍可到原运行查看记录。保持业务对象字段和状态不变。然后使用一个已确认退出的旧样本，以及一个仍有活进程的样本。前者应显示正确说明；后者仍需发起准确停止。来源不明时显示“状态待核”，不要在展示层猜远端完成。

从 `core` 目录定向运行 `go test ./internal/app -run 'TestPartnerNativeReceiptDoesNotProveLocalTreeExit|TestPartnerRecoveryRetainsUnknownIdentityAndDoesNotReplay' -count=1`。第一个测试区分服务端收到原生结果与本机进程退出；第二个测试在恢复前后检查冻结凭据和原运行，重读命令时确认没有创建新 worker，并拒绝发向旧会话的输入。针对这样的界面改动，还应查同一 run 的详情、同一命令的回执和刷新后的文字。若仅在按钮点下的瞬间看似正常，就还没有证明重开后的含义准确。

<a id="engineering-practice-2"></a>

### 2. 练习二：延长历史，但只让一个待办触发结算

在隔离库准备多个已结束的讨论室，再放入一个确有待结算尝试的讨论室。观察 `src/researchos/workdesk/discussion_rooms.py` 的 `tick` 与 `src/researchos/workdesk/cooperation_followup.py` 的 `tick`。前者先在 SQLite 取待办尝试和任务 ID，仍活动的回合跳过结算；后者只读已排定且无问题的续作提案身份，再按原流程判断到达交付点。尝试在夹具中给 100 条旧消息各扩展一段文本，保留唯一待办不变。良好的修改应保持待结算项的命令身份、次数和结果一致，桥的传输量也不应随无关旧消息正文线性增长。把查询的投影由三个必要字段改回整段 `data`，即可在测试副本观察差异。

公开分支可从 `core` 定向运行 `go test ./internal/app -run TestSchedulerIdleOnlyForKnownInactiveHistory -count=1`。维护副本另有讨论回复重启结算用例。检查空闲判断时保留缺表、未知类型、有预约及已存统筹计划等反例。即使临时空库的读取量大幅降低，只要漏掉一个会在未来到期的任务，就不能采用该优化。

<a id="engineering-practice-3"></a>

### 3. 练习三：让维护审批确实只处理当前尝试

为同一维护任务准备两个不同 attempt，在各自原生 run 中各放一条待处理请求，把维护记录指向第二次尝试。第一步只打开详情，应该看见第二条请求。第二步对这条记录按“拒绝”，让页面在请求已到服务端后失去回包，再恢复网络。核对日志和回执时，只能出现这一次批准命令的 UUID，后续点击“核对”只产生 GET。第三步把当前任务置为终态并刷新，旧待办不能继续显示成可操作。为了定位错误，可以在测试分支暂时去掉“当前尝试”匹配，确认 `TestMaintenancePendingRequestsBelongToCurrentTurn` 立刻失败，再恢复它。

持久投影、界面回写与原生执行需要分别取证。在公开分支从 `core` 运行 `go test ./internal/app -run TestMaintenancePendingRequestsBelongToCurrentTurn -count=1`，可验证哪条请求从数据库投射出来。维护副本另用浏览器脚本模拟原生审批及丢回执。真实工作端是否按这个决定只操作所列文件，应查准确运行事件和实际文件摘要。三个证据点串起来，才能把“按钮有反应”提升为“决定送到了正确的一次工作，而且故障后仍可找到结果”。

<a id="documents"></a>

## 十、文档从输入版本到可验收的交付文件

同一张预算表在一项工作中会出现好几次。用户选的是项目目录里的模板，编辑器实际读取的是经过核对的输入副本，最后用于验收的是有记录的交付版本。开发时先问“这段代码读的是哪一份”，可以避免两种常见错位：明明修改了副本却在原目录找结果，或者结果文件已变化，界面仍把它展示成上次验收的版本。下文的源码路径均以仓库根目录为起点。

![一次命令取得回执，任务尝试交出有摘要的成果，人工验收绑定所选版本。同名预算表的两次快照可以分别复查。](../assets/handbook/lineage.png)

<a id="documents-1"></a>

### 1. 跟一次表格编辑走过三个入口

第一站是 `core/internal/app/document_requests.go`。从 `documentMCP` 进入，沿 `proposeDocument` 和 `validateDocumentProposal` 看工作端提出的操作如何绑定正在运行的任务。第二站是 `core/internal/app/document_tools.go`，这里的 `toolGrant` 描述获准的操作和输入。第三站是 Python 的 `src/researchos/workdesk/professional_tools/document.py`，`execute(request)` 检查动作、输出名、格式和输入，按格式进入具体处理器。页面是否正确展示“允许本次操作”，与表格引擎是否写出了正确公式，可以从这三个位置分别定位。

以“将数量 C2 改成 3，保留 D2 的总额公式”为例。Go 的 `freezeDocumentInputs` 登记模板的路径、大小和 SHA-256；选择已有成果作为输入时，由 `priorDocumentInput` 根据项目、已完成的作业和成果条目解析版本。`documentRequest` 在实际执行前重新取数，比对摘要，再把核对过的字节放进临时输入目录。两次读取之间，用户可能已用 Excel 保存了一次原件。第二次摘要不匹配，此授权会失败；工作端可以请用户选择新版本。若只在前端记一个文件名，两个内容不同的“预算.xlsx”会被当成同一次输入。

<a id="documents-2"></a>

### 2. 看懂“结构保留”和“重算通过”各自验证了什么

`src/researchos/workdesk/professional_tools/document_sheet.py` 的 `xlsx_file` 提供了一个很好的入口。先看 `update_sheet` 修改指定单元格的工作表 XML，再看 `write_zip` 怎样把修改过的部件写回文件包。新建工作簿有从空模板建立图表的分支；已有模板中的图表、批注和其他页可能依赖未修改部件。只检查结果能被打开，漏掉的恰恰可能是这些部件。

公式也有两个需要比对的值。工作表可以保留正确的公式文本，同时带着上一次保存的旧缓存。`xlsx_file` 会在计算副本中清除相关工作簿各公式页的旧缓存，要求完整重算；有计算组件时读回结果，把已核实的值写入交付文件。缺少 LibreOffice 的分支会记录公式重算 `PENDING`，清除旧缓存。读取结果页时，应保留这项检查的状态。验收“总额为 300”需要读回实际计算值；验收“仍可编辑和复算”还需要核对公式和引用关系。二者可同时成立，也可能只有一项成立。

如果准备增加“改公式后保留另一个表的引用”这种能力，可用一份双页工作簿驱动修改。第一张表的 B2、B3 是输入，第二张用公式求和，再附一条与修改无关的批注。核对模板原始摘要、交付物两页结构、公式文本、重算值和批注。格式处理器的入口样例在 `tests/test_document_worker.py`；从真实 HTTP 接口登记项目、绑定工具并导出结果的隔离样例在 `tools/check_document_chain.py`。Go 的 `TestDocumentGrantChecksOriginalInputAndParentBeforeDispatch` 与 `TestDocumentDecisionRejectsChangedBytes` 分别覆盖执行前输入变化和决定前结果变化。这几种检查针对不同的故障点。

<a id="documents-3"></a>

### 3. 原生工作端交付的文件如何成为结果记录

直接读写项目文件的工作端还有另一条保存路径。`src/researchos/workdesk/result_records.py` 先通过 `delivered_answer`、`delivered_files` 识别本次尝试的回复与交付文件，再由 `Results.capture` 按清单复制到成果目录。文件先写到临时目录，完成后换入目标位置。快照保存 `task_id`、`attempt_id`、`spec_hash`、正文、文件清单及适用配置，整份快照另有 `snapshot_hash`。程序以后可以区分“同一文件再次交付”和“另一条尝试交付了一份同名文件”。

要增加预览信息，先在 `Results.preview` 看版本是如何校验的；要改验收决定，则沿 `checked`、`inspect`、`decide` 查记录修订和实际文件。捕获成果仅证明有一份可回看的交付，文件校验与用户验收有各自的字段。若 UI 想显示“已验收”，应从相应决定取值。把它直接映射到模型结束状态，会掩盖用户实际退回过的版本。

延伸阅读　[从创建预算表到验收的操作练习](use.md#workbook)

<a id="materials"></a>

## 十一、项目材料是一个版本目录

项目页展示的材料来自多条业务链。选择过的原件、传给文档工具的输入、工具作业的输出、原生伙伴交付的快照、纯文字回复，可以用同一张表浏览。理解这个目录，先读 `core/internal/app/project_materials.go` 的 SQL 常量 `projectMaterialRows`，再读其下的 `projectVersion` 和 `projectVersionBytes`。这三处回答同一个问题：当用户在一百条历史记录里点中“预算.xlsx”时，服务究竟应该返回哪些字节？

<a id="materials-1"></a>

### 1. 追踪一行清单的来源

| 类型 | 原始依据 | 打开时的定位方式 |
| --- | --- | --- |
| `selection`、`input` | 文件选择或工具输入中记录的相对路径、大小和摘要 | 在对应项目根取文件，核对仍与记录一致 |
| `previous_result`、`job` | 工具作业引用的旧结果、已完成作业的成果清单 | 以活动资料库内登记的结果位置和摘要读取 |
| `result`、`reply` | `work_result` 的文件清单，或当时保存的回复正文 | 文件按快照定位；回复通过独立的项目回复处理函数取得字节和摘要 |

列表接口 `GET /api/v2/projects/<项目ID>/materials` 按游标取页，返回的 `version` 含 `kind`、`source`、`entry`、`sha256`。同一摘要可以对应两项工作，来源和条目仍有分别。为行组件设置键、保存勾选项或缓存预览时，保留完整版本身份。只按文件名缓存，两轮同名结果容易串页；只按摘要合并，两项交付可能合并成一条历史，从而丢失归属。

`projectVersionBytes` 会在项目归属下重新查这一条记录，按类型确定根目录，核对路径、字节数和摘要。`projectPackage` 允许使用同一套逻辑先核对导出清单，再把选定的字节写进 ZIP 并加入 `manifest.json`。要支持新的材料类型，应同时写出它从哪条记录来、有效字节在哪里、如何随项目或资料库移动。否则常见结果是列表能显示，旧版本一下载却读到当前工作目录里的新文件。可用 `core/internal/app/project_materials_test.go` 的 `TestProjectVersionsExportOnlySelectedBytes` 扩展一组同名不同版本的选项，只勾其中一个，并解包核对正文。

<a id="materials-2"></a>

### 2. 项目目录改位置与资料库搬迁分开读

`src/researchos/workdesk/project_manager.py` 中 `Projects.prepare` 为项目改位置生成预览。用户选择新目录，并指定可核对的身份文件。旧目录可用，就读取两个目录的对应清单；旧目录不在时，`known` 才从已保存的任务材料、文件选择和成果记录中找证据。`commit` 核对预览摘要、项目修订和文件清单，更新项目根，清除相关任务的旧 grant，保留历史尝试的执行路径。开发者修改项目卡片时，要按这个含义写反馈：成功后新操作定位到新根，历史仍能说明当时从哪里执行。它没有把文件从旧目录搬到新目录。

前端边界在 `workdesk-ui/static/projects-page.js`。材料读取、比较和导出都有等待时间；新请求返回时应核对它是否仍属于当前项目。修改项目名后，先核对项目 ID，再核对清单上绑定的版本，而不是靠页面标题判断。大结果的另一处性能边界在 `workdesk-ui/frontend/modules/quick-files.tsx`。长 Markdown 排版先取有限的行数和字符数，原文预览和完整下载保留独立入口。若准备调大排版阈值，可用两万行表格观察点击到可见的时间、接口耗时和生成的 DOM 数，同时通过完整下载核对末行及摘要。这样才能看出成本来自浏览器排版还是本机服务读取。

<a id="knowledge"></a>

## 十二、从资料空间到可复查的知识引用

资料空间首先保存用户收录的条目，知识检索再从选定集合派生索引。修改这部分时，建议先用一个具体问题串起来：用户搜到“预算口径”一段文字，昨天已经引用，今天原件被移动到回收站。搜索结果、旧链接和即将发给伙伴的输入，各自应该出现什么状态？

<a id="knowledge-1"></a>

### 1. 一个条目怎样演进

`src/researchos/workdesk/resource_space.py` 的 `ResourceSpace.create` 写条目的类别、集合、标题、标签、正文或链接；文件附件另外写入 `resource_space_files`，包括名称、预览类型、字节数、SHA-256 及内容。`item` 与 `file` 分别用于读取条目信息和文件。`update` 调用 `checked_item` 检查用户提交的修订号，再更新允许修改的字段和检索文字；已进入回收站的条目需先恢复。文件条目的通用元数据可以编辑，当前的更新接口没有替换文件字节的字段。若将来增加替换附件，文件摘要、索引修订、预览、旧引用这四处都需要明确的版本策略。

`trash` 记录回收时间及新修订；资料列表呈现活动项和回收项的区分。前端负责资料编辑的主要入口是 `workdesk-ui/frontend/modules/resource-space.tsx`，知识范围与检索在同目录的 `resource-knowledge.tsx`。如果用户改了标题后仍能在旧搜索结果找到过期片段，先比对条目修订和索引修订，再判断是列表没有刷新还是索引复用了旧内容。

<a id="knowledge-2"></a>

### 2. 把“搜到一段”还原为属于哪份原文

`src/researchos/workdesk/knowledge_passages.py` 的 `passages` 先收录题名、备注等字段，再处理正文和附件。`file_content` 先校验文件摘要。表格位置可精确到 `sheet:预算!B2`，CSV 的位置是 `cell:B2`，PDF 使用页码，演示文稿按幻灯片定位。长片段分段后用偏移量区别后续分段。解析器遇到上限或不支持的正文时保留限制说明，这能区分“这份文件在范围内，但只索引了标题”和“已经搜索完全文，没有结果”。

`src/researchos/workdesk/knowledge.py` 的 `save_scope` 保存项目获准使用的集合及授权修订。`selected` 确认本次所选集合属于授权范围。`reindex` 按原件修订及 `INDEX_VERSION` 复用或重建片段，以集合中各来源的 ID、修订及引擎版本生成签名。本地语义检索用 `train_collection` 建词表和低维表示，`semantic_scores` 计算题目与片段的相似度；关键词检索则在片段中直接匹配。语义索引签名过期时，结果里的 `needs_reindex` 给界面提供重新建索引的依据。

引用的最小信息可从 `citation` 原样读出：项目、集合、来源、来源修订、位置和所引片段的文字摘要。`verify_citation` 先查授权，再查活动来源和修订，最后重新定位片段并比对文字。返回 `CURRENT` 才能取得确认的原文；`STALE` 表示来源或内容已经变化，`OUT_OF_SCOPE` 表示当前项目授权不覆盖它。`freeze_turn_sources` 在发给工作回合前再次走这条路径。增加一种新格式的检索，应在转换器测试“取到什么字”以外，增加“引用哪一页、原件更新后能否拒绝旧引用”。隔离跨服务示例在 `tools/check_stage3_knowledge.py`，由 `python tools/check_stage3_foundation.py --batch C --executable <隔离核心>` 调用。维护副本另有基础条目与回收操作的覆盖。

<a id="memory-engine"></a>

## 十三、本机记忆的来源、修订和撤回

2.1 将伙伴形成的记忆和原始消息分开保存。查阅 `core/internal/app/memory_topics.go` 和 `memory_reading.go` 可追踪话题组织与正文读取，`memory_idle.go` 处理空闲整理，`memory_review.go` 处理复审。知识收录与回查还要检查 `memory_knowledge.go`。验证权限时，可使用一条虚构原文，先允许引用，再收紧原文访问范围，逐项核对伙伴检索、Work 引用和旧页面提交。

用户说“本机缺少绘图软件，换设备后再试”，这一句话至少包含对象、适用条件和重开条件。把它简化为“用户不喜欢绘图”，会让后续伙伴作出错误决定。实现层除了保存正文，还要知道是谁说的、来自哪里、何时有效、是否被修订，以及当前任务能否继续取用。

<a id="memory-engine-1"></a>

### 1. 从已保存原文形成一条记录

先打开 `core/internal/app/project_memory.go` 的 `memorySource` 与 `memoryRecord`。来源可以带普通对象 ID、修订、原文摘要，也可以直接带项目材料版本或知识引用。记忆还保存 `RecordType`、`Formation`、`Links`、`Condition`、`Lifecycle`、`SourceQuote` 等字段。把来源和记忆分开，才能表达“这是伙伴归纳出来的观察，依据是用户在上周会议里的原话”。详情页面在 `workdesk-ui/frontend/modules/project-memory.tsx`，现有条目、历史修订、追加更正和准备变更各有入口。

接着读 `core/internal/app/shared_memory.go` 的 `resolveLocalMemorySource`、`explicitMemoryRequest` 和 `refreshMemory`。它们回答三个不同的问题：本机是否能解析到这份原文，这句话是否构成明确的用户记忆要求，旧记录变化后项目进展应怎样更新。若新增一种来源，例如记录用户对某一版交付的明确决定，需要给它稳定的身份并核对归属；把用户当前看到的摘要原样送入服务，仅能证明浏览器曾显示过那段字。

`core/internal/app/memory_semantics.go` 与同目录的测试覆盖语义分类。修改“暂缓”的识别规则时，准备两条相反的样例。一条是“本机没有环境，换设备后再试”，另一条是明确取消意向。检查产生的适用状态和重开条件，并核对引用仍返回原句。用户后来更正了条件，采用追加或新修订，再观察旧判断是否还被当成当前决定。

<a id="memory-engine-2"></a>

### 2. 启动和取用之间还有一道复核

`memoryContext` 综合取用开关、活动状态、来源有效性、取代关系、项目及伙伴关联、当前话题来选择记录。涉及具体项目的工作，要带准确项目身份；普通聊天绑定了某个对话时，还要保留对话身份和相应的项目限制。这里有对个人明确指令的有限跨话题取用，绑定了房间、项目或伙伴的要求有自己的范围。UI 默认显示个人记忆，不能作为各执行入口都应发送全部个人历史的依据。

Python 侧从 `src/researchos/workdesk/memory_runtime.py` 的 `context`、`current`、`prompt` 跟进去。`context` 能在当前桥接事务中查相关条目；不具备绑定、服务暂不可用和成功取得空列表有各自含义。`current` 以 ID 和修订求仍有效的交集，`prompt` 将筛选到的上下文加到本次输入。普通 API 聊天在 `chat_api.py` 也有冻结过的 `memory_selection` 和实际取用的记录。排查“已删除的记忆又出现在请求中”时，要看预留时保存了什么、发送前复核了什么，以及当时官方会话是否已经收到过旧内容。

<a id="memory-engine-3"></a>

### 3. 删除的传播范围怎样测

对于覆盖、合并、归档和删除，`prepareMemoryChange` 生成 `proposal_id` 和 `proposal_hash`。摘要涵盖动作、参数、准确目标及影响；`confirmMemoryChange` 执行用户确认的那一项。客户端改了勾选范围后，要重新取得相应的预览。合并会形成新记录并归档来源，追加更正保留原记录，删除还涉及历史正文、来源抑制和派生内容。`scrubMemoryDependents`、`blockedMemorySource` 以及来源解析逻辑共同决定哪些旧内容还能显示。

一个有区分度的回归用例应有三代资料：原讨论消息、从该消息形成的记忆、再由这条记忆整理出的交接材料。删除并确认后分别检查话题检索、派生版本、交接材料和原讨论。原讨论的历史仍可按自身规则读取；下一次本机自动整理不能借同一来源重新产生已经删除的记忆。可从 `core/internal/app/shared_memory_test.go` 中的 `TestSharedMemoryDeletionBlocksDerivedVersionsHandoffsAndReextraction` 开始；讨论自然语言要求触发变更预览的例子在 `memory_room_action_test.go`。

<a id="accounting"></a>

## 十四、用量的归属、重复计算与未知金额

用户问“昨天这项任务花了多少”，先确认他要看的是一项任务、一条连接，还是某个厂商账号的全部记录。同一笔 API 用量可能同时出现在工作端的原生摘要、网关回执和合作任务总览。正确的汇总既要能从总计追到来源，又要避免把同一笔输入加两次。

<a id="accounting-1"></a>

### 1. 先选记账层，再换算字段

`src/researchos/workdesk/usage_report.py` 中的 `period_records` 汇集普通聊天、网关和适用的原生记录。`chat_records` 既从现有 `ui_chat_turn` 读取，也读取删除聊天时保留的不含正文的用量信息。官方创建时间可用时优先作为普通聊天的归属时间，缺失才回到请求或回合创建时间，并保留 `time_basis`。联网搜索有自己的请求时点和记录。一条消息带一次搜索的情况下，不能只用“这一屏有一条用户消息”推算请求次数。

`src/researchos/workdesk/partner_usage.py` 的 `run_records` 按具体工作端运行筛选账号、路线和父尝试。它检查事件里已有的绑定字段是否与这次运行一致，再用 `request_id` 汇合请求意图与用量回执。存在逐请求回执时，以这一层统计该运行，并保留尚未得到回答的意图；叠加原生累计总数会重复计入。没有逐请求回执的路径再看可用原生证据。接入新协议时记录三组样例：只出现原生统计，同时出现网关回执和原生统计，已发意图但尚无用量。它们能检出重复收费显示和将未知金额误写成零两类问题。

普通 OpenAI 风格的输入 Token 常已包含缓存命中量。例如上游报告 `prompt_tokens=1000`、命中 600、输出 80，`usage_report.split` 可以得到直接输入 400、总 Token 1080。若命中与未命中之和和总输入矛盾，它使分项回到未知；两个缓存字段都缺时，也不凭总输入猜测命中数。DeepSeek Harness 的原生形态将某些输入量分开报告，走独立归一化函数。把一个厂商 SDK 的字段名字套到另一协议上，会得到数字整齐但口径错误的报表。

<a id="accounting-2"></a>

### 2. 总计、明细和价格采用不同证据

`usage_report.add` 分开累计可用的 Token 数、请求数、意图、原生记录、缓存回执与可估价记录。`summary` 同时返回金额和 `price_complete`。一页有十条记录、八条能估价时，已知小计仍有意义；缺两条价格不能据此断言“实际费用就是这八条的和”。`src/researchos/workdesk/deepseek_pricing.py` 的 `estimate` 还要核对厂商、型号、时段和可用的缓存及输出分项。费率属于有时间范围的配置，历史报表的重算应能说明用了哪一个口径。DeepSeek Harness 原生消息的估算通过 `billing_channel` 与普通 API 联系起来，同时可以在界面单独辨认。

`report` 先对完整筛选窗口聚合，再取当前明细页；`work_context` 和 `call_context` 依据持久运行、任务和派发关系补充所属工作。一条任务手工关联了另一个事项，不代表后者应承担前者的所有费用。使用 `workdesk-ui/frontend/modules/settings-token-usage.tsx` 修改总表或筛选器时，应拿同一日期范围比较第一页与第二页的总计，再选单一账号或伙伴，核对明细和模型分组是否一致。

公开源码可从 `partner_usage.py` 的 `run_records` 与 `usage_report.py` 的 `report` 对照原始回执和汇总。维护副本的协议形态测试位于 `tests/test_partner_usage.py`。其中 `test_eight_native_shapes_and_gateway_priority_without_double_count` 比较原生协议和网关优先级，`test_deepseek_harness_native_fees_are_separate_from_api_receipts` 检查计费渠道，`test_schema2_legacy_reads_and_reported_zero_are_preserved` 区分旧记录和明确返回的零。若目标是加快页面，先观察按日期和账号筛选后还读取了多少事件、多少任务上下文，以及分页前后聚合的范围；简单缩小 SQL 的行数可能让加载变快，也可能让跨页总计少算。

<a id="maintenance-engine"></a>

## 十五、维护候选如何从补丁变成可撤回的程序版本

安装版按 Windows 用户和规范化程序路径定位实例。`tools/release_instance.py` 用已安装的清单登记 Go 核心和运行快照。版本标记 `release.json` 记录实现编号、维护源码指纹和内置 Git 包的摘要。启动时使用安装目录中的 Python。修改源码时，Git 用于展开和核对对应版本，核心构建需要 Go，界面构建需要 Node.js 和 pnpm。

`tools/windows-installer/Update-Workdesk.ps1` 处理整包替换，检查四段文件版本、摘要、备份和重启后的资料库身份。维护中心的补丁走另一条路径。准备补丁时先核对源码指纹，安装成功后继续使用对应的新源码。伙伴工作端版本单独由组件目录与连接管理，原任务保留原版本标识。

一次本地修复涉及三个不同的对象：描述问题的维护请求、该请求下已经审阅的候选内容、当前实例实际运行的实现版本。维护中心的 **改动已写入候选**（项目内维护详情显示 **已应用到候选**）表示补丁进入候选副本。只有安装和健康检查完成，原实例才运行新版本。开发者需要知道补丁写到了哪里，才能解释为何工作副本显示修复完成，而重开原应用仍出现旧行为。

<a id="maintenance-engine-1"></a>

### 1. 请求、构建、安装使用不同身份

读取 `core/internal/app/maintenance_request.go` 和 `maintenance_update.go` 时，关注维护请求 ID、补丁 `Digest`、构建 ID、更新操作 ID、`PlanHash` 和运行版本。`queueMaintenanceUpdate` 检查请求及已审阅补丁摘要，构建操作得到自己的身份；进入安装还要求记录处于允许的状态、候选已准备以及对该次安装的确认。`maintenanceUpdateStatus` 把持久记录和操作结果带回界面。进行中的构建、已准备的候选与健康检查通过的安装要分开展示，用户才能判断该等进度、确认切换，还是从原入口验证运行版本。

`src/researchos/workdesk/maintenance_update.py` 的 `make_plan` 准备具体文件和摘要，`run_action` 在安装前重读 `plan.json`，比对预览摘要和请求中认定的补丁。`switch` 初次核对原运行及文件变化，取得可用资料备份，停止对应实例。在后端锁保护下复核替换清单、准备恢复入口，写入 `switch.json`，再应用文件；程序重新启动后再次核对真实实现。这里“已备份资料”“已替换程序”“已从原资料库启动”三步可以分别成功或失败，任何一种回执都不能代替其余两种。

试着追踪一个中途崩溃的例子：程序 A 已替换、程序 B 尚未替换、更新助手在重新启动前退出。此时读到的切换日志可能是 `CHANGING`。恢复不能按文件名无条件覆盖，因为用户或其他维护工作可能已在故障后改动文件。`src/researchos/workdesk/maintenance_recovery.py` 的 `file_steps` 先核对每个目标当前摘要及对应保存内容，再形成替换步骤；部分切换时允许识别已到目标状态的文件。碰到其他改动则保留现场，避免把一个较新的修复退回。`offline_recover` 复核计划摘要、切换状态，取得更新锁和资料库的后端锁后才恢复文件，留下离线恢复回执。

<a id="maintenance-engine-2"></a>

### 2. 真正要改的是哪一种版本比较

如果目标是“让几天前已审阅的小修复可以应用到当前开发版”，先比较目标文件的原始内容与现在是否相符。两次审阅之间有人改了无关页面，可以重新在当前基线上构建；改到相同文件、改变了需要应用的原文时，应请用户重新看候选。公开分支的 `TestMaintenanceInstallRequiresReviewedDigestAndUIConfirmation` 和 `TestMaintenanceReviewAppliesOnlyToCandidateAndReverts` 分别验证已审摘要与候选撤回。维护副本可以用 `tests/test_maintenance_update.py` 中的 `test_older_review_builds_on_current_development_and_preserves_rollback` 与 `test_older_review_refuses_changed_file_preimage` 对照阅读。前一例允许兼容的新基线，后一例解释为什么某些补丁必须停下来核对。另有 `test_installed_release_health_failure_then_verified_offline_rollback` 覆盖健康检查失败及离线撤回。这些测试使用隔离实例，适合修改更新机制时复测；不要在正在办公的实例上安排失败演练。

维护请求还可以进入公开问题反馈。此时读 `core/internal/app/maintenance_issue.go` 的 `issueDraft`、`reserveMaintenanceIssue` 和 `checkMaintenanceIssue`。草稿使用有限的功能类别、可公开的修订提示、标准错误码及反馈标记，留出复现步骤和实际结果供人审阅。维护请求可能包含本机路径、对话和工作材料，公开草稿的字段需要逐项选择。若外部提交结果未知，按原标记查找已经发出的反馈；不能用复制一份新问题来判定上一次是否成功。新增公开字段时可从 `TestMaintenanceIssueUnresolvedAndActualPreview` 和 `TestMaintenanceIssueReconcileUsesPublicMarkerOnly` 检验两个条件：用户看到的预览与实际提交一致，后续查找能够定位原条目。

<a id="computer-engine"></a>

## 十六、为一个新界面动作选择合适的权限与回执

以「对当前任务选中的某个桌面控件输入一行」为例。用户点了允许，系统至少要能回答三个不同的问题：选中的窗口还在吗，当前尝试可以操作它吗，刚才的输入是否已到达控件？这三种判断分别在目标选择、授权校验、工具执行与回读中发生。

<a id="computer-engine-1"></a>

### 1. 从项目工具和独立任务的不同入口读起

`workdesk-ui/frontend/core/computer-tools.tsx` 实现项目卡的工具表单。它取工具目录和可绑定的任务尝试，只展示目录与界面共同支持的动作。提交时冻结项目、操作参数和可选任务绑定，依次取得授权回执并按其中的授权 ID 启动作业。窗口检查产生的回执列出检测到的窗口与控件；用户点 **使用此窗口** 后，才能选择相应目标继续。在「查看输出」中显示的有限文本，是某份作业附件的预览，作业记录仍保存实际附件身份。

从独立 Work 发来的电脑操作还有额外绑定。`core/internal/app/surface_selection.go` 的 `awaitSurfaceTarget` 允许原生端提出选择请求，由用户选择目标。目标有窗口句柄、PID、进程创建时间、完整标题和窗口类。只凭标题无法分辨同名窗口，PID 单独也可能被系统复用。`core/internal/app/work_surface.go` 的 `checkWorkSurfaceBinding` 将任务、尝试、规格摘要、动作和绑定窗口对齐；不同动作要求的参数各有清单。比如填写任务窗口时还需先前检查和读取的作业 ID 与摘要。窗口消失或已经更换时，按提示重新核定目标。

`src/researchos/workdesk/professional_tools/computer_surface.py` 将执行回读写成 `surface-receipt.json`，把成果的路径、字节数、MIME 与 SHA-256 一起交回。若任务窗口的填写或点击已经送出、之后却无法保存回执，代码会抛出 `OutcomeUnknown`。修改者若把这条异常改成“执行失败，自动重试”，一次窗口点击就可能变成两次。核对时应沿原授权、作业和目标窗口寻找结果；需要新的动作时，再给它明确的目标与授权。

<a id="computer-engine-2"></a>

### 2. 用一个问题复核变更范围

假设要在回执卡上增加「显示当时的窗口标题」。先在已有作业输出中找到对应字段，按原作业 ID 渲染，处理历史回执缺字段的情况。只读展示一般无需再次检索实时窗口列表。若要新增可执行动作，例如针对一种新控件写入，则需要增加目录与参数、前端条件、Go 端绑定校验、实际执行适配、读取结果和失联处理。能画出按钮只说明有了入口；完整功能还需要一次实际效果和一次可核对的结果。

<a id="performance"></a>

## 十七、为长会话和大文件做一次可解释的性能检查

同样是一句「点了没反应」，有时是点击没有命中，有时是 Python 服务还在取数，有时是 JSON 已经到浏览器但主线程仍在为大表格创建节点。要改得准，记录四个时刻：输入或点击事件，控件出现工作中反馈，本机响应体读完，以及下一帧能操作内容。若有上游生成，再单记第一条上游事件和最后一条。指标来自不同区段，不能直接相加。

| 隔离样例 | 当时观察到什么 | 适合用来检查哪类改动 |
| --- | --- | --- |
| 240 条带 Markdown 的讨论消息 | 历史每键重排时，输入到双帧为 124–158 毫秒；保留可见窗口并复用渲染后，两次采样为 3–8 毫秒。向前加载仍可读完整历史 | 修改编辑框或消息区后，用中文输入、滚到中部，再加载较早的消息，观察输入和视口锚点 |
| 477,821 字节、两万行的 Markdown 成果 | 本机请求约 45 毫秒；一次测量中，限制首屏排版后，预览元素从 13,337 降到 356，可见耗时从 618 降到 355 毫秒 | 分开检查服务读文件、Markdown 解析、DOM 数量、末行下载，保证性能改动保留原件 |
| 65 项任务、66 次尝试、1,284 条用量回执 | 按调用页可用约 1.09 秒，其中本机报告约 582 毫秒；按任务页可用约 1.06 秒，其中本机报告约 415 毫秒 | 改汇总查询要对照用户实际分组、翻页与费用未知项；这一入口通常不等待模型生成 |

这些数字来自 2026 年 12 月 3 日在单机隔离资料上的审计，用于说明测量方法。普通 API 聊天同规模样例的首键仍曾测到 148 毫秒；真实库连续多日的空闲开销、上万条用量回执时的慢样本，需要相应规模的观察。

<a id="performance-1"></a>

### 1. 例一：改预览边界，同时保住完整文件

`workdesk-ui/frontend/modules/quick-files.tsx` 的 `PreviewContents` 先取最多 100,000 个字符作为文本预览。对 Markdown，`MarkdownPreview` 又将排版输入限制在前 12,000 个字符、至多 120 行。这样同时约束「只有一行却很长」和「每行很短却有上万行」两种材料。摘要短于文本预览时可以切换查看预览原文；完整版本另从下载入口取得。

`workdesk-ui/frontend/modules/task-file-preview.tsx` 会复用这里的展示组件；另一路合作文件预览 `work-item-file-preview.tsx` 有自己的 `FileContents`。定位反馈时，记录用户从项目右栏、独立任务还是合作交付打开，以及对应组件如何取得字节。只搜索界面标题很容易改到相邻分支。

若准备改表格摘要，做两个很小的对照文件：一份只有一条超长文本，一份有数千行 Markdown 表格。观察开窗是否及时、界面能否滚动、是否能切换原文、完整下载后末行是否存在；再用一个旧历史任务复核原版本。调整的是首屏展示的成本，文件下载、摘要校验和用户验收仍指向当时的全份数据。

<a id="performance-2"></a>

### 2. 例二：输入时别让历史重新工作

讨论页 `workdesk-ui/frontend/modules/discussion-room.tsx` 将可见消息子集的渲染与输入内容分开，用已有消息身份关联条目。测试应同时包括「一直在底部打字」和「回到中间阅读旧消息」两种动作。前者容易暴露草稿更新导致全历史重排，后者能发现加载更早内容或收到新消息时视口跳走。只看平均帧率会漏掉打开后第一次输入、后台刚读完一批状态时的尖峰。

延伸阅读　[用户遇到等待时的处理方法](use.md#recovery)

<a id="contribute"></a>

## 十八、给接手开发的伙伴留下一条可复核的修改路径

先把问题写成一条能重做的动作：入口、项目、任务或文件版本、预期结果、实际结果。问题若涉及实时上游，先区分可以用隔离样本确定的本机部分，以及必须靠官方端才能确认的部分。给下一位伙伴留下这条路径，比一份没有版本和入口的日志更容易继续。

<a id="contribute-1"></a>

### 1. 一次端到端修改的交接样式

| 交接时记下 | 一个具体例子 |
| --- | --- |
| 起点与实现 | 开发分支、源码提交、运行实现摘要；若是前端产物，记清已构建的是哪个工作树 |
| 样本与动作 | 一份小表和一份长 Markdown；从已完成任务的右栏打开相应版本 |
| 改动及其界限 | 改展示组件的首次排版范围；列出其它入口是否共用该组件 |
| 接口与持久结果 | 查看文件 GET、记录版本和摘要；下载件字节与原样本相同 |
| 中断后的行为 | 关掉预览、切换项目、再回到同一版本；写命令回执未定时查询原编号 |
| 采用条件 | 原问题消失，键盘和小窗口仍可用，旧历史可回看；哪些现象仍要在真实工作端观察 |

需要找入口时，在仓库根运行只读搜索即可。例如：

```powershell
rg -n "workdesk-document-tools" workdesk-ui
rg -n "PreviewContents|MarkdownPreview" workdesk-ui/frontend
rg -n "checkWorkSurfaceBinding|surface-receipt" core src
```

前端的包和锁文件位于 `workdesk-ui`。在已经准备好仓库依赖的开发环境，可用 `pnpm --dir workdesk-ui run build` 运行 TypeScript 检查与 Vite 构建。客户端回执的公开定向检查看 `tools/check_core_client.cjs`；移植偏好与恢复后的项目调度保护看 `tests/test_stage7_recovery.py`。构建、组件测试、隔离实例中的实际点击、真实端调用各自回答不同问题。文中若提到维护副本里的审计脚本或报告，公开克隆可以依正文给出的入口、样本和观察点重做关键步骤。

<a id="contribute-2"></a>

### 2. 维护这份指南

文字以 `docs/USER_GUIDE.md` 和 `docs/handbook/` 下的三卷 Markdown 为源。先改对应卷，把实际界面截图放入 `docs/assets/handbook/`，图注说明读者应该看到什么。重排章节时同步更新本卷目录与标题序号。章用「一、二、三」，每章内的小节从「1.」起排。保留已有锚点，原来的章节链接就能继续使用。使用已经安装前端依赖的 Node 环境，从仓库根生成四份离线页面：

```powershell
node workdesk-ui/tools/render-handbook.mjs docs/USER_GUIDE.md docs/Workdesk使用指南.html
```

生成后直接在浏览器打开封面，分别走一次「封面 → 本层目录 → 正文 → 其它卷的关联章」，查看手机宽度、小图放大和打印预览。单独复制一个 HTML 会失去同目录的其它页面和图片；分享时保留指南的相对目录，或交付完整图文包。受维护版本的构建说明与旧安装包随附材料各自保留，读者能按手上版本找到合适的入口。
