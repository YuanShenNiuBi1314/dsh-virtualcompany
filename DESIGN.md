# virtualcompany v2 — 设计草案（待用户确认后细化）

包名（暂定）：`dsh-virtualcompany-v2`，目录 `virtualcompany-v2/`。
旧版 `virtualcompany/`、`virtualcompany-core/`、各 `virtualcompany-t1xx/` 归档保留，不删除、不迁移旧项目数据。

## 1. 决策记录（来自 m07416 / m07445）

- 会议功能全部删除（meeting 模块、会议工具、4h/10000 行复盘、15 分钟会议触发、meeting UI/测试）。
- 负责人保持 continuous 模式；子代理经 DSH 底层消息管线创建与通信（用 DSH `agents`/`subagents` 服务，不自建 messageQueue）。
- 子代理给用户私信：一次性弹窗（popup），显示在 DSH 主会话（选项 C）；用户回复路由回该子代理。
- 负责人仍可与子代理直接对话；不自建额外消息路由层，全部走 DSH 父级通道。
- 负责人开工前读取用户的 provider 列表（DSH 配置 + 余额），并用 DSH `web_search`/`web_fetch` 搜 provider 用法/文档/评测，落 `providers/<id>.md` 情报卡；搜索成本计入本周配额。
- 解释器独立语法、不依赖其它环境，只用自家解释器；越简单越好但要能表达足够功能。
- 解释器 Rust 实现（`vcflow`），JS 只做接口层；JS 自举 spawn Rust 产物，通信走本地 HTTP（选项 B）。
- 预编译产物随仓库提交：win-x64 + linux-x64（glibc）+ `cargo build` 脚本；不支持 macOS。
- 工作流采用单文件 `.vcwf`（元数据 + 节点 + prompt 都在内）。
- 工作流节点：一次子代理调用；节点可为子工作流；图允许成环（配 retry/loop 上限）。
- 节点字段：prompt、model、temperature、reasoning_effort、sandbox 权限、cwd、超时、重试、预算上限、输入输出 pin。
- temperature：DSH subagent 暂不支持时先降级（不传）。
- 令牌：创建工作流时同步生成，不进工作流文件；共享后重新生成。子代理默认只读节点状态，主 AI（owner token）才能改状态/注入消息。
- 节点状态原语：status / pause / resume / skip / retry / kill / log / inject / setNode；读状态全员可用，改状态与注入仅主 AI。
- 静默日志只写 `logs/workflow/` 与节点图面板，不进 DSH 对话流，不自动删。
- 多机协作：远程机器只用来跑重任务（测试、本地美术生成、编译等），不跑 DSH 会话。
- 多机状态：主端权威，远程只汇报。
- 调度对标 DSH-agent-team 并做得更好：先安装它对比、列出差距。
- 澄清交互：负责人开工前审计项目设计；只有一句话时弹选择框——右键改选项、最后一项空选项可自填、右键「解释」发给 AI 并显示在面板消息流、AI 回复回填；「一键全部通过」仅作用于本轮。
- 面板：工作流 / 节点图 / 消息 / 运行 / 余额配额 页签；与负责人对话窗口保留在面板；子代理→用户私信窗口保留（与提示弹窗并存）。
- 节点图：自研 SVG/Canvas；可拖动缩放、节点详情、直接编辑 prompt/模型/temperature/连线，存草稿，用户点同意执行（不再经负责人确认）。
- 负责人对话：面板窗口保留。
- 包发布：新包名、新版本，继续走 DSH 插件市场 PR；旧插件暂留。
- 平台：Windows + WSL/Linux 都支持；macOS 不做。
- 验收：Rust 单测 + 解释器语义测试 + mock DSH 子代理 + 真机 Windows/WSL。
- 子代理沙箱权限：写在节点里，默认 workspace-write。

## 2. 待确认

- Q5「不需要」与 Q26「15 分钟唤醒=1」冲突：是否保留 15 分钟定时唤醒？（暂按：负责人是 continuous DSH 会话，不设固定 15 分钟定时器）
- Q23：连接信息只用 env/secrets、不做 UI 填写？（按此默认）
- 新包最终名称（暂定 `dsh-virtualcompany-v2`）。

## 3. 架构草案

```
virtualcompany-v2/
  package.json          新包（dsh 插件）
  index.js              Host 插件入口：Cordis 注册、工具、web 路由
  client.js             Web 插件入口：面板（工作流/节点图/消息/运行/配额）
  cordis.patch.yml
  lib/                  纯 JS 接口层
    dsh-subagents.js    包装 DSH agents/subagents 服务：create/activate/send/wait
    bridge.js           JS 与 Rust interpreter 的本地 HTTP 桥
    workflow-store.js   项目/工作流/令牌/节点状态文件
    provider-intel.js   provider 情报卡 + 余额
    quota.js            周配额 + 真实 usage 记账 + 预算熔断
    multi-machine.js    远程 heavy-task（当前实现为 shell 节点 machine "ssh:<host>"）
    tools.js            对外工具定义
  bin/vc.mjs            CLI（工作流运行、令牌、状态）
  rust/                 解释器（vcflow）
    src/main.rs         本地 HTTP 服务 + 调度循环
    src/lexer.rs/parser.rs/ast.rs/eval.rs
    src/state.rs        节点状态 / 日志 / 令牌
    src/runner.rs       向 DSH 发请求 / 接收回调
  bin/                  预编译产物 win-x64 / linux-x64 + build 脚本
  docs/                 用户文档 / provider 示例
  tests/
```

### 解释器草案（.vcwf，类 C 伪代码，花括号）

```
workflow "build-a-thing" {
  input brief = "一句话产品描述"

  node research {
    model "deepseek/deepseek-chat"
    temperature 0.7
    prompt "调研：{input.brief}"
  }

  if (research.ok) {
    parallel {
      node design { ... }
      node backend { ... }
    }
  } else {
    retry research max 3 backoff 30s
  }
}
```

（语法、原语、调度语义在实现前细化并评审。）

### 解释器数据流

1. `index.js` 启动时 spawn `rust` 解释器二进制，给随机端口与鉴权 token。
2. 解释器本地 HTTP 监听；JS 桥接把「创建子代理 / 发消息 / 等待结果 / 用户消息」转发给 DSH 服务，并把结果回 POST 给解释器。
3. 解释器保存节点状态、静默日志；提供状态查询/操作用于面板与 AI。
4. 节点图面板读取工作流结构 + 节点状态，渲染 SVG 图；编辑存草稿，用户同意后启动运行。

## 4. 下一步

1. 用户确认 3 个待确认项。
2. 搭包骨架 + Rust 解释器（parse/eval/HTTP）。
3. JS 桥接 DSH subagents（参照旧版 owner-agent/subagent-adapter 的可用结论）。
4. 面板 UI（SVG 节点图 + 澄清选择框）。
5. 测试 + 打包 + 发布准备。

## 5. 实现现状（2026-12-24，2026-12-26 补充子工作流）

已从「草案」落地为可运行插件，目录即本仓库（`virtualcompany-v2/`）：

- **Rust 解释器** `rust/`（crate 名 `vcflow`，27 个 `#[test]` 单测）：`.vcwf` 语法（node / edge / when / otherwise / retry / join / timeout / backoff / preset / provider / model / temperature / maxTokens / kind agent|workflow|shell，以及 workflow 节点的 `workflow` / `inputs { ... }` / `output`）；表达式（`node.ok`、`node.failed`、`node.running`、`node.skipped`、`node.attempts`、`input.x`、`env.X`、and/or/not/比较/contains/+-、`nodes.<id>.output` 与 `node.<id>.output` 别名）；`{expr}` 模板；边触发时机为 start / 节点结束。
- **子工作流语法与模板**：`parser.rs` 解析 `inputs` 块（可选 `=`，字符串/数字/布尔/裸标识符，换行或 `;` 分隔，禁止嵌套与重复键）与 `output`，校验其仅用于 `kind "workflow"` 节点；`runtime.rs` 的 `start_node` 在发 bridge 前渲染 `workflow`、`output` 及 `inputs` 的字符串值（数字/布尔原样），`graph_json` 把 `inputs` 输出为对象。`BridgeCall::Cancel`/`Inject` 的载荷新增 `runId`，使 bridge 能按运行路由取消/注入。
- **解释器协议**：`vcflow run <file> --listen 127.0.0.1:0 --token T --bridge URL --bridge-token T`，stdout 输出 ready JSON；HTTP `/status /graph /health /control /callback /input /shutdown`；`/control` 支持 `pause|resume|skip|retry|kill|inject|setNode|setInput`。解释器不持有模型，子代理执行由 JS 桥接完成（回调 `/callback {nodeId, attempt, ok, output, error}`）。
- **JS 接口层** `lib/`：
  - `agents.js`：`presetFor`（owner/resident→standard，temp→minimal，ptc/cordis 保留）、`agentOptionsFor`（provider/model 解析，支持 `provider/model` 简写）、`defaultSelection`（沿用宿主默认模型）、`startNode`（DSH `subagents.startActivation`，`delivery:'caller'`，失败回退 standard，结果映射 stopReason/diagnostic）、`startShell`（host / WSL2 / `machine "ssh:<host>"`，纯函数 `shellSpawnSpec` 可单测；WSL 与 ssh 都用 base64 传脚本避开 CLI 重新拼接）、`estimateUsage`（无 usage 时用长度估算）。
  - `interpreter.js`：`InterpreterRun`（spawn/ready/轮询/HTTP 调用/退出清理）。
  - `run-manager.js`：桥接 HTTP 服务（127.0.0.1 随机端口 + token）、节点状态映射到 `snapshot`、`start/stop/control/input/snapshot/persistState`；启动前调 `quota.check()`，超预算拒绝并返回 `budget` 提示；节点结束调 `quota.record()`（成功/失败/异常都记账）；每次状态变化写 `runs/<runId>.json`。根/子运行注册表、bridge 按 `runId` 路由、单一定时器轮询与子运行生命周期见「子工作流运行」。
  - `owner.js`：负责人真实 DSH 会话（`sessionController.create({agentPreset:'ptc'})`，若宿主拒绝该预设自动回退 `standard`；负责人的连续感来自持久化 sessionId，后续消息注入同一会话）。`send` 发消息并轮询 `wait`；`readHistory` 从事件流提取 user/assistant 消息。
  - `clarify.js`：澄清选择框存储（`<home>/virtualcompany-v2/clarify/`），round 状态 pending/answered，选项可带 recommended，支持一键全部通过推荐项。
  - `quota.js`：每周预算 + 记账（`quota.json`，ISO 周切周清零，80% 命中/20% 未命中缓存计价，未知模型 priced=false 金额 0，`check()` 熔断）。
  - `provider-intel.js`：`providers/<id>.md` 情报卡（list/read/save/refresh：refresh 用宿主 `llm` 服务给缺失 provider 生成含模型清单的骨架卡）。
  - `workflows.js`：`<home>/virtualcompany-v2/workflows/` 的读写/校验（`virtualcompany_v2_workflow`），节点图 `graph` 输出；`resolveChildWorkflow(home, parentFile, spec)` 解析子工作流（相对父工作流目录、自动补 `.vcwf`、拒绝绝对路径与越出 workflows 根、realpath 复核符号链接）。
  - `api.js`（`/virtualcompany-v2/api/*`）：`panel, workflows, workflow, validate, run, status, control, input, inject, stop, clarify(+ask/answer/close), owner(+messages/start/send/wait/reset), quota(GET/POST), providers(GET/POST)`。
  - `tools.js`：`virtualcompany_v2_{status,workflow,run,control,models,owner,clarify,quota,provider}` 9 个工具。
- **面板** `client.js`（左栏「虚拟公司」，`slots.inject('sidebar.panellist')`）：顶部工作目录 + 流程输入 + 运行/暂停/继续/停止；tab：负责人（聊天）/ 配额（预算、进度条、最近记账、Provider 情报卡编辑）/ 澄清（选择卡 + 一键全部通过）/ 节点图（可拖拽缩放、加节点、加连线、右键编辑、草稿保存）/ 流程源码 / 事件。
- **多模型**：`virtualcompany_v2_models`（list / register OpenAI-compatible provider（Ollama / llama.cpp）/ allowModels）已真机验证：`deepseek-v4-pro`、`deepseek-flash`、Ollama `qwen3:8b` 共同跑 multi-model 工作流，merge 汇总成功。
- **综合 demo**：`demo16.vcwf`（16 子代理/角色 + 信号 start:2,9,18 / stop:1,3,7 + flaky 重试 + WSL2/Windows 写同一文件 `conflict.log` 观测冲突，实测 80 行丢一行为「互相打架」证据），一次性完成约 67 秒；详见 README 实测记录。
- **测试**：`node --test tests/*.test.mjs` 共 13 个测试文件（约 61 个 `test()` 用例），覆盖 clarify、graph-editor、quota、pacing、provider-pacing、messages、message-tool、machines、agents、agent-view、syntax-cli、workflow-paths 与 `tests/workflow-node.test.mjs`（7 项：输入继承/覆盖、output 指定、失败与 endReached、路径逃逸/缺失、深度/循环、取消级联）；`cargo test --release` 有 27 个 Rust 单测；另有 `node tests/smoke.mjs`（子进程间协议 smoke）。
- **GitHub**：PR https://github.com/YuanShenNiuBi1314/dsh-virtualcompany/pull/1 （分支 `v2-reboot`）。

### 子工作流运行（`kind "workflow"`）

- **注册表**：`lib/run-manager.js` 用 `runs: Map<runId, Run>` 管理当前根运行和全部后代；`rootRunId` 指向当前根，`lastRun` 保留最近结束的根，`pollTimer` 是单一定时器。`activeRoot()` 返回当前根；`findRun(runId)` 对非空 runId 精确查找（找不到返回 null，不回退根），空/缺省回退当前根。每个 `Run` 记录 `runId, parentRunId, parentNodeId, parentNodeKey, depth, name, file/rel/filePath, ancestorFiles/ancestorRels, cwd, graph/source, state, interp, events, children: Map<nodeId#attempt, ChildRecord>, pollInFlight, done, endReason`；`ChildRecord` 记录 `key, nodeId, attempt, childRunId, file, output, childRun, cancelled, settled`。
- **bridge 按 runId 路由**（`handleBridge`）：`node-start` 用 `findRun(payload.runId)` 找到目标 run，要求存在、未结束且 runId 匹配，否则 409 `run not active`；事件 push 后立即 200，`attrs.kind === "workflow"` 走 `startWorkflowNode`（不进 `agentRunner`），其余节点沿用 `agentRunner`。`node-cancel` 若在目标 run 的 `children` 中找到 `nodeId#attempt`，递归取消子树，否则委托 `agentRunner.cancelNode(..., runId)`；`node-inject` 对 workflow 子节点返回 `delivered:false`。载荷：`{runId, nodeId, attempt, prompt, attrs}`，`attrs.inputs` 为对象，`workflow`/`output` 与字符串输入已渲染。
- **启动**：`startWorkflowNode` 同步登记 record 并 emit `child.started` → 深度检查（`createRunManager({ maxWorkflowDepth = 4 })`，非法值回退 4）→ `resolveChildWorkflow` → 祖先 realpath 环检测（Windows 忽略大小写）→ 解析读取子工作流 → `buildChildInputs`（先 best-effort 取父最新 `/status`，继承父 `state.inputs` 的全部字符串值，再用 `attrs.inputs` 覆盖，数字/布尔字符串化）→ 创建子 Run 入表 → spawn 子解释器（同一 bridge 地址与 bridge token、独立 `runId`、`cwd: parentRun.cwd`、`maxConcurrency: parentRun.maxConcurrency`、不传 `--state`、通过 `--input k=v` 传合并输入）→ 等待 ready（10s 超时）。每个 `await` 后检查取消/父结束，避免取消后继续启动。
- **轮询**：单一定时器（默认 700ms，`pollIntervalMs`）对 `runs` 中所有活动 run 调 `/status`，更新 `run.state` 并 `persistState`；`pollInFlight` 防止重入。根运行 finished 时 `finishRoot`（先取消后代，再 finalize、记录 `lastRun`、清 `rootRunId`，表空则停轮询）；子运行 finished 时校验 `state.run.finished === true && endReached > 0`，按 `output` 属性取节点输出（为空或不存在则失败），否则把 `edge.end` 来源节点汇总成 `## <id>\n<output>`。成功 emit `child.finished {ok:true}` 并回调父 `/callback`；失败 emit `ok:false`。子进程提前退出由 `onChildExit` 归类为完成或失败。
- **生命周期与清理**：`finalizeRun` 是统一清理点：幂等置 `done`、移出 `runs`、异步写状态、`agentRunner.cancelRun(runId)` 清理该 run 的全部活动 shell/子代理、未退出则 `kill()` 解释器。`failChild` / `completeChild` 用 `settled` 守卫防重复回调；`cancelChildTree` 递归取消后代、杀子解释器、发 `child.finished(ok:false, ...cancelled)`，且不回调父解释器。根 `control({op:'kill'})` 无 node 时走 `finishRoot(run,'killed')` 级联整棵树；带 node 的 kill 交给解释器，最终经 bridge 的 `node-cancel` 取消子树。`dispose` 停轮询、取消全部子树、关闭根解释器与 bridge。父运行 pause 不暂停子运行；`sendToNode` / 带节点的 `control` 只作用于当前根运行的节点。
- **持久化**：JS `persistState` 写 `runs/<runId>.json`，内容为 `{ runId, parentRunId, parentNodeId, name, cwd, savedAt, state }`；根运行的 `parentRunId`/`parentNodeId` 为 `null`，子运行记录父 `runId` 与父 workflow 节点 id。子运行不传 `--state`，只由 JS 写；根运行仍保留 Rust `--state` 与 JS 双写（既有行为）。
- **已知边界**：输入继承与父状态刷新之间有竞态窗口；默认输出受解释器 500 条事件上限影响；无嵌套进程全局上限；workflow 节点上的 `cwd` 不生效（子运行用父 run 的 `cwd`）；向 workflow 子节点注入不投递。

### 与需求 m07416/m07445 的对照（截至 2026-12-24）

已落地：消息走 DSH 原生子代理；Rust 解释器独立语法；节点图可渲染/可拖动/可编辑/人审后执行；澄清选择框（含一键全部通过）；配额（真实上限 + 记账）与 Provider 情报卡；多机协作的远程重任务（shell 节点的 `machine "wsl"` 与 `machine "ssh:<host>"` + 解释器可预编译 Linux 二进制；未做跨机注册/调度界面）；多模型（含 Ollama/llama.cpp 注册）；WSL2 + Windows 并行 demo 与冲突观测；角色令牌视图 `/virtualcompany-v2/api/agent/view`（`NBmanager`=负责人可看配额，`worker`=员工只看状态/澄清/未读消息，错误令牌 401）；面板「消息」页 + `virtualcompany_v2_message` 工具（子代理→用户 DM 落盘 `messages.json`，节点消息经宿主原生 `subagents.sendMessage` 注入）。已做：预算配速（`lib/pacing.js`：按最近账本平均节点花费限制并发，预算耗尽拒绝启动；未做按 provider 限速间隔/429 退避）；已做：解释器语法系统测试（`tests/syntax-cli.test.mjs` 调用真实 Rust 二进制；Rust 单测 27 项，含 `machine "ssh:<host>"` 解析校验）；未做：跨机注册调度界面；角色 token 目前仅用于只读视图（不含操作权限）。

仍未做 / 已知缺口：
1. 负责人预设：按用户要求用 `ptc` 创建 + 持久 sessionId 实现连续对话（已实测创建成功）；子代理常驻用 standard、临时工用 minimal（`presetFor`）。
2. 跨机协调（多机注册、远程派发、结果回传）未做，只有本机 WSL2 路径与 Linux 预编译（本轮未在真实 Linux 主机编测）。
3. 子代理中途向用户发 DM / 子代理间互发消息：未做（目前只有负责人会话与澄清选择框）。
4. 工作流 token 体系（每个流程/节点独立 token、静默日志权限）：控制端点用本地随机 token 鉴权，但没有按流程/角色签发 token。
5. 余额/配额配速：已实现周预算熔断 + 记账 + 80/20 计价；没有自动按余额/限速计算并发节奏（parity 任务待做）。
6. 所有节点可编辑 + 节点状态由主管 AI 直接读写 + 命令行 `dsh vc`：主要通过工具/API 完成，未做独立 CLI 入口。
7. 测试缺口：解释器语法测试已有 27 项但覆盖不全；真实多机/长流程回归未做；owner 会话回归未纳入自动测试。
