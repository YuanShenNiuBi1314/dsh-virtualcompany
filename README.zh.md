# Virtual Company（虚拟公司）

一份随便什么文档进去，一家小公司出来：先一次性问清所有隐含问题 → 为不确定项设计实验并写下预期 → 生成排班表、工程脚手架和日志系统 → 按波次把任务派给最多 128 个子智能体。每个大节点结束自动停下，让项目负责人复盘各分块进度和各家 API 余额。

## 启用方式：默认挂载，不默认启用

插件装好后**工具默认是关闭的**。只有用户消息以 `/virtualcompany`（或 `/vc`）开头的那一轮，`virtualcompany_*` 工具才会生效；其余轮次调用会被拒绝，并提示用户加前缀。

```
/virtualcompany 用这份文档立项
/virtualcompany 继续推进项目
```

这样十来个工具不会污染无关对话。判定基于本轮用户消息文本，不写任何持久开关；下一条不带前缀的消息会自动关闭。

## 工作流

| 步骤 | 工具 | 做什么 |
| --- | --- | --- |
| 1 | `virtualcompany_intake` | 读入文档（`.md/.txt/.rst/.html/.json/.csv`，或直接给文本），抽取 brief，并列出所有必须一次性问清的问题 |
| 2 | `virtualcompany_clarify` | 写入答案（或 `skip:true` 接受默认值），生成实验卡：假设、方法、指标、预期结果 |
| 3 | `virtualcompany_experiments` | 查看/重建实验卡，确认每个不确定项都有可判定预期 |
| 4 | `virtualcompany_schedule` | 生成排班表（分块 → 任务 → 每个任务 3 个推荐模型）、可复用脚手架、git 仓库 |
| 5 | `virtualcompany_run` | `mode=step` 跑一波；`mode=continuous` 连续跑到大节点 checkpoint 再停 |
| 随时 | `virtualcompany_status` | 项目列表、分块进度、检查点、余额 |
| 余额 | `virtualcompany_balance` / `virtualcompany_ocr_balance` | 能查 API 的直接查；GLM/百炼用控制台截图 + 本地 OCR |
| 限速 | `virtualcompany_minimax` | MiniMax Token Plan 均衡器状态与建议间隔 |
| 密钥 | `virtualcompany_keys` | 保存/查看（掩码）各家 key |

## 模型选择：本地加权，不花 token

每个任务给出 3 个推荐模型，排名对应推荐系数 **0.8 / 0.6 / 0.4**；余额按最高/中/低给 **0.8 / 0.6 / 0.4**（查不到余额按最低档 0.4，并标注）；费用同样三档，且按「输入 token 命中缓存 80%、不命中 20%」估算。总分 = 0.4×推荐 + 0.3×余额 + 0.3×费用，直接本地取最高分，不额外调用 AI。权重可在插件配置里改。

## MiniMax Token Plan 均衡器

Token Plan 有 5 小时 + 7 天两个独立窗口，额度与限速是两回事，429 可能在额度还剩时出现。均衡器会：

1. 读 `/v1/token_plan/remains`（含 `coding_plan/remains` 回退）得到窗口剩余额度；
2. 用「每轮平均 token / 每 1% 额度对应 token」推算还能跑几轮；
3. 把剩余窗口时间均摊成轮间隔（下限 5 秒、上限 30 分钟）；
4. 遇到 429 只放大间隔并冷却，不阻断整个任务；成功后再逐步收紧。

## 余额读取

- **DeepSeek**：`GET /user/balance`
- **MiniMax**：钱包 `/account/query_balance`；Token Plan `/v1/token_plan/remains`
- **GLM / 阿里云百炼**：没有可用的余额 API → 控制台截图交给本地 Ollama 视觉模型（默认 `qwen3-vl:30b`）识别。截图放进 `<项目>/balance-shots/<provider>.png`，或调用 `virtualcompany_ocr_balance` 时给 `imagePath`。

> 本期不兼容 GLM 资源包与 coding plan 的余额口径，后续迭代。

## 并发与不打架

- 排班表把任务拆成依赖波次，调度器只启动依赖已完成的任务；
- 每个 worker 在独立 git worktree（无 git 时退化为目录拷贝）里干活，只允许写自己的任务文件；
- 结果由调度器串行合并回主工作区，worker 之间不共享可写文件；
- 大节点（block）完成后写 checkpoint 并停下，等负责人复盘后再继续。

DSH 子智能体有进程级并发上限，插件会把并发夹到 `min(请求值, 128, 配置上限)`，并如实报告环境拒绝的原因。

## 安装（本机 profile）

```bash
node scripts/install.mjs            # 链接插件 + 写 profile package.json
```

它会建 `node_modules/@dsh-local/virtualcompany` junction（已存在则跳过），把 `@dsh-local/virtualcompany` 写进 profile `dependencies`（`link:` 路径）与 `dsh.profile.bundles`。装完新开一个会话确认 `virtualcompany_*` 工具出现。

> 注意：之后在 GUI 里装/卸别的 bundle 时，插件管理器会重写 profile `package.json`，可能把本插件的 bundle 条目挤掉——重跑一次 `node scripts/install.mjs` 即可。

至少需要一个 token 提供方的 key 才能 `virtualcompany_run`：用 `virtualcompany_keys` 保存，或设置 `DEEPSEEK_API_KEY` / `ZHIPU_API_KEY` / `DASHSCOPE_API_KEY` / `MINIMAX_API_KEY` / `MINIMAX_PLAN_API_KEY`。

## 配置

```yaml
virtualcompany:
  concurrency: 6          # 默认并行子智能体
  maxAgents: 128          # 硬上限
  weights: { rank: 0.4, balance: 0.3, cost: 0.3 }
  minimax: { percentPerRound: 2, minIntervalMs: 5000, maxIntervalMs: 1800000, headroomFloor: 0.05 }
  ocr: { baseUrl: 'http://127.0.0.1:11434', model: 'qwen3-vl:30b' }
```

数据目录：`$DSH_HOME/virtualcompany/projects/<slug>/`（无 `DSH_HOME` 时用 `~/.dsh`），内含 `intake/ clarify/ experiments/ schedule/ scaffold/ logs/ worktrees/ balance-shots/`。

## 开发

```bash
cd virtualcompany
npm test        # node tests/all.js，19 个用例，无需网络
```

纯 ESM、零运行时依赖；Node ≥ 22。

## Rust 核心（virtualcompany-core）

热路径（订单排序、周配额、实时进度、状态读写、面板的小改动）由 `virtualcompany-core` 承担；Node 只保留 DSH 接口层（工具、路由、client、系统提示），这样几十个子智能体同时跑时不会把 JS 主线程压垮。

```bash
cd virtualcompany-core
cargo build --release      # 产物 target/release/virtualcompany-core(.exe)
cargo test --release       # 12 个单元/集成用例
```

- 二进制查找顺序：`VC_CORE_BIN` → `virtualcompany/core/` → `../virtualcompany-core/target/release|debug/`
- 插件启动时自动拉起核心并读取它打印的 `LISTEN <port>` / `TOKEN <token>`；所有请求带 `x-vc-token` 头，不接受无令牌调用（`/health` 除外）。
- 路由：`GET /status /orders /plan /budget /live`，`POST /budget /ops /message`；`/status` 同时返回 `review`（例会窗口：`due`/`reason`/`hoursSinceMeeting`/`linesSinceMeeting`），面板和宿主的 15 分钟巡检可以只读这一个口。
- 订单来源：优先 `state.schedule.tasks`（真实结构），为空时回退旧版 `state.tasks`；`POST /ops` 写回同一个位置。
- 找不到二进制或进程退出时，`lib/rust-core.js` 返回不可用，`lib/company-api.js` 自动回退到原有 JS 实现，面板不会因此白屏。
- `VC_CORE=0` 可强制关闭 Rust 路径（调试用）。

## 负责人自己开会（无需宿主回合）

面板里跟负责人说「开个会，议题是……」，他会把请求写进 `state.meetingRequest`；插件随即以 detached 方式拉起 `node bin/vc.mjs owner --once`（`VC_AUTO_WAKE=0` 可关），公司进程用 `lib/meeting-headless.js` 开会：

- 每位参会者一次独立模型调用（自己的 persona + 议题 + 上一轮他人观点文本），互不共享上下文；
- 参会人默认取花名册全员，也可指定 `--participants "决策·产品负责人,工程·后端工程师"`；
- 纪要写到 `<project>/meetings/<时间戳>-<议题>.md`，随后 `markMeetingHeld` 清零 4 小时 / 1 万行窗口并清掉请求；
- 手动补一场：`node bin/vc.mjs meeting --slug <项目> --topic "…" --participants all --rounds 2`；
- `vc owner --loop --interval 15` 每 15 分钟兜底一次（也是开机自启拉起的那个循环）。

宿主回合的 `virtualcompany_meeting` 仍然存在，但它现在只是「手动追加一场」，不再是唯一入口。

## 例会节奏（每 4 小时 / 10000 行）

- `lib/cadence.js` 维护窗口：每次任务完成按产物行数累计，满 `10000` 行或距上次会议满 `4h`，`virtualcompany_status`、负责人 SP 和 `node bin/vc.mjs review` 都会提示「到期」。
- 开一次会（`virtualcompany_meeting`）自动清零窗口；参会 ≥10 人记为全体会（all-hands），其余算小会。小会什么时候开由负责人决定。
- 会议记录仍写 `<project>/meetings/`，`state.review` 只存时间线与计数。


## 常驻公司面板（GUI）

在 DSH 网页版左侧栏点「虚拟公司」即可打开常驻公司面板：

- **组织架构**：常驻员工（名字 / 领域 / 模型 / 记忆条数 / 同领域可见开关）可直接编辑保存，保存后写入 `roster`，下次派活沿用；下面的「临时工」按需创建，任务结束后自动归档。
- **排班节点**：读取 `schedule.json`，按阶段分块展示任务与状态，点击节点可看推荐模型与任务详情。
- **与负责人对话**：把面板里的一句话发给常驻负责人（产品负责人），由它给出可执行的下一步；未配置可用 key/baseUrl 时它如实回复离线并给出原因，不会编造。

面板数据接口都在 `/virtualcompany/api/*` 下（`/companies`、`/company?slug=`、`/roster`、`/activity`、`/chat`），实现见 `lib/company-api.js`，浏览器端见 `client.js`。

### 悬浮球

`client.js` 里的 `FloatingBall` 挂到 `shell.overlay`，显示在线子智能体数（`常驻 / 临时 / 活跃`），可拖动并记住位置（localStorage `virtualcompany.ball`）。

已知限制：部分 DSH 桌面版本里 `shell.overlay` 的指针事件会被宿主层拦住，球能显示、能量计数，但点击展开面板不稳定；此时用左侧栏的「虚拟公司」面板即可，功能一致。

### 实时进度（面板「实时」页）

子智能体是静默开发的：它不会像聊天那样边做边说，所以「实时」页读的是磁盘上的证据，每 2.5 秒刷新一次。

- 数据源：项目 `logs/tasks/<taskId>.jsonl`（负责人记录的 started/finished）、任务工作区 `worktrees/<taskId>/logs/<taskId>.jsonl`（子智能体自己用 `node scripts/task.mjs --event progress --note "..."` 写下的进度）、以及 `worktrees/<taskId>/docs/tasks/<taskId>.md` 的前 4000 字预览。
- 接口：`GET /virtualcompany/api/live?slug=<slug>`，由 `lib/live.js`（`liveSnapshot`）生成快照；不需要 provider key。
- 左侧列表按 运行中 → 阻塞 → 已完成 → 待执行 排序并显示状态点、模型、已运行时长；右侧显示进度事件时间线、结论、以及正在生成/已生成的产物。
- 新任务启动时 `conductor.startTask` 会把 `activation.name`、`activation.childId` 记进 `task.assigned`，所以新跑的智能体能显示名字和会话 id；老任务这两项为 null 属正常。
- 进度事件来自脚手架里的 `scripts/task.mjs`；子智能体如果不写事件，页面只会显示 started/finished，不会有中间过程。
- 本地自检：`cd virtualcompany && node tests/live-check.mjs "项目slug"` 会打印快照统计、第一条任务的状态与产物路径（不带参数时取唯一的公司）。

### 模型 key 与负责人对话

- key 存于 `~/.dsh/state/keys.json`（`storeKey(home, providerId, key)` 写入，列出时只显示掩码）；环境变量仍是兜底。
- 在 `virtualcompany_keys` 工具里 `action=set, provider=deepseek, key=sk-...` 即可登记。
- 负责人对话走真实模型：`leadReply` 从已登记 key 的提供方里挑第一个可用模型，按 `0.4 推荐 / 0.3 余额 / 0.3 费用` 的既定口径不参与选择（对话只是同一个人格），失败时如实返回离线原因。
- 手动联调（会真实调用一次模型）：`node tests/live-chat.mjs 项目slug`，读取 `/virtualcompany/api/chat` 的真实处理链并打印 `offline:false` 与 usage。

### 常驻员工：20 人，按部门·职级命名

`lib/team.js` 的 `RESIDENT_TEMPLATES` 是 20 人的固定花名册，名字就是「部门·职级」，一眼能记住谁说了什么：

| 部门 | 员工 |
| --- | --- |
| 决策 | 决策·产品负责人（planner）、决策·项目经理（pmo）、决策·成本管理员（finance） |
| 情报 | 情报·首席分析师（researcher）、情报·竞品分析师（competitor）、情报·用户研究员（user-research） |
| 产品 | 产品·需求分析师（product）、产品·交互设计师（designer）、产品·视觉设计师（visual） |
| 工程 | 工程·技术负责人（tech-lead）、工程·后端工程师（backend）、工程·前端工程师（frontend）、工程·数据工程师（data）、工程·算法工程师（algo）、工程·测试工程师（qa） |
| 质量 | 质量·评审员（reviewer）、质量·安全审计（security） |
| 交付 | 交付·运营（ops）、交付·文档工程师（docs）、交付·发布经理（release） |

括号里是 role，也就是消息地址；`ROLE_ALIASES` 把排班表里的通用角色（analyst / engineer / architect / writer / tester）映射到常驻员工。

旧花名册会在面板加载时自动升级：`seedResidents` 检测到员工数少于 20 时，按 role 补齐缺失的员工；名字仍是旧默认名（产品负责人 / 调研员 / 工程师 / 评审员 / 运营）的会被改成「部门·职级」，你自己改过的名字保留；`bailian` 配 `deepseek-*` 这类提供方与模型不搭的组合会把提供方改回 `deepseek`、保留模型名。

当前默认模型统一是 `deepseek/deepseek-flash`（其他提供方的 key 暂时不可用）。等别的 key 恢复后，在面板里逐人改 provider/model 即可，模板只在新建公司或补人时使用。

### 同僚消息总线

消息**不落盘成邮路文件**，而是挂在项目状态 `state.messageQueue` 里，在接收方下一次开工时作为
`messages` 字段（JSON）附加进"发给 AI 的那一步"——任务 prompt 的 `## 他人对话（messages 字段）` 段，
以及 `task.messages`。这样消息只活到被消费为止，不需要清理文件。

- 定向消息（`to=<role>` 或 `to=<任务 id>`）：读走即从队列删除。
- 广播（`to=all`）：每条常驻员工各读一次（记录在 `entry.reads`），24 小时后过期。
- 每条消息带 `[BROADCAST_MSG <from> <to>]` 前缀，接收方一眼能看出这不是负责人给的指令；消息不能覆盖验收标准。
- 命令行也能发：`node bin/vc.mjs send backend "……"`；`node bin/vc.mjs inbox backend` 查看待读（不消费）。
- 消息不默认进长期记忆，也不写 `inbox/` 目录（v0.5 起）。

### 负责人会议（多智能体圆桌）

```text
virtualcompany_meeting project=<slug> topic="离线词库要不要内置 3500 词" participants=planner,algo,designer,reviewer rounds=2
```

- 每位参会者都是**独立上下文**的子智能体：只拿到议题 + 自己的岗位职责 + 上一轮其他人的发言文本，不共享负责人的长上下文，也不互相污染（这正是「比较观点但不污染上下文」的做法）。
- `rounds=1` 各自表态；`rounds=2` 追加一轮反驳/改判，第二轮要求「指出同意与不同意的点，结论被证据改变时说明怎么变的」。
- 记录写入 `<project>/meetings/<时间戳>-<主题>.md`，项目状态里只留摘要索引（`state.meetings`），项目日志记 `meeting.held`。
- 会议不替代验收：结论要回到排班表/消息里执行，评审员仍按验收标准独立复核。

### 记忆

常驻员工的 `memory` 字段由 `lib/team.js` 读写；打开面板会记录 `panel-view` 事件，负责人派活/验收会写入 `checkpoint` 与 `dispatch`，都在项目的 `logs/events.jsonl` 里可查。

### 吸收自 DevAgent 的几条

参考了一个本地多 agent 项目的 PRD，有几条值得沿用，已落进本插件：

- 跨会话消息用 `[BROADCAST_MSG sender target]` 前缀注入接收方下一轮 prompt，而不是让对方轮询共享文件（对应上面的消息总线）。
- 主动广播高风险变更（接口签名、数据结构）而不是等别人撞上；`vc send all` 就是干这个的。
- 消息不默认进知识库；我们的做法是留在项目 `state.messageQueue`（可审计、读走即删、24h 过期），而不是沉进长期记忆。
- 余额熔断：DevAgent 在余额 < 5 元时暂停流水线；这里由 `virtualcompany_status` / `virtualcompany_balance` + 每周配额（`lib/ops.js` 的 `planWeek`）把关，超配额的候选任务会被标注排队。
- 上下文压缩与「每 50k 注入一次 SP」属于宿主层能力，本插件不重复实现，只保证自己的 SP 足够短（一个 section）。
