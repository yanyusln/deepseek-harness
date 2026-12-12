/** Data-only node and workflow templates for declarative Plan authoring. @module */

import { isDeepStrictEqual } from 'node:util'
import { assertObjectJsonSchema, JsonSchemaError } from '@deepseek-ai/dsh-tools'
import { RegistryError, resolveNodeType, isBuiltinNodeType } from './registry.ts'
import { CompileError, validatePlan } from './compile.ts'
import type { OutputSchemaId, NodeTypeDefinition, SchemaObject } from './registry.ts'
import type { InputBinding, Plan, PlanNode } from './compile.ts'
import { TemplateError, type TemplateErrorCode } from './template-error.ts'
export { TemplateError, TEMPLATE_ERROR_CODES, type TemplateErrorCode } from './template-error.ts'

/** User-owned declarative node definition; raw output schemas are validated at registration. */
export interface DataNodeTemplate {
  /** Custom type name, distinct from every built-in and planned type. */
  readonly type: string
  /** Positive integer definition version. */
  readonly version: number
  /** Literal prompt template with ordinary {{variable}} bindings; never executed as code. */
  readonly promptTemplate: string
  /** Object-rooted raw JSON Schema within the supported subset. */
  readonly outputSchema: SchemaObject
  /** Explicit default provider, authorised by allowedModels. */
  readonly defaultProvider: string
  /** Explicit default model, paired with defaultProvider. */
  readonly defaultModel: string
  /** Non-empty default display phase. */
  readonly defaultPhase: string
  /** Ready definitions may execute; planned definitions remain unavailable. */
  readonly status: 'ready' | 'planned'
}

/** Package/export metadata only; no module is imported or code path read. */
export interface CodeNodeCoordinates {
  /** Package name identifying the separately managed implementation. */
  readonly package: string
  /** Export name identifying the implementation within that package. */
  readonly export: string
}

/** Inert implementation metadata; v1 execution rejects every descriptor. */
export interface CodeNodeDescriptor {
  /** Custom type name reserved by this descriptor. */
  readonly type: string
  /** Positive integer metadata version. */
  readonly version: number
  /** Package/export identity, never a file path. */
  readonly coordinates: CodeNodeCoordinates
  /** Declared SHA256 fingerprint; metadata comparison never reads code bytes. */
  readonly checksum: string
  /** v1 never enables code implementations. */
  readonly enabled: false
}

/** Optional explicit provider/model route carried by a node template. */
export interface NodeTemplateRoute {
  /** Provider id in the tool's explicit route allow-list. */
  readonly provider: string
  /** Model id paired with this provider in the allow-list. */
  readonly model: string
}

/**
 * Reusable node data: identity, registry type, version, default slots, and optional registry-owned
 * schema id or explicit route. An inline definition may supply a validated declarative prompt and
 * raw schema; scripts and code paths are never accepted.
 */
export interface NodeTemplate {
  /** Lookup name used by template references. */
  readonly name: string
  /** Ready registry node type to apply. */
  readonly type: string
  /** Positive integer matching the registry definition version. */
  readonly version: number
  /** Default slot values; explicit node slots replace same-named values. */
  readonly slots: Readonly<Record<string, unknown>>
  /** Optional registry schema id; omitted entries use the node type's schema. */
  readonly schema?: OutputSchemaId
  /** Optional authorised explicit route; omission keeps the registry default. */
  readonly model?: NodeTemplateRoute
  /** Optional inline declarative definition matching this template's type/version. */
  readonly definition?: DataNodeTemplate
}

/**
 * Ordered workflow node with Plan data fields and an optional named node template.
 * Type/version identify the registry definition, including when a template supplies default slots.
 * Dependencies are stored only in workflow edges, not in node inputs.
 */
export interface WorkflowTemplateNode extends Omit<PlanNode, 'inputs'> {
  /** Optional NodeTemplate name whose type/version must match this node. */
  readonly template?: string
  /** Placeholder markers belong only to editable templates, never configured workflows. */
  readonly placeholder?: never
}

/**
 * Unresolved node retained for template viewing and editing, with its requested type/version.
 * This authoring data is not a configured workflow node; remove the marker and repair the
 * reference before validating a WorkflowTemplate. The type alone does not validate JSON.
 */
export interface PlaceholderNode extends Omit<WorkflowTemplateNode, 'placeholder'> {
  /** Marks this node as unavailable for execution; false is not a placeholder. */
  readonly placeholder: true
}

/** Bind a source node's output field to a target node; from/as retain Plan input semantics. */
export interface WorkflowTemplateEdge extends InputBinding {
  /** Node id receiving the source output field named by as. */
  readonly to: string
}

/**
 * Reusable workflow data containing ordered nodes, dependency edges, and result selection.
 * Scripts, code, and execution functions are not template fields. This type does not validate JSON.
 */
export interface WorkflowTemplate {
  /** Lookup name identifying the workflow template. */
  readonly name: string
  /** Nodes in v1 serial execution order; each id is unique within this workflow. */
  readonly nodes: readonly WorkflowTemplateNode[]
  /** Bindings from earlier nodes to later nodes; endpoints refer to ids in nodes. */
  readonly edges: readonly WorkflowTemplateEdge[]
  /** Node ids whose results are returned, using the same projection as Plan.emit. */
  readonly emit: readonly string[]
}

/**
 * Template viewing/editing data that preserves unresolved nodes, edges, and emit ids.
 * This type does not resolve definitions or validate JSON and is not accepted by profile
 * workflowTemplates, template expansion, or Plan execution. No missing node is discarded.
 */
export interface EditableWorkflowTemplate extends Omit<WorkflowTemplate, 'nodes'> {
  /** Ordered ordinary or unresolved nodes retained by the template editor. */
  readonly nodes: readonly (WorkflowTemplateNode | PlaceholderNode)[]
}

/** Workflow data expanded into Plan nodes and inputs; adding the v1 version is a separate step. */
export type ResolvedWorkflowTemplate = Pick<Plan, 'name' | 'nodes' | 'emit'>

/** Explicit routes that a template may request; mirrors the tool Config route allow-list. */
export interface TemplateValidationConfig {
  readonly allowedModels: readonly NodeTemplateRoute[]
  /** Scoped custom definitions; omitted configurations use only built-ins. */
  readonly dataNodes?: readonly NodeTypeDefinition[]
  /** Inert code descriptors rejected by the execution path. */
  readonly codeNodes?: readonly CodeNodeDescriptor[]
}

const TEMPLATE_KEYS = ['name', 'type', 'version', 'slots', 'schema', 'model', 'definition'] as const
const DATA_NODE_KEYS = ['type', 'version', 'promptTemplate', 'outputSchema', 'defaultProvider', 'defaultModel', 'defaultPhase', 'status'] as const
const CODE_NODE_KEYS = ['type', 'version', 'coordinates', 'checksum', 'enabled'] as const
const FORBIDDEN_KEYS = ['code', 'script', 'js'] as const
const WORKFLOW_KEYS = ['name', 'nodes', 'edges', 'emit'] as const
const WORKFLOW_NODE_KEYS = ['id', 'type', 'version', 'slots', 'onError', 'phase', 'label', 'provider', 'model', 'template'] as const
const WORKFLOW_EDGE_KEYS = ['from', 'to', 'as'] as const

function fail(code: TemplateErrorCode, message: string): never {
  throw new TemplateError(message, code)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function hasForbiddenKey(value: Record<string, unknown>): boolean {
  return Object.keys(value).some(key => FORBIDDEN_KEYS.includes(key as typeof FORBIDDEN_KEYS[number]))
}

function assertTemplateKeys(value: Record<string, unknown>, label: string, allowed: readonly string[] = TEMPLATE_KEYS): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail('template-node-missing', `${label} has unknown field "${key}"`)
    }
  }
}

function rejectCodeFields(value: Record<string, unknown>, label: string): void {
  if (hasForbiddenKey(value)) fail('code-node-not-enabled', `${label} must not carry code, script, or js fields`)
}

function validateDataNodeTemplate(value: unknown, config: TemplateValidationConfig): DataNodeTemplate {
  if (!isPlainObject(value)) fail('template-node-missing', 'data node definition must be a plain object')
  rejectCodeFields(value, 'data node definition')
  assertTemplateKeys(value, 'data node definition', DATA_NODE_KEYS)
  if (!isNonEmptyString(value.type)) fail('template-node-missing', 'data node.type must be a non-empty string')
  const label = `data node "${value.type}"`
  if (typeof value.version !== 'number' || !Number.isInteger(value.version) || value.version < 1) {
    fail('template-version-conflict', `${label}.version must be a positive integer`)
  }
  if (!isNonEmptyString(value.promptTemplate) || !isNonEmptyString(value.defaultPhase)) {
    fail('template-node-missing', `${label} requires non-empty promptTemplate and defaultPhase`)
  }
  if (value.status !== 'ready' && value.status !== 'planned') fail('template-node-missing', `${label}.status must be ready or planned`)
  if (!isNonEmptyString(value.defaultProvider) || !isNonEmptyString(value.defaultModel)) {
    fail('template-route-not-allowed', `${label} requires a non-empty defaultProvider/defaultModel pair`)
  }
  if (!config.allowedModels.some(route => route.provider === value.defaultProvider && route.model === value.defaultModel)) {
    fail('template-route-not-allowed', `${label} default route is not allowed`)
  }
  try { assertObjectJsonSchema(value.outputSchema) }
  catch (error) {
    /* v8 ignore start -- the shared schema validator raises JsonSchemaError only */
    if (!(error instanceof JsonSchemaError)) throw error
    /* v8 ignore stop */
    throw new TemplateError(`${label}: ${error.message}`, 'template-version-conflict', { cause: error })
  }
  return {
    type: value.type, version: value.version, promptTemplate: value.promptTemplate,
    outputSchema: JSON.parse(JSON.stringify(value.outputSchema)) as SchemaObject,
    defaultProvider: value.defaultProvider, defaultModel: value.defaultModel,
    defaultPhase: value.defaultPhase, status: value.status,
  }
}

/**
 * Register one copied declarative node in a caller-owned map; no global registry is modified.
 * @param value - Untrusted definition or inline node-template definition.
 * @param nodes - Map owned by the profile or caller; each type has one version.
 * @param config - Routes authorised for custom defaults; omission permits none.
 * @returns Disposer removing this exact contribution, without removing a later replacement.
 * @throws TemplateError for invalid schemas, code fields, routes, reserved types, or duplicate versions.
 */
export function registerDataNodeTemplate(
  value: unknown, nodes: Map<string, NodeTypeDefinition>, config: TemplateValidationConfig = { allowedModels: [] },
): () => void {
  const node = validateDataNodeTemplate(value, config)
  if (isBuiltinNodeType(node.type) || nodes.has(node.type)) {
    fail('template-version-conflict', `data node "${node.type}" v${node.version} conflicts with a registered or planned type`)
  }
  nodes.set(node.type, node)
  return () => { if (nodes.get(node.type) === node) nodes.delete(node.type) }
}

/**
 * Record inert package/export metadata, comparing fingerprints without opening or importing code.
 * @param value - Untrusted descriptor; enabled must be false.
 * @param nodes - Caller-owned code metadata map; duplicate types are rejected.
 * @param expectedChecksum - Optional independently supplied fingerprint to compare before recording.
 * @returns Disposer removing only this exact metadata contribution.
 * @throws TemplateError for invalid metadata, checksum mismatch, reserved types, or enabled code.
 */
export function recordCodeNodeTemplate(
  value: unknown, nodes: Map<string, CodeNodeDescriptor>, expectedChecksum?: string,
): () => void {
  if (!isPlainObject(value)) fail('code-node-not-enabled', 'code node descriptor must be a plain object')
  rejectCodeFields(value, 'code node descriptor')
  assertTemplateKeys(value, 'code node descriptor', CODE_NODE_KEYS)
  if (value.enabled !== false) fail('code-node-not-enabled', 'code node.enabled must remain false in v1')
  if (!isNonEmptyString(value.type)) fail('template-node-missing', 'code node.type must be a non-empty string')
  if (typeof value.version !== 'number' || !Number.isInteger(value.version) || value.version < 1) {
    fail('template-version-conflict', 'code node.version must be a positive integer')
  }
  if (!isPlainObject(value.coordinates)) fail('code-node-not-enabled', 'code node coordinates require package/export metadata')
  assertTemplateKeys(value.coordinates, 'code node.coordinates', ['package', 'export'])
  if (!isNonEmptyString(value.coordinates.package) || !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/.test(value.coordinates.package)
    || !isNonEmptyString(value.coordinates.export) || !/^[A-Za-z_$][\w$]*$/.test(value.coordinates.export)) {
    fail('code-node-not-enabled', 'code node coordinates must be a package name and export identifier, never a path')
  }
  if (typeof value.checksum !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value.checksum)) {
    fail('template-version-conflict', 'code node.checksum must be a SHA256 hex fingerprint')
  }
  const checksum = value.checksum.toLowerCase()
  const existing = nodes.get(value.type)
  if ((expectedChecksum !== undefined && checksum !== expectedChecksum.toLowerCase())
    || (existing !== undefined && existing.checksum !== checksum)) {
    fail('template-version-conflict', `code node "${value.type}" checksum mismatch`)
  }
  if (isBuiltinNodeType(value.type) || existing !== undefined) fail('template-version-conflict', `code node "${value.type}" conflicts with a registered type`)
  const descriptor: CodeNodeDescriptor = {
    type: value.type, version: value.version, coordinates: { package: value.coordinates.package, export: value.coordinates.export },
    checksum, enabled: false,
  }
  nodes.set(descriptor.type, descriptor)
  return () => { if (nodes.get(descriptor.type) === descriptor) nodes.delete(descriptor.type) }
}

/**
 * Validate workflow template JSON fields and references without resolving registry or node templates.
 * @param template - Untrusted workflow template data.
 * @returns Validated workflow data with copied node records, slot maps, edges, and emit array.
 * @throws TemplateError for malformed data, duplicate node ids, missing references, or code fields.
 * Dependency order and registry/template resolution are outside this structural validation.
 */
export function validateWorkflowTemplate(template: unknown): WorkflowTemplate {
  if (!isPlainObject(template)) fail('template-node-missing', 'workflow template must be a plain object')
  let label = 'workflow template'
  if (isNonEmptyString(template.name)) label = `workflow template "${template.name}"`
  rejectCodeFields(template, label)
  assertTemplateKeys(template, label, WORKFLOW_KEYS)
  if (!isNonEmptyString(template.name)) fail('template-node-missing', 'workflow template.name must be a non-empty string')
  if (!Array.isArray(template.nodes)) fail('template-node-missing', `${label}.nodes must be an array`)
  if (!Array.isArray(template.edges)) fail('template-node-missing', `${label}.edges must be an array`)

  const references: (string | undefined)[] = []
  const nodes = template.nodes.map((raw: unknown, index: number) => {
    const nodeLabel = `${label}.nodes[${index}]`
    if (!isPlainObject(raw)) fail('template-node-missing', `${nodeLabel} must be a plain object`)
    rejectCodeFields(raw, nodeLabel)
    assertTemplateKeys(raw, nodeLabel, WORKFLOW_NODE_KEYS)
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
      fail('template-version-conflict', `${nodeLabel} node "${String(raw.id)}" version must be a positive integer`)
    }
    if (raw.template !== undefined && !isNonEmptyString(raw.template)) {
      fail('template-node-missing', `${nodeLabel}.template must be a non-empty string when present`)
    }
    if (isPlainObject(raw.slots)) rejectCodeFields(raw.slots, `${nodeLabel}.slots`)
    const { template: reference, ...node } = raw
    references.push(reference)
    return node
  })

  let plan
  try {
    plan = validatePlan({ version: 1, name: template.name, nodes, emit: template.emit }, { allowedModels: [] })
  } catch (error) {
    /* v8 ignore start -- validatePlan only raises CompileError */
    if (!(error instanceof CompileError)) throw error
    /* v8 ignore stop */
    throw new TemplateError(`${label}: ${error.message}`, 'template-node-missing', { cause: error })
  }

  const ids = new Set(plan.nodes.map(node => node.id))
  const edges = template.edges.map((raw: unknown, index: number): WorkflowTemplateEdge => {
    const edgeLabel = `${label}.edges[${index}]`
    if (!isPlainObject(raw)) fail('template-node-missing', `${edgeLabel} must be a plain object`)
    rejectCodeFields(raw, edgeLabel)
    assertTemplateKeys(raw, edgeLabel, WORKFLOW_EDGE_KEYS)
    if (!isNonEmptyString(raw.from) || !ids.has(raw.from)) {
      fail('template-node-missing', `${edgeLabel}.from "${String(raw.from)}" must reference a node id`)
    }
    if (!isNonEmptyString(raw.to) || !ids.has(raw.to)) {
      fail('template-node-missing', `${edgeLabel}.to "${String(raw.to)}" must reference a node id`)
    }
    if (!isNonEmptyString(raw.as) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.as)) {
      fail('template-node-missing', `${edgeLabel}.as must be an identifier`)
    }
    return { from: raw.from, to: raw.to, as: raw.as }
  })

  return {
    name: plan.name,
    nodes: plan.nodes.map((node, index) => {
      const copy = { ...node }
      if (node.slots !== undefined) copy.slots = { ...node.slots }
      const reference = references[index]
      if (reference !== undefined) return { ...copy, template: reference }
      return copy
    }),
    edges,
    emit: [...plan.emit],
  }
}

/**
 * Validate untrusted template data against the frozen field allow-list and the ready registry.
 * @param template - Untrusted user-profile node template.
 * @param config - Explicit routes permitted for an optional template model; defaults to none.
 * @returns A copied template with only data fields and a validated registry schema id.
 * @throws TemplateError for missing fields, code fields, registry conflicts, or unauthorised routes.
 */
export function validateNodeTemplate(
  template: unknown,
  config: TemplateValidationConfig = { allowedModels: [] },
): NodeTemplate {
  if (!isPlainObject(template)) fail('template-node-missing', 'node template must be a plain object')
  if (hasForbiddenKey(template)) fail('code-node-not-enabled', 'node template must not carry code, script, or js fields')
  assertTemplateKeys(template, 'node template')
  if (!isNonEmptyString(template.name)) fail('template-node-missing', 'node template.name must be a non-empty string')
  if (!isNonEmptyString(template.type)) fail('template-node-missing', 'node template.type must be a non-empty string')
  if (typeof template.version !== 'number' || !Number.isInteger(template.version) || template.version < 1) {
    fail('template-version-conflict', 'node template.version must be a positive integer')
  }
  if (!isPlainObject(template.slots)) fail('template-node-missing', 'node template.slots must be a plain object')
  if (hasForbiddenKey(template.slots)) fail('code-node-not-enabled', 'node template.slots must not carry code, script, or js fields')

  let dataNodes = config.dataNodes ?? []
  let inline: DataNodeTemplate | undefined
  if (template.definition !== undefined) {
    inline = validateDataNodeTemplate(template.definition, config)
    if (inline.type !== template.type || inline.version !== template.version) {
      fail('template-version-conflict', `node template "${template.name}" inline definition must match type/version`)
    }
    const inlineType = inline.type
    const existing = dataNodes.find(node => node.type === inlineType)
    if (existing !== undefined && !isDeepStrictEqual(existing, inline)) {
      fail('template-version-conflict', `node template "${template.name}" inline definition conflicts with registered data`)
    }
    if (existing === undefined) dataNodes = [...dataNodes, inline]
  }

  let definition
  try {
    definition = resolveNodeType(template.type, template.version, dataNodes)
  } catch (error) {
    /* v8 ignore start -- resolveNodeType only raises RegistryError */
    if (!(error instanceof RegistryError)) throw error
    /* v8 ignore stop */
    const code = error.reason === 'version-mismatch' ? 'template-version-conflict' : 'template-node-missing'
    fail(code, `node template "${template.name}": ${error.message}`)
  }
  if (template.schema !== undefined && template.schema !== definition.outputSchemaId) {
    fail('template-version-conflict', `node template "${template.name}" schema does not match ${template.type} v${template.version}`)
  }

  let model: NodeTemplateRoute | undefined
  if (template.model !== undefined) {
    if (!isPlainObject(template.model) || !isNonEmptyString(template.model.provider) || !isNonEmptyString(template.model.model)) {
      fail('template-route-not-allowed', `node template "${template.name}" model must be a provider/model pair`)
    }
    const route = { provider: template.model.provider, model: template.model.model }
    const allowed = config.allowedModels.some(candidate => candidate.provider === route.provider && candidate.model === route.model)
    if (!allowed) fail('template-route-not-allowed', `node template "${template.name}" route ${route.provider}/${route.model} is not allowed`)
    model = route
  }

  return {
    name: template.name,
    type: template.type,
    version: template.version,
    slots: { ...template.slots },
    ...(template.schema === undefined ? {} : { schema: template.schema as OutputSchemaId }),
    ...(model === undefined ? {} : { model }),
    ...(inline === undefined ? {} : { definition: inline }),
  }
}

/**
 * Resolve one named template from a user-supplied list and revalidate it before use.
 * @param name - Template name referenced by a Plan or workflow template.
 * @param templates - Configured node templates; duplicate names must agree on version.
 * @param config - Permitted template routes; defaults to none.
 * @returns The validated template copy.
 * @throws TemplateError when the name is empty, missing, or has conflicting versions.
 */
export function resolveNodeTemplate(
  name: string,
  templates: readonly NodeTemplate[],
  config: TemplateValidationConfig = { allowedModels: [] },
): NodeTemplate {
  if (!isNonEmptyString(name)) fail('template-node-missing', 'template name must be a non-empty string')
  const matches = templates.filter(template => template.name === name)
  if (matches.length === 0) fail('template-node-missing', `node template "${name}" was not found`)
  const versions = new Set(matches.map(template => template.version))
  if (versions.size > 1) fail('template-version-conflict', `node template "${name}" has conflicting versions`)
  return validateNodeTemplate(matches[0], config)
}

/**
 * Apply template defaults to a matching Plan node without modifying either input.
 * @param node - Plan node whose explicit slots and provider/model pair override template defaults.
 * @param template - Template with the same registry type and version as the node.
 * @param config - Permitted template routes; defaults to none. Compilation validates the final node route.
 * @returns A Plan node with copied merged slots and an inherited route when the node omits one.
 * @throws TemplateError for invalid template data or a mismatched node type/version.
 */
export function applyNodeTemplate(
  node: PlanNode,
  template: NodeTemplate,
  config: TemplateValidationConfig = { allowedModels: [] },
): PlanNode {
  const validated = validateNodeTemplate(template, config)
  if (node.type !== validated.type || node.version !== validated.version) {
    fail('template-version-conflict', `node "${node.id}" ${node.type} v${node.version} does not match template "${validated.name}" ${validated.type} v${validated.version}`)
  }
  return {
    ...node,
    ...(validated.model === undefined || node.provider !== undefined || node.model !== undefined
      ? {}
      : { provider: validated.model.provider, model: validated.model.model }),
    slots: { ...validated.slots, ...node.slots },
  }
}

/**
 * Select a named workflow and expand its node templates and edge bindings in array order.
 * @param name - Workflow template lookup name; exactly one configured definition must match.
 * @param templates - Configured workflow templates; the selected entry is structurally revalidated.
 * @param nodeTemplates - Named node defaults; omission permits only nodes without template references.
 * @param config - Permitted node-template routes; defaults to none. Compilation checks explicit node routes.
 * @returns Copied name, Plan nodes with inputs, and emit ids, without template references or edges.
 * @throws TemplateError for lookup, validation, registry, or node-template failures; node resolution
 * errors include workflow name, node id, type/version, and the original cause.
 * Dependency order and duplicate input aliases remain subject to ordinary Plan compilation.
 */
export function resolveWorkflowTemplate(
  name: string,
  templates: readonly WorkflowTemplate[],
  nodeTemplates: readonly NodeTemplate[] = [],
  config: TemplateValidationConfig = { allowedModels: [] },
): ResolvedWorkflowTemplate {
  if (!isNonEmptyString(name)) fail('template-node-missing', 'workflow template name must be a non-empty string')
  const matches = templates.filter(template => template.name === name)
  if (matches.length === 0) fail('template-node-missing', `workflow template "${name}" was not found`)
  if (matches.length > 1) fail('template-version-conflict', `workflow template "${name}" has conflicting definitions`)
  const workflow = validateWorkflowTemplate(matches[0])
  const nodes = workflow.nodes.map((raw): PlanNode => {
    const { template: reference, ...node } = raw
    let resolved: PlanNode = node
    try {
      resolveNodeType(node.type, node.version, config.dataNodes)
      if (reference !== undefined) {
        resolved = applyNodeTemplate(node, resolveNodeTemplate(reference, nodeTemplates, config), config)
      }
    } catch (error) {
      const label = `workflow template "${workflow.name}" node "${node.id}" ${node.type} v${node.version}`
      if (error instanceof TemplateError) {
        throw new TemplateError(`${label}: ${error.message}`, error.code, { cause: error })
      }
      /* v8 ignore start -- these resolvers only raise TemplateError or RegistryError */
      if (!(error instanceof RegistryError)) throw error
      /* v8 ignore stop */
      let code: TemplateErrorCode = 'template-node-missing'
      if (error.reason === 'version-mismatch') code = 'template-version-conflict'
      throw new TemplateError(`${label}: ${error.message}`, code, { cause: error })
    }
    const inputs = workflow.edges.filter(edge => edge.to === node.id).map(({ from, as }) => ({ from, as }))
    return { ...resolved, inputs }
  })
  return { name: workflow.name, nodes, emit: [...workflow.emit] }
}

/**
 * Build a structurally valid v1 Plan from one configured workflow template.
 * @param name - Workflow template lookup name.
 * @param templates - Configured workflows; names must be unique.
 * @param nodeTemplates - Node defaults used during expansion; defaults to none.
 * @param config - Permitted template routes; defaults to none. compilePlan checks final node routes.
 * @returns A v1 Plan ready for the ordinary compilePlan path.
 * @throws TemplateError for resolution failures; CompileError for invalid serial dependencies or inputs.
 */
export function buildPlanFromTemplate(
  name: string,
  templates: readonly WorkflowTemplate[],
  nodeTemplates: readonly NodeTemplate[] = [],
  config: TemplateValidationConfig = { allowedModels: [] },
): Plan {
  const resolved = resolveWorkflowTemplate(name, templates, nodeTemplates, config)
  return validatePlan({ version: 1, ...resolved }, config)
}
