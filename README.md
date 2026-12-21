# skills-eval

基于 **Promptfoo + Pi + OrbStack Docker** 构建的独立 Agent Skill 评测平台，与 [`skills-workbench`](../skills-workbench/README.md) 平级隔离，单向只读消费其 Skill 目录。

## 核心能力

- **OrbStack Docker 两阶段真隔离沙盒**：
  - **Phase 1（执行容器）**：每个 `(case, variant, trial)` 启动一次性 `--rm` 原生 `arm64` 容器，将只读 Fixture 复制到容器内 `/work` 执行 `pi --no-skills --skill /skills/<name> --no-extensions --no-mcp --no-context-files --no-session --mode json`，绝不挂载隐藏验收器、绝不污染宿主机或 `~/.pi/agent/`。
  - **Phase 2（隐藏验收容器）**：在独立的 `--network=none` 容器中解压 `/work` 快照，运行 `verifier/verify.mjs` 产出客观终态得分。
- **双模式 Judge（默认复用订阅，可一键切 API）**：
  - 默认 `EVAL_JUDGE_MODE=pi`：宿主机调用 `pi --no-tools` 复用已有订阅/OpenCode 通道，零额外 API Key。
  - 高并发大矩阵可设 `EVAL_JUDGE_MODE=gemini-api` / `openai-api` / `opencode-api` 直连独立 API。
- **四类内置工作流**：改版验优（`run`）、日常冒烟（`smoke`）、模型升级 2×2 矩阵（`upgrade`）、8 个 `AUTO` 白名单触发精度/召回回归（`routing`），结果直接入 Promptfoo SQLite 供 `pnpm view` 交互式并排审阅，同时自动输出 `pass@1`、`pass^k`、$\Delta_{\text{lift}}$ 与归一化增益 $g$ 报告。

## 快速开始

```sh
# 1. 进入 Nix 开发环境（可选）
nix develop

# 2. 安装依赖、编译并检查 OrbStack/镜像/白名单环境
pnpm install
pnpm build
pnpm eval doctor

# 3. 构建/升级容器基础镜像（默认锁定 pi@1.10.0）
pnpm build-image

# 4. 离线单元测试
pnpm test
```

## 常用评测命令

```sh
# 冒烟验证：diagnosing-bugs（none vs installed:diagnosing-bugs，K=1）
pnpm eval smoke diagnosing-bugs --model deepseek/deepseek-flash

# 完整配对评测：blast-radius（K=3）
pnpm eval run blast-radius --model deepseek/deepseek-flash --repeat 3

# 对比上游原版 vs workbench lab 实验稿
pnpm eval run diagnosing-bugs \
  --variants none,installed:diagnosing-bugs,workbench:lab/diagnosing-bugs-v2 \
  --model deepseek/deepseek-flash --repeat 3

# 模型升级 2x2 矩阵体检（自动含 none 基线）
pnpm eval upgrade --skill diagnosing-bugs \
  --models opencode-go/deepseek-v4.1-flash,openai/gpt-6.2-sol --repeat 3

# 7 个 Pi AUTO 白名单路由精度/召回回归
pnpm eval routing --smoke --model deepseek/deepseek-flash

# 对任意一次 Promptfoo 结果跑位置对调双盲 A/B 对比（破除硬指标打平）
pnpm eval blind-ab runs/<run-id>/promptfoo-results.json

# 启动 Promptfoo 本地 Web 并排对比 UI
pnpm view
```

## 环境变量开关

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `EVAL_JUDGE_MODE` | 裁判通道：`pi` / `gemini-api` / `openai-api` / `opencode-api` | `pi` |
| `EVAL_JUDGE_MODEL` | 裁判模型 ID（建议与被测模型跨家族） | `deepseek/deepseek-flash` |
| `EVAL_JUDGE_THINKING` | `pi` 裁判思考强度 | `off` |
| `SKILLS_EVAL_IMAGE` | 沙盒基础镜像名 | `skills-eval-base:latest` |
| `SKILLS_EVAL_TIMEOUT_MS` | 单次容器执行超时（毫秒） | `240000` |
| `MY_SKILLS_DIR` | `installed:<name>` 解析目录 | `~/.local/share/my-skills/skills` |
| `SKILLS_WORKBENCH_DIR` | `workbench:<kind>/<name>` 与 `auto-whitelist` 目录 | `~/workspace/projects/machine/skills-workbench` |

## 目录结构

- `flake.nix`：锁定 macOS 宿主机 Node/pnpm/git/docker 开发环境。
- `docker/`：`Dockerfile.base`（Node 22 + 锁版本 `@earendil-works/pi-coding-agent`）与两阶段入口脚本 `entrypoint.mjs` / `verify-entrypoint.mjs`。
- `src/providers/`：`pi-docker.ts`（容器执行与轨迹汇总）与 `pi-judge.ts`（双模式裁判）。
- `src/assertions/`：`deterministic.ts`（结果/过程/脱敏/脚本实证/行号/路由硬断言）与 `blind-ab.ts`（位置对调双盲 A/B 裁判）。
- `src/lib/`：`pi-events.ts`、`skill-resolver.ts`、`auth-snapshot.ts`、`matrix-gen.ts`、`report.ts`。
- `suites/`：框架无关的评测资产（已内置 `skills/diagnosing-bugs`、`skills/blast-radius` 与 `routing-auto`）。
- `runs/`（已 `.gitignore`）：每次 trial 的完整 `pi-events.jsonl`、`diff.patch`、`verify.json`、`summary.md` 与 `report.md`。
