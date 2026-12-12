---
description: "The model-facing declarative workflow tool: compile a Plan JSON into a fixed interpreter (serial by default, opt-in parallel waves) and run it through ctx.workflowEngine."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-workflow-plan

English | [中文](README.zh.md)

## Summary

Submit a declarative Plan JSON to run ordered model tasks and return selected node results. Serial execution is the default; independent nodes may run in parallel waves when the profile explicitly opts in and authorises at least two distinct local model routes. Choose node types and fill their data slots instead of writing JavaScript. The registry supplies prompt templates and output schemas. The fixed `workflow_plan_generate` tool can produce a normalized Plan or expand a configured workflow template through the same compile path. Foreground calls wait for completion; background calls return a job id.

## Table of Contents

- [Use this package](#use-this-package)
- [Plan example](#plan-example)
- [Node types](#node-types)
- [Error handling](#error-handling)
- [Failure chain and manual fallback](#failure-chain)
- [Configuration](#configuration)
- [Parallel execution](#parallel-execution)
- [Team task board mirror](#team-task-board-mirror)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped bundles register it as `workflow_plan`. Submit a Plan JSON object; never submit JavaScript or a `script` field. The host validates the Plan, injects the registry-owned prompt templates and output schemas, compiles it into a fixed interpreter script, and starts one run through `ctx.workflowEngine`. The Plan's optional top-level `concurrency` selects the mode: `serial` (the default) runs nodes in array order, while `parallel` runs independent nodes wave by wave.

The fixed `workflow_plan_generate` tool is the generator path. It accepts a complete generated Plan, or a configured template selection when templates are available. Both forms dry-run through `validatePlan + compilePlan` and return normalized Plan JSON that can be passed unchanged to `workflow_plan`. Generation starts no workflow. The generator has no separate system-prompt section; its usage lives in the tool description.

<a id="plan-example"></a>
## Plan example

The following three-node Plan uses the registered default routes (`qwen3.5:4b` → `qwen3.5:9b` → `qwen3.5:4b`) and only v1 Plan fields. `provider` and `model` are omitted because the defaults already match the Stage A route.

```json
{
  "version": 1,
  "name": "stage-a-local-serial",
  "description": "Collect facts, pick one, then summarize it.",
  "nodes": [
    {
      "id": "step1_facts",
      "type": "facts.list",
      "version": 1,
      "phase": "Facts",
      "label": "Collect facts",
      "slots": { "topic": "the number seven" }
    },
    {
      "id": "step2_pick",
      "type": "verdict",
      "version": 1,
      "phase": "Pick",
      "label": "Pick one fact",
      "inputs": [{ "from": "step1_facts", "as": "facts" }]
    },
    {
      "id": "step3_summary",
      "type": "llm.text",
      "version": 1,
      "phase": "Summary",
      "label": "Summarize",
      "slots": { "instruction": "Write one short English summary of the selected fact." },
      "inputs": [{ "from": "step2_pick", "as": "pick" }, { "from": "step2_pick", "as": "why" }]
    }
  ],
  "emit": ["step3_summary"]
}
```

`inputs[].as` must name a field in the earlier node's output, not an arbitrary alias. `llm.text` consumes the `instruction` slot; its fixed template does not interpolate other bound fields. The example omits `concurrency`, so it runs serially. Add `"concurrency": "parallel"` only after enabling the opt-in described in [Parallel execution](#parallel-execution).

<a id="node-types"></a>
## Node types

| type | version | reads | output schema | default provider/model | default phase |
|---|---|---|---|---|---|
| `facts.list` | 1 | `slots.topic` | `{ facts: string[] }` | `ollama-local/qwen3.5:4b` | `Facts` |
| `verdict` | 1 | input `facts` | `{ pick: string, why: string }` | `ollama-local/qwen3.5:9b` | `Pick` |
| `llm.text` | 1 | `slots.instruction` | `{ text: string }` | `ollama-local/qwen3.5:4b` | `Summary` |

Prompt templates and output schemas live in `src/registry.ts`. A Plan node may not carry `promptTemplate`, `outputSchema`, `script`, or any other code field.

<a id="error-handling"></a>
## Error handling

- `invalid-plan`: a Plan shape error, such as wrong `version`, duplicate ids, unknown fields, self/later dependencies, a duplicate or invalid `as`, or an `emit` that does not name a node.
- `route-not-allowed`: an explicit `provider`/`model` pair that is not listed in the tool's `allowedModels`.
- `unknown-type`, `version-mismatch`, `not-ready`: the registry cannot resolve the node type/version, or the type is planned but not executable in v1.
- `parallel-not-allowed`: a `concurrency: "parallel"` Plan was submitted without the profile opt-in, without two distinct allowed model routes, or with an invalid `parallel.maxNodes`.
- Template failures use `template-node-missing` for missing fields or unavailable nodes, `template-version-conflict` for version/schema conflicts, `template-route-not-allowed` for unauthorised template routes, and `code-node-not-enabled` for `code/script/js` fields. Invalid configured templates fail before tool registration.
- Runtime errors use `CANCELLED` for cancellation and `RUN_FAILED` when the engine reports an error without a code; an engine-supplied error code is preserved. Guest-side failures include `Missing template input: <key>` and `child agent returned null`.

<a id="failure-chain"></a>
## Failure chain and manual fallback

Generation follows a fixed, explicit failure chain; v1 has no automatic model or prompt switching system.

1. **Full schema, one retry.** Call `workflow_plan_generate` with the full schema. If `validatePlan + compilePlan` rejects the returned Plan, retry once with the simplified schema: top-level `version/name/nodes/emit`, node `id/type/version`, missing node `version` resolved to `1`, missing `inputs` resolved to `[]`, and missing `emit` resolved to the last node id. The simplified schema still rejects `provider/model/onError/script` and raw schemas.
2. **Change model, human-operated.** If the simplified schema still fails, rerun the same prompt with a different local model such as `qwen3.5:9b`. The C1 commands and traces live in `stage-c-validation/`; no runtime code chooses a model automatically.
3. **Manual fallback.** If both generation attempts fail, use `stage-a-validation/b8.7-plan.json` as the human Plan template, edit it by hand, and submit it to `workflow_plan`. This remains the durable manual entry point.

`planned` types, code fields, placeholders, unsupported versions, and disallowed routes are rejected on every path; a placeholder node fails with `PLACEHOLDER_NOT_EXECUTABLE` and no step silently downgrades it into an executable node.

<a id="configuration"></a>
## Configuration

The plugin configuration controls the tool name, rendered result size, background calls, explicit model routes, reusable node and workflow data, and an optional Team task-board mirror.

| Field | Default | Meaning |
|---|---|---|
| `toolName` | `workflow_plan` | The model-facing tool name. |
| `maxResultChars` | `50000` | Character limit for rendered JSON; excess text is clipped with a notice. |
| `enableRunInBackground` | `true` | Expose background calls; disabled calls are also rejected. |
| `allowedModels` | `[]` | Additional explicit provider/model pairs; registry default routes remain available. |
| `nodeTemplates` | `[]` | Data-only templates supplied by the user profile and validated at load. |
| `workflowTemplates` | `[]` | Named data-only workflows supplied by the user profile, expanded and compiled at load. |
| `dataNodes` | `[]` | Profile-owned declarative definitions; default routes require `allowedModels` authorisation. |
| `codeNodes` | `[]` | Inert package/export identities and declared checksums; execution remains disabled in v1. |
| `parallel` | `{ enabled: false, maxNodes: 2 }` | Manual opt-in and wave cap for parallel concurrency; see [Parallel execution](#parallel-execution). |
| `teamTasks` | `{ enabled: false, writeResults: true }` | Optional Plan-to-Team-task mirror; see [Team task board mirror](#team-task-board-mirror). |

Each `nodeTemplates` entry has `name/type/version/slots`, optional `schema` matching the registry schema id, and optional `model: { provider, model }` authorised by `allowedModels`. Templates come from the user profile; bundles do not supply them, and the plugin reads no template files. `resolveNodeTemplate` selects a named entry; `applyNodeTemplate` requires a matching node type/version and copies default slots before applying the node's explicit slots. An overridden slot replaces the whole value, including objects and arrays. An explicit node route overrides the template route; compilation validates the final pair. Expanded nodes go through ordinary `compilePlan`; v1 Plan JSON has no template-reference field.

<a id="custom-nodes"></a>
### Custom nodes and code confirmation

A data definition has exactly `type/version/promptTemplate/outputSchema/defaultProvider/defaultModel/defaultPhase/status`. Put it in `dataNodes`, or once in a node template's `definition` with matching type/version. Define each custom type in one place; built-in and planned names and repeated types, including different versions, are rejected. Definitions belong to the profile and disappear with its registration scope; they never modify the global built-in registry.

`registerDataNodeTemplate` validates the shared object-rooted raw JSON Schema subset, rejects `minItems/maxItems` and code fields, and copies the schema. Both loading and compilation require the custom default provider/model pair in `allowedModels`; built-in defaults retain their existing behavior. Only `ready` definitions appear in the generator and can compile. Custom node versions may differ from the Plan's fixed `version: 1`. Plans contain only type/version, slots and bindings; prompts and raw schemas remain profile data. The [custom profile](tests/profiles/custom-nodes/cordis.yml) demonstrates an inline summary definition and its ordinary serial inputs.

Code metadata has exactly `{ type, version, coordinates: { package, export }, checksum, enabled: false }`. Coordinates accept a package name and export identifier, never a file path. The checksum is a declared 64-digit SHA256 hex fingerprint. `recordCodeNodeTemplate` compares metadata against an independently supplied expected checksum or an existing descriptor; it does not read implementation bytes, import a module, or prove that package contents match the declaration. Mismatches and version/type conflicts use `template-version-conflict`.

There is no code-enabling confirmation flow in v1: `enabled: true` fails validation, and every recorded code type fails compilation with `code-node-not-enabled` before the engine starts, regardless of version or checksum. A future release must separately design explicit confirmation and implementation verification before supporting activation; recording metadata is never confirmation.

<a id="parallel-execution"></a>
### Parallel execution

Serial is the default and is unchanged by this feature. A Plan may set `"concurrency": "parallel"` only when the profile enables `parallel.enabled: true` and `allowedModels` contains at least two distinct provider/model routes. The compiler computes dependency waves from `inputs[].from`: nodes with no earlier dependency form the first wave, and each later node joins the earliest wave after all of its dependencies. Waves run in order and nodes inside a wave run concurrently; `parallel.maxNodes` (default `2`) splits an oversized wave into consecutive chunks. `emit` always projects node results in the original Plan order regardless of execution mode.

Dependencies, `abort`/`skip`/`retry` policies, and failure propagation are identical in both modes. A failed node in a wave stops later waves; a skipped node writes `null` and lets its wave finish. Parallel never changes which results are returned, only when independent nodes start. The generator advertises `concurrency: "parallel"` and the tool description mentions parallel waves only after the same opt-in and route gate pass; otherwise it exposes only `serial`.

Enabling parallel is a manual decision: it does not probe VRAM at runtime. On a single 8 GB GPU the two shipped `qwen3.5:4b` and `qwen3.5:9b` models together exceed available memory, so the default remains serial. Only enable it after confirming the local models can coexist.

<a id="team-task-board-mirror"></a>
### Team task board mirror

`teamTasks` is an optional projection for watching a run on the Team task board; the Plan remains the only scheduling source. It is disabled by default. When disabled, tool behavior is unchanged from D6 and the Team service is not read. When enabled, the profile must load `agent-team` and Team mode must already be enabled for the calling agent; otherwise `workflow_plan` fails before compilation or engine start with an explicit context/unavailable error.

Before the engine starts, each validated Plan node becomes one Team task. `subject` is the stable node id, the bounded initial description is `<type> v<version> — <label/phase/id>`, `blockedBy` maps `inputs[].from` to earlier task ids, and `writeScopes` is empty. If task creation fails, already-created tasks are released on a best-effort basis and the engine never starts.

The board mirrors progress only. `workflow/agent-start` claims the matching task, `workflow/agent-end` completes it when the outcome is `completed`, and releases it on `failed` or `cancelled`. Foreground and background runs both release unfinished tasks when they end, including cancellation and failure. Lifecycle mutations use the last observed revision; failed mutations are logged as warnings and do not alter Plan execution. Repeated labels are disambiguated by node phase, and unresolved or ambiguous events are ignored.

When `teamTasks.writeResults` is true (the default), a successful run writes only emitted node results back into their task descriptions as bounded JSON. The effective limit is the smaller of `maxResultChars` and the board's 16384-character description limit. Result write-back failures are warnings only, and `writeResults: false` keeps progress mirroring without changing descriptions. This feature adds no Plan fields or generator fields and never lets the board choose node types, routes, prompts, or execution order.

<a id="workflow-templates"></a>
### Workflow templates

Each workflow has a unique `name`, ordered `nodes`, `{ from, to, as }` edges, and `emit` ids. Nodes may reference a matching node template by `template`. The plugin copies and validates all configured workflows before registering tools: missing templates, unavailable node versions, code fields, later/self dependencies, duplicate input aliases, and unauthorised routes fail at load. Templates remain profile data; bundles supply none.

For library-side template viewing and editing, `EditableWorkflowTemplate` may retain a `PlaceholderNode` with `placeholder: true` and the unresolved node's id/type/version, slots, and template reference. Its nodes, edges, and emit ids remain available for repair. These types do not validate untrusted JSON and are not accepted by profile `workflowTemplates`, template expansion, the generator, or Plan execution. Repair the reference and remove the marker before validating an ordinary `WorkflowTemplate`; nodes are never silently removed.

The [test profile](tests/profiles/templates/cordis.yml) shows a facts → choice → summary workflow. With that configuration, submit this generator call:

```json
{ "template": "facts-pick-summary" }
```

The generator advertises available names and accepts either this selection or a complete Plan. Mixing forms, adding fields to a selection, or choosing an unknown name is rejected. The result has `version: 1`, expanded nodes and inputs, and the template's emit projection; pass it unchanged as `workflow_plan`'s `plan`. Authorised template routes are preserved. Direct Plan generation keeps its existing field whitelist and does not permit explicit routes. With `workflowTemplates: []` and `dataNodes: []`, the generator retains its original schema and description.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-workflow-plan) lists the accepted fields. Background calls require a live jobs registry; see [background jobs](../../jobs/jobs/README.md).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The registry owns node definitions. The compiler validates Plan fields and earlier-node dependencies, resolves routes, and supplies data to the fixed interpreter. The tool owns foreground cancellation, disposal, and the optional Team-board mirror, and registers background work with the jobs service; the workflow engine owns execution.

| File | Responsibility |
|---|---|
| [Registry](src/registry.ts) | Node types, prompt templates, output schemas, and route defaults. |
| [Compiler](src/compile.ts) | Plan validation and resolved interpreter data. |
| [Templates](src/templates.ts) | Node defaults and resolution; workflow template validation and named expansion. |
| [Generator](src/generator.ts) | Exclusive template selection, normalized Plan output, and compiler dry-run. |
| [Team tasks](src/team-tasks.ts) | Pure node-to-task projection, event label resolution, and bounded result descriptions. |
| [Interpreter](src/interpreter.ts) | Serial or wave-parallel agent calls, failure policies, and emitted results. |
| [Plugin entry](src/index.ts) | Tool registration, result rendering, and run lifecycle. |

`templates.ts` also defines the data-only `WorkflowTemplate` authoring type with `name/nodes/edges/emit`. Nodes reuse Plan fields except `inputs` and may name a matching `NodeTemplate` through `template`; edges use `{ from, to, as }`, where `as` names a source output field. Nodes remain in serial execution order, and `emit` selects node results.

`validateWorkflowTemplate` checks Plan node fields, positive integer versions, unique ids, existing edge endpoints and emit ids, and identifier syntax for `as`. It rejects unknown workflow, node, and edge fields, and `code/script/js` at those levels and in slot maps, then returns copies of the node records, slot maps, edges, and emit array. Failures use the frozen `TemplateError` codes, include the workflow name when available, and retain a Plan validation failure as `cause`. This is structural validation: registry entries, named node templates, route permissions, serial dependency order, and source output fields remain unresolved.

`resolveWorkflowTemplate` expands defaults and edges while preserving node, binding, and emit order. `buildPlanFromTemplate` adds the v1 version and applies ordinary structural validation, including serial dependencies. Resolution failures preserve `TemplateError` codes and causes; node failures identify the workflow name, node id, and type/version. The generator and profile loader use the same compiler to check final routes and supply registry-owned prompts and schemas; execution uses the existing fixed interpreter.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Workflow subsystem](../../../docs/subsystems/workflow.md) — shared run and result definitions.
- [Workflow engine](../workflow-ptc/README.md) — execution and resource limits.
- [Subagent tool](../../subagent/tool-subagent/README.md) — individual delegations.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

Only `workflow_plan` has a registered prompt section telling the model when to choose the Plan tool. `<toolName>` is replaced by the configured name. `workflow_plan_generate` deliberately has no separate section; its behavior is carried in the tool description, so generation guidance does not add another always-on prefix.

##### Workflow guidance

```markdown
Use the <toolName> tool for serial multi-step work that the user explicitly asks to run as a workflow. Submit a Plan JSON object, never JavaScript or a `script` field; the tool description documents the allowed node types and fields. For one or two delegations, prefer plain subagent calls.
```

#### Token effect

A small fixed guidance cost is added to each request while the section is active.

#### KV Cache effect

The section is prefix-stable while the configured name and registration scope stay unchanged; activation, disposal, or renaming can change the reusable prefix.

### Tool schema

#### What the model sees

The generated [`workflow_plan` and `workflow_plan_generate` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-workflow-plan) document Plan fields, available node types, and the generator's whitelist. `toolName` can rename the execution tool, and `enableRunInBackground` controls whether the background flag is exposed. The optional `teamTasks` profile setting is not part of either tool schema, so it adds no model-facing Plan field or generator alternative; it only changes task-board side effects. The `workflow_plan` description always mentions the optional `concurrency` field and serial default; the generator description adds a parallel-availability sentence, `Parallel concurrency is enabled in this profile: independent nodes may use \`concurrency:"parallel"\`.` or `Parallel concurrency is unavailable in this profile: omit \`concurrency\` or use \`"serial"\`.`, chosen by the `parallel` opt-in and route gate. Configured workflows add an exclusive `{ "template": "<name>" }` alternative and append the following description text, where `<namesJson>` is the JSON array of configured names:

##### Template selection guidance

```markdown
Available workflow templates: <namesJson>. Select one by submitting only {"template":"<name>"}; the tool expands it into a v1 Plan and checks it through the same compiler. Submit a complete Plan when choosing no template; do not combine the two forms.
```

#### Token effect

The tool description and schema add a fixed cost to requests where the tool is visible. Configured template names and the selection alternative add tokens in proportion to their number and name lengths. Custom ready types, versions, and prompt variables add schema and description tokens; planned types and code descriptors remain absent from the model schema. The `teamTasks` profile setting adds no model-visible tool-schema tokens.

#### KV Cache effect

The schema is prefix-stable while configuration and visibility stay unchanged; changes to either can reduce prefix reuse.

### Tool-call history and result

#### What the model sees

The submitted Plan remains in the tool call. Foreground success renders `workflow plan "<name>" completed (<count> agent<optional-s>).` followed by `Return value:` and JSON for the emitted nodes; clipping adds `… [truncated: <omitted> more characters]`. Background acceptance renders `workflow plan "<name>" started in the background as job <jobId>.`; the jobs service delivers the completion result. Failures produce an error result. A generator call records its direct Plan or template selection and returns the full normalized Plan as JSON. The selection and expanded result are reconstructable from the Session log; generating a Plan starts no child agents.

#### Token effect

Plan and result tokens remain in history until compaction; `maxResultChars` caps the execution tool's rendered JSON, and child-model tokens are separate from the parent's context. Template selection reduces call-argument size but adds the expanded Plan to the generator result; that result is not clipped by `maxResultChars`.

#### KV Cache effect

Tool calls and results append after the reusable request prefix; each call contributes new data-dependent content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The available node definitions and interpreter limit the workflows this tool can express.

- v1 executes nodes serially in array order by default; parallel waves are opt-in and require two distinct allowed local routes, while branching and custom node code remain unavailable.
- The optional Team task board mirrors progress and emitted results only; it cannot choose node types, routes, prompts, dependencies, or execution order.
- `onError: retry` allows one retry after an ordinary child failure; fatal engine failures still terminate the run.
- Rendered JSON is clipped at `maxResultChars`; the tool supplies no retrieval handle for omitted text.
- Default routes require the registered local models; deployments must allow any explicitly requested replacement provider/model pair.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
