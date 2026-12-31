# TestPilot

让已学会的 Web 操作可以重复回归。每轮由 Playwright 执行已批准的用例，在回归过程中观察页面变化，为新增功能补充只读检查。可选模型只协助分析新失败，已知流程无需再交给模型逐屏点击。

- 执行计划：[`ROADMAP.md`](ROADMAP.md)（唯一计划）
- Agent 协议：[`AGENTS.md`](AGENTS.md)
- 本地门禁：[`docs/LOCAL-GATE.md`](docs/LOCAL-GATE.md)

## 快速开始

```bash
pnpm install
pnpm --filter @testpilot/runner-web exec playwright install chromium   # 首次
pnpm dev
```

| 服务 | 地址 |
|---|---|
| 控制台 | http://127.0.0.1:5173 |
| API | http://127.0.0.1:8787 |
| Demo 被测应用 | http://127.0.0.1:4173 |

在控制台选择 **自主测试 → 练习环境 → 开始自主测试**。查看正式回归的通过数、额外探索次数和新草稿。再次运行会重新验证已批准用例，复用已掌握的操作和页面结构。通过「查看回归批次」和「试跑证据」分别核对结果。

需要补充业务规则时，用 **创建** 录制一次关键路径、输入需求或导入接口，审阅断言并批准。后续自主测试会在对应环境执行这些用例。

```bash
pnpm verify    # 唯一硬门槛；需 demo :4173 可达
pnpm start     # 生产式单端口：http://127.0.0.1:8787（API 托管控制台）
```

Windows 下可用 `.\scripts\local.ps1` 代替 `pnpm`，将浏览器、缓存和临时文件放在本仓库。详见[本地门禁](docs/LOCAL-GATE.md)。

## 无人值守回归

先启动上面的服务，在另一个终端执行。脚本可以直接读取 JSON 和进程退出码。

```bash
node scripts/autopilot.mjs --target demo --preview
node scripts/autopilot.mjs --target demo
node scripts/autopilot.mjs --target demo --mode replay --json
```

| 运行方式 | 行为 |
|---|---|
| `auto` 自主测试 | 全量执行选定环境已批准用例，随回归观察变化，仅对缺口补测。新失败可用模型辅助诊断 |
| `replay` 仅回归 | 只执行已批准用例，跳过学习、试跑和模型调用 |
| `refresh` 重新扫描 | 重新核对入口与已知页面，更新结构记录，并尝试重新试跑仍与生成版本一致的草稿 |

默认保留新草稿供审阅。只有在受控环境显式开启 `TESTPILOT_AUTO_APPROVE=1` 并通过试跑、强断言和审批检查后，新用例才自动加入回归。**已批准的用例沿用原策略，可能写业务数据**。接入前请阅读[自主测试的范围、限制与退出码](docs/AUTOPILOT.md)。

## 现在能做什么

- **生成用例**：需求文本、录制、cURL / OpenAPI 导入、文件/媒体与实时消息机制草稿。
- **iframe 微前端**：步骤与 UI 断言可用 `frame` 指定 iframe，在帧内定位与断言。
- **可信回归**使用 Test IR 描述步骤和断言。批准绑定 IR 与断言配置的哈希值。执行和通过判定都由确定性代码完成。
- **质量门禁**：弱断言、占位断言、Provider 校验不通过不能批准；UI 断言支持 `notContains`（需搭配 `contains`/`target`）；自动审批可开，但不放宽门禁。
- **证据**：步骤截图、network、WebSocket、SSE、Trace；运行详情可下载（真实环境自动脱敏）。
- **多账号**：IR `actors` 多上下文执行，真实环境按 `primary` / `alt` 分别登录；录制时可选多账号，登录步骤写入 IR；`waitForEvent` 可等待另一 actor 的 WS/SSE 事件；双账号互发消息已验证。
- **测试数据清理**：`policy.cleanup` + `teardownSteps`，失败也按策略清理。
- **系统画像**：规则 + LLM 识别能力与未知项，通用遍历 SPA 路由与 iframe 内容页；画像阶段只浏览、不写数据。
- **一键套件**：从画像生成未覆盖页面的用例，独立打开内容页并用确认路径做 URL 断言；能定位列表/卡片条目时附加语义断言——列表行数（`minCount`）、搜索命中与过滤（`contains` + `notContains` 配对）、详情跳转。自动试跑并在强断言门禁通过后批准，可一键批量；需开启 `TESTPILOT_AUTO_APPROVE=1` 才会自动批准。
- **风险与缺口**：规则报告 + 可选 LLM 增强（分层取材、严格 JSON、去重、失败回退），存 `data/risk-reports/`。
- **系统画像**的探索建议可供人工选择。自主测试会针对发现的导航、列表、搜索、详情和新增控件生成可审阅的检查。

## 配置与安全

敏感配置只放仓库根目录 `.env`（已 gitignore），模板见 `.env.example`。

- 真实环境：`TESTPILOT_REAL_BASE_URL`、`TESTPILOT_ENV_REAL_*`、第二账号 `TESTPILOT_ENV_REAL_ALT_*`。
- 真实登录适配器：`TESTPILOT_REAL_LOGIN_PROFILE_JSON` 按站点配置登录字段选择器；不配置时使用通用账号/密码启发式，代码里不含业务站点选择器。
- 自动审批：`TESTPILOT_AUTO_APPROVE=1`；草稿试跑通过且强断言门禁通过后自动批准（审计 `auto:testpilot`）。
- 目标白名单：`TESTPILOT_ALLOWED_TARGETS`；控制台域名白名单：`TESTPILOT_ALLOWED_ORIGINS`。
- 只读网络门禁（可选）：`TESTPILOT_READONLY=1` 时阻止写请求、上传与 WS 发送；默认不按 HTTP 方法判断写操作，单条用例可用 IR `policy.allowMutation: true` 放行。
- 真实环境证据脱敏：不落截图 / Trace，network / WS / SSE 不落正文与 query，断言仍使用内存中的实时数据。
- API 只监听 `127.0.0.1`，写请求校验 Origin；设非回环 `HOST` 时必须配 `TESTPILOT_API_TOKEN`。
- 批量并行 `TESTPILOT_MAX_PARALLEL`（默认 2）；试点共享账号自动串行。
- LLM 可选（`TESTPILOT_LLM_*`），可用于生成、诊断与画像。自主测试只向模型发送新失败的结构化分类，支持 `--no-llm`。

## 常用命令

```bash
pnpm dev
pnpm verify
pnpm smoke:demo
pnpm negative-probes
pnpm detect:validate -- --target demo    # 或 pilot / real / all
pnpm clean:artifacts                     # 默认 dry-run
pnpm clean:junk
```

## 模块

| Layer | Package |
|---|---|
| 控制台 | `apps/console` |
| Test IR / 断言 | `packages/test-ir` · `packages/assertions` |
| 生成与画像 | `packages/planner` · `packages/context-web` · `packages/detect` · `packages/mechanisms` |
| 录制与执行 | `packages/recorder-web` · `packages/runner-web` |
| 证据 / 夹具 / 平台 | `packages/evidence` · `packages/fixtures` · `packages/platform` |
| 管理与演示 | `services/test-management` · `examples/demo-webapp` |

## 数据与清理

`data/` 存用例、会话、运行与审计，`artifacts/` 存证据，均已 gitignore。默认保留最近 20 个 session（`TESTPILOT_KEEP_SESSIONS`），`pnpm clean:artifacts` 支持预览、按批次/天数/容量清理。

## 参考

- 视觉边界：[ADR-011](docs/adr/ADR-011-midscene-visual-assist.md)
- 风险分析：[ADR-012](docs/adr/ADR-012-risk-analysis.md)
- 断言扩展：[ADR-006](docs/adr/ADR-006-extensible-assertions.md)
