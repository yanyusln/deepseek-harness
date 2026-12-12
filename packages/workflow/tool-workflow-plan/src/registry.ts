/** Own the fixed v1 node types, prompt templates, output schemas, and default model routes. */

/** Whether a registry entry can execute or is reserved for a later implementation. */
export type NodeTypeStatus = 'ready' | 'planned'

/** Stable identifiers for the registry-owned structured output schemas. */
export type OutputSchemaId = 'text.v1' | 'items.v1' | 'pick.v1'

/** Registry-owned JSON Schema object supplied to the workflow agent call. */
export type SchemaObject = Readonly<Record<string, unknown>>

/** Versioned node definition controlling executable status, prompt, output schema, route, and phase defaults. */
export interface NodeTypeDefinition {
  readonly type: string
  readonly version: number
  readonly status: NodeTypeStatus
  readonly promptTemplate: string
  readonly outputSchemaId?: OutputSchemaId
  readonly outputSchema: SchemaObject
  readonly defaultProvider: string
  readonly defaultModel: string
  readonly defaultPhase: string
}

/** Distinguish an unknown type, an unavailable version, and a reserved non-executable entry. */
export type RegistryErrorReason = 'unknown-type' | 'version-mismatch' | 'not-ready'

/** Registry resolution failure reported before the interpreter starts. */
export class RegistryError extends Error {
  constructor(readonly reason: RegistryErrorReason, message: string) {
    super(message)
    this.name = 'RegistryError'
  }
}

const TEXT_SCHEMA: SchemaObject = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
}

const ITEMS_SCHEMA: SchemaObject = {
  type: 'object',
  properties: { facts: { type: 'array', items: { type: 'string' } } },
  required: ['facts'],
  additionalProperties: false,
}

const PICK_SCHEMA: SchemaObject = {
  type: 'object',
  properties: { pick: { type: 'string' }, why: { type: 'string' } },
  required: ['pick', 'why'],
  additionalProperties: false,
}

const NODE_TYPES: Readonly<Record<string, NodeTypeDefinition>> = {
  'llm.text': {
    type: 'llm.text',
    version: 1,
    status: 'ready',
    promptTemplate: '{{instruction}}\nSubmit the text field using structured_output.',
    outputSchemaId: 'text.v1',
    outputSchema: TEXT_SCHEMA,
    defaultProvider: 'ollama-local',
    defaultModel: 'qwen3.5:4b',
    defaultPhase: 'Summary',
  },
  'facts.list': {
    type: 'facts.list',
    version: 1,
    status: 'ready',
    promptTemplate: 'List exactly three short, true facts about {{topic}} in English. Each fact must be one sentence. Submit the facts using structured_output.',
    outputSchemaId: 'items.v1',
    outputSchema: ITEMS_SCHEMA,
    defaultProvider: 'ollama-local',
    defaultModel: 'qwen3.5:4b',
    defaultPhase: 'Facts',
  },
  verdict: {
    type: 'verdict',
    version: 1,
    status: 'ready',
    promptTemplate: 'Here are the facts from the preceding node: {{facts}}. Select one interesting fact. Set pick to an exact, verbatim copy of that fact, and why to one short sentence explaining your choice. Submit with structured_output.',
    outputSchemaId: 'pick.v1',
    outputSchema: PICK_SCHEMA,
    defaultProvider: 'ollama-local',
    defaultModel: 'qwen3.5:9b',
    defaultPhase: 'Pick',
  },
}

const PLANNED_NODE_TYPES: Readonly<Record<string, NodeTypeDefinition>> = {
  'web.search': {
    type: 'web.search',
    version: 1,
    status: 'planned',
    promptTemplate: 'Planned node type; not executable in v1.',
    outputSchemaId: 'items.v1',
    outputSchema: ITEMS_SCHEMA,
    defaultProvider: '',
    defaultModel: '',
    defaultPhase: 'Search',
  },
}

const ALL_NODE_TYPES: readonly NodeTypeDefinition[] = [
  ...Object.values(NODE_TYPES),
  ...Object.values(PLANNED_NODE_TYPES),
]

/**
 * Resolve an executable registry entry for an exact type and version.
 * @param type - Registered node type name.
 * @param version - Requested registry version.
 * @param dataNodes - Validated definitions owned by the current profile.
 * @returns The shared registry-owned definition; callers must not mutate it.
 * @throws RegistryError for an unknown type, unavailable version, or planned entry.
 */
export function resolveNodeType(type: string, version: number, dataNodes: readonly NodeTypeDefinition[] = []): NodeTypeDefinition {
  const builtins = ALL_NODE_TYPES.filter(definition => definition.type === type)
  if (builtins.length > 0 && dataNodes.some(definition => definition.type === type)) {
    throw new RegistryError('version-mismatch', `node type "${type}" cannot replace a built-in or planned definition`)
  }
  const sameType = [...builtins, ...dataNodes.filter(definition => definition.type === type)]
  if (sameType.length === 0) {
    throw new RegistryError('unknown-type', `unknown node type "${type}"`)
  }
  const definition = sameType.find(candidate => candidate.version === version)
  if (definition === undefined) {
    throw new RegistryError('version-mismatch', `node type "${type}" has no version ${version}`)
  }
  if (definition.status !== 'ready') {
    throw new RegistryError('not-ready', `node type "${type}" version ${version} is ${definition.status}`)
  }
  return definition
}

/**
 * List the ready node definitions that a Plan generator may select.
 * @param dataNodes - Validated custom definitions owned by the current profile.
 * @returns A new array of shared registry-owned definitions, excluding planned entries.
 */
export function listGeneratorNodeTypes(dataNodes: readonly NodeTypeDefinition[] = []): readonly NodeTypeDefinition[] {
  return [...Object.values(NODE_TYPES), ...dataNodes.filter(definition => definition.status === 'ready')]
}

/**
 * Check whether a type name is reserved by a built-in, including planned entries.
 * @param type - Proposed custom type name.
 * @returns Whether custom registration must reject the name.
 */
export function isBuiltinNodeType(type: string): boolean {
  return ALL_NODE_TYPES.some(definition => definition.type === type)
}

/** Collect template slot names from a registry prompt in declaration order. */
function templateSlots(template: string): string[] {
  return Array.from(template.matchAll(/\{\{(\w+)\}\}/g), match => match[1] as string)
}

/**
 * Build the generator-visible concurrency enum; parallel is hidden until the profile authorises it.
 * @param allowParallel - Whether the profile explicitly enabled parallel with two distinct allowed routes.
 * @returns A string enum of `serial`, plus `parallel` only when the profile authorises it.
 */
export function buildConcurrencySchema(allowParallel: boolean): SchemaObject {
  return { type: 'string', enum: allowParallel ? ['serial', 'parallel'] : ['serial'] }
}

/**
 * Build the generator tool's JSON Schema from the ready registry definitions.
 * @param dataNodes - Validated custom definitions extending the built-in types and slots.
 * @param allowParallel - Whether the profile explicitly enabled parallel with two distinct allowed routes.
 * @returns A fresh schema object whose node types and slot names follow the ready entries.
 */
export function buildGeneratorSchema(dataNodes: readonly NodeTypeDefinition[] = [], allowParallel = false): SchemaObject {
  const definitions = listGeneratorNodeTypes(dataNodes)
  const nodeTypes = definitions.map(definition => definition.type)
  const slots = Array.from(new Set(definitions.flatMap(definition => templateSlots(definition.promptTemplate))))
  const slotProperties = Object.fromEntries(slots.map(slot => [slot, { type: 'string' }]))
  const versions = Array.from(new Set(definitions.map(definition => definition.version)))
  let versionSchema: SchemaObject = { type: 'integer', const: 1 }
  if (versions.length > 1) versionSchema = { type: 'integer', enum: versions }

  return {
    type: 'object',
    additionalProperties: false,
    required: ['version', 'name', 'nodes', 'emit'],
    properties: {
      version: { type: 'integer', const: 1 },
      name: { type: 'string' },
      concurrency: buildConcurrencySchema(allowParallel),
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'type', 'version'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string', enum: nodeTypes },
            version: versionSchema,
            slots: {
              type: 'object',
              additionalProperties: false,
              properties: slotProperties,
            },
            inputs: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['from', 'as'],
                properties: {
                  from: { type: 'string' },
                  as: { type: 'string', enum: slots },
                },
              },
            },
          },
        },
      },
      emit: { type: 'array', items: { type: 'string' } },
    },
  }
}
