/** Validate declarative v1 plans and resolve registry-owned execution data for the fixed serial interpreter. */

import { INTERPRETER_SCRIPT } from './interpreter.ts'
import { resolveNodeType, isBuiltinNodeType, type NodeTypeDefinition, type SchemaObject } from './registry.ts'
import { TemplateError } from './template-error.ts'
import type { CodeNodeDescriptor } from './templates.ts'

/** Bind an earlier node's output field to the same-named template variable. */
export interface InputBinding {
  /** Earlier node id supplying the output field. */
  readonly from: string
  /** Source output field and same-named prompt variable to bind. */
  readonly as: string
}

/** One ordered plan node, with data slots, dependencies, failure policy, and optional explicit model route. */
export interface PlanNode {
  /** Unique non-empty node id within the Plan. */
  readonly id: string
  /** Registry node type name to resolve. */
  readonly type: string
  /** Registry definition version to resolve during compilation. */
  readonly version: number
  /** Explicit prompt data; omitted slots use an empty map. */
  readonly slots?: Readonly<Record<string, unknown>>
  /** Bindings from earlier node outputs; omitted inputs use an empty list. */
  readonly inputs?: readonly InputBinding[]
  /** Ordinary child-failure policy; omission uses abort. */
  readonly onError?: 'abort' | 'skip' | 'retry'
  /** Optional display phase overriding the registry default. */
  readonly phase?: string
  /** Optional display label for this node. */
  readonly label?: string
  /** Explicit provider id; requires a paired model and an authorised route. */
  readonly provider?: string
  /** Explicit model id; requires a paired provider and an authorised route. */
  readonly model?: string
}

/** Execution mode: serial keeps array order; parallel runs dependency waves concurrently. */
export type Concurrency = 'serial' | 'parallel'

/** Declarative v1 input whose emit list selects the node results returned by the interpreter. */
export interface Plan {
  readonly version: 1
  readonly name: string
  readonly description?: string
  /** Optional execution mode; omitted means serial. */
  readonly concurrency?: Concurrency
  readonly nodes: readonly PlanNode[]
  readonly emit: readonly string[]
}

/** Manual opt-in and cap for parallel execution; enabled means VRAM was confirmed by the operator. */
export interface ParallelConfig {
  /** Explicit opt-in to parallel waves; the operator confirms VRAM is sufficient for concurrent local models. */
  readonly enabled?: boolean
  /** Maximum number of independent nodes in one parallel wave; oversized waves split into consecutive chunks (default 2). */
  readonly maxNodes?: number
}

/** Additional explicit provider/model pairs permitted alongside registry default routes. */
export interface CompileConfig {
  readonly allowedModels: readonly { readonly provider: string; readonly model: string }[]
  /** Scoped declarative definitions; built-ins cannot be overridden. */
  readonly dataNodes?: readonly NodeTypeDefinition[]
  /** Recorded inert code metadata; matching types are never executable in v1. */
  readonly codeNodes?: readonly CodeNodeDescriptor[]
  /** Parallel opt-in and wave cap; disabled unless explicitly enabled. */
  readonly parallel?: ParallelConfig
}

/** Fully resolved interpreter input; prompt templates and output schemas come from the registry. */
export interface CompiledNode {
  id: string
  phase: string
  label?: string
  provider: string
  model: string
  slots: Record<string, unknown>
  promptTemplate: string
  outputSchema: SchemaObject
  inputs: readonly InputBinding[]
  onError: 'abort' | 'skip' | 'retry'
  maxRetries: number
}

/** Display title, detail, and resolved model route for one workflow phase. */
export interface CompiledMetaPhase {
  title: string
  detail: string
  provider: string
  model: string
}

/** Workflow identity and ordered phase metadata supplied to the engine. */
export interface CompiledMeta {
  name: string
  description: string
  phases: CompiledMetaPhase[]
}

/** Fixed interpreter script, resolved execution data, and engine metadata produced by compilation. */
export interface CompiledPlan {
  script: string
  args: {
    nodes: CompiledNode[]
    emit: readonly string[]
    /** Effective execution mode after defaults and the parallel gate. */
    concurrency: Concurrency
    /** Node ids grouped into dependency waves; serial mode keeps the same waves for inspection. */
    waves: readonly (readonly string[])[]
  }
  meta: CompiledMeta
}

interface ResolvedNode {
  node: PlanNode
  definition: NodeTypeDefinition
  provider: string
  model: string
  phase: string
}

/** Distinguish invalid Plan JSON, disallowed routes, and unauthorised parallel execution. */
export type CompileErrorReason = 'invalid-plan' | 'route-not-allowed' | 'placeholder-not-executable' | 'parallel-not-allowed'

/** Compilation failure that prevents the workflow engine from starting. */
export class CompileError extends Error {
  constructor(readonly reason: CompileErrorReason, message: string) {
    super(message)
    this.name = 'CompileError'
  }
}

function fail(reason: CompileErrorReason, message: string): never {
  throw new CompileError(reason, message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('invalid-plan', `${label} has unknown field "${key}"`)
  }
}

const TOP_LEVEL_KEYS = ['version', 'name', 'description', 'concurrency', 'nodes', 'emit'] as const
const NODE_KEYS = ['id', 'type', 'version', 'slots', 'inputs', 'onError', 'phase', 'label', 'provider', 'model'] as const
const INPUT_KEYS = ['from', 'as'] as const
const ERROR_POLICIES = ['abort', 'skip', 'retry'] as const

/**
 * Validate v1 fields, dependency order, and emitted node ids without resolving registry entries or routes.
 * @param plan - Untrusted Plan JSON from the tool call.
 * @param config - Compilation configuration; route validation occurs in resolveNode.
 * @returns The original input after structural validation.
 * @throws CompileError with reason invalid-plan when validation fails.
 */
export function validatePlan(plan: unknown, config: CompileConfig): Plan {
  void config
  if (!isPlainObject(plan)) fail('invalid-plan', 'plan must be a plain object')
  assertKeys(plan, TOP_LEVEL_KEYS, 'plan')
  if (plan.version !== 1) fail('invalid-plan', 'plan.version must be 1')
  if (!isNonEmptyString(plan.name)) fail('invalid-plan', 'plan.name must be a non-empty string')
  if (plan.description !== undefined && !isNonEmptyString(plan.description)) {
    fail('invalid-plan', 'plan.description must be a non-empty string when present')
  }
  if (plan.concurrency !== undefined && plan.concurrency !== 'serial' && plan.concurrency !== 'parallel') {
    fail('invalid-plan', 'plan.concurrency must be serial or parallel when present')
  }
  if (!Array.isArray(plan.nodes) || plan.nodes.length === 0) fail('invalid-plan', 'plan.nodes must be a non-empty array')
  if (!Array.isArray(plan.emit) || plan.emit.length === 0) fail('invalid-plan', 'plan.emit must be a non-empty array')

  const ids = new Set<string>()
  for (const [index, raw] of plan.nodes.entries()) {
    const label = `nodes[${index}]`
    if (!isPlainObject(raw)) fail('invalid-plan', `${label} must be a plain object`)
    if (raw.placeholder === true) {
      const template = isNonEmptyString(raw.template) ? raw.template : '<unknown>'
      fail('placeholder-not-executable', `PLACEHOLDER_NOT_EXECUTABLE: node "${String(raw.id)}" from template "${template}" cannot be executed`)
    }
    assertKeys(raw, NODE_KEYS, label)
    if (!isNonEmptyString(raw.id)) fail('invalid-plan', `${label}.id must be a non-empty string`)
    if (ids.has(raw.id)) fail('invalid-plan', `${label}.id "${raw.id}" is duplicated`)
    if (!isNonEmptyString(raw.type)) fail('invalid-plan', `${label}.type must be a non-empty string`)
    if (typeof raw.version !== 'number' || raw.version < 1) fail('invalid-plan', `${label}.version must be a positive number`)
    if (raw.slots !== undefined && !isPlainObject(raw.slots)) fail('invalid-plan', `${label}.slots must be a plain object when present`)
    if (raw.inputs !== undefined && !Array.isArray(raw.inputs)) fail('invalid-plan', `${label}.inputs must be an array when present`)

    const bindings = new Set<string>()
    if (Array.isArray(raw.inputs)) {
      for (const [bindingIndex, input] of raw.inputs.entries()) {
        const inputLabel = `${label}.inputs[${bindingIndex}]`
        if (!isPlainObject(input)) fail('invalid-plan', `${inputLabel} must be a plain object`)
        assertKeys(input, INPUT_KEYS, inputLabel)
        if (!isNonEmptyString(input.from)) fail('invalid-plan', `${inputLabel}.from must be a non-empty string`)
        if (!isNonEmptyString(input.as) || !isIdentifier(input.as)) fail('invalid-plan', `${inputLabel}.as must be an identifier`)
        if (bindings.has(input.as)) fail('invalid-plan', `${inputLabel}.as "${input.as}" is duplicated`)
        bindings.add(input.as)
        if (!ids.has(input.from)) fail('invalid-plan', `${inputLabel}.from "${input.from}" must reference an earlier node`)
      }
    }

    if (raw.onError !== undefined && !ERROR_POLICIES.includes(raw.onError as typeof ERROR_POLICIES[number])) {
      fail('invalid-plan', `${label}.onError must be abort, skip, or retry`)
    }
    if (raw.phase !== undefined && typeof raw.phase !== 'string') fail('invalid-plan', `${label}.phase must be a string`)
    if (raw.label !== undefined && typeof raw.label !== 'string') fail('invalid-plan', `${label}.label must be a string`)
    const hasProvider = raw.provider !== undefined
    const hasModel = raw.model !== undefined
    if (hasProvider !== hasModel) fail('invalid-plan', `${label}.provider and model must be supplied together`)
    if (hasProvider && (!isNonEmptyString(raw.provider) || !isNonEmptyString(raw.model))) {
      fail('invalid-plan', `${label}.provider and model must be non-empty strings`)
    }
    ids.add(raw.id)
  }

  for (const emitted of plan.emit) {
    if (!isNonEmptyString(emitted) || !ids.has(emitted)) fail('invalid-plan', `emit "${String(emitted)}" must reference a node id`)
  }
  return {
    version: 1,
    name: plan.name,
    ...(plan.description === undefined ? {} : { description: plan.description }),
    ...(plan.concurrency === undefined ? {} : { concurrency: plan.concurrency }),
    nodes: plan.nodes as PlanNode[],
    emit: plan.emit as string[],
  }
}

/**
 * Resolve a ready node type, phase, and permitted provider/model route.
 * @param node - Structurally validated Plan node.
 * @param config - Explicit routes allowed in addition to the registry default pair.
 * @returns The node and its resolved registry definition, phase, and route.
 * @throws RegistryError for unavailable types/versions, CompileError for routes, or TemplateError for recorded code types.
 */
export function resolveNode(node: PlanNode, config: CompileConfig): ResolvedNode {
  if (config.codeNodes?.some(descriptor => descriptor.type === node.type)) {
    throw new TemplateError(`node "${node.id}" ${node.type} v${node.version}: code implementations are not enabled in v1`, 'code-node-not-enabled')
  }
  const definition = resolveNodeType(node.type, node.version, config.dataNodes)
  let provider = definition.defaultProvider
  let model = definition.defaultModel
  if (node.provider !== undefined && node.model !== undefined) {
    provider = node.provider
    model = node.model
  }
  if (!isBuiltinNodeType(node.type) || node.provider !== undefined) {
    const allowed = config.allowedModels.some(route => route.provider === provider && route.model === model)
    if (!allowed) fail('route-not-allowed', `route "${provider}/${model}" is not allowed`)
  }
  const phase = node.phase ?? definition.defaultPhase
  return { node, definition, provider, model, phase }
}

/** Group node ids by the earliest wave in which every input dependency is complete. */
function buildWaves(nodes: readonly PlanNode[]): string[][] {
  const waves: string[][] = []
  const waveByNode = new Map<string, number>()
  for (const node of nodes) {
    const dependencyWaves = (node.inputs ?? []).map(input => waveByNode.get(input.from) as number)
    const wave = dependencyWaves.length === 0 ? 0 : Math.max(...dependencyWaves) + 1
    const bucket = waves[wave] ?? []
    bucket.push(node.id)
    waves[wave] = bucket
    waveByNode.set(node.id, wave)
  }
  return waves
}

/** Split oversized waves into consecutive chunks so no parallel barrier exceeds the configured cap. */
function capWaves(waves: readonly (readonly string[])[], maxNodes: number): string[][] {
  const capped: string[][] = []
  for (const wave of waves) {
    for (let index = 0; index < wave.length; index += maxNodes) {
      capped.push([...wave.slice(index, index + maxNodes)])
    }
  }
  return capped
}

/** Resolve the execution mode and waves, enforcing the explicit parallel opt-in and route gate. */
function resolveConcurrency(plan: Plan, config: CompileConfig): { concurrency: Concurrency; waves: readonly (readonly string[])[] } {
  const concurrency: Concurrency = plan.concurrency ?? 'serial'
  const waves = buildWaves(plan.nodes)
  if (concurrency === 'serial') return { concurrency, waves }
  const parallel = config.parallel
  if (parallel?.enabled !== true) {
    fail('parallel-not-allowed', 'parallel concurrency requires config.parallel.enabled')
  }
  const maxNodes = parallel.maxNodes ?? 2
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    fail('invalid-plan', 'config.parallel.maxNodes must be a positive integer')
  }
  const routes = new Set(config.allowedModels.map(route => `${route.provider}/${route.model}`))
  if (routes.size < 2) {
    fail('parallel-not-allowed', 'parallel concurrency requires at least two distinct allowed model routes')
  }
  return { concurrency, waves: capWaves(waves, maxNodes) }
}

/**
 * Build serial interpreter data with registry prompts and schemas, default abort policy, and one retry.
 * @param resolved - Validated nodes in execution order with resolved routes and phases.
 * @param emit - Validated ids selecting the final returned node results.
 * @param concurrency - Effective execution mode after defaults and the parallel gate.
 * @param waves - Node id waves used by parallel execution and retained for serial inspection.
 * @returns Interpreter arguments with copied slots, emit ids, mode, and waves.
 */
export function buildArgs(
  resolved: readonly ResolvedNode[],
  emit: readonly string[],
  concurrency: Concurrency,
  waves: readonly (readonly string[])[],
): CompiledPlan['args'] {
  return {
    nodes: resolved.map(({ node, definition, provider, model, phase }) => ({
      id: node.id,
      phase,
      ...(node.label === undefined ? {} : { label: node.label }),
      provider,
      model,
      slots: node.slots === undefined ? {} : { ...node.slots },
      promptTemplate: definition.promptTemplate,
      outputSchema: definition.outputSchema,
      inputs: node.inputs === undefined ? [] : node.inputs,
      onError: node.onError ?? 'abort',
      maxRetries: 1,
    })),
    emit: [...emit],
    concurrency,
    waves: waves.map(wave => [...wave]),
  }
}

/**
 * Build workflow identity and display phases from the resolved node order.
 * @param plan - Validated Plan supplying the workflow name and optional description.
 * @param resolved - Resolved nodes supplying phase titles, labels, and routes.
 * @returns Engine metadata with a default description when the Plan omits one.
 */
export function buildMeta(plan: Plan, resolved: readonly ResolvedNode[]): CompiledMeta {
  return {
    name: plan.name,
    description: plan.description ?? `Compiled workflow plan: ${plan.name}`,
    phases: resolved.map(({ node, definition, phase, provider, model }, index) => ({
      title: phase,
      detail: `${index + 1}. ${node.label ?? definition.type}`,
      provider,
      model,
    })),
  }
}

/**
 * Validate and compile a declarative Plan without starting the engine or executing model-supplied code.
 * @param plan - Untrusted Plan JSON from the tool call.
 * @param config - Authorised model routes, scoped data definitions, inert code descriptors, and parallel opt-in.
 * @returns The fixed script, resolved interpreter arguments, and workflow metadata.
 * @throws CompileError, RegistryError, or TemplateError before execution when validation or resolution fails.
 */
export function compilePlan(plan: unknown, config: CompileConfig): CompiledPlan {
  const validated = validatePlan(plan, config)
  const { concurrency, waves } = resolveConcurrency(validated, config)
  const resolved = validated.nodes.map(node => resolveNode(node, config))
  return {
    script: INTERPRETER_SCRIPT,
    args: buildArgs(resolved, validated.emit, concurrency, waves),
    meta: buildMeta(validated, resolved),
  }
}
