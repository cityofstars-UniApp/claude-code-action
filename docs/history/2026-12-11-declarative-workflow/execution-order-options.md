# AGENT WORKFLOW EXECUTION ORDER: ALL-WHEN MODEL

> Status: historical analysis. The ALL-WHEN model was selected and is now canonical in [README.md](../../design/README.md) and [workflow-compilation.md](../../design/workflow/compiler.md). This file preserves the option analysis only.
>
> Decision: workflow YAML has no authored `dependsOn`; the compiler derives dependencies from `when`, data inputs, and node-status conditions.

## 1. Selected model

Execution dependencies are derived from four sources:

```text
1. result refs inside when
2. nodeStatus refs inside when
3. result refs in context.results and reduce.inputs
4. result refs in publish.input
```

The union becomes the compiler-generated dependency graph:

```ts
interface WorkflowNodePlan {
  id: string;
  dependencies: readonly string[];
  when?: CompiledCondition;
}
```

There is no author-facing `dependsOn` field.

The workflow author describes:

- what data a node consumes;
- what business condition activates it;
- which terminal node statuses permit a control handoff.

The compiler then produces:

- a DAG of dependencies;
- a deterministic topological order;
- the activation condition for each node;
- a graph that can be rendered for review.

`when` is therefore both an activation predicate and a source of control dependencies. It is not an execution sequence by itself; an edge exists only when `when` references a result or node status.

## 2. Why all-when still has a derivable topology

`when` gives the graph an explicit control surface without requiring an additional ordering field.

Example:

```yaml
- meta:
    id: router
    type: agent
    outputs:
      selection:
        contract: review-selection@1
        canonical: true
  agent:
    agentName: router
    prompt: review-router
    modelRole: main
    context:
      scopes: [head, diff]
    tools: [read, glob, grep]

- meta:
    id: review-security
    type: agent
    when:
      ref: results.router.selection.security
      equals: true
    outputs:
      findings:
        contract: review-candidates@1
        canonical: true
  agent:
    agentName: security
    prompt: review-security
    modelRole: main
    context:
      scopes: [head, diff]
    tools: [read, glob, grep]

- meta:
    id: normalize-candidates
    type: reduce
    outputs:
      candidates:
        contract: normalized-candidates@1
        canonical: true
  reduce:
    handler: review-normalizer
    inputs:
      candidates:
        - results.review-correctness.findings
        - results.review-security.findings
        - results.review-tests.findings

- meta:
    id: final-audit
    type: publish
    when:
      nodeStatus:
        node: normalize-candidates
        in: [succeeded, skipped]
    outputs:
      audit:
        contract: workflow-audit@1
        canonical: true
```

The compiler derives:

| Node                   | Derived dependencies                     |
| ---------------------- | ---------------------------------------- |
| `router`               | none                                     |
| `review-security`      | `router` from the `when` result ref      |
| `normalize-candidates` | the three listed Specialist outputs      |
| `final-audit`          | `normalize-candidates` from `nodeStatus` |

The graph is still explicit after compilation:

```text
router
  └── review-security

review-correctness review-security     +--> normalize-candidates --> final-audit
review-tests       /
```

Topological sorting is deterministic:

1. Extract every result ref and node-status ref from each node.
2. Add data refs from Context, reduce inputs, and publish inputs.
3. Deduplicate edges by source node while preserving dependency requirements.
4. Validate nodes, outputs, self-dependencies, and cycles.
5. Topologically sort the resulting DAG.
6. Use YAML declaration order only as a tie-breaker among ready nodes.
7. Wait until every dependency is terminal.
8. Evaluate `when`.
9. Run the node when the condition is true; otherwise mark it `skipped`.

## 3. Dependency and activation semantics

### Succeeded and skipped

Both statuses satisfy a normal dependency:

```text
succeeded -> dependency complete
skipped   -> dependency complete
failed    -> workflow fail-fast
cancelled -> workflow cancelled
pending/running -> continue waiting
```

A skipped node has no business output. A downstream node may still run if:

- it does not consume that output; or
- its input is a result-ref list and the skipped value resolves to `null`; or
- its `when` explicitly handles the node status.

### `when` result refs

A result ref creates a data/control edge:

```yaml
when:
  ref: results.router.selection.security
  equals: true
```

This waits for `router` and evaluates one field from `selection.json`.

The result is not mounted into the Agent Context merely because it appears in `when`.

### `when.nodeStatus`

A node-status ref creates a control edge without exposing `meta.json`:

```yaml
when:
  nodeStatus:
    node: publish-review
    in: [succeeded, skipped]
```

For a true pure barrier, `[succeeded, skipped]` is the equivalent of the former:

```yaml
dependsOn: [publish-review]
```

To run only when a node was skipped:

```yaml
when:
  nodeStatus:
    node: review-security
    equals: skipped
```

`nodeStatus` reads only a narrow Host-owned status field. It does not expose the rest of `meta.json`.

### Missing `when`

If a node has no `when`:

```text
activationCondition = true
```

Its data-input refs still create dependencies. If it has no data refs either, it is a root node and may run first.

## 4. Control-only nodes require a status condition

A node with neither data refs nor status refs is a root by definition.

For example, this does **not** mean "run after publish":

```yaml
- meta:
    id: telemetry
    type: publish
```

To derive that edge, write:

```yaml
- meta:
    id: telemetry
    type: publish
    when:
      nodeStatus:
        node: publish-review
        in: [succeeded, skipped]
```

This is the main cost of the all-when model: every pure control relationship must be stated through `nodeStatus` in `when`. The benefit is one dependency source and one graph model.

## 5. Static condition dependency extraction

The compiler extracts refs from every AST branch, not only the branch likely to evaluate true.

For example:

```yaml
when:
  any:
    - nodeStatus:
        node: review-security
        in: [succeeded]
    - nodeStatus:
        node: review-tests
        in: [succeeded]
```

Both `review-security` and `review-tests` become dependencies. The scheduler waits for both to reach a terminal state before evaluating the `any` AST.

This conservative rule provides:

- stable scheduling;
- complete graph visualization;
- deterministic replay;
- no execution-order race based on which branch happens to resolve first.

Early short-circuit scheduling can be considered later, but is not part of the first model.

## 6. Comparison with authored `dependsOn`

The earlier explicit-dependency model remains useful as a comparison:

| Concern                      | Authored `dependsOn`      | Selected all-when model                   |
| ---------------------------- | ------------------------- | ----------------------------------------- |
| Pure data dependency         | implicit from result refs | implicit from result refs                 |
| Pure control dependency      | `dependsOn`               | `nodeStatus` in `when`                    |
| Dependency graph             | compiler union            | compiler union                            |
| Topological sort             | derivable                 | derivable                                 |
| Status-specific dispatch     | separate `when`           | same `when` AST                           |
| Duplicate declaration risk   | possible                  | lower                                     |
| Number of ordering concepts  | two                       | one                                       |
| Control-only readability     | concise                   | more verbose                              |
| Graph visibility from source | direct                    | depends on generated graph                |
| Risk of accidental roots     | lower                     | higher when status condition is forgotten |

The selected model removes the second authoring concept but requires compiler-generated dependency visualization to remain understandable.

## 7. What Unreal Material Graph suggests

Epic describes the Material Editor as a node graph whose Expressions and Functions connect into the Main Material Node. The compiler reports missing or wrongly typed required inputs, and graph organization tools such as reroutes keep the data network readable.

Relevant principles:

1. Material expressions are predominantly pure data transformations.
2. The final material output defines the demanded expression graph.
3. Data flows from inputs through wires toward downstream consumers.
4. Disconnected branches do not affect the final material.
5. Required inputs and types are checked during compilation.

Lessons for agent workflows:

- Pure reducers, projections, and derived outputs fit result-ref-driven dependencies.
- The compiler should derive edges from actual consumption.
- The visual graph remains necessary even when order is not authored.
- Missing outputs and incompatible contracts should fail at compile time where possible.

Limit of the analogy:

Agent nodes are not all pure. They can call models, consume time and cost, write diagnostics, and publish GitHub side effects. Material-style data flow alone cannot express a control-only ordering barrier.

## 8. What Niagara suggests

Epic describes Niagara as a hybrid of graph and stack paradigms:

- Modules use a graph-like model.
- Emitters and Systems use stack-based containers.
- Particle simulation flows from the top of the stack to the bottom.
- Modules run in explicit groups and lifecycle stages.
- Namespace rules decide which data a stage can read or write.
- Spawn, Update, Event, and Simulation Stages separate meaningful execution phases.

Relevant principles:

1. Explicit stage and stack order matter for mutable state.
2. Data namespaces constrain which stage can read or write data.
3. Execution order and data visibility are separate concerns.
4. Events create ordered handoffs between stages.
5. GPU parallelism happens across particles inside a stage; it does not remove module or stage ordering.

Lessons for the all-when model:

- Stateful or side-effecting steps still need a control edge.
- `nodeStatus` is the graph-level equivalent of a Niagara stage/event handoff.
- Result refs describe what data is needed; status refs describe when a phase may advance.
- GPU-style parallelism is not assumed in the first implementation; the scheduler remains serial and deterministic.

## 9. Impact on the current multi-review workflow

The current fixed pipeline can remove authored `dependsOn` entirely:

```text
Router
  -> seven explicit Specialists
  -> normalize-candidates
  -> judge
  -> compile-review-report
  -> publish-review
```

Dependency sources:

- Router is a root and has no upstream node.
- Each Specialist has a `when` result ref to `router.selection.<role>`.
- Normalizer has result-ref list inputs for the selected Specialist findings.
- Judge has a Context result ref to the Normalizer output.
- Report Compiler consumes the Judge report.
- Publisher consumes the compiled report.

No current normal-path node is control-only. `dependsOn` would duplicate dependencies already present in `when` or data inputs.

Future nodes such as cleanup, transport fallback, skipped-result handling, audit-only barriers, and failure notification will need a `nodeStatus` condition.

## 10. Open decisions

1. Should the compiler warn when a node has neither an input ref nor a `when` ref but appears after another node in declaration order?
2. Should a generated dependency graph be mandatory in docs or diagnostics?
3. How should a visually explicit control-only barrier be presented without reintroducing `dependsOn` as a separate DSL concept?
4. Should `when` be split internally into `activationCondition` and `waitConditions` even though both are authored under the same field?
5. How should a `skipped` dependency be rendered in the graph when there is no business output file?

## 11. Sources

- Epic Games, Key Concepts in Niagara Effects for Unreal Engine: graph/module model, emitter/system stack model, top-to-bottom execution, groups, lifecycle stages, and namespaces.
  - https://dev.epicgames.com/documentation/en-us/unreal-engine/key-concepts-in-niagara-effects-for-unreal-engine
- Epic Games, Unreal Engine Material Editor User Guide: Material Expressions and Functions connected to the Main Material Node, required input compilation errors, downstream propagation, and graph compilation.
  - https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-material-editor-user-guide
- Epic Games, Organizing a Material Graph: node connections, reroutes, named reroutes, and explicit data-flow terminology.
  - https://dev.epicgames.com/documentation/en-us/unreal-engine/organizing-a-material-graph-in-unreal-engine
