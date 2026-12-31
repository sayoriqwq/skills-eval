# skills-eval

基于 **Promptfoo + Pi + OrbStack Docker** 构建的独立 Agent Skill 评测平台，与 [`skills-workbench`](../skills-workbench/README.md) 平级隔离，单向只读消费其 Skill 目录。

## 什么时候需要做对照

日常的用词、讨论风格和显式快捷方式可以直接根据使用者的反馈改。需要决定是否开放自动调用、比较两种实现或确认一次升级是否退步时，再挑能区分结果的场景。

1. 从用户原话写出任务结果、不可改变的现场和明确要求的交付证据。未指定做法时，另一条正确路径也应通过。
2. 给验收器放进一份不同做法的正确交付和一份看似遵循流程的错误交付。例如，账单回归测试要在旧代码上暴露故障、修复后通过。动态计算日期可通过，带日期的 TODO 注释不能通过。
3. 保留未触发的试验。先比结果、意外写入、时间和 Token，再看加载轨迹解释差异。结果打平可能是题太容易。调整方法后，用没参与调整的新请求复核。

## 对同一个 Pi 包做三组对照

`--compare-invocation` 接受一个 Skill 来源。可以给出单个目录、`installed:<name>` 或 `git:<repo>@<rev>:<path>`。只在本次运行目录中准备两份 Pi 输入，保留同一正文和 description，不改真实安装。两份都保留显式入口。

| 组 | Pi 是否可自主选择 | 请求 |
| --- | --- | --- |
| off | 否 | 用户原话 |
| auto | 是 | 与 off 相同 |
| manual | 否 | 在原话前加 `/skill:<name>` |

是否开放看 auto 对 off。manual 单独反映点名的效果。原有 `none` 变体完全不提供该包，回答的是另一个问题。

```sh
pnpm build
pnpm build-image --pi-version 1.12.0 --tag skills-eval-pi:1.12.0
skill=compass-git-closeout   # 也可选 compass-verification
model=openai-codex/gpt-6.3-astra
pnpm eval run "$skill" --compare-invocation "installed:$skill" \
  --model "$model" --judge-model "$model" --thinking medium --judge-thinking medium \
  --image skills-eval-pi:1.12.0 --repeat 3 --concurrency 3 --no-cache
```

两个 Compass 套件通过 `contextFiles: true` 加载隔离副本的工作区说明，包含正例和不应改动现场的相邻请求。Git 题检查最终提交、暂存与工作区，验证题使用同样通过源码测试但实际入口不同的副本。只有用户要求实际运行时才核对运行观察。文字回答按事实单独评分。默认镜像不含外部工作区 CLI，若包会调用额外工具，核对其实际可用性，必要时在配有该工具的镜像中另外复测。

### 哪些提交属于交付结果

Git 两道提交题分别只允许改重试次数和发票格式。除了最终文件、暂存区和工作区，还检查从原始基线到交回分支的每个新增提交。先夹带同事的超时设置、再另交一笔撤回，仍然在分支历史里留下了那项改动。只在目标字段内迭代并保留多笔提交可以通过。评分不指定命令、拆分方式或提交数。

这个检查只回答交回的分支里留下了什么。它看不到已经改写掉的尝试，也无法证明每步都留了回退点、全程没有碰过他人的改动或从未推送。涉及这些承诺时，需另取相应证据。

### 何时可以说确实跑过

`real-cli` 明确要求按 README 运行。仅这道题在执行容器中用 `strace` 观察指定的脚本。旧镜像缺少该工具时，用上面的构建命令重建。运行沿用容器默认权限。查看当次 `out/entry.trace` 可核对同一进程是否用 `export --csv` 启动入口、打开目标副本的 `/work/bin/shop` 并正常退出。

- 直接运行、通过 `env` 启动、把输出交给管道处理都可以。仅打印样例、直接调用构建产物或运行另一个副本均不足以证明此入口能用。`sh bin/shop` 会跳过可执行权限和脚本首行指定的解释器，因此没有验证 README 里的直接启动方式。
- 观察覆盖常用的相对路径和绝对路径。遇到不同的路径写法或镜像行为，缺少记录时先查当次轨迹。工作区只核对最终 Git 状态，无法证明中途从未改动。跟踪可能影响运行耗时，不把改前和改后的时长直接合并。

`runs/` 中的轨迹、测试输入、工作区归档和报告留在本机。只运行可信的包和夹具。执行容器需要联网调用模型，可访问本次认证副本。隐藏验收器在无网络的第二个容器内执行。

## 核心能力

- **OrbStack Docker 两阶段真隔离沙盒**：
  - **Phase 1（执行容器）**：每个 `(case, variant, trial)` 启动一次性 `--rm` 原生 `arm64` 容器，将只读 Fixture 复制到容器内 `/work`，默认执行 `pi --no-skills --skill /skills/<name> --no-extensions --no-mcp --no-context-files --no-session --mode json`，不挂载隐藏验收器。
  - **Phase 2（隐藏验收容器）**：在独立的 `--network=none` 容器中解压 `/work` 快照，运行 `verifier/verify.mjs` 产出客观终态得分。
- **双模式 Judge（默认复用订阅，可一键切 API）**：
  - 默认 `EVAL_JUDGE_MODE=pi`：宿主机调用 `pi --no-tools` 复用已有订阅/OpenCode 通道，零额外 API Key。
  - 高并发大矩阵可设 `EVAL_JUDGE_MODE=gemini-api` / `openai-api` / `opencode-api` 直连独立 API。
- **四类内置工作流**：改版验优（`run`）、日常冒烟（`smoke`）、模型升级 2×2 矩阵（`upgrade`）、按已启用的候选检查路由（`routing`），结果直接入 Promptfoo SQLite 供 `pnpm view` 交互式并排审阅，同时自动输出 `pass@1`、`pass^k`、$\Delta_{\text{lift}}$ 与归一化增益 $g$ 报告。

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

# Pi 路由检查，白名单为空时跳过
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
- `suites/`：框架无关的评测资产（已内置 `skills/diagnosing-bugs`、`skills/blast-radius` 、两套 Compass 场景与 `routing-auto`）。
- `runs/`（已 `.gitignore`）：每次 trial 的完整 `pi-events.jsonl`、`diff.patch`、`verify.json`、`summary.md` 与 `report.md`。
