# virtualcompany v2

DeepSeek Harness 插件：用 `.vcwf` 工作流把任务编排成一张节点图，每个节点由**真实的 DSH 子智能体**执行；解释器是独立语法的 **Rust** 程序（`vcflow`），JS 只做接口层。这是对 v1 的完全重写（v1 的会议/派工/消息队列全部删除，改为 DSH 原生管线 + 节点图工作流）。

> 状态：实验性（0.2.0），Windows 优先，WSL/Linux 同样可用（自行编译或用 `bin/vcflow`）。不支持 macOS。

## 架构

```
virtualcompany-v2/
  index.js            Host 插件入口（Cordis：工具 + Web API + 运行管理器）
  client.js           Web 面板（左侧「虚拟公司」）与右侧「任务」页签
  cordis.patch.yml    插件挂载声明
  lib/                JS 接口层
    agents.js         包装 DSH agents/subagents 服务（创建父会话、每个节点起一个真实子代理）
    interpreter.js    spawn bin/vcflow[.exe]，通过本地 HTTP 通信
    workflows.js      工作流文件存取（~/.dsh/virtualcompany-v2/workflows）
    run-manager.js    运行生命周期（根/子运行注册表、轮询）+ bridge（按 runId 路由节点回调与子运行）
    api.js            /virtualcompany-v2/api/* 路由
    tools.js          对外工具定义
  rust/               vcflow 解释器（lexer / parser / runtime / HTTP 服务）
  bin/vcflow.exe      Windows x64 预编译产物
```

工作方式：

1. 面板或工具把 `.vcwf` 交给 Rust `vcflow` 解析成图；
2. `vcflow` 按边和表达式调度节点，遇到 `agent` 节点就向 JS 的 bridge 发 `/bridge/node-start`；
3. JS 通过 DSH 宿主 `agents.create` + `subagents.startActivation` 起一个真实子会话，把节点 prompt 交给它；
4. 子代理结束后 JS 回调 `vcflow` 的 `/callback`，解释器继续调度下一批节点；`kind "workflow"` 节点会再启动一个子 `vcflow` 运行，子运行结束后把输出回调给父解释器；
5. 节点状态、事件、产物由 `vcflow` 的 HTTP API 返回，面板与右侧「任务」页签实时渲染；状态同时写入 `~/.dsh/virtualcompany-v2/runs/<runId>.json`。

## 安装（当前：本地挂载）

```bash
# 1. 在 DSH 的 desktop profile 里 link 本插件
cd <你的 DSH profile 目录>            # 通常是 ~/.dsh/profiles/desktop
npm link /path/to/virtualcompany-v2   # 或者直接写 "dsh-virtualcompany-v2": "link:/path/to/virtualcompany-v2"

# 2. 在 profile 的 package.json 里加入 bundle
"dsh": { "profile": { "bundles": [ ..., "dsh-virtualcompany-v2" ] } }
```

重启/重载 DSH 后，插件会注册：

- 左侧栏「虚拟公司」面板：节点图 / 流程源码 / 事件；
- 右侧栏「任务」页签：当前节点、进度、可点击查看每个节点的详情；
- 一组 `virtualcompany_v2_*` 工具。

后续会以 GitHub PR 方式合入插件仓库（不再走插件市场提交）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `virtualcompany_v2_status` | 当前运行的节点状态、事件、工作流列表 |
| `virtualcompany_v2_workflow` | `action`: `list` / `read` / `graph` / `write` / `validate` / `delete`，读写 `.vcwf` 源文件 |
| `virtualcompany_v2_run` | 启动一个已保存工作流（`name`、可选 `cwd`、`inputs`、`maxConcurrency`），立即返回 runId |
| `virtualcompany_v2_control` | `pause` / `resume` / `skip` / `retry` / `kill` / `inject` / `setNode` / `setInput` |
| `virtualcompany_v2_models` | 列出 DSH 可用 provider/模型；`register` 注册 OpenAI-compatible provider；`allowModels` 开启子代理跨模型选择 |
| `virtualcompany_v2_owner` | 负责人真实 DSH 会话：`status` / `start` / `say`（可等待）/ `read` |
| `virtualcompany_v2_clarify` | 澄清选择框：`ask`（问题+选项+推荐）/ `list` / `wait` / `close` |
| `virtualcompany_v2_quota` | 本周预算与记账：`status` / `set`（`weeklyBudgetCny`、`prices`） / `reset` |
| `virtualcompany_v2_provider` | Provider 情报卡：`list` / `refresh` / `read` / `save` / `models` |
| `virtualcompany_v2_message` | 公司内消息：`send`（`to` 为 `user` 发到面板消息页，或为运行中的节点 id 经宿主原生 `sendMessage` 注入）/ `list` / `read` |


### 配额配速

流程启动前会按最近账本估算单节点花费（默认 ¥0.01），在剩余预算内计算本次并发上限：`maxConcurrency = min(请求值, max(1, floor(剩余 / 单节点估算)))`，预算用尽时直接拒绝启动；启动结果记录在快照的 `pacing` 字段（`reason: budget-limited/budget-ok/unlimited/exhausted`）。

### 角色令牌视图（脚本可读 / 可写）

`GET /virtualcompany-v2/api/agent/view`（请求头 `x-vc-token` 或 `?token=`）：

- 负责人令牌 `NBmanager`：节点状态、最近事件、待决澄清、未读消息 + 本周配额（预算/已用/剩余）
- 员工令牌 `worker`：节点状态、最近事件（短尾）、待决澄清、未读消息；**看不到配额**
- 错误令牌返回 401；该路由用令牌鉴权，可直接用 curl / 脚本读取。

`POST /virtualcompany-v2/api/agent/send`（同样的令牌鉴权，body JSON `{ "to": "user" | "<节点id>", "text": "...", "runId": "可选" }`）：

- 两种令牌都可以给用户发直连消息（`to: "user"` 或省略），记录里的 `from` 就是角色名（`owner`/`worker`）。
- 只有负责人令牌（`NBmanager`）才能给运行中的节点发消息（`to: "<节点id>"`）；员工令牌会得到 403。
- 空文本返回 400；消息存储缺失返回 500。


## `.vcwf` 语法

```
workflow "demo" {
  input brief = "做一个小工具"

  node research {
    prompt "调研：{input.brief}"
    timeout 30s
    retry 2
  }

  node design {
    prompt "基于调研输出设计方案：{research.output}"
    timeout 60s
  }

  node review {
    prompt "独立评审并给出结论：{design.output}"
    retry 1
  }

  edge start -> research
  edge research -> design when research.ok
  edge research -> research otherwise
  edge design -> review
}
```

### 节点属性

| 属性 | 说明 |
| --- | --- |
| `prompt` | 送给子代理的提示词，支持 `{node.output}`、`{input.x}`、`{node.ok}` 等表达式 |
| `provider` / `model` | 该节点的子代理模型；`model "deepseek-official/deepseek-v4-pro"` 也可以（会按第一个 `/` 拆分） |
| `reasoning` | 传给 DSH AgentOptions 的 `reasoningEffort`（如 `high`） |
| `maxTokens` | 最大输出 token（数值） |
| `temperature` | 0 ~ 2 |
| `timeout` | `30s` / `500ms` / `2m` / `1h`；`workflow` 节点到点会取消整个子运行 |
| `retry` | 失败/被拒后的重试次数（非负整数）；`workflow` 节点每次重试都会启动新的子运行 |
| `backoff` | 重试前等待时长（`5s` / `500ms` / `2m`），到点后才重新入队；不写则立即重试 |
| `join` | `all`（等所有入边来源到达）或 `any`（任一到达） |
| `kind` | 默认 `agent`；`workflow` 表示子工作流（配合 `workflow` / `inputs` / `output`，见「子工作流节点」）；`shell` 表示命令节点（配合 `command`，不走模型） |
| `workflow` | `kind "workflow"` 的子工作流路径：相对当前工作流文件所在目录解析，必须留在 workflows 目录内；省略 `.vcwf` 时自动补全 |
| `inputs { ... }` | `kind "workflow"` 的子运行输入覆盖块（可选 `=`，字符串/数字/布尔/裸标识符，字符串值支持模板渲染）；仅 workflow 节点可用 |
| `output` | `kind "workflow"`：指定取子工作流某个节点的输出，如 `output "summary"`；不写则汇总所有指向 `end` 的节点 |
| `command` | `kind "shell"` 时执行命令；支持 `{input.x}` / `{node.output}` 模板（由解释器渲染） |
| `machine` | `shell` 节点的运行位置：`host`（默认，Windows 用 cmd / Linux 用 bash）、`wsl`（`wsl.exe -d <distro> -- bash -lc <command>`）或 `ssh:<host>`（通过 `ssh -o BatchMode=yes <host> "echo <base64> \| base64 -d \| bash"` 把命令送到另一台机器；需要预先配好免密登录） |
| `distro` | `machine "wsl"` 时的发行版，默认 `Ubuntu` |
| `budget` | 节点预算（非负数） |
| `preset`/`mode`/`role` | 子代理 preset：`owner`→ptc（不可用时回退 standard），`temp`/`temporary`→minimal（默认 standard） |

### 表达式

条件（`when` / `otherwise`）与模板里可用：

- 节点状态：`node.ok`、`node.failed`、`node.skipped`、`node.running`、`node.queued`、`node.done`、`node.attempts`、`node.runs`、`node.retries`、`node.output`、`node.error`、`node.status`、`node.id`
- 输入：`input.<name>`
- 运算符：`and` / `or` / `not`，`==` `!=` `<` `<=` `>` `>=`，`contains`，`+` `-`
- 文本模板：`"{research.output}"`、`"{input.brief}"`

`default provider "ollama"` / `default model "qwen3:8b"` 是工作流级默认值，会填到没有显式设置该属性的节点（工作流内任意位置可写多条）。

`edge start -> x` 必须有起点；边可以在节点完成时触发（`when` / `otherwise`）。默认并发度 8，可用 `maxConcurrency` 调整。

### 机器注册（多机重任务）

面板「机器」tab 维护 `~/.dsh/virtualcompany-v2/machines.json`（`GET/POST /virtualcompany-v2/api/machines`），默认有 `host`（本机）和 `wsl`（Ubuntu）。可添加 `ssh` 机器（`{"id":"gpu-box","kind":"ssh","target":"user@gpu"}`，支持 `label`），或 `wsl` 指定 `distro`。节点执行时仍按节点自己的 `machine`/`distro` 属性走：注册表用于发现与编辑。

### 命令节点（shell / WSL 重任务）

```text
node wsl_test {
  kind "shell"
  machine "wsl"
  command "cd /mnt/c/Users/me/project && cargo test --release"
  timeout "60s"
  retry 1
}
```

`kind "shell"` 的节点不调用任何模型：它由 JS 监听层直接 spawn 命令（Windows 上 host 走 `cmd.exe /d /s /c`，WSL 走 `wsl.exe -d Ubuntu -- bash -lc`，Linux 走 `bash -lc`，`machine "ssh:<host>"` 走本机 `ssh -o BatchMode=yes <host>` 并传 base64 编码的脚本；可用 `remoteShell` 指定远端 shell），退出码 0 视为成功、否则失败，stdout 作为节点输出、stderr 作为错误；`timeout` 到点会取消并终止子进程。适合把编译/测试/本地模型这类重任务放到 WSL 或 Linux 主机上，与 Windows 上的 agent 节点并行运行。`demo16.vcwf` 内含一个完整示例：16 个子智能体协作 + 信号触发（`start:2 start:9 start:18 stop:1 stop:3 stop:7`）+ Windows/WSL 同时写同一文件的冲突观测。

### 子工作流节点（`kind "workflow"`）

一个节点可以引用另一个 `.vcwf` 工作流，把它作为一次子运行执行，支持多层嵌套。子运行有自己的 `vcflow` 进程和 runId，但复用父运行的 bridge 服务（同一地址与 bridge token）、工作目录和 `maxConcurrency`。`workflow` 节点上的 `cwd` 不会改变子运行目录：子运行继承的是父运行启动时的 `cwd`（面板/工具的 `cwd`，默认当前会话工作目录）。可运行示例见 [`examples/workflow-kind/parent.vcwf`](examples/workflow-kind/parent.vcwf) 与 [`examples/workflow-kind/child.vcwf`](examples/workflow-kind/child.vcwf)。

**路径解析**

- `workflow "child"` 相对**父工作流文件所在目录**解析（不是进程 cwd），并自动补 `.vcwf`；`workflow "sub/build"` 解析为同目录下的 `sub/build.vcwf`。
- 子工作流必须位于 workflows 根目录（`~/.dsh/virtualcompany-v2/workflows/`）内。绝对路径（含 Windows 盘符、UNC）、`..` 越界以及指向目录外的符号链接都会被拒绝；根内的 `a/../b` 和子目录允许。
- 路径为空、越界、缺失、不是普通文件或读取失败都会让节点失败，错误统一带 `childRunId=<id>: ` 前缀。

**输入继承与覆盖**

- 子运行先继承父运行当前的全部字符串输入，包括工作流 `input` 默认值和启动时传入的覆盖值，不按子工作流是否声明过滤。子工作流自己声明的 `input` 默认值只在父运行没有传入同名键时生效。
- `inputs { ... }` 再逐键覆盖，例如 `inputs { name = "{input.name}"; greeting "hi"; count 3 }`。等号可选，条目可用换行或 `;` 分隔；值可以是字符串、数字、`true`/`false` 或裸标识符（按字符串处理），不支持嵌套对象。键不能为空或包含 `=`；值可以包含 `=`。
- `inputs` 里的字符串值（以及 `workflow`、`output`）在启动子运行前由解释器做 `{...}` 模板渲染；数字和布尔原样传入，子运行内以字符串使用。合并后的输入通过 `--input k=v` 传给子解释器，`inputs` 块覆盖继承值。
- 启动前会 best-effort 刷新一次父 `/status` 再取输入，但并发变更仍有时间窗。

**输出与成功判定**

- 写 `output "nodeId"` 时取子工作流中该节点的 `output` 作为父节点输出；模板渲染后节点 id 为空，或子工作流里找不到该节点，都会让节点失败。
- 不写 `output` 时，默认输出**只汇总指向 `end` 的边（`edge.end` 事件）的来源节点**，格式为 `## <nodeId>` 加换行和节点输出，多个节点之间空一行；没有指向 `end` 的边时输出为空。解释器只保留最近 500 条事件，长流程/循环可能丢掉早期 `edge.end`，此时建议显式写 `output`。
- 子运行成功严格按 `state.run.finished === true && state.run.endReached > 0` 判定。子流程内部某个节点失败但仍有边到达 `end`，子运行仍算成功；未到达 `end`（包括子进程异常退出）则父节点失败，错误如 `child workflow finished without reaching end (endReached=0)`。

**失败与错误**

- 启动期常见错误原因（最终 `error` 为 `childRunId=<id>: <reason>`）：
  - 路径：`workflow path is empty`、`workflow path must be relative to the parent workflow directory: <raw>`、`workflow path escapes the workflows directory: <raw>`、`workflow file not found: <rel>`、`workflow file is not a regular file: <rel>`
  - 读取/解析：`cannot read workflow file '<rel>': <msg>`、`workflow parse failed: <parser error>`
  - 输入：`workflow inputs must be an object`、`workflow inputs.<k> must be string, number or boolean`、`input name must not be empty`、`input name '<k>' contains '='`
  - 输出：`output must not be empty after template rendering`、`output node '<target>' not found in child workflow`
  - 嵌套：`workflow nesting depth <n> exceeds limit <max>`、`workflow recursion cycle: <a -> b -> a>`
- 子解释器 ready 超时（10s）报 `child interpreter not ready within 10s`；子进程提前退出报 `child interpreter exited before finishing (exit <code>)` 或 `child interpreter error: <msg>`。
- 失败会按父节点自己的 `retry` / `backoff` 重试；每次重试启动新的子运行并生成新的 `childRunId`。`timeout` 到点会取消子运行，父节点按失败处理。

**嵌套、循环与取消**

- 嵌套深度默认上限为 **4**（根为 0，每进入一层子工作流加 1；超过报 `workflow nesting depth <n> exceeds limit 4`）。
- 启动前用子工作流的真实路径与所有祖先文件比较（Windows 忽略大小写），发现引用祖先即报 `workflow recursion cycle: root.vcwf -> a.vcwf -> root.vcwf`。
- 父节点被 kill/timeout、重试替换、根运行 kill（不带节点）或管理器 `dispose` 时，取消会级联到整棵子树：标记取消、取消该子运行中活动的 shell/子代理、终止子解释器，并向父运行发出 `child.finished {ok:false, error:"...cancelled"}`。取消后不再向父解释器回调结果。
- 父运行 `pause` 不会暂停子运行；`sendToNode` 和带节点的 `control` 只能指定根运行里的节点，不能直接控制子运行内部节点。向 workflow 节点 `inject` 不会投递到子运行。每个 workflow 节点都会额外起一个解释器，嵌套没有全局进程数上限；子运行内部并发仍受继承的 `maxConcurrency` 约束。

**事件与持久化**

- 父运行的事件流记录 `child.started`（含 `childRunId`、`nodeId`、`attempt`、`file`、`parentRunId`）和 `child.finished`（含 `ok`、`error`）。
- 子运行状态写入 `~/.dsh/virtualcompany-v2/runs/<childRunId>.json`，文件里的 `parentRunId` 和 `parentNodeId` 分别指向父运行和父 workflow 节点；子运行只由 JS 写状态文件，根运行仍保留 Rust `--state` 与 JS 双写。

**父子工作流示例**

下面两个文件就是 [`examples/workflow-kind/`](examples/workflow-kind/) 中的示例，只用 shell 节点，运行快且结果确定。把两个文件放进同一个 workflows 目录（例如 `~/.dsh/virtualcompany-v2/workflows/` 或任意子目录）后运行 `parent`；`parent` 的 `workflow "child"` 会相对它自己所在目录找到同目录的 `child.vcwf`。

`child.vcwf`：

```text
workflow "child" {
  input name = "world"
  input greeting = "hello"
  input count = "1"

  node stage {
    kind "shell"
    command "echo stage={input.count}"
  }

  node greet {
    kind "shell"
    command "echo {input.greeting} {input.name} {input.count}"
  }

  edge start -> stage
  edge stage -> greet
  edge greet -> end
}
```

`parent.vcwf`：

```text
workflow "parent" {
  input name = "docs"

  node child {
    kind "workflow"
    workflow "child"
    inputs {
      name = "{input.name}"
      greeting "hi"
      count 3
    }
    output "greet"
  }

  edge start -> child
  edge child -> end
}
```

子工作流声明了 3 个输入；`parent` 的 `inputs` 把 `name` 覆盖为父输入（默认 `docs`）、`greeting` 覆盖为 `hi`、`count` 覆盖为数字 `3`，`output "greet"` 取 `greet` 节点的输出。默认输入下，`stage` 输出 `stage=3`，`greet` 输出 `hi docs 3`，父节点 `child` 的最终输出为 `hi docs 3`。若直接运行 `child`，默认输入得到 `stage=1` 与 `hello world 1`。

## 多模型（含 Ollama / llama.cpp）

所有模型调用都**复用 DSH 宿主自己的 LLM 适配与子代理栈**，vcflow 不直接连模型：

1. **Ollama**：`virtualcompany_v2_models { "register": { "id": "ollama", "baseURL": "http://127.0.0.1:11434/v1", "models": ["qwen3:8b"] } }`（OpenAI-compatible，`openai-completions`）。
   - 注册时会自动写入 `apiKeyEnv`（默认 `<ID>_API_KEY`，如 `OLLAMA_API_KEY`）并通过宿主 credentials 服务创建一个占位凭据（默认值 `local`，可用 `apiKey` 指定），因为 DSH 的 LLM 适配要求 provider 有 key，而 Ollama/llama.cpp 不校验 key。
2. **llama.cpp server**：同理注册，如 `baseURL: http://127.0.0.1:8080/v1`，模型名写 server 暴露的 id。
   - 也可用环境变量：在启动 DSH 前 `export OLLAMA_API_KEY=ollama`（或对应的 `<ID>_API_KEY`）。
   - 工作流里可以用 `default provider "ollama"` / `default model "qwen3:8b"` 给全部节点设默认路由，节点内写 `provider`/`model` 时覆盖默认值。
3. 工作流节点里写：
   ```
   node local {
     provider ollama
     model "qwen3:8b"
     maxTokens 1024
     prompt "用一句话解释幂等性"
   }
   ```
4. DSH 默认只允许子代理使用与父会话相同的模型路由；要跨模型，需要开启子代理模型选择授权：
   - 面板/设置里「插件 → Subagent」允许模型列表，或
   - `virtualcompany_v2_models { "allowModels": ["deepseek-official/deepseek-v4-pro", "deepseek-official/deepseek-flash", "ollama/qwen3:8b"] }`
   - 该项只对**新创建的顶层会话**生效（每次运行会新建 vcflow parent 会话）。

详见 `DESIGN.md` 的决策记录；Ollama 本地模型首次加载可能需要 1~2 分钟，请配合足够的 `timeout` 与 `maxTokens`。

## 构建 Rust 解释器

```bash
cd rust
cargo test --release
cargo build --release
cp target/release/vcflow ../bin/vcflow.exe    # Windows；Linux 去掉 .exe 放到 ../bin/vcflow
```

`VCFLOW_BIN` 环境变量可覆盖二进制路径。

仓库 `bin/` 同时带两份预编译二进制：`vcflow.exe`（Windows）与 `vcflow`（Linux x86_64）。在 Windows 上用 WSL 构建 Linux 版（避免与 Windows 的 `target/` 冲突）：

```bash
wsl -d Ubuntu -- bash -lc "cd /mnt/c/.../virtualcompany-v2/rust && CARGO_TARGET_DIR=/tmp/vcflow-target cargo build --release && cp /tmp/vcflow-target/release/vcflow ../bin/vcflow && chmod +x ../bin/vcflow"
```

## 数据目录

- 工作流：`~/.dsh/virtualcompany-v2/workflows/*.vcwf`
- 运行状态：`~/.dsh/virtualcompany-v2/runs/<runId>.json`；子运行也写同一目录，文件中的 `parentRunId` 与 `parentNodeId` 指向父运行和父 workflow 节点
- 节点子会话的工作目录：由面板/工具传入的 `cwd`（默认当前会话工作目录）

## 配额与 Provider 情报（v2）

- 每周预算存于 `~/.dsh/virtualcompany-v2/quota.json`（按 ISO 周计算，跨周自动清零）；面板「配额」tab 可直接设定/清零。
- **预算 0 = 不限额**；预算 > 0 时，每次 `start()` 前会检查 `spentCny >= weeklyBudgetCny`，超预算直接拒绝启动流程，并提示调高预算或等下周。
- 每个节点跑完（无论成功/失败/异常）都会按用量记账：优先取宿主结果里的 `usage`（`inputTokens`/`outputTokens`/`cachedInputTokens`），缺失时按提示词与输出长度估算并标 `estimated`。
- 计价按 **80% 缓存命中 / 20% 未命中**（CNY / 百万 tokens）：成本 = `in*0.2/1e6 + cacheIn*0.8/1e6 + out/1e6`（`in` 包含缓存部分）。默认单价内置 DeepSeek 系，可在 `quota.json` 的 `prices` 或 `virtualcompany_v2_quota action=set` 覆盖；未知模型记 `priced:false`、金额 0。
- Provider 情报卡：`~/.dsh/virtualcompany-v2/providers/<id>.md`，负责人/人可在面板「配额」tab 阅读和编辑，`refresh` 会为缺少卡片的 provider 生成骨架。
- Provider 启动间隔限速（token plan 均衡）：`~/.dsh/virtualcompany-v2/provider-pacing.json`，形如 `{"providers":{"minimax":{"minIntervalMs":15000},"*":{"minIntervalMs":0}}}`。同一 provider 的相邻子代理启动至少间隔 `minIntervalMs`；支持 `*` 通配；缺失/损坏文件视为不限速。等待发生在 JS 侧、`/bridge/node-start` 立即应答，不受 Rust 解释器 10s HTTP 超时影响；配置改动后下次启动节点即生效。

## 已知限制 / 路线图

- 右侧任务页签目前从面板主进程状态拉取，多窗口场景尚未做。
- 面板节点图已支持拖拽/缩放/连线/右键编辑与保存（见「节点图」tab）。
- 子代理跨模型选择依赖 DSH 的 `subagent-model-selection-settings` 授权。
- 事件日志未持久化到磁盘之外，面板刷新后从运行状态恢复。

## 实测记录（demo16，Windows 11 + WSL2 Ubuntu）

- 运行 `vcflow run demo16.vcwf`（经宿主 `virtualcompany_v2_run`）：共 22 个节点（15 个角色 agent + merge、2 个信号/初始化 shell、flaky 重试 shell、w18/winhb 冲突 shell、check），一次性完成，总耗时约 67 秒。
- 信号：`stop:1/3/7` 使 w01/w03/w07 保持 idle（跳过）；`start:2/9` 启动 w02/w09；`start:18` 启动 WSL 重任务 w18 与 Windows 任务 winhb。
- 重试：`flaky` 首次失败、`retry 2` 后第二次输出 `recovered-on-retry`。
- 冲突观测（w18 + winhb 同时向 `conflict.log` 追加）：最终 80 行 = `win:` 39 行 + `wsl:` 40 行 + 1 行损坏行（`win:23` 被并发写覆盖成单独的 `\r`）。证明 Windows 侧 `cmd >>` 与 WSL 侧 `bash >>` 对同一 NTFS 文件的无锁并发追加会丢行/串行 —— 即「两边互相打架」。
- `check` 节点输出 `total=80 win=39 wsl=40 0`（这里 `grep -c ^win:` 恰好把带行尾 `\r` 的行计为 39）。
- merge 节点使用 `preset "temp"`（映射到 DSH `minimal` 预设，无工具）后 2 秒内完成；未设 preset 时走 `standard`（带 bash 工具），模型曾反复调用 `ops_bash` 数字数而超时 —— 结论：只做汇总/输出的节点应显式 `preset "temp"`。
