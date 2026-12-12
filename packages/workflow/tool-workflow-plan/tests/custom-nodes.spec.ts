import { describe, expect, it } from 'vitest'
import {
  registerDataNodeTemplate, recordCodeNodeTemplate, validateNodeTemplate, buildPlanFromTemplate,
  TemplateError, type DataNodeTemplate, type CodeNodeDescriptor, type TemplateErrorCode,
} from '../src/templates.ts'
import { resolveNodeType, listGeneratorNodeTypes, buildGeneratorSchema, type NodeTypeDefinition, RegistryError } from '../src/registry.ts'
import { compilePlan, CompileError } from '../src/compile.ts'
import { generatePlan, buildTemplateGeneratorSchema, buildTemplateGeneratorOutputSchema } from '../src/generator.ts'
import { Config } from '../src/index.ts'

const route = { provider: 'ollama-local', model: 'qwen3.5:4b' }
const config = { allowedModels: [route] }
const data = (): DataNodeTemplate => ({
  type: 'custom.summary', version: 2, promptTemplate: 'Summarize {{pick}}: {{why}}.',
  outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  defaultProvider: route.provider, defaultModel: route.model, defaultPhase: 'Custom summary', status: 'ready',
})
const code = (): CodeNodeDescriptor => ({ type: 'custom.code', version: 1,
  coordinates: { package: '@example/nodes', export: 'CodeNode' }, checksum: 'a'.repeat(64), enabled: false })

function rejected(run: () => unknown, expected: TemplateErrorCode): TemplateError {
  try { run() } catch (error) {
    expect(error).toBeInstanceOf(TemplateError)
    if (!(error instanceof TemplateError)) throw error
    expect(error.code).toBe(expected)
    return error
  }
  throw new Error(`expected ${expected}`)
}

describe('custom node definitions', () => {
  it('registers a copied schema and disposes only its own contribution', () => {
    const nodes = new Map<string, NodeTypeDefinition>()
    const raw = data()
    const remove = registerDataNodeTemplate(raw, nodes, config)
    const registered = nodes.get(raw.type)!
    expect(registered).toEqual(raw)
    expect(registered.outputSchema).not.toBe(raw.outputSchema)
    expect(registered.outputSchema.properties).not.toBe(raw.outputSchema.properties)
    remove()
    expect(nodes.size).toBe(0)
    const dispose = registerDataNodeTemplate(raw, nodes, config)
    const replacement = { ...registered }
    nodes.set(raw.type, replacement)
    dispose()
    expect(nodes.get(raw.type)).toBe(replacement)
  })

  it('requires data fields, positive versions, valid status and authorised routes', () => {
    for (const raw of [null, [], { ...data(), type: '' }, { ...data(), promptTemplate: '' },
      { ...data(), defaultPhase: '' }, { ...data(), status: 'enabled' }, { ...data(), extra: 1 }]) {
      rejected(() => registerDataNodeTemplate(raw, new Map(), config), 'template-node-missing')
    }
    for (const version of [0, 1.5, '2']) rejected(() => registerDataNodeTemplate({ ...data(), version }, new Map(), config), 'template-version-conflict')
    for (const patch of [{ defaultProvider: '' }, { defaultModel: '' }]) {
      rejected(() => registerDataNodeTemplate({ ...data(), ...patch }, new Map(), config), 'template-route-not-allowed')
    }
    rejected(() => registerDataNodeTemplate(data(), new Map()), 'template-route-not-allowed')
  })

  it('uses the shared raw-schema subset and rejects code fields and array limits', () => {
    for (const field of ['code', 'script', 'js']) rejected(() => registerDataNodeTemplate({ ...data(), [field]: '' }, new Map(), config), 'code-node-not-enabled')
    for (const outputSchema of [null, { type: 'string' }, { type: 'object', properties: { items: { type: 'array', items: { type: 'string' }, minItems: 1 } } },
      { type: 'object', properties: { items: { type: 'array', items: { type: 'string' }, maxItems: 3 } } }]) {
      const error = rejected(() => registerDataNodeTemplate({ ...data(), outputSchema }, new Map(), config), 'template-version-conflict')
      expect(error.cause).toHaveProperty('name', 'JsonSchemaError')
    }
  })

  it('rejects existing and planned names and all duplicate versions', () => {
    for (const type of ['facts.list', 'web.search']) rejected(() => registerDataNodeTemplate({ ...data(), type }, new Map(), config), 'template-version-conflict')
    const nodes = new Map<string, NodeTypeDefinition>()
    registerDataNodeTemplate(data(), nodes, config)
    for (const version of [2, 3]) rejected(() => registerDataNodeTemplate({ ...data(), version }, nodes, config), 'template-version-conflict')
    expect(() => resolveNodeType('facts.list', 1, [{ ...data(), type: 'facts.list' }])).toThrow(RegistryError)
  })

  it('compiles custom data and exposes ready type, slots, and versions to generation', () => {
    const nodes = new Map<string, NodeTypeDefinition>()
    registerDataNodeTemplate(data(), nodes, config)
    const dataNodes = [...nodes.values()]
    const scoped = { ...config, dataNodes }
    const plan = { version: 1, name: 'custom', nodes: [{ id: 'summary', type: data().type, version: 2, slots: { pick: 'fact', why: 'reason' } }], emit: ['summary'] }
    const compiled = compilePlan(plan, scoped)
    expect(compiled.args.nodes[0]).toMatchObject({ promptTemplate: data().promptTemplate, outputSchema: data().outputSchema, ...route })
    expect(() => compilePlan(plan, { ...scoped, allowedModels: [] })).toThrow(CompileError)
    expect(() => compilePlan(plan, config)).toThrow(RegistryError)
    expect(buildGeneratorSchema(dataNodes)).toMatchObject({ properties: { nodes: { items: { properties: {
      type: { enum: ['llm.text', 'facts.list', 'verdict', 'custom.summary'] }, version: { enum: [1, 2] },
      slots: { properties: { pick: { type: 'string' }, why: { type: 'string' } } },
    } } } } })
    expect(generatePlan(plan, { ...scoped, nodeTemplates: [], workflowTemplates: [] })).toEqual(plan)
    expect(buildTemplateGeneratorSchema([], dataNodes)).toEqual(buildGeneratorSchema(dataNodes))
    expect(buildTemplateGeneratorOutputSchema([], dataNodes)).toEqual(buildGeneratorSchema(dataNodes))
  })

  it('keeps custom planned nodes out of generation and execution', () => {
    const nodes = new Map<string, NodeTypeDefinition>()
    registerDataNodeTemplate({ ...data(), status: 'planned' }, nodes, config)
    expect(listGeneratorNodeTypes([...nodes.values()])).toHaveLength(3)
    expect(() => resolveNodeType(data().type, 2, [...nodes.values()])).toThrow('planned')
  })

  it('validates inline definitions, version matching, schema ids and conflicting data', () => {
    const raw = { name: 'custom', type: data().type, version: 2, slots: {}, definition: data() }
    expect(validateNodeTemplate(raw, config).definition).toEqual(data())
    expect(validateNodeTemplate(raw, { ...config, dataNodes: [data()] }).definition).toEqual(data())
    rejected(() => validateNodeTemplate({ ...raw, definition: { ...data(), version: 3 } }, config), 'template-version-conflict')
    rejected(() => validateNodeTemplate({ ...raw, schema: 'text.v1' }, config), 'template-version-conflict')
    rejected(() => validateNodeTemplate(raw, { ...config, dataNodes: [{ ...data(), promptTemplate: 'Different' }] }), 'template-version-conflict')
    const profile = new Config({ ...config, nodeTemplates: [raw], workflowTemplates: [{ name: 'inline-custom',
      nodes: [{ id: 'summary', type: data().type, version: 2, template: 'custom' }], edges: [], emit: ['summary'] }] })
    expect(profile.dataNodes).toHaveLength(1)
    const plan = buildPlanFromTemplate('inline-custom', profile.workflowTemplates!, profile.nodeTemplates, { ...config, dataNodes: profile.dataNodes! })
    expect(compilePlan(plan, { ...config, dataNodes: profile.dataNodes! }).args.nodes[0]!.outputSchema).toEqual(data().outputSchema)
  })

  it('records inert coordinates, normalizes fingerprints and disposes its own metadata', () => {
    const nodes = new Map<string, CodeNodeDescriptor>()
    const remove = recordCodeNodeTemplate({ ...code(), checksum: 'A'.repeat(64) }, nodes, 'a'.repeat(64))
    expect(nodes.get(code().type)).toEqual(code())
    remove()
    expect(nodes.size).toBe(0)
    const dispose = recordCodeNodeTemplate(code(), nodes)
    const replacement = { ...code() }
    nodes.set(code().type, replacement)
    dispose()
    expect(nodes.get(code().type)).toBe(replacement)
  })

  it('rejects enabled code, path coordinates, invalid fields and versions', () => {
    for (const raw of [null, { ...code(), enabled: true }, { ...code(), coordinates: 'file:///node.js' },
      { ...code(), coordinates: { package: '../file', export: 'Node' } }, { ...code(), coordinates: { package: '@example/nodes', export: 'a/b' } },
      { ...code(), coordinates: { package: '', export: 'Node' } }, { ...code(), coordinates: { package: '@example/nodes', export: '' } }]) {
      rejected(() => recordCodeNodeTemplate(raw, new Map()), 'code-node-not-enabled')
    }
    rejected(() => recordCodeNodeTemplate({ ...code(), type: '' }, new Map()), 'template-node-missing')
    rejected(() => recordCodeNodeTemplate({ ...code(), path: '/code.js' }, new Map()), 'template-node-missing')
    rejected(() => recordCodeNodeTemplate({ ...code(), coordinates: { ...code().coordinates, path: '/code.js' } }, new Map()), 'template-node-missing')
    for (const version of [0, 1.5, '1']) rejected(() => recordCodeNodeTemplate({ ...code(), version }, new Map()), 'template-version-conflict')
    for (const checksum of ['', 1, 'z'.repeat(64)]) rejected(() => recordCodeNodeTemplate({ ...code(), checksum }, new Map()), 'template-version-conflict')
  })

  it('rejects checksum mismatches, duplicates and reserved code types', () => {
    rejected(() => recordCodeNodeTemplate(code(), new Map(), 'b'.repeat(64)), 'template-version-conflict')
    const nodes = new Map<string, CodeNodeDescriptor>()
    recordCodeNodeTemplate(code(), nodes)
    rejected(() => recordCodeNodeTemplate({ ...code(), checksum: 'b'.repeat(64) }, nodes), 'template-version-conflict')
    rejected(() => recordCodeNodeTemplate(code(), nodes), 'template-version-conflict')
    rejected(() => recordCodeNodeTemplate({ ...code(), type: 'web.search' }, new Map()), 'template-version-conflict')
  })

  it('refuses every recorded code type during compilation and keeps it out of schemas', () => {
    const scoped = { ...config, codeNodes: [code()] }
    for (const version of [1, 2]) {
      rejected(() => compilePlan({ version: 1, name: 'code', nodes: [{ id: 'code', type: code().type, version }], emit: ['code'] }, scoped), 'code-node-not-enabled')
    }
    expect(new Config({ codeNodes: [code()] }).codeNodes).toEqual([code()])
    expect(() => new Config({ ...config, dataNodes: [{ ...data(), type: code().type }], codeNodes: [code()] })).toThrow('conflicts with a data definition')
    expect(() => new Config({ ...config, dataNodes: [data()], nodeTemplates: [{ name: 'custom', type: data().type, version: 2, slots: {}, definition: data() }] })).toThrow('conflicts')
    expect(JSON.stringify(buildGeneratorSchema())).not.toContain(code().type)
  })

  it('rejects malformed profile entries before collecting inline definitions', () => {
    for (const template of [null, 123, { name: 'bad', definition: undefined }]) {
      // @ts-expect-error malformed profile entries are rejected at runtime
      expect(() => new Config({ nodeTemplates: [template] })).toThrow(TemplateError)
    }
    // @ts-expect-error malformed code descriptors are rejected at runtime
    expect(() => new Config({ codeNodes: [null] })).toThrow(TemplateError)
  })
})
