/**
 * The model-facing `workflow_plan` tool: compile a declarative Plan into the
 * fixed serial interpreter and run it through `ctx.workflowEngine`. The model
 * never supplies JavaScript. The tool owns the schema and run lifecycle;
 * compile/auth checks fail before the engine starts.
 * @module @deepseek-ai/dsh-tool-workflow-plan
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JobId, JobOutcome, JobToolCall } from '@deepseek-ai/dsh-jobs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { WorkflowError } from '@deepseek-ai/dsh-workflow'
import type { WorkflowAgentEndInfo, WorkflowAgentInfo, WorkflowResult, WorkflowRun, WorkflowRunInfo } from '@deepseek-ai/dsh-workflow'
import { CompileError, compilePlan, validatePlan } from './compile.ts'
import type { CompiledPlan, ParallelConfig } from './compile.ts'
import { RegistryError, listGeneratorNodeTypes, type NodeTypeDefinition } from './registry.ts'
import { validateNodeTemplate, validateWorkflowTemplate, buildPlanFromTemplate, registerDataNodeTemplate, recordCodeNodeTemplate, TemplateError } from './templates.ts'
import type { NodeTemplate, WorkflowTemplate, DataNodeTemplate, CodeNodeDescriptor } from './templates.ts'
import { buildTemplateGeneratorSchema, buildTemplateGeneratorOutputSchema, generatePlan } from './generator.ts'
import type { TeamTaskConfig, TeamTaskSpec } from './team-tasks.ts'
import { buildTeamTasks, nodeForAgentLabel, resultDescription } from './team-tasks.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    workflow_plan: 'workflow_plan'
  }
}

export const name = 'tool-workflow-plan'
export const inject = ['tools', 'workflowEngine', 'systemPrompt']

/** Configure the registered Plan tool, rendered result limit, background calls, and explicit model routes. */
export interface Config {
  /** The model-facing tool name to register (default `workflow_plan`). */
  toolName?: string
  /** Rendered-result ceiling, in characters: a longer JSON value is truncated with a notice (default 50000). */
  maxResultChars?: number
  /** Expose `run_in_background` (default true); disabled calls are also rejected. A background run needs a live `ctx.jobs` registry. */
  enableRunInBackground?: boolean
  /** Authorised explicit Plan routes and custom defaults; empty permits only built-in registry defaults. */
  allowedModels?: Array<{
    /** Provider id of an explicitly allowed model route. */
    provider: string
    /** Model id of an explicitly allowed model route. */
    model: string
  }>
  /** Data-only node templates supplied by the user profile; validated at load, default `[]`. */
  nodeTemplates?: NodeTemplate[]
  /** Data-only workflows supplied by the user profile; expanded and compiled at load, default `[]`. */
  workflowTemplates?: WorkflowTemplate[]
  /** Declarative custom definitions; defaults are authorised at load and each compilation, default `[]`. */
  dataNodes?: DataNodeTemplate[]
  /** Inert package/export descriptors; v1 refuses execution, default `[]`. */
  codeNodes?: CodeNodeDescriptor[]
  /** Manual parallel opt-in and wave cap; parallel also needs two distinct allowed routes, default disabled. */
  parallel?: ParallelConfig
  /** Optional Team task-board mirror; disabled by default so D6 behavior is unchanged. */
  teamTasks?: {
    /** Mirror each Plan node as a Team task and track its lifecycle, default false. */
    enabled?: boolean
    /** Write emitted node results back into task descriptions, default true. */
    writeResults?: boolean
  }
}

const configSchema: z<Config> = z.object({
  toolName: z.string().default('workflow_plan'),
  maxResultChars: z.natural().min(1).default(50_000),
  enableRunInBackground: z.boolean().default(true),
  allowedModels: z.array(z.object({
    provider: z.string().min(1).required(),
    model: z.string().min(1).required(),
  })).default([]),
  nodeTemplates: z.array(z.any<NodeTemplate>()).default([]),
  workflowTemplates: z.array(z.any<WorkflowTemplate>()).default([]),
  dataNodes: z.array(z.any<DataNodeTemplate>()).default([]),
  codeNodes: z.array(z.any<CodeNodeDescriptor>()).default([]),
  parallel: z.object({
    enabled: z.boolean().default(false),
    maxNodes: z.natural().min(1).default(2),
  }).default({}),
  teamTasks: z.object({
    enabled: z.boolean().default(false),
    writeResults: z.boolean().default(true),
  }).default({}),
})

export const Config: z<Config> = z.transform(configSchema, (config) => {
  const resolved = config as ResolvedConfig
  const definitions = new Map<string, NodeTypeDefinition>()
  const descriptors = new Map<string, CodeNodeDescriptor>()
  for (const node of resolved.dataNodes) registerDataNodeTemplate(node, definitions, resolved)
  for (const template of resolved.nodeTemplates) {
    const raw: unknown = template
    if (typeof raw === 'object' && raw !== null && 'definition' in raw && raw.definition !== undefined) {
      registerDataNodeTemplate(raw.definition, definitions, resolved)
    }
  }
  for (const descriptor of resolved.codeNodes) recordCodeNodeTemplate(descriptor, descriptors)
  for (const descriptor of descriptors.values()) {
    if (definitions.has(descriptor.type)) throw new TemplateError(`code node "${descriptor.type}" conflicts with a data definition`, 'template-version-conflict')
  }
  const scoped = { ...resolved, dataNodes: [...definitions.values()], codeNodes: [...descriptors.values()] }
  const nodeTemplates = resolved.nodeTemplates.map(template => validateNodeTemplate(template, scoped))
  const workflowTemplates = resolved.workflowTemplates.map(template => validateWorkflowTemplate(template))
  for (const template of workflowTemplates) {
    compilePlan(buildPlanFromTemplate(template.name, workflowTemplates, nodeTemplates, scoped), scoped)
  }
  return {
    ...scoped,
    nodeTemplates,
    workflowTemplates,
  }
}, true).default({})

type ResolvedConfig = Required<Omit<Config, 'teamTasks'>> & { readonly teamTasks: TeamTaskConfig }

/** Decide whether generators may advertise parallel; mirrors the compiler's explicit opt-in and route gate. */
function parallelAvailable(config: ResolvedConfig): boolean {
  if (config.parallel.enabled !== true) return false
  const routes = new Set(config.allowedModels.map(route => `${route.provider}/${route.model}`))
  return routes.size >= 2
}

/** Minimal view of a mirrored Team task returned by create/update calls. */
interface TeamTaskViewLike {
  /** Durable task identity. */
  readonly id: string
  /** Revision after the mutation. */
  readonly revision: number
}

/** Structural create request; write scopes stay empty for model nodes. */
interface CreateTeamTaskRequestLike {
  readonly subject: string
  readonly description: string
  readonly blockedBy: readonly string[]
  readonly writeScopes: readonly string[]
}

/** Structural CAS mutation request shared by lifecycle and cleanup paths. */
interface UpdateTeamTaskRequestLike {
  readonly taskId: string
  readonly expectedRevision: number
  readonly action: 'claim' | 'release' | 'complete' | 'edit'
  readonly description?: string
}

/** Structural view of the optional Team service; avoids a hard package dependency. */
interface TeamServiceLike {
  /** Read the Team selection shared by the caller's subagent tree. */
  isEnabled(caller: Agent): boolean
  /** Create one pending task in the caller's Team. */
  createTask(caller: Agent, request: CreateTeamTaskRequestLike, signal?: AbortSignal): Promise<TeamTaskViewLike>
  /** Compare-and-set one task mutation. */
  updateTask(caller: Agent, request: UpdateTeamTaskRequestLike, signal?: AbortSignal): Promise<TeamTaskViewLike>
}

/** Mutable per-run binding state; only this tool observes it. */
interface TeamTaskState {
  /** Plan node id used as the stable task subject. */
  readonly nodeId: string
  /** Team task identity returned by createTask. */
  readonly taskId: string
  /** Latest revision; every CAS update replaces it with the returned view. */
  revision: number
  /** Local lifecycle mirror, independent of the board's durable status. */
  status: 'pending' | 'in_progress' | 'completed' | 'released'
}

/** One run's private Team-board projection consumed by lifecycle listeners. */
interface TeamRunMirror {
  readonly service: TeamServiceLike
  readonly specs: readonly TeamTaskSpec[]
  readonly states: Map<string, TeamTaskState>
}

/**
 * Check the optional Team-board mirror before starting any workflow run.
 * @param ctx - Plugin context; `agentTeams` is read lazily and stays optional.
 * @param caller - Calling Agent whose Team selection owns mirrored tasks.
 * @param config - Resolved `teamTasks` configuration.
 * @returns True when the mirror is enabled and usable, false when it is disabled.
 * @throws ToolContextUnavailableError when enabled without the service or Team mode.
 */
export function teamTasksAvailable(ctx: Context, caller: Agent, config: TeamTaskConfig): boolean {
  if (!config.enabled) return false
  const teams = ctx.get('agentTeams') as TeamServiceLike | undefined
  if (teams === undefined) {
    throw new ToolContextUnavailableError('workflow_plan teamTasks requires the agentTeams service; load agent-team or disable teamTasks')
  }
  if (!teams.isEnabled(caller)) {
    throw new ToolContextUnavailableError('workflow_plan teamTasks requires Team mode enabled for the calling agent')
  }
  return true
}

/** Apply one best-effort CAS mutation and advance the local lifecycle mirror. */
async function mutateTeamState(
  service: TeamServiceLike,
  caller: Agent,
  state: TeamTaskState,
  action: UpdateTeamTaskRequestLike['action'],
  warn: (message: string) => void,
  description?: string,
): Promise<void> {
  try {
    const view = await service.updateTask(caller, {
      taskId: state.taskId,
      expectedRevision: state.revision,
      action,
      ...(description === undefined ? {} : { description }),
    })
    state.revision = view.revision
    if (action === 'claim') state.status = 'in_progress'
    else if (action === 'complete') state.status = 'completed'
    else if (action === 'release') state.status = 'released'
  } catch (error) {
    warn(`workflow_plan team task ${state.nodeId} ${action} failed: ${String(error)}`)
  }
}

/** Best-effort release of every Task still owned or pending in one run. */
async function releaseTeamStates(
  service: TeamServiceLike,
  caller: Agent,
  states: ReadonlyMap<string, TeamTaskState>,
  warn: (message: string) => void,
): Promise<void> {
  for (const state of states.values()) {
    if (state.status !== 'pending' && state.status !== 'in_progress') continue
    await mutateTeamState(service, caller, state, 'release', warn)
  }
}

/** Mirror one run's agent lifecycle onto its Team tasks; returns a disposer. */
function attachTeamListeners(
  ctx: Context,
  mirror: TeamRunMirror,
  caller: Agent,
  runId: WorkflowRunInfo['id'],
): () => void {
  const warn = (message: string): void => { ctx.logger.warn(message) }
  const onStart = (info: WorkflowRunInfo, agent: WorkflowAgentInfo): void => {
    if (info.id !== runId) return
    const spec = nodeForAgentLabel(mirror.specs, agent.label, agent.phase)
    if (spec === undefined) return
    const state = mirror.states.get(spec.nodeId)
    /* v8 ignore next -- specs and their bindings are created in the same loop */
    if (state === undefined) return
    if (state.status !== 'pending') return
    void mutateTeamState(mirror.service, caller, state, 'claim', warn)
  }
  const onEnd = (info: WorkflowRunInfo, agent: WorkflowAgentEndInfo): void => {
    if (info.id !== runId) return
    const spec = nodeForAgentLabel(mirror.specs, agent.label, agent.phase)
    if (spec === undefined) return
    const state = mirror.states.get(spec.nodeId)
    /* v8 ignore next -- specs and their bindings are created in the same loop */
    if (state === undefined) return
    if (state.status === 'completed' || state.status === 'released') return
    void mutateTeamState(mirror.service, caller, state, agent.outcome === 'completed' ? 'complete' : 'release', warn)
  }
  const disposeStart = ctx.on('workflow/agent-start', onStart)
  const disposeEnd = ctx.on('workflow/agent-end', onEnd)
  return () => {
    disposeStart()
    disposeEnd()
  }
}

/**
 * Create all mirrored Team tasks before the workflow engine is started.
 * @param ctx - Plugin context supplying the optional Team service and logger.
 * @param caller - Calling Agent that owns the Team tasks.
 * @param plan - Untrusted Plan argument already compiled by this tool.
 * @param config - Resolved tool configuration.
 * @param signal - Cancellation signal forwarded to task creation.
 * @returns The run's private mirror, or undefined when `teamTasks` is disabled.
 */
async function createTeamMirror(
  ctx: Context,
  caller: Agent,
  plan: unknown,
  config: ResolvedConfig,
  signal: AbortSignal,
): Promise<TeamRunMirror | undefined> {
  if (!config.teamTasks.enabled) return undefined
  const service = ctx.get('agentTeams') as TeamServiceLike
  const validated = validatePlan(plan, config)
  const specs = buildTeamTasks(validated, validated.emit)
  const states = new Map<string, TeamTaskState>()
  const mirror: TeamRunMirror = { service, specs, states }
  const warn = (message: string): void => { ctx.logger.warn(message) }
  try {
    for (const spec of specs) {
      const view = await service.createTask(caller, {
        subject: spec.subject,
        description: spec.description,
        blockedBy: spec.blockedBy.map((id) => {
          const blocker = states.get(id)
          /* v8 ignore next 2 -- validatePlan guarantees an earlier, already-created dependency */
          if (blocker === undefined) throw new ToolContextUnavailableError(`workflow_plan task dependency ${id} was not created`)
          return blocker.taskId
        }),
        writeScopes: [],
      }, signal)
      states.set(spec.nodeId, {
        nodeId: spec.nodeId,
        taskId: view.id,
        revision: view.revision,
        status: 'pending',
      })
    }
  } catch (error) {
    await releaseTeamStates(service, caller, states, warn)
    throw error
  }
  return mirror
}

/** Write only emitted node results back into their task descriptions. */
async function writeTeamResults(
  mirror: TeamRunMirror,
  caller: Agent,
  value: unknown,
  maxResultChars: number,
  warn: (message: string) => void,
): Promise<void> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const emitted = value as Record<string, unknown>
  for (const spec of mirror.specs) {
    if (!spec.emit) continue
    const state = mirror.states.get(spec.nodeId)
    /* v8 ignore next -- specs and their bindings are created in the same loop */
    if (state === undefined) continue
    if (!Object.hasOwn(emitted, spec.nodeId)) continue
    await mutateTeamState(mirror.service, caller, state, 'edit', warn, resultDescription(emitted[spec.nodeId], maxResultChars))
  }
}

interface PlanToolArgs {
  plan: unknown
  run_in_background?: boolean
}

const DESCRIPTION = `Run a workflow by submitting a declarative Plan JSON object. Do not write JavaScript and do not submit a \`script\` field: the tool compiles your Plan into a fixed interpreter. Serial execution is the default; parallel waves are available only when the profile explicitly enables them.

Plan fields:
- \`version\`: fixed \`1\`.
- \`name\`: short workflow name; \`description\`: optional one-line purpose.
- \`concurrency\`: optional \`serial\` (default) or \`parallel\`; \`parallel\` runs independent nodes wave by wave and still waits for \`inputs\` dependencies. It requires profile opt-in with at least two distinct allowed model routes.
- \`nodes\`: ordered array; serial mode runs one node at a time in array order.
- Each node has \`id\`, \`type\`, \`version\`, optional \`slots\`, \`inputs\`, \`onError\`, \`phase\`, \`label\`, \`provider\`, \`model\`.
- \`inputs\`: \`{ "from": "<earlier node id>", "as": "<template variable>" }\`. Only earlier nodes may be referenced.
- \`onError\`: \`abort\` (default), \`skip\`, or \`retry\`.
- \`emit\`: array of node ids to return.

Available node types are \`facts.list\` v1, \`verdict\` v1 and \`llm.text\` v1. Prompt templates and output schemas come from the registry; never put raw schemas, prompt templates or code inside a node. Explicit \`provider\`/\`model\` routes are rejected unless the tool config allows them.`

const GENERATOR_TOOL_NAME = 'workflow_plan_generate'
const GENERATOR_DESCRIPTION = 'Generate one declarative workflow Plan JSON object for workflow_plan. Return only the Plan object matching the parameter schema: version, name, optional concurrency, nodes, emit. Choose node types from the schema enum and fill the required slots; do not write JavaScript and never include a `script` field. Use `concurrency:"parallel"` only when the profile has explicitly enabled parallel with at least two distinct allowed model routes; otherwise omit it or use `"serial"`. The registry supplies prompt templates, output schemas, and model routes. The returned Plan is normalized and can be passed unchanged to workflow_plan.'

function planName(plan: unknown): string {
  if (typeof plan === 'object' && plan !== null && 'name' in plan) {
    const value = (plan as { name?: unknown }).name
    if (typeof value === 'string' && value.length > 0) return value
  }
  return 'plan'
}

function presentCall(args: PlanToolArgs): ToolCallView {
  return {
    card: 'generic',
    title: `workflow_plan: ${planName(args.plan)}`,
    rawInput: JSON.stringify(args.plan),
  }
}

function presentResult(_args: PlanToolArgs, _result: { content: ContentBlock[]; isError: boolean }): ToolResultView {
  return { card: 'generic' }
}

function stopReasonError(result: WorkflowResult): WorkflowError | undefined {
  switch (result.stopReason) {
    case 'completed':
      return undefined
    case 'cancelled':
      return new WorkflowError(`workflow plan run was cancelled${result.error !== undefined ? ` (${result.error})` : ''}`, 'CANCELLED')
    case 'error':
      return new WorkflowError(`workflow plan run failed: ${result.error ?? 'unknown error'}`, result.errorCode ?? 'RUN_FAILED')
    /* v8 ignore start -- closed union; a future variant fails loudly */
    default:
      return new WorkflowError(`workflow plan run ended abnormally (${String(result.stopReason satisfies never)})`, 'RUN_FAILED')
    /* v8 ignore stop */
  }
}

function renderResult(name: string, agentsStarted: number, value: JsonValue, maxChars: number): string {
  const rendered = JSON.stringify(value, null, 2)
  const clipped = rendered.length > maxChars
    ? `${rendered.slice(0, maxChars)}\n… [truncated: ${rendered.length - maxChars} more characters]`
    : rendered
  return `workflow plan "${name}" completed (${agentsStarted} agent${agentsStarted === 1 ? '' : 's'}).\nReturn value:\n${clipped}`
}

function jobOutcomeOf(result: WorkflowResult, name: string, maxChars: number): JobOutcome {
  switch (result.stopReason) {
    case 'completed':
      return {
        status: 'completed',
        detail: `${result.agentsStarted} agent${result.agentsStarted === 1 ? '' : 's'}`,
        result: renderResult(name, result.agentsStarted, result.value as JsonValue, maxChars),
      }
    case 'cancelled':
      return { status: 'killed' }
    case 'error':
      return { status: 'failed', detail: result.error ?? 'unknown error' }
    /* v8 ignore start -- closed union; a future variant fails loudly */
    default:
      return { status: 'failed', detail: `workflow plan run ended abnormally (${String(result.stopReason satisfies never)})` }
    /* v8 ignore stop */
  }
}

function compile(plan: unknown, config: ResolvedConfig): CompiledPlan {
  try {
    return compilePlan(plan, config)
  } catch (error) {
    if (error instanceof TemplateError) throw error
    /* v8 ignore next 4 -- defensive: user plans only raise CompileError/RegistryError here */
    if (error instanceof CompileError || error instanceof RegistryError) {
      throw new ToolArgsError([error.message])
    }
    /* v8 ignore start -- defensive: user plans only raise CompileError/RegistryError here */
    throw error
    /* v8 ignore stop */
  }
}

function startBackgroundRun(
  ctx: Context,
  compiled: CompiledPlan,
  parent: Agent,
  toolCall: JobToolCall,
  maxResultChars: number,
  mirror: TeamRunMirror | undefined,
  writeResults: boolean,
): { kind: 'background'; jobId: JobId; runId: string } {
  const jobs = ctx.get('jobs')
  if (jobs === undefined) {
    throw new ToolContextUnavailableError('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
  }
  let run!: WorkflowRun
  const jobId = jobs.start({
    kind: 'workflow_plan',
    label: compiled.meta.name,
    owner: parent.id,
    toolCall,
    run: () => {
      run = ctx.workflowEngine.start({
        script: compiled.script,
        meta: compiled.meta,
        args: compiled.args,
        parent,
      })
      const detach = mirror === undefined ? undefined : attachTeamListeners(ctx, mirror, parent, run.id)
      const warn = (message: string): void => { ctx.logger.warn(message) }
      const done = run.result.then(async (result): Promise<JobOutcome> => {
        try {
          if (mirror !== undefined && writeResults && result.stopReason === 'completed') {
            await writeTeamResults(mirror, parent, result.value, maxResultChars, warn)
          }
          if (mirror !== undefined) await releaseTeamStates(mirror.service, parent, mirror.states, warn)
          return jobOutcomeOf(result, compiled.meta.name, maxResultChars)
        } finally {
          try {
            await run.dispose()
          } catch (error: unknown) {
            ctx.logger.warn(`background workflow plan ${run.id} dispose failed: ${String(error)}`)
          }
          detach?.()
        }
      })
      return {
        cancel: (reason?: string) => { run.cancel(reason ?? 'background workflow plan job killed') },
        done,
      }
    },
  })
  return { kind: 'background', jobId, runId: run.id }
}

export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  const { toolName, maxResultChars, enableRunInBackground, workflowTemplates, dataNodes } = resolved
  const allowParallel = parallelAvailable(resolved)
  const readyTypes = listGeneratorNodeTypes(dataNodes).map(node => `${node.type} v${node.version}`)
  const customDescription = dataNodes.length === 0 ? ''
    : `\n\nReady node types in this profile: ${JSON.stringify(readyTypes)}. Custom definitions are profile data; never include a definition or code in a Plan node.`
  ctx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_WORKFLOW') + 10,
    text: `Use the ${toolName} tool for serial multi-step work that the user explicitly asks to run as a workflow. Submit a Plan JSON object, never JavaScript or a \`script\` field; the tool description documents the allowed node types and fields. For one or two delegations, prefer plain subagent calls.`,
    retirement: `The ${toolName} tool is no longer available. Its instructions no longer apply.`,
  })

  ctx.tools.register(defineTool({
    name: toolName,
    environment: 'independent',
    description: DESCRIPTION + customDescription,
    parameters: {
      plan: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: 'The declarative Plan JSON object. Do not submit a JavaScript script.',
      },
      ...enableRunInBackground ? {
        run_in_background: {
          type: 'boolean' as const,
          description: 'Run as a background job: return a job id immediately instead of waiting; the return value arrives with the completion notice.',
        },
      } : {},
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'background' },
              jobId: { type: 'string', required: true },
              runId: { type: 'string', required: true },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'foreground' },
              runId: { type: 'string', required: true },
              agentsStarted: { type: 'integer', required: true },
              result: { type: 'json', required: true },
            },
          },
        ],
      },
      render: (rawArgs, value) => [{
        type: 'text',
        text: value.kind === 'background'
          ? `workflow plan "${planName((rawArgs as PlanToolArgs).plan)}" started in the background as job ${value.jobId}.`
          : renderResult(planName((rawArgs as PlanToolArgs).plan), value.agentsStarted, value.result, maxResultChars),
      }],
    },
    async execute(rawArgs, exec) {
      const args = rawArgs as PlanToolArgs
      const parent = exec.agent
      if (!parent) {
        throw new ToolContextUnavailableError('workflow_plan requires a calling agent (exec.agent was undefined)')
      }
      teamTasksAvailable(ctx, parent, resolved.teamTasks)
      const compiled = compile(args.plan, config as ResolvedConfig)
      if (args.run_in_background === true && !enableRunInBackground) {
        throw new ToolArgsError(['run_in_background is disabled for this tool'])
      }
      const mirror = await createTeamMirror(ctx, parent, args.plan, resolved, exec.signal)
      const warnTeam = (message: string): void => { ctx.logger.warn(message) }

      if (args.run_in_background === true) {
        return startBackgroundRun(
          ctx,
          compiled,
          parent,
          { callId: exec.callId, rootCallId: exec.rootCallId },
          maxResultChars,
          mirror,
          resolved.teamTasks.writeResults,
        )
      }

      const run = ctx.workflowEngine.start({
        script: compiled.script,
        meta: compiled.meta,
        args: compiled.args,
        parent,
        signal: exec.signal,
      })
      const detach = mirror === undefined ? undefined : attachTeamListeners(ctx, mirror, parent, run.id)
      const onAbort = (): void => { run.cancel('parent step aborted') }
      exec.signal.addEventListener('abort', onAbort, { once: true })

      let result: WorkflowResult | undefined
      try {
        result = await run.result
        if (mirror !== undefined && resolved.teamTasks.writeResults && result.stopReason === 'completed') {
          await writeTeamResults(mirror, parent, result.value, maxResultChars, warnTeam)
        }
        const error = stopReasonError(result)
        if (error !== undefined) {
          exec.signal.throwIfAborted()
          throw error
        }
        return {
          kind: 'foreground' as const,
          runId: run.id,
          agentsStarted: result.agentsStarted,
          result: result.value as JsonValue,
        }
      } finally {
        exec.signal.removeEventListener('abort', onAbort)
        try {
          await run.dispose()
        } finally {
          if (mirror !== undefined) await releaseTeamStates(mirror.service, parent, mirror.states, warnTeam)
          detach?.()
          void result
        }
      }
    },
    presentCall,
    presentResult,
  }))

  const generatorSchema = buildTemplateGeneratorSchema(workflowTemplates, dataNodes, allowParallel)
  let generatorDescription = GENERATOR_DESCRIPTION
  if (dataNodes.length > 0) {
    const names = listGeneratorNodeTypes(dataNodes).map(node => node.type)
    generatorDescription += `\n\nReady node types in this profile: ${JSON.stringify(names)}. Custom definitions supply their registered prompts and output schemas; never include a definition or code in a Plan node.`
  }
  if (workflowTemplates.length > 0) {
    const names = workflowTemplates.map(template => template.name)
    generatorDescription += `\n\nAvailable workflow templates: ${JSON.stringify(names)}. Select one by submitting only {"template":"<name>"}; the tool expands it into a v1 Plan and checks it through the same compiler. Submit a complete Plan when choosing no template; do not combine the two forms.`
  }
  generatorDescription += allowParallel
    ? '\n\nParallel concurrency is enabled in this profile: independent nodes may use `concurrency:"parallel"`.'
    : '\n\nParallel concurrency is unavailable in this profile: omit `concurrency` or use `"serial"`.'
  ctx.tools.register({
    name: GENERATOR_TOOL_NAME,
    description: generatorDescription,
    environment: 'independent',
    parameters: generatorSchema,
    output: {
      schema: buildTemplateGeneratorOutputSchema(workflowTemplates, dataNodes, allowParallel),
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(args) {
      return Promise.resolve(generatePlan(args, resolved))
    },
  })
}
