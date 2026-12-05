# 发布到 DSH 插件市场：准备工作与步骤

当前状态：包已经按市场要求整理好（`package.json` 去掉 `private`、补 license/keywords/files、版本 `0.2.0`），代码与文档里的个人路径、个人项目名已清理。**真正提交需要你的 GitHub 账号/仓库**——我没有你的凭据，不能替你创建仓库或提 PR。

## 一、包里有什么

| 路径 | 作用 |
| --- | --- |
| `index.js` | DSH 插件入口：工具、系统提示、激活守卫 |
| `client.js` | 左侧栏「虚拟公司」面板（总览/组织/订单/实时/对话）+ 悬浮球 |
| `lib/*.js` | 调度、负责人 SP、会议、消息总线、配额、例会节奏、Rust 适配 |
| `bin/vc.mjs` | 命令行：status/live/ops/send/inbox/budget/plan/due/skill/memory/nodes/review/hire/autostart/resume |
| `scripts/`, `cordis.patch.yml` | 工程脚手架与挂载补丁 |
| `../virtualcompany-core/` | Rust 热路径（订单排序/配额/实时/状态读写），可选但推荐 |

Rust 二进制不适合塞进 npm 包，装好后按 README 的 `cargo build --release` 编译；没有二进制时插件自动回退到 JS，不会崩。

## 二、提交前自检（已跑过）

```bash
cd virtualcompany && node tests/all.js        # 39 pass / 0 fail
cd ../virtualcompany-core && cargo test --release   # 8 pass
```

## 三、发布路径（三选一，按市场实际支持）

1. **GitHub 仓库 + 市场 PR（最常见）**
   - 在 GitHub 建仓库，推到 `main`，`npm pack` 可正常打包。
   - 打开 DSH 插件市场页（`插件市场 → 发现`），看它的「创建你的插件」入口说明；通常是向 `dsh-market` 的索引仓库提 PR，在索引 JSON/YAML 里加一条：
     ```json
     {
       "name": "dsh-virtualcompany",
       "title": "虚拟公司",
       "description": "给一份文档，自动竞品调研、设计实验、排班并用最多 128 个子智能体并行开发",
       "repo": "https://github.com/<你的账号>/dsh-virtualcompany",
       "tags": ["多智能体", "编排", "调度"]
     }
     ```
2. **npm 发布后登记**：`npm publish`（包名 `dsh-virtualcompany`），再在市场里按包名登记。
3. **本地目录安装**（自己用/内测）：`dsh plugin add <本地路径>` 或用 profile 的 `dependencies` 链接，市场收录可稍后再说。

## 四、需要你提供

- GitHub 用户名 / 仓库地址（或已有的仓库链接）；
- 如果你希望我直接提 PR，需要一个有仓库写权限的 token（建议细粒度、只给这个仓库），用完你可以撤销；
- npm 发布则需要 npm token。

把上面任意一项给我，我就继续：建仓库 / 打 tag / 写市场索引 PR / 发布说明。
