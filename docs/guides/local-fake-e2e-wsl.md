# Local Fake Backend WSL E2E

> 状态：已实现。
>
> 关联设计：[Local Fake Backend design](../design/testing/local-fake-backend.md) · [Implementation backlog](../history/2026-12-13-local-fake-backend/implementation-backlog.md)
>
> 权威来源：生产 Flow YAML、运行时源码、`test/e2e/` 和 CI workflow。

## 1. 目标

本指南说明如何在 Linux/WSL 中运行生产 declarative workflow 的本地端到端测试，而不安装或调用真实 Codex、CodeBuddy CLI。

Fake 路径替换：

- Agent 模型执行：使用 `fake/local` backend 和机器可读 directive prompt；
- GitHub 网络副作用使用 Fake Octokit 或写入流程的本地 Git 和 GitHub fixture。

生产路径继续执行：

- root Action 入口与事件路由；
- [四个注册 flow](../workflows/prompt-assembly/README.md) 的真实配置；
- Workflow compiler、scheduler、依赖与 `when`；
- Bubblewrap、snapshot、Context、workspace tools；
- Result MCP、transform、Judge、report compiler；
- publisher 映射、diagnostics、timeout、cancellation 和 cleanup。

## 2. 非目标

本地 Fake E2E 不证明：

- 真实 provider CLI 安装或版本兼容性；
- provider 鉴权、模型质量、gateway 或路由行为；
- GitHub 权限、hosted runner、egress firewall 或 Actions 并发；
- artifact retention；
- 真实 CodeBuddy WSL 或 GitHub-hosted acceptance。

真实 CodeBuddy 验收记录见 [Hosted acceptance: Issue #101](hosted-acceptance-issue-101.md)。

## 3. WSL 环境

在 WSL2 Ubuntu 24.04 或等效 Linux 环境中安装：

```bash
bun --version       # CI 使用 Bun 1.4.4；本地可用兼容版本
git --version
python3 --version
bwrap --version
rg --version
```

需要：

- Linux x64；
- 可用的 user namespace 和 Bubblewrap；
- 支持 Unix-domain socket 的 Linux 文件系统。

### 不要从 `/mnt/c` 运行

`/mnt/c` 通常不支持 Unix-domain socket，Result MCP broker 会报 `ENOTSUP`。请使用 WSL ext4 路径，例如：

```bash
mkdir -p "$HOME/work"
cd "$HOME/work"
git clone --branch codex <repository-url> claude-code-action
cd claude-code-action
```

若在 Windows 上已有 worktree，在 WSL 终端中执行下面的命令。先将源路径换成实际 worktree，确认打印的目标是新建的 Linux 临时目录。

```bash
set -eu
target=$(mktemp -d /tmp/agent-e2e.XXXXXX)
cd "${target:?}"
pwd -P
rsync -a --exclude=.git --exclude=node_modules --exclude=.artifacts \
  /mnt/c/path/to/claude-code-action/ ./
test -f package.json
```

这份副本仅用于 Fake E2E。完整测试和工作流加固检查还需要本地 Git 历史、`origin/codex` 和引用的工作流提交，请使用包含这些对象的 Linux 克隆。

## 4. 安装依赖

```bash
bun install --frozen-lockfile
```

Fake E2E 不需要模型 API key、GitHub token、真实 provider CLI 或网络访问。

## 5. 当前测试布局

生产资源见[配置索引](../../config/README.md)。所有场景从 [run-local.ts](../../test/e2e/run-local.ts) 进入。

| 流程                    | 执行器                                                      | Fake directive                                                                                  |
| ----------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| comment、pr-review      | [scenario-runner.ts](../../test/e2e/scenario-runner.ts)     | `test/e2e/prompts/<flow>/<case>/<agent-node-id>.txt`，部分场景通过 `reviewPrompts` 指定分轮覆盖 |
| implement、implement-pr | [write-flow-runner.ts](../../test/e2e/write-flow-runner.ts) | `test/e2e/prompts/write-flows/*.txt`                                                            |

Agent ID 来自 Flow YAML 的 `meta.id`。reduce 和 publish 由 Host 执行，无需 directive。运行器在替换 prompt 前检查生产组装结果。完整会话中的 Fake 指令只能证明本次模拟输入。

在 Linux/ext4 上运行 `bun test test/e2e/write-foundation.test.ts` 可单独验证可写工作区的测试基础。该测试使用本地 Git bare remote，在 Bubblewrap 中编辑文件、运行检查和创建 commit，并通过真实 Result MCP 提交结果。它检查 context 和 socket 目录的只读边界，并模拟 draft PR 请求失败后重试。生产 Issue 写入流程的验收需要另外覆盖 Action 路由、授权和发布节点。

`bun test test/e2e/write-scenario.test.ts` 验证写入场景的运行器可在不同的 attempt 目录之间共享 Git remote 和 Fake GitHub 状态。运行器为每次调用准备独立的 `GITHUB_OUTPUT` 文件，并检查远端分支、评论、PR 和每次调用的 GitHub 写操作。

写入流程使用同一命令入口。例如：

```bash
bun run e2e:local --flow implement --case success
bun run e2e:local --flow implement-pr --case success
bun run e2e:local --flow implement-pr --case no-change
bun run e2e:local --flow implement-pr --case retry-pr
bun run e2e:local --flow implement-pr --case resume-uncommitted --keep
bun run e2e:local --flow implement-pr --case resume-dirty --keep
bun run e2e:local --flow implement-pr --case resume-stale-plan --keep
bun run e2e:local --flow implement-pr --case resume-missing-base --keep
```

CI 还运行 base 线性前进、symlink 拒绝、plan 过期、重复事件和默认关闭场景。本地流程使用真实 Git、Bubblewrap 和 Result MCP。PR 创建和描述存储使用本地 fixture。

## 6. 运行场景

默认 `--max-parallel-nodes 1`。

```bash
bun run e2e:local --flow comment --case success --keep
bun run e2e:local --flow pr-review --case one-finding --keep
bun run e2e:local --flow pr-review --case no-findings --keep
bun run e2e:local --flow pr-review --case invalid-result --keep
bun run e2e:local --flow pr-review --case resume --keep
bun run e2e:local --flow pr-review --case stale-head --keep
```

并行验收：

```bash
bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 2 --keep
bun run e2e:local --flow pr-review --case one-finding --max-parallel-nodes 3 --keep
```

`one-finding` 场景包含独立的 Correctness 与 Tests Specialist。当上限大于等于 `2` 时，assertions 会验证：

- 两个 Specialist 的执行时间区间真实重叠；
- Normalizer 在两个 Specialist 都结束后才启动；
- 最终节点和 artifact 顺序仍按 plan evaluation order 归一化。

## 7. 场景语义

| Case                       | 预期                                                                                      |
| :------------------------- | :---------------------------------------------------------------------------------------- |
| `comment/success`          | 通过真实 Result MCP 发布一条 Fake GitHub reply                                            |
| `pr-review/one-finding`    | 两个 Specialist、Normalizer、Judge、compiler 和 publisher 完成，发布一个 `COMMENT` review |
| `pr-review/no-findings`    | Zero-finding `COMMENT` publication                                                        |
| `pr-review/invalid-result` | 一次自动 resume 后以 `RESULT_INVALID_ITEM` 失败，无 review                                |
| `pr-review/resume`         | 一次自动 resume 后以 `RESULT_MISSING_RESULT` 失败，无 review                              |
| `pr-review/stale-head`     | publication 前检测 head 变化，返回 `skipped-stale`，零 review                             |

### Agent 提示与恢复回归

在 Linux 工作区执行下列用例。写入流程由 [write-flow-runner](../../test/e2e/write-flow-runner.ts) 准备授权、隔离仓库和发布断言。每个用例在替换 Fake directive 前检查生产提示，随后由实际 Result MCP 和发布断言验证结果。

```bash
for name in multiple-findings missing-result-recovered finding-only-recovered duplicate-summary-recovered invalid-item-corrected issue-181; do
  bun run e2e:local --flow pr-review --case "$name" || exit 1
done
bun run e2e:local --flow implement-pr --case resume-pr-text
bun run e2e:local --flow implement-pr --case resume-dirty-missing
```

`issue-181` 首次无提交，唯一一次恢复只交 finding，预期 `RESULT_MISSING_RESULT` 且无发布。其余用例验证多条 finding、补摘要、撤回重复摘要、当轮修正、替换空 PR 文本或同时处理未提交工作和缺失结果。

负向 case 由 assertions 判定为 PASS；终端仍会显示预期 workflow failure code。终端会为每个执行节点显示一行 `event=started` 和一行终态，跳过的节点只显示 `event=skipped reason=when`（其中 `attempt=0`）。并行节点的日志按实际执行交错输出；resume 不会重复输出节点启动行。

## 8. 产物

每次运行写入：

```text
.artifacts/local-e2e/<flow>-<case>-<timestamp>/
├── report.json
├── github/
│   └── calls.jsonl
├── result-mcp/
│   └── requests.jsonl
├── fake-backend/
│   ├── events.jsonl
│   └── prompt-provenance/
├── diagnostics/
│   ├── workflow.json
│   ├── stages.json
│   ├── summary.md
│   └── nodes/<node-id>/
└── temp/                        # 仅 --keep 时保留
```

`report.json` 包含：

- Scenario 和 selection；
- workflow result 与 node states；
- assertions 和 failures；
- Fake GitHub reviews/comments/calls；
- prompt provenance；
- diagnostics 路径。

`--keep` 保留隔离的 `RUNNER_TEMP` 树，便于检查 stageRoot、HOME、TMPDIR、IPC、Result MCP socket 和进程输出。默认运行在断言后移除临时树，但保留 `.artifacts/` 报告。

## 9. 断言边界

Harness 至少验证：

- run/publication status；
- executed/skipped node IDs；
- 所有 Agent result 经过真实 Result MCP；
- prompt provenance 与生产 prompt SHA-256；
- review 使用 `COMMENT`，`commit_id` 等于 snapshot head；
- 无 APPROVE、REQUEST_CHANGES、merge 或 branch write；
- Reviewer 重叠与 Normalizer join（并行场景）；
- workspace tool failures 不被隐藏；
- 子进程环境和 artifact 中没有 provider/GitHub credential；
- diagnostics 文件存在且可解析。

## 10. CI

`.github/workflows/managed-agent-tests.yml` 在 `ubuntu-24.04-firewall` 运行：

- `contracts`：确定性 workflow、Result MCP、diagnostics 和 Action 契约测试；
- `fake-e2e`：可写工作区基础测试、上述六个串行场景以及 `max=2/3` 并行场景。

CI 安装 Bubblewrap 和 ripgrep，并把 `.artifacts/local-e2e` 作为七天保留的 artifact 上传。

## 11. 常见问题

### `bwrap` 不可用

确认 WSL/Linux 启用了 user namespace，并安装 `bubblewrap`。

### `ENOTSUP` 或 Result MCP socket 启动失败

运行目录仍在 `/mnt/c` 或其他不支持 Unix socket 的文件系统。复制到 WSL ext4 后重跑。

### 使用 `--keep` 后清理失败

只读 snapshot 应由 `makeTreeRemovable` 解锁。若手工中断进程，可先检查 `.artifacts/local-e2e/<run>/temp` 的权限再清理；不要删除仍需要的诊断证据。

### Scenario 找不到 prompt

写入流程先查看 `write-flow-runner.ts` 的 case 映射。只读流程检查以下目录。

```text
test/e2e/prompts/<flow>/<case>/
```

默认每个 Agent node ID 各有一个 `.txt` 文件。使用 `reviewPrompts` 的用例复用 `one-finding` 的完整集合，并按配置替换 `review-correctness` 的 initial、resume 或 Judge 文件。
