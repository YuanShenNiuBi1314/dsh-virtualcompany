# 发布到 DSH 插件市场：准备工作与步骤

当前状态：**已发布提交**。

- 仓库：https://github.com/YuanShenNiuBi1314/dsh-virtualcompany （public，`main`）
- 市场 PR：https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21238 （条目 `data/plugins/YuanShenNiuBi1314__dsh-virtualcompany.yml`）
- 市场规则要点：一个插件一个 YAML、文件名 `<owner>__<repo>.yml`、`category` 取合法集合、`description.en` 单行、仓库需声明 `dsh.bundle` 且满 1 天。今天刚建的仓库可能要等一天才会被合并收录。

后续只需盯 PR 的 `check` 结果；失败时按报错改条目再推同一个分支即可。

PR 检查项（`pr-check.yml`）顺序：条目路径/扩展名 → README 一致性 → awesome-lint → 新增日期回归 → 能力披露 → 讨论采纳 → npm 身份 → 定向探测 → 截图版本 → `Build (locale parity, date derivation, templates)`（`node scripts/build-site.mjs`，在 1.3 万条目上跑，通常十几分钟）。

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
