---
description: "面向模型的声明式工作流工具：把 Plan JSON 编译为固定解释器（默认串行、可选并行波次），并通过 ctx.workflowEngine 运行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-workflow-plan

[English](README.md) | 中文

## 概述

提交声明式 Plan JSON，按顺序执行模型任务并返回选定节点的结果。默认串行执行；当 profile 显式开启并授权至少两条不同的本地模型路由时，独立节点可按并行波次执行。选择节点类型并填写数据槽位，无需编写 JavaScript。注册表提供提示词模板和输出 schema。固定的 `workflow_plan_generate` 工具可沿同一编译路径生成规范化 Plan 或展开已配置的工作流模板。前台调用等待完成；后台调用返回 job id。

## 目录

- [使用本包](#use-this-package)
- [Plan 示例](#plan-example)
- [节点类型](#node-types)
- [错误处理](#error-handling)
- [失败链与人工后备](#failure-chain)
- [配置](#configuration)
- [并行执行](#parallel-execution)
- [任务板镜像](#team-task-board-mirror)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

随发行装配注册为 `workflow_plan`。调用时提交 Plan JSON 对象，不要提交 JavaScript 或 `script` 字段。宿主会校验 Plan、注入注册表持有的提示词模板与输出 schema，将其编译为固定解释器脚本，并通过 `ctx.workflowEngine` 启动一次运行。Plan 顶层可选的 `concurrency` 选择执行模式：`serial`（默认）按数组顺序运行节点，`parallel` 按波次并发运行独立节点。

固定的 `workflow_plan_generate` 工具是生成器入口。它接受完整的生成 Plan，或在模板可用时接受已配置模板的选择。两种形式都经 `validatePlan + compilePlan` 干跑，返回可原样交给 `workflow_plan` 的规范化 Plan JSON。生成过程不会启动工作流。生成器没有独立的 system-prompt 段；用法写在工具描述中。

<a id="plan-example"></a>
## Plan 示例

下面的三节点 Plan 使用已注册的默认路由（`qwen3.5:4b` → `qwen3.5:9b` → `qwen3.5:4b`），且只包含 v1 Plan 字段。这里省略 `provider` 与 `model`，因为默认值已经与阶段 A 的路由一致。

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

`inputs[].as` 必须指向前序节点输出中的字段名，不能是任意别名。`llm.text` 消费 `instruction` 槽位；其固定模板不会插值其他已绑定字段。示例未设置 `concurrency`，因此串行运行。只有按[并行执行](#parallel-execution)开启 opt-in 后，才可加入 `"concurrency": "parallel"`。

<a id="node-types"></a>
## 节点类型

| type | version | reads | output schema | default provider/model | default phase |
|---|---|---|---|---|---|
| `facts.list` | 1 | `slots.topic` | `{ facts: string[] }` | `ollama-local/qwen3.5:4b` | `Facts` |
| `verdict` | 1 | 输入 `facts` | `{ pick: string, why: string }` | `ollama-local/qwen3.5:9b` | `Pick` |
| `llm.text` | 1 | `slots.instruction` | `{ text: string }` | `ollama-local/qwen3.5:4b` | `Summary` |

提示词模板与输出 schema 位于 `src/registry.ts`。Plan 节点不得携带 `promptTemplate`、`outputSchema`、`script` 或任何其他代码字段。

<a id="error-handling"></a>
## 错误处理

- `invalid-plan`：Plan 形状错误，例如 `version` 不正确、id 重复、未知字段、自引用或后序引用、`as` 重复或非法，以及 `emit` 未指向节点。
- `route-not-allowed`：显式的 `provider`/`model` 组合不在工具的 `allowedModels` 中。
- `unknown-type`、`version-mismatch`、`not-ready`：注册表无法解析节点类型/版本，或该类型已规划但 v1 不可执行。
- `parallel-not-allowed`：提交 `concurrency: "parallel"` 时未开启 profile opt-in、未授权两条不同的模型路由，或 `parallel.maxNodes` 非法。
- 模板失败使用 `template-node-missing` 表示缺少字段或节点不可用，`template-version-conflict` 表示版本/schema 冲突，`template-route-not-allowed` 表示模板路由未授权，`code-node-not-enabled` 表示含有 `code/script/js` 字段。配置中的非法模板会在工具注册前失败。
- 运行时错误在取消时使用 `CANCELLED`，在引擎报错但没有错误码时使用 `RUN_FAILED`；引擎给出的错误码会被保留。guest 侧失败还包括 `Missing template input: <key>` 与 `child agent returned null`。

<a id="failure-chain"></a>
## 失败链与人工后备

生成遵循固定、显式的失败链；v1 没有自动切换模型或提示词的系统。

1. **完整 schema，重试一次。** 用完整 schema 调用 `workflow_plan_generate`。若 `validatePlan + compilePlan` 拒绝返回的 Plan，则用简化 schema 重试一次：顶层只保留 `version/name/nodes/emit`，节点只保留 `id/type/version`；节点缺 `version` 时补 `1`，缺 `inputs` 时补 `[]`，缺 `emit` 时补最后一个节点 id。简化 schema 仍拒绝 `provider/model/onError/script` 与原始 schema。
2. **换模型，人工操作。** 若简化 schema 仍失败，用另一个本地模型（例如 `qwen3.5:9b`）重跑同一提示词。C1 命令与轨迹保存在 `stage-c-validation/`；运行时代码不会自动选择模型。
3. **人工后备。** 若两次生成都失败，以 `stage-a-validation/b8.7-plan.json` 作为人工 Plan 模板，手工编辑后提交给 `workflow_plan`。该入口长期保留。

`planned` 类型、代码字段、占位节点、不支持的版本与不允许的路由在每条路径上都会被拒绝；占位节点会触发 `PLACEHOLDER_NOT_EXECUTABLE`，任何一步都不会静默降级为可执行节点。

<a id="configuration"></a>
## 配置

插件配置控制工具名称、渲染结果大小、后台调用、显式模型路由、可复用节点及工作流数据，以及可选的 Team 任务板镜像。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `toolName` | `workflow_plan` | 面向模型的工具名称。 |
| `maxResultChars` | `50000` | 渲染 JSON 的字符上限；超出部分会被截断并附提示。 |
| `enableRunInBackground` | `true` | 暴露后台调用；禁用后也会拒绝这类调用。 |
| `allowedModels` | `[]` | 额外允许的显式 provider/model 组合；注册表默认路由仍然可用。 |
| `nodeTemplates` | `[]` | 由用户 profile 提供、在加载时校验的数据模板。 |
| `workflowTemplates` | `[]` | 由用户 profile 提供、在加载时展开并编译的具名数据工作流。 |
| `dataNodes` | `[]` | profile 内的数据化节点定义；默认路由必须获得 `allowedModels` 授权。 |
| `codeNodes` | `[]` | 只保存包名、导出名和声明的 checksum；v1 始终禁用执行。 |
| `parallel` | `{ enabled: false, maxNodes: 2 }` | 并行并发的手动 opt-in 与波次上限；见[并行执行](#parallel-execution)。 |
| `teamTasks` | `{ enabled: false, writeResults: true }` | 可选的 Plan→Team 任务镜像；见[任务板镜像](#team-task-board-mirror)。 |

每个 `nodeTemplates` 条目包含 `name/type/version/slots`，可选 `schema` 必须匹配注册表 schema id，可选 `model: { provider, model }` 必须获得 `allowedModels` 授权。模板来自用户 profile；bundle 不提供模板，插件不读取模板文件。`resolveNodeTemplate` 按名称选择条目；`applyNodeTemplate` 要求节点类型/版本匹配，先复制默认 slots，再应用节点的显式 slots。被覆盖的 slot 会整值替换，包括对象和数组。节点的显式路由覆盖模板路由，编译器校验最终组合。展开后的节点通过普通 `compilePlan` 编译；v1 Plan JSON 没有模板引用字段。

<a id="custom-nodes"></a>
### 自定义节点与代码确认

数据化定义严格包含 `type/version/promptTemplate/outputSchema/defaultProvider/defaultModel/defaultPhase/status`。可放入 `dataNodes`，或只在一个节点模板的 `definition` 中内嵌，且 type/version 必须匹配。每种自定义类型只定义一次；内置及 planned 名称、重复类型（包括不同版本）均拒绝。定义属于 profile，随其注册作用域卸载，不修改全局内置注册表。

`registerDataNodeTemplate` 校验共享的对象根 raw JSON Schema 子集，拒绝 `minItems/maxItems` 和代码字段，并复制 schema。加载及编译时，自定义默认 provider/model 组合都必须列入 `allowedModels`；内置默认路由沿用原有行为。只有 `ready` 定义进入生成器并允许编译。自定义节点版本可以不同于 Plan 固定的 `version: 1`。Plan 只携带 type/version、slots 和绑定；提示词及原始 schema 保留在 profile 数据中。[自定义测试 profile](tests/profiles/custom-nodes/cordis.yml) 展示内嵌汇总定义和普通串行输入。

代码元数据严格包含 `{ type, version, coordinates: { package, export }, checksum, enabled: false }`。coordinates 只接受包名和导出标识符，拒绝文件路径。checksum 是声明的 64 位 SHA256 十六进制指纹。`recordCodeNodeTemplate` 将元数据与独立提供的预期 checksum 或已有描述符比较；它不读取实现字节、不导入模块，也不证明包内容与声明一致。checksum 不匹配及版本/类型冲突使用 `template-version-conflict`。

v1 没有启用代码的确认流程：`enabled: true` 在校验时拒绝；所有已记录的代码类型在引擎启动前均以 `code-node-not-enabled` 拒绝编译，不受版本或 checksum 影响。未来版本必须另外设计显式确认与实现校验，才可支持激活；记录元数据不代表确认。

<a id="parallel-execution"></a>
### 并行执行

默认串行行为不受该特性影响。只有当 profile 开启 `parallel.enabled: true`，且 `allowedModels` 包含至少两条不同的 provider/model 路由时，Plan 才可设置 `"concurrency": "parallel"`。编译器依据 `inputs[].from` 计算依赖波次：无前序依赖的节点进入第一波，后续节点进入其所有依赖完成后的最早一波。波次顺序执行，波内节点并发；`parallel.maxNodes`（默认 `2`）会把超大的波拆成连续的块。无论执行模式如何，`emit` 始终按 Plan 原顺序投影节点结果。

两种模式的依赖关系、`abort`/`skip`/`retry` 策略与失败传播完全一致。一波内节点失败会阻止后续波次；被跳过的节点写入 `null`，其所在波次继续执行。并行只改变独立节点的启动时机，不改变返回结果。生成器仅在相同的 opt-in 与路由门槛通过后，才会暴露 `concurrency: "parallel"`，工具描述也才会提到并行波次；否则只暴露 `serial`。

开启并行是人工决定：运行时不探测显存。在单张 8 GB GPU 上，随发行提供的 `qwen3.5:4b` 与 `qwen3.5:9b` 合计超出可用显存，因此默认保持串行。只有确认本地模型可共存后才应开启。

<a id="team-task-board-mirror"></a>
### 任务板镜像

`teamTasks` 是用于在 Team 任务板上观察运行的可选投影；Plan 仍是唯一调度源。该配置默认关闭。关闭时工具行为与 D6 一致，且不读取 Team 服务。启用时，profile 必须加载 `agent-team`，且调用方 agent 已处于 Team 模式；否则 `workflow_plan` 会在编译或启动引擎前失败，并给出明确的上下文/不可用错误。

引擎启动前，每个通过校验的 Plan 节点会创建一个 Team 任务：`subject` 是稳定的节点 id，初始描述是受界的 `<type> v<version> — <label/phase/id>` 文本，`blockedBy` 将 `inputs[].from` 映射到更早的任务 id，`writeScopes` 为空。若任务创建失败，已创建的任务会尽力释放，且引擎不会启动。

任务板只镜像进度。`workflow/agent-start` 认领匹配任务；`workflow/agent-end` 在 `completed` 时完成任务，在 `failed` 或 `cancelled` 时释放任务。前台和后台运行结束时都会释放仍未完成的任务，包括取消与失败路径。生命周期变更使用最近一次观察到的 revision；变更失败只记告警，不改变 Plan 执行。重复 label 通过节点 phase 消歧，无法匹配或有歧义的事件会被忽略。

`teamTasks.writeResults` 默认为 true；成功运行后，只把 emit 节点的结果以受界 JSON 写回对应任务描述。有效上限取 `maxResultChars` 与任务板 16384 字符描述上限的较小值。结果回写失败只记告警；`writeResults: false` 可保留进度镜像但不改描述。该特性不新增 Plan 字段或生成器字段，也绝不允许任务板决定节点类型、路由、提示词或执行顺序。

<a id="workflow-templates"></a>
### 工作流模板

每个工作流包含唯一的 `name`、有序 `nodes`、`{ from, to, as }` 连线和 `emit` id。节点可通过 `template` 引用类型/版本匹配的节点模板。插件在注册工具前复制并校验所有工作流：缺失模板、不可用节点版本、代码字段、后序/自身依赖、重复输入别名及未授权路由都会在加载时失败。模板仍是 profile 数据，bundle 不提供默认模板。

在库侧的模板查看与编辑中，`EditableWorkflowTemplate` 可保留带有 `placeholder: true` 的 `PlaceholderNode`，保存未解析节点的 id/type/version、slots 和模板引用。节点、连线及 emit id 均保留，供后续修复。这些类型不校验不可信 JSON，也不接受用于 profile 的 `workflowTemplates`、模板展开、生成器或 Plan 执行。修复引用并移除标记后，再校验普通 `WorkflowTemplate`；不会静默删除节点。

[测试 profile](tests/profiles/templates/cordis.yml) 展示事实 → 选择 → 汇总工作流。使用该配置时，提交以下生成器调用：

```json
{ "template": "facts-pick-summary" }
```

生成器列出可用名称，接受上述选择或完整 Plan。混合两种形式、向选择添加字段或选择未知名称都会被拒绝。结果包含 `version: 1`、展开后的节点与 inputs，以及模板的 emit 投影；将它原样作为 `workflow_plan` 的 `plan` 传入。获得授权的模板路由会保留。直接生成 Plan 沿用既有字段白名单，仍不允许显式路由。`workflowTemplates: []` 且 `dataNodes: []` 时，生成器保留原有 schema 和描述。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-workflow-plan)列出所有接受的字段。后台调用需要可用的任务注册表；参见[后台任务](../../jobs/jobs/README.zh.md)。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

注册表持有节点定义。编译器校验 Plan 字段及前序节点依赖，解析路由，并向固定解释器提供数据。工具负责前台取消、资源释放及可选的 Team 任务板镜像，将后台工作注册到任务服务；工作流引擎负责执行。

| 文件 | 职责 |
|---|---|
| [注册表](src/registry.ts) | 节点类型、提示词模板、输出 schema 和路由默认值。 |
| [编译器](src/compile.ts) | Plan 校验和解析后的解释器数据。 |
| [模板](src/templates.ts) | 节点默认值与解析；工作流模板校验和按名称展开。 |
| [生成器](src/generator.ts) | 互斥模板选择、规范化 Plan 输出和编译器干跑。 |
| [团队任务](src/team-tasks.ts) | 节点到任务规格的纯映射、事件 label 解析和受界结果描述。 |
| [解释器](src/interpreter.ts) | 串行或按波次并行的 agent（智能体）调用、失败策略和输出结果。 |
| [插件入口](src/index.ts) | 工具注册、结果渲染和运行生命周期。 |

`templates.ts` 还定义只含数据的 `WorkflowTemplate` 编写类型，字段为 `name/nodes/edges/emit`。节点复用除 `inputs` 外的 Plan 字段，可通过 `template` 指定 type/version 匹配的 `NodeTemplate`；连线使用 `{ from, to, as }`，其中 `as` 指定源节点的输出字段。节点保持串行执行顺序，`emit` 选择返回的节点结果。

`validateWorkflowTemplate` 检查 Plan 节点字段、正整数版本、id 唯一性、连线两端与 emit id 是否存在，以及 `as` 的标识符语法。它拒绝工作流、节点和连线的未知字段，并在这些层级及 slots 映射中拒绝 `code/script/js`，再返回节点记录、slots 映射、连线和 emit 数组的副本。失败沿用冻结的 `TemplateError` code，模板名可用时会包含在错误中，并将 Plan 校验失败保留为 `cause`。这是结构校验：注册表条目、具名节点模板、路由权限、串行依赖顺序和源输出字段仍待解析。

`resolveWorkflowTemplate` 展开默认值和连线，并保持节点、绑定及 emit 顺序。`buildPlanFromTemplate` 添加 v1 版本，执行普通结构校验，包括串行依赖。解析失败保留 `TemplateError` code 与 cause；节点错误包含工作流名、节点 id 和 type/version。生成器和 profile 加载器使用同一编译器检查最终路由并提供注册表持有的提示词和 schema；执行仍使用已有固定解释器。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [工作流子系统](../../../docs/subsystems/workflow.zh.md) — 共享运行和结果定义。
- [工作流引擎](../workflow-ptc/README.zh.md) — 执行与资源限制。
- [subagent 工具](../../subagent/tool-subagent/README.zh.md) — 单次委派。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到什么

只有 `workflow_plan` 注册了提示词段，用于告知模型何时选择 Plan 工具。`<toolName>` 会被替换为配置的名称。`workflow_plan_generate` 刻意没有独立提示词段；其行为写在工具描述中，因此生成指引不会增加另一个常驻前缀。

##### 工作流指引

```markdown
Use the <toolName> tool for serial multi-step work that the user explicitly asks to run as a workflow. Submit a Plan JSON object, never JavaScript or a `script` field; the tool description documents the allowed node types and fields. For one or two delegations, prefer plain subagent calls.
```

#### Token 影响

提示词段激活时，每次请求增加一小段固定指引的 token 成本。

#### KV Cache 影响

配置名称与注册作用域不变时，该段保持前缀稳定；激活、卸载或重命名可能改变可复用前缀。

### 工具 schema

#### 模型看到什么

生成的 [`workflow_plan` 与 `workflow_plan_generate` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-workflow-plan)说明 Plan 字段、可用节点类型和生成器白名单。`toolName` 可重命名执行工具，`enableRunInBackground` 控制是否暴露后台标志。可选的 `teamTasks` profile 设置不属于任一工具 schema，因此不会增加面向模型的 Plan 字段或生成器选择项；它只改变任务板副作用。`workflow_plan` 描述始终提及可选的 `concurrency` 字段与串行默认；生成器描述会附加一句并行可用性说明：`Parallel concurrency is enabled in this profile: independent nodes may use \`concurrency:"parallel"\`.` 或 `Parallel concurrency is unavailable in this profile: omit \`concurrency\` or use \`"serial"\`.`，由 `parallel` opt-in 与路由门槛决定。配置工作流后，生成器 schema 增加互斥的 `{ "template": "<name>" }` 形式，并在描述中附加以下文本，其中 `<namesJson>` 是配置名称的 JSON 数组：

##### 模板选择指引

```markdown
Available workflow templates: <namesJson>. Select one by submitting only {"template":"<name>"}; the tool expands it into a v1 Plan and checks it through the same compiler. Submit a complete Plan when choosing no template; do not combine the two forms.
```

#### Token 影响

工具可见的请求会增加工具描述与 schema 的固定成本。配置的模板名称和选择形式会增加 token，成本随名称数量和长度增长。自定义 ready 类型、版本和提示词变量会增加 schema 与描述的 token；planned 类型和代码描述符不会进入模型 schema。`teamTasks` profile 设置不增加模型可见的工具 schema token。

#### KV Cache 影响

配置和可见性不变时，schema 保持前缀稳定；其中任一变化都可能减少前缀复用。

### 工具调用历史与结果

#### 模型看到什么

提交的 Plan 保留在工具调用中。前台成功渲染为 `workflow plan "<name>" completed (<count> agent<optional-s>).`，后接 `Return value:` 和输出节点的 JSON；截断时附加 `… [truncated: <omitted> more characters]`。后台受理渲染为 `workflow plan "<name>" started in the background as job <jobId>.`；任务服务交付完成结果。失败会产生错误结果。生成器调用记录直接 Plan 或模板选择，并以 JSON 返回完整的规范化 Plan。选择与展开结果都可从 Session 日志重建；生成 Plan 不会启动子 agent。

#### Token 影响

Plan 与结果 token 保留到上下文压缩（context compaction）；`maxResultChars` 限制执行工具的渲染 JSON，子模型 token 与父 agent 上下文分别计算。模板选择缩小调用参数，但生成器结果会加入展开后的 Plan；该结果不受 `maxResultChars` 截断。

#### KV Cache 影响

工具调用与结果追加在可复用请求前缀之后；每次调用增加依赖数据的新内容。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

可用节点定义和解释器限制了本工具能够表达的工作流。

- v1 默认按数组顺序串行执行节点；并行波次为 opt-in，需两条不同的已授权本地路由；分支和自定义节点代码仍不可用。
- 可选的 Team 任务板只镜像进度与 emit 结果，不能决定节点类型、路由、提示词、依赖或执行顺序。
- `onError: retry` 在普通 subagent 失败后允许重试一次；引擎致命失败仍然终止运行。
- 渲染 JSON 在 `maxResultChars` 处截断；工具不提供用于获取省略文本的检索句柄。
- 默认路由需要注册的本地模型；部署必须允许任何显式指定的替代 provider/model 组合。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
