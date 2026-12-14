---
name: mastermind
description: 以严格串行方式编排用户确认的 GitHub Issue 批次：中控先分析当前 Issue 列表，向用户建议带具体例子的范围与顺序并确认 thread 模型，随后用一次性实现 thread、隔离只读审核、当前 head 验证和中控独占的合并决策完成每个 Issue。仅用于明确的多 Issue mastermind 执行。
---

# Mastermind

本 skill 只负责多 Issue 的中控调度。核对与决策发生在中控；实现和审核只负责隔离上下文，不能接管顺序、批准或合并权。

```ts
// ============================================================================
// 主控制流
// ============================================================================

async function runMastermind(input: {
  initialGoal?: string;          // 用户可能只给主题或范围，不要求给出最终顺序
  preferredScope?: IssueId[];
  preferredOrder?: IssueId[];
  preferredModel?: ModelId;
}): Promise<void> {
  // 启动前不能创建 worktree/thread，不能编辑代码，也不能修改 GitHub。
  await assertNoImplementationSideEffects();

  // --------------------------------------------------------------------------
  // 1. 先分析当前项目的 Issue 列表，提出这一批次的建议
  // --------------------------------------------------------------------------
  const issueInventory = await inspectCurrentProjectIssueList({
    includeBodies: true,
    includeComments: true,
    includeLabels: true,
    includeLinksToPRs: true,
  });

  const workspaceState = await inspectRepositoryState({
    currentCode: true,
    openPRs: true,
    existingWorktrees: true,
    existingIssueBranches: true,
  });

  let proposal = await proposeBatch({
    inventory: issueInventory,
    workspaceState,
    initialGoal: input.initialGoal,
    preferredScope: input.preferredScope,
    preferredOrder: input.preferredOrder,

    // 每个候选 Issue 必须形成对用户可理解的具体说明，不能只复述标题。
    requiredPerIssueExample: {
      currentProblem: string;   // 例如：启动失败时 diagnostic_dir 丢失
      afterFix: string;         // 例如：会发布 host.log、summary 和 diagnostics output
    },

    // 顺序由中控根据实际改动评估，而不是机械按 Issue 编号。
    orderingCriteria: [
      "先处理会阻塞其他 Issue 的前置依赖",
      "先处理被后续改动复用的基础模块",
      "优先处理共享文件和高冲突区域的先导改动",
      "对可能已被后续代码解决的 Issue，先做证据审计",
    ],
  });

  // --------------------------------------------------------------------------
  // 2. 向用户展示建议，并同时确认 implementation thread 模型
  // --------------------------------------------------------------------------
  let approval: BatchApproval;

  while (true) {
    approval = await askUserToApproveBatch({
      issueScope: proposal.issueScope,
      order: proposal.orderedIssues,
      rationaleByIssue: proposal.rationaleByIssue,
      concreteExampleByIssue: proposal.concreteExampleByIssue,
      orderingConflicts: proposal.orderingConflicts,

      // 必须查询当前真实可用模型，不能从 controller 模型或历史 thread 推断。
      availableThreadModels: await listAvailableImplementationModels(),
      suggestedThreadModel: input.preferredModel,

      request: [
        "请确认这一批次包含哪些 Issue、执行顺序，以及 implementation thread 使用哪个模型。",
        "如需调整，请明确说明；调整后会重新给出建议并再次确认。",
      ].join("\n"),
    });

    // 用户没有明确同意范围、顺序和模型时，不能开始工作。
    if (approval.approved && isFiniteIssueList(approval.order) && isExplicitModel(approval.threadModel)) {
      break;
    }

    proposal = await reviseBatchProposal(proposal, {
      feedback: approval.feedback ?? "用户尚未批准范围、顺序或模型",
      requestedScope: approval.requestedScope,
      requestedOrder: approval.requestedOrder,
      requestedModel: approval.requestedModel,
    });
  }

  // 中控直接在当前对话上下文中保存已批准范围、顺序、模型和实时进度。

  // --------------------------------------------------------------------------
  // 3. 严格串行处理每个 Issue
  // --------------------------------------------------------------------------
  for (const issue of approval.order) {
    await assertApprovedScopeOrderAndModelInConversationContext(issue);
    await assertPreviousIssueFullyFinalizedBeforeNext(issue);

    // 每个 Issue 都从最新 origin/codex 开始。
    await fetchAndPruneOrigin("codex");
    const baselineSha = await recordOriginCodexSha();

    await assertIssueStillNeedsWorkOrPrepareEvidenceAudit(issue);
    await assertNoConflictingTaskBranchOrWorktree(issue);

    // 每个 Issue 使用全新的实现 thread，模型必须是用户批准的那个。
    const implementationThread = await createNewImplementationThread({
      model: approval.threadModel,
      issueId: issue.id,
      phase: "plan-only",
      initialPrompt: planOnlyPrompt(issue, baselineSha),
    });

    // ------------------------------------------------------------------------
    // 3.1 方案阶段：实现 thread 只能调研，不能改代码
    // ------------------------------------------------------------------------
    let plan = await waitForPlanOnlyResponse(implementationThread);

    while (true) {
      const planReview = await spawnDisposableReadOnlyReviewer({
        inputs: {
          issueSummary: await summarizeIssueForReview(issue),
          plan,
          relevantFileLocations: plan.fileLocations,
        },
        requiredOutput: {
          findings: "P0/P1/P2",
          evidence: "concrete file/line or command evidence",
        },
      });

      await closeReviewer(planReview); // reviewer 用完立即关闭

      if (approvesPlan(plan, planReview)) {
        break;
      }

      await sendMessageToThread(
        implementationThread,
        planCorrectionPrompt(planReview.requiredChanges),
      );
      plan = await waitForPlanOnlyResponse(implementationThread);
    }

    // ------------------------------------------------------------------------
    // 3.2 实现与 PR：只允许处理当前 Issue
    // ------------------------------------------------------------------------
    await sendMessageToThread(
      implementationThread,
      implementationPrompt({
        issue,
        approvedPlan: plan,
        requirements: [
          "逻辑独立的 commit",
          "先跑 focused，再跑完整 Windows 门禁和必要 WSL 门禁",
          "WSL 环境问题先在 origin/codex baseline 复现，不能随意判为本 PR 之外",
          "门禁通过后 push",
          "创建 base=codex 的 draft PR",
          "遵循 canonical dsh-pr-description skill",
          "PR 必须包含 Fixes #N、真实测试结果、风险和 AI Usage",
          "不得 merge",
        ],
      }),
    );

    let pr = await waitForImplementationThreadToReportPR(implementationThread);

    // ------------------------------------------------------------------------
    // 3.3 当前 head 审核、返修、final gate
    // ------------------------------------------------------------------------
    while (true) {
      // 新 head push 后，旧 head 的检查、自动 review 和审核证据全部失效。
      await waitForRequiredChecksOnExactHead(pr.number, pr.currentHeadSha);
      await waitForAutomaticPRReviewOnExactHead(pr.number, pr.currentHeadSha);

      // 特殊情形：若 workflow 只监听 opened，不会自然覆盖新 head，
      // 不得把旧 head review 冒充当前 head 验收；必须按仓库既有做法补足证据，
      // 或明确记录自动 review 不可用并依赖后续独立只读审核。

      const audit = await spawnDisposableReadOnlyReviewer({
        inputs: {
          issueAcceptanceCriteria: issue.acceptanceCriteria,
          prNumber: pr.number,
          exactHeadSha: pr.currentHeadSha,
          completeDiff: await getCompletePRDiff(pr.number),
          testEvidence: pr.testEvidence,
          checkEvidence: await getExactHeadCheckEvidence(pr.number, pr.currentHeadSha),
          automaticReviewFindings: await getAutomaticReviewFindings(pr.number, pr.currentHeadSha),
          securityBoundaries: issue.securityBoundaries,
        },
        requiredOutput: {
          findings: "P0/P1/P2 only",
          evidence: "file/line or command evidence",
        },
      });

      await closeReviewer(audit); // 不得把 reviewer 留到下一阶段

      if (!controllerAcceptsAudit(audit)) {
        await sendMessageToThread(
          implementationThread,
          findingCorrectionPrompt(audit.requiredChanges),
        );
        pr = await waitForNewHeadAndFreshGateEvidence(implementationThread, pr);
        continue;
      }

      // 修复完成后，使用不同的只读 reviewer 做最终把关。
      const finalGate = await spawnDisposableReadOnlyReviewer({
        purpose: "final gate",
        inputs: {
          issueAcceptanceCriteria: issue.acceptanceCriteria,
          prNumber: pr.number,
          exactHeadSha: pr.currentHeadSha,
          completeDiff: await getCompletePRDiff(pr.number),
          exactHeadChecks: await getExactHeadCheckEvidence(pr.number, pr.currentHeadSha),
          unresolvedReviewThreads: await getUnresolvedReviewThreads(pr.number),
          testEvidence: pr.testEvidence,
        },
        requiredOutput: {
          findings: "P0/P1/P2",
          decision: "GO | NO-GO",
        },
      });

      await closeReviewer(finalGate);

      if (controllerAuthorizesMerge(finalGate)) {
        break;
      }

      await sendMessageToThread(
        implementationThread,
        finalGateCorrectionPrompt(finalGate.requiredChanges),
      );
      pr = await waitForNewHeadAndFreshGateEvidence(implementationThread, pr);
    }

    // ------------------------------------------------------------------------
    // 3.4 合并、关闭、清理、同步；全部成功后才能开始下一个 Issue
    // ------------------------------------------------------------------------
    await sendMessageToThread(
      implementationThread,
      finalizeWithCanonicalRebasePRSkill(issue),
    );

    pr = await waitForCurrentHeadChecksAfterPotentialRebase(pr);
    await waitForMergedPR(pr.number);
    await waitForIssueClosedByFixesKeyword(issue.number);
    await waitForRemoteAndLocalBranchDeletion(issue);
    await waitForWorktreeRemoval(issue);
    await syncLocalCodexToLatestOrigin();

    // 不能因为 PR 已 merge 就提前进入下一个 Issue；清理和同步也必须完成。
    await assertPreviousIssueFullyFinalizedBeforeNext(issue);
  }

  // --------------------------------------------------------------------------
  // 4. 全项目完成审计
  // --------------------------------------------------------------------------
  await verifyEveryApprovedIssueClosedAndPRMerged();
  await verifyNoTaskBranchesOrWorktreesRemain();
  await verifyLocalCodexEqualsOriginCodex();
  await verifyDeferredAcceptanceAndFollowUpsAreRecorded();
}
```

```text
执行时不可放宽的规则：

1. 用户批准范围、顺序和 thread 模型前，不创建 worktree/thread，不编辑代码，不操作 GitHub。
2. 每个建议 Issue 必须向用户举一个具体例子，说明当前问题和修复后的实际结果。
3. 同一时间只能有一个 active Issue。
4. 每个 Issue 使用全新的 implementation thread；不得复用到下一个 Issue。
5. 方案阶段禁止代码和 GitHub mutation；中控批准后才能实现。
6. 每个 reviewer 必须严格只读，返回后立即关闭，不得嵌套 subagent。
7. 新 head 后，旧 head 的 checks、自动 review 和审核证据失效。
8. 合并决策只能由中控做；实现 thread 和 reviewer 都没有合并权。
9. 当前 Issue 的 PR、Issue、branch、worktree、codex 同步全部完成后，才能进入下一项。
10. 本地 gates、fixture 和 skipped jobs 不得描述成 hosted acceptance。
```
