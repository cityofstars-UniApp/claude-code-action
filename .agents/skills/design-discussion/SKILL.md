---
name: design-discussion
description: 在实现前进行结构化架构设计讨论：盘点现状、拆分连续决策、用具体例子和可选方案取得用户确认、维护设计文档与决议记录，并在最后做一致性整理和实现 backlog。仅用于设计、架构或方案选择，不用于直接编码。
---

# Design Discussion

把一个模糊的架构想法推进为可实施、内部一致、由用户明确确认的设计。讨论和实现是不同阶段。

## 使用时机

适用于：

- 用户要求讨论架构、方案、接口或重构方向；
- 需要比较多个设计选项；
- 用户要求先出 design、plan、decision log 或 implementation backlog；
- 已有设计之间存在冲突，需要统一。

不适用于：

- 普通 bug fix；
- 用户已经明确要求直接实现且没有待决设计问题；
- 纯代码 review。

## 硬边界

- 用户要求“讨论”或“设计”不等于授权修改代码、提交、push、开 PR 或操作 GitHub。
- 讨论阶段只做读取、分析，以及用户明确要求的设计文档更新。
- 用户说“开始”时，先看当前被要求开始的对象：如果上一条是“整理文档”，就只整理文档；如果没有明确提到实现，不写代码。
- 只有用户明确要求实现，才进入编码阶段。
- 不得把 assistant 的推荐项视为用户已确认。

## 工作流

### 1. 先建立基线

读取最少但足够的上下文：

- `AGENTS.md` 和仓库约束；
- 当前设计索引、TODO、相关专题文档；
- 对应实现和测试，确认文档与实际行为的差异；
- Git 状态，避免误在主 worktree 或错误分支操作。

先回答：

```text
现状是什么
哪些行为已经存在
哪些只是目标设计
哪些设计互相冲突
```

不要先写方案，再找证据。

### 2. 建立决策清单

把大问题拆成连续编号：

```text
D01 Workflow DSL
D02 State / Output
D03 Protocol
...
```

每项状态只能是：

```text
open
proposed
confirmed
deferred
superseded
```

维护一个 `TODO` 或 decision log。大项目使用：

```text
docs/design/README.md
docs/design/<topic>.md
DESIGN_DECISIONS.md 或 *_TODO.md
docs/history/2026-12-13-declarative-workflow/implementation-backlog.md
```

小项目只用一个设计文件，不要为了形式创建多份重复文档。

### 3. 用“例子 + 选项”让用户决策

有限选择不要问开放式问题。每次按以下形状：

```text
当前行为或问题

具体例子：
输入/事件/文件是什么
现在会发生什么

A（推荐）：效果、代价、风险
B：效果、代价、风险
C：效果、代价、风险

请选择 A/B/C
```

规则：

- 推荐项必须说明原因和 trade-off；
- 不把互相矛盾的选项放在同一题；
- 一次只问一个可独立决策的问题；相关小项可以分组，但用户要能逐项回答；
- 用户说“没懂”时，改用更具体的输入、输出和场景解释，不重复术语；
- 用户选择后，明确复述该决定；
- 如果新决定推翻旧文档，把旧方案标为 superseded，不偷偷保留两套 current behavior。

详细模板见 [decision-template.md](references/decision-template.md)。

### 4. 及时记录

只在用户要求记录、建立 design 或整理设计时写文件。记录时：

- 把已确认决定写入专题设计的 canonical 文件；
- 删除不再成立的 “待确认”；
- 保留简短 rejected/superseded 理由，避免以后重复讨论；
- 设计文档开头标记 `discussion` 或 `confirmed`；
- 不在同一文件同时保留互相冲突的 current 和 proposed 语义；
- 大项目维护一个 canonical `docs/design/README.md` 作为入口。

设计文档结构见 [design-doc-template.md](references/design-doc-template.md)。

### 5. 收口与一致性整理

所有决策都 confirmed 或 deferred 后，做一次只读审计：

- 搜索旧术语、旧 flow ID、旧 limits 和已删除方案；
- 确认每份文档的 authority 边界；
- 确认链接、status、TODO checkbox 和 implementation scope；
- 生成按独立 PR 拆分的实现 backlog：范围、依赖、测试、完成条件；
- 明确哪些能力是首版 non-goal；
- 运行仓库已有的文档格式、schema 和链接检查。

详细清单见 [consistency-checklist.md](references/consistency-checklist.md)。

## 文档质量规则

- 权威来源只保留一份；派生索引必须标明“派生”。
- 文档要写契约、状态机、失败策略和验收，不只写原则。
- 不记录大段聊天过程；记录决定、理由、接口和未覆盖项。
- 不在设计阶段虚构“已 hosted 验收”。
- 不把 implementation backlog 写成代码变更已完成。
- 不为每个设计题创建一个文件；按领域拆分。

## 完成条件

可以结束设计讨论，当且仅当：

- 所有问题都有明确状态；
- 用户确认过关键 trade-off；
- canonical design 与 TODO 不冲突；
- 实现 backlog 的依赖顺序可执行；
- 尚未实现的 hosted/runtime 能力被明确列 pending；
- 没有代码、Git 或外部副作用，除非用户另外明确授权。
