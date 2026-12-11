import { describe, expect, it } from 'vitest'
import { TemplateError, validateWorkflowTemplate, type TemplateErrorCode } from '../src/templates.ts'
import { CompileError } from '../src/compile.ts'

describe('workflow templates', () => {
  const base = () => ({
    name: 'facts-and-pick',
    nodes: [
      { id: 'facts', type: 'facts.list', version: 1, template: 'seven-facts', slots: { topic: 'seven' } },
      { id: 'pick', type: 'verdict', version: 1 },
    ],
    edges: [{ from: 'facts', to: 'pick', as: 'facts' }],
    emit: ['pick'],
  })

  function reject(input: unknown, code: TemplateErrorCode = 'template-node-missing', message = ''): TemplateError {
    try {
      validateWorkflowTemplate(input)
    } catch (error) {
      expect(error).toBeInstanceOf(TemplateError)
      if (!(error instanceof TemplateError)) throw error
      expect(error.name).toBe('TemplateError')
      expect(error.code).toBe(code)
      expect(error.message).toContain(message)
      return error
    }
    throw new Error(`expected TemplateError ${code}`)
  }

  it('preserves node data and copies node, slot, edge, and emit containers', () => {
    const raw = base()
    const result = validateWorkflowTemplate(raw)
    const sourceNode = raw.nodes[0]!
    const validatedNode = result.nodes[0]!
    const sourceEdge = raw.edges[0]!
    expect(result).toEqual(raw)
    expect(result).not.toBe(raw)
    expect(result.nodes).not.toBe(raw.nodes)
    expect(validatedNode).not.toBe(sourceNode)
    expect(validatedNode.slots).not.toBe(sourceNode.slots)
    expect(result.edges).not.toBe(raw.edges)
    expect(result.edges[0]).not.toBe(raw.edges[0])
    expect(result.emit).not.toBe(raw.emit)
    sourceNode.slots!.topic = 'changed'
    sourceEdge.from = 'changed'
    raw.emit[0] = 'changed'
    expect(validatedNode.slots).toEqual({ topic: 'seven' })
    expect(result.edges[0]).toEqual({ from: 'facts', to: 'pick', as: 'facts' })
    expect(result.emit).toEqual(['pick'])
  })

  it('accepts a single node without edges, slots, or template defaults', () => {
    const raw = { name: 'one', nodes: [{ id: 'text', type: 'llm.text', version: 1 }], edges: [], emit: ['text'] }
    expect(validateWorkflowTemplate(raw)).toEqual(raw)
  })

  it('preserves explicit metadata and routes without resolving templates or registry entries', () => {
    const raw = {
      ...base(),
      nodes: [{ id: 'custom', type: 'custom.pending', version: 2, template: 'unknown-yet',
        slots: {}, onError: 'retry', phase: '', label: '', provider: 'custom', model: 'explicit' }],
      edges: [], emit: ['custom'],
    }
    expect(validateWorkflowTemplate(raw)).toEqual(raw)
  })

  it('accepts existing endpoints before serial dependency order is checked during compilation', () => {
    const raw = { ...base(), edges: [{ from: 'pick', to: 'facts', as: 'pick' }] }
    expect(validateWorkflowTemplate(raw)).toEqual(raw)
  })

  it('rejects malformed workflow fields and empty node or emit arrays', () => {
    for (const input of [null, [], 'template', 1]) reject(input)
    for (const name of [undefined, '', 1]) reject({ ...base(), name })
    for (const nodes of [undefined, null, {}, []]) reject({ ...base(), nodes })
    for (const edges of [undefined, null, {}]) reject({ ...base(), edges })
    for (const emit of [undefined, null, {}, []]) reject({ ...base(), emit })
    reject({ ...base(), extra: 1 }, 'template-node-missing', 'workflow template "facts-and-pick" has unknown field "extra"')
  })

  it('rejects duplicate node ids and invalid node identity with workflow context', () => {
    reject({ ...base(), nodes: [base().nodes[0], base().nodes[0]] }, 'template-node-missing', '"facts" is duplicated')
    for (const node of [null, [], 'node']) reject({ ...base(), nodes: [node] }, 'template-node-missing', 'facts-and-pick')
    for (const patch of [{ id: '' }, { id: 1 }, { type: '' }, { type: 1 }]) {
      reject({ ...base(), nodes: [{ ...base().nodes[0], ...patch }] }, 'template-node-missing', 'facts-and-pick')
    }
  })

  it('rejects malformed versions with the frozen version-conflict code', () => {
    for (const version of [undefined, '1', 0, -1, 1.5, NaN, Infinity]) {
      reject({ ...base(), nodes: [{ ...base().nodes[0], version }] }, 'template-version-conflict', 'node "facts" version')
    }
  })

  it('retains the Plan validation failure as the structured template error cause', () => {
    const error = reject({ ...base(), nodes: [base().nodes[0], base().nodes[0]] })
    expect(error.cause).toBeInstanceOf(CompileError)
    expect(error.cause).toMatchObject({ name: 'CompileError', reason: 'invalid-plan' })
  })

  it('rejects malformed template references, slots, and Plan metadata', () => {
    for (const template of ['', 1, null]) reject({ ...base(), nodes: [{ ...base().nodes[0], template }] })
    for (const patch of [
      { slots: [] }, { slots: null }, { inputs: [] }, { extra: 1 }, { onError: 'continue' },
      { phase: 1 }, { label: 1 }, { provider: 'only' }, { model: 'only' },
      { provider: '', model: 'm' }, { provider: 'p', model: '' },
    ]) reject({ ...base(), nodes: [{ ...base().nodes[0], ...patch }] })
  })

  it('rejects code, script, and js at workflow, node, slot, and edge levels', () => {
    for (const key of ['code', 'script', 'js']) {
      reject({ ...base(), [key]: '' }, 'code-node-not-enabled', 'workflow template "facts-and-pick"')
      reject({ ...base(), nodes: [{ ...base().nodes[0], [key]: null }] }, 'code-node-not-enabled', 'nodes[0]')
      reject({ ...base(), nodes: [{ ...base().nodes[0], slots: { [key]: undefined } }] }, 'code-node-not-enabled', '.slots')
      reject({ ...base(), edges: [{ ...base().edges[0], [key]: false }] }, 'code-node-not-enabled', 'edges[0]')
    }
  })

  it('requires both edge endpoints to reference existing nodes', () => {
    for (const key of ['from', 'to']) {
      for (const value of [undefined, '', 1, 'missing']) {
        reject({ ...base(), edges: [{ ...base().edges[0], [key]: value }] }, 'template-node-missing', `.${key}`)
      }
    }
  })

  it('rejects malformed edges and invalid source field identifiers', () => {
    for (const edge of [null, [], 'edge']) reject({ ...base(), edges: [edge] })
    reject({ ...base(), edges: [{ ...base().edges[0], extra: 1 }] }, 'template-node-missing', 'unknown field "extra"')
    for (const as of [undefined, '', 1, '1facts', 'facts.name', 'two words']) {
      reject({ ...base(), edges: [{ ...base().edges[0], as }] }, 'template-node-missing', '.as must be an identifier')
    }
  })

  it('requires every emitted value to reference a node id', () => {
    for (const emit of [[undefined], [''], [1], ['missing'], ['facts', 'missing']]) {
      reject({ ...base(), emit }, 'template-node-missing', 'emit')
    }
    const raw = { ...base(), emit: ['pick', 'facts'] }
    expect(validateWorkflowTemplate(raw).emit).toEqual(['pick', 'facts'])
  })
})
