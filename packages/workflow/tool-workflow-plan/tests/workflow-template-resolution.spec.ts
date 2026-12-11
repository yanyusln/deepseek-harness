import { describe, expect, it } from 'vitest'
import {
  TemplateError, resolveWorkflowTemplate,
  type NodeTemplate, type TemplateErrorCode, type WorkflowTemplate,
} from '../src/templates.ts'
import { compilePlan } from '../src/compile.ts'
import { RegistryError } from '../src/registry.ts'

describe('workflow template resolution', () => {
  const workflow = (): WorkflowTemplate => ({
    name: 'facts-pick-summary',
    nodes: [
      { id: 'facts', type: 'facts.list', version: 1, template: 'seven-facts', slots: { topic: 'earth', count: 0 } },
      { id: 'pick', type: 'verdict', version: 1, onError: 'skip', phase: 'Choose', label: 'Choose one' },
      { id: 'summary', type: 'llm.text', version: 1, template: 'short-summary' },
    ],
    edges: [
      { from: 'pick', to: 'summary', as: 'why' },
      { from: 'facts', to: 'pick', as: 'facts' },
      { from: 'pick', to: 'summary', as: 'pick' },
    ],
    emit: ['summary', 'facts'],
  })
  const defaults = (): NodeTemplate[] => [
    { name: 'seven-facts', type: 'facts.list', version: 1, slots: { topic: 'seven', count: 3, enabled: true } },
    { name: 'short-summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize briefly.' } },
  ]

  function rejected(run: () => unknown, code: TemplateErrorCode): TemplateError {
    try {
      run()
    } catch (error) {
      expect(error).toBeInstanceOf(TemplateError)
      if (!(error instanceof TemplateError)) throw error
      expect(error.name).toBe('TemplateError')
      expect(error.code).toBe(code)
      return error
    }
    throw new Error(`expected TemplateError ${code}`)
  }

  function context(error: TemplateError, id: string, type: string, version: number): void {
    expect(error.message).toContain('workflow template "facts-pick-summary"')
    expect(error.message).toContain(`node "${id}" ${type} v${version}`)
  }

  it('expands defaults and edges while preserving node, binding, and emit order', () => {
    const result = resolveWorkflowTemplate('facts-pick-summary', [workflow()], defaults())
    expect(result).toEqual({
      name: 'facts-pick-summary',
      nodes: [
        { id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'earth', count: 0, enabled: true }, inputs: [] },
        { id: 'pick', type: 'verdict', version: 1, onError: 'skip', phase: 'Choose', label: 'Choose one',
          inputs: [{ from: 'facts', as: 'facts' }] },
        { id: 'summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize briefly.' },
          inputs: [{ from: 'pick', as: 'why' }, { from: 'pick', as: 'pick' }] },
      ],
      emit: ['summary', 'facts'],
    })
    expect(Object.keys(result)).toEqual(['name', 'nodes', 'emit'])
    for (const node of result.nodes) expect(node).not.toHaveProperty('template')
  })

  it('copies containers and leaves frozen workflow and node templates unchanged', () => {
    const raw = workflow()
    const frozen: WorkflowTemplate = Object.freeze({
      ...raw, nodes: Object.freeze(raw.nodes.map(node => Object.freeze(node))),
      edges: Object.freeze(raw.edges.map(edge => Object.freeze(edge))), emit: Object.freeze([...raw.emit]),
    })
    const templates = defaults().map(template => Object.freeze({ ...template, slots: Object.freeze(template.slots) }))
    const before = JSON.stringify([frozen, templates])
    const result = resolveWorkflowTemplate(frozen.name, [frozen], templates)
    expect(JSON.stringify([frozen, templates])).toBe(before)
    expect(result.nodes).not.toBe(frozen.nodes)
    expect(result.nodes[0]).not.toBe(frozen.nodes[0])
    expect(result.nodes[0]!.slots).not.toBe(frozen.nodes[0]!.slots)
    expect(result.nodes[0]!.slots).not.toBe(templates[0]!.slots)
    expect(result.nodes[1]!.inputs![0]).not.toBe(frozen.edges[1])
    expect(result.emit).not.toBe(frozen.emit)
  })

  it('resolves inline nodes without a node-template list or explicit config', () => {
    const raw: WorkflowTemplate = { name: 'inline', nodes: [{ id: 'one', type: 'llm.text', version: 1 }], edges: [], emit: ['one'] }
    expect(resolveWorkflowTemplate(raw.name, [raw])).toEqual({
      name: 'inline', nodes: [{ id: 'one', type: 'llm.text', version: 1, inputs: [] }], emit: ['one'],
    })
  })

  it('rejects empty, unknown, and ambiguous workflow names', () => {
    rejected(() => resolveWorkflowTemplate('', [workflow()]), 'template-node-missing')
    expect(rejected(() => resolveWorkflowTemplate('unknown', [workflow()]), 'template-node-missing').message)
      .toContain('workflow template "unknown" was not found')
    rejected(() => resolveWorkflowTemplate(workflow().name, [workflow(), workflow()], defaults()), 'template-version-conflict')
  })

  it('validates the selected workflow before expansion and leaves unrelated entries unresolved', () => {
    const raw = workflow()
    const scripted = { ...raw, script: 'blocked' }
    rejected(() => resolveWorkflowTemplate(raw.name, [scripted], defaults()), 'code-node-not-enabled')
    const missing = { ...raw, edges: [{ from: 'missing', to: 'pick', as: 'facts' }] }
    rejected(() => resolveWorkflowTemplate(raw.name, [missing], defaults()), 'template-node-missing')
    expect(resolveWorkflowTemplate(raw.name, [{ ...scripted, name: 'other' }, raw], defaults()).name).toBe(raw.name)
  })

  it('fails at the first missing node template with workflow, node, version, and cause', () => {
    const error = rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()]), 'template-node-missing')
    context(error, 'facts', 'facts.list', 1)
    expect(error.message).toContain('node template "seven-facts" was not found')
    expect(error.message).not.toContain('short-summary')
    expect(error.cause).toBeInstanceOf(TemplateError)
  })

  it('rejects unknown, planned, and unsupported registry nodes with their original reasons', () => {
    for (const [type, version, code, reason] of [
      ['missing', 1, 'template-node-missing', 'unknown-type'],
      ['web.search', 1, 'template-node-missing', 'not-ready'],
      ['facts.list', 2, 'template-version-conflict', 'version-mismatch'],
    ] as const) {
      const raw: WorkflowTemplate = { ...workflow(), nodes: [{ id: 'broken', type, version }], edges: [], emit: ['broken'] }
      const error = rejected(() => resolveWorkflowTemplate(raw.name, [raw]), code)
      context(error, 'broken', type, version)
      expect(error.cause).toBeInstanceOf(RegistryError)
      expect(error.cause).toMatchObject({ name: 'RegistryError', reason })
    }
  })

  it('rejects mismatched node templates and conflicting named versions', () => {
    const wrongType: NodeTemplate = { ...defaults()[0]!, type: 'llm.text', slots: { instruction: 'text' } }
    const error = rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()], [wrongType]), 'template-version-conflict')
    context(error, 'facts', 'facts.list', 1)
    expect(error.cause).toBeInstanceOf(TemplateError)
    rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()], [
      defaults()[0]!, { ...defaults()[0]!, version: 2 },
    ]), 'template-version-conflict')
    const unsupported = rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()], [
      { ...defaults()[0]!, version: 2 },
    ]), 'template-version-conflict')
    context(unsupported, 'facts', 'facts.list', 1)
  })

  it('propagates schema and code-field denials from node-template validation', () => {
    const schema = rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()], [
      { ...defaults()[0]!, schema: 'pick.v1' },
    ]), 'template-version-conflict')
    context(schema, 'facts', 'facts.list', 1)
    const code = rejected(() => resolveWorkflowTemplate(workflow().name, [workflow()], [
      { ...defaults()[0]!, slots: { script: 'blocked' } },
    ]), 'code-node-not-enabled')
    context(code, 'facts', 'facts.list', 1)
    expect(code.cause).toMatchObject({ code: 'code-node-not-enabled' })
  })

  it('inherits authorised template routes and preserves authorised explicit overrides', () => {
    const route = { provider: 'ollama-local', model: 'qwen3.5:9b' }
    const override = { provider: 'ollama-local', model: 'qwen3.5:4b' }
    const templates = [{ ...defaults()[0]!, model: route }, defaults()[1]!]
    const config = { allowedModels: [route, override] }
    const raw = workflow()
    expect(resolveWorkflowTemplate(raw.name, [raw], templates, config).nodes[0]).toMatchObject(route)
    const explicit = { ...raw, nodes: [{ ...raw.nodes[0]!, ...override }, ...raw.nodes.slice(1)] }
    expect(resolveWorkflowTemplate(raw.name, [explicit], templates, config).nodes[0]).toMatchObject(override)
    const error = rejected(() => resolveWorkflowTemplate(raw.name, [raw], templates), 'template-route-not-allowed')
    context(error, 'facts', 'facts.list', 1)
  })

  it('leaves explicit inline route permissions to the ordinary compiler', () => {
    const route = { provider: 'custom', model: 'explicit' }
    const raw: WorkflowTemplate = {
      name: 'inline', nodes: [{ id: 'one', type: 'llm.text', version: 1, ...route }], edges: [], emit: ['one'],
    }
    const resolved = resolveWorkflowTemplate(raw.name, [raw])
    expect(resolved.nodes[0]).toMatchObject(route)
    expect(() => compilePlan({ version: 1, ...resolved }, { allowedModels: [] })).toThrow('is not allowed')
  })

  it('preserves forward, self, and duplicate bindings for rejection by the ordinary compiler', () => {
    for (const edges of [
      [{ from: 'summary', to: 'pick', as: 'facts' }],
      [{ from: 'pick', to: 'pick', as: 'facts' }],
      [{ from: 'facts', to: 'pick', as: 'facts' }, { from: 'facts', to: 'pick', as: 'facts' }],
    ]) {
      const raw = { ...workflow(), edges }
      const resolved = resolveWorkflowTemplate(raw.name, [raw], defaults())
      expect(resolved.nodes.map(node => node.id)).toEqual(['facts', 'pick', 'summary'])
      expect(resolved.nodes[1]!.inputs).toEqual(edges.map(({ from, as }) => ({ from, as })))
      expect(() => compilePlan({ version: 1, ...resolved }, { allowedModels: [] })).toThrow()
    }
  })
})
