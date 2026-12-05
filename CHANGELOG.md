# Changelog

## 0.2.0 — 2026-12-05

### 新增
- 负责人的独立系统提示（`lib/owner.js`）与两份本地技能文件：`docs/owner-skill.md`、`docs/worker-skill.md`，分别用令牌 `NBmanager` / `worker` 通过 `vc skill --role --token` 查看。
- 负责人长期记忆：`lib/memory.js`，`vc memory add|list`，scope 为 `owner` 或员工角色。
- 同僚消息总线改为**不落盘**：消息进入项目 state 的 `messageQueue`，派活时作为 `messages` JSON 字段附加进子智能体 prompt（`BROADCAST_MSG from to` 前缀）。
- 负责人会议：`virtualcompany_meeting`，每位参会者独立上下文，`rounds=2` 支持复盘轮，记录写入 `<project>/meetings/`。
- 例会节奏（`lib/cadence.js`）：每 4 小时或累计 10000 行产出必须开全体会，10 人以上自动记为 all-hands；`vc review` 可查窗口。
- 面板重做：总览 / 组织 / 订单 / 实时 / 对话五个页签，配额进度条、订单列表可直接下指令（优先级、暂停、重试、截止）。
- 订单接口：`GET /virtualcompany/api/orders`、`GET /api/memory`，路由总数 13。
- Rust 核心 `virtualcompany-core`：订单排序、配额、实时进度、状态读写与全部 HTTP 路由；Node 只保留 DSH 接口层，二进制缺失自动回退。
- 开机自启：Startup 脚本先拉起 DeepSeek Harness，再执行 `vc resume`。

### 修复
- 旧 5 人花名册自动升级到 20 人「部门·职级」命名，保留用户自定义名。
- `/company` 返回结构导致面板白屏（`detail.progress` → `detail.company.progress`）。
- Rust 侧任务来源改为 `state.schedule.tasks`，查询参数支持中文百分号解码。

### 测试
- `node tests/all.js`：39 个用例。
- `cargo test --release`：8 个用例。
