import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  TemplateError, validateWorkflowTemplate, type EditableWorkflowTemplate, type PlaceholderNode,
  type WorkflowTemplate, type WorkflowTemplateNode,
} from '../src/templates.ts'
import { Config } from '../src/index.ts'
import { compilePlan, CompileError } from '../src/compile.ts'
import { buildTemplateGeneratorOutputSchema, buildTemplateGeneratorSchema, generatePlan } from '../src/generator.ts'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'

const missing: PlaceholderNode = {
  id: 'summary', type: 'unavailable.summary', version: 3, placeholder: true,
  template: 'original-summary', slots: { instruction: 'Summarize the fact.' }, label: 'Repair summary',
}
const draft: EditableWorkflowTemplate = {
  name: 'repair-summary', nodes: [{ id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } }, missing],
  edges: [{ from: 'facts', to: 'summary', as: 'facts' }], emit: ['summary'],
}

describe('placeholder node authoring', () => {
  it('retains unresolved references for viewing and keeps editing types separate from configured workflows', () => {
    expectTypeOf<PlaceholderNode>().not.toExtend<WorkflowTemplateNode>()
    expectTypeOf<EditableWorkflowTemplate>().not.toExtend<WorkflowTemplate>()
    expectTypeOf<PlaceholderNode['placeholder']>().toEqualTypeOf<true>()
    expect(draft.nodes.map(node => ({ id: node.id, type: node.type, version: node.version, placeholder: node.placeholder })))
      .toEqual([{ id: 'facts', type: 'facts.list', version: 1, placeholder: undefined },
        { id: 'summary', type: 'unavailable.summary', version: 3, placeholder: true }])
    expect(draft.edges).toEqual([{ from: 'facts', to: 'summary', as: 'facts' }])
    expect(draft.emit).toEqual(['summary'])
  })

  it('allows an editor to repair a reference and remove the marker before ordinary validation', () => {
    const { placeholder: _marker, template: _reference, ...original } = missing
    const ready: WorkflowTemplateNode = { ...original, type: 'llm.text', version: 1 }
    const edited: WorkflowTemplate = { ...draft, nodes: [draft.nodes[0] as WorkflowTemplateNode, ready] }
    expect(validateWorkflowTemplate(edited)).toEqual(edited)
    expect(missing).toMatchObject({ type: 'unavailable.summary', version: 3, placeholder: true, template: 'original-summary' })
  })

  it('keeps placeholder metadata out of configured templates, generated Plans and execution', () => {
    expect(() => validateWorkflowTemplate(draft)).toThrow(TemplateError)
    // Invalid input also proves the editor type cannot enter the profile's typed execution config.
    // @ts-expect-error editable templates containing placeholders are not WorkflowTemplate values
    expect(() => new Config({ workflowTemplates: [draft] })).toThrow(TemplateError)
    const plan = { version: 1, name: draft.name, nodes: [missing], emit: ['summary'] }
    expect(() => compilePlan(plan, { allowedModels: [] })).toThrow(CompileError)
    expect(() => generatePlan(plan, { allowedModels: [], nodeTemplates: [], workflowTemplates: [] })).toThrow(ToolArgsError)
    expect(missing.placeholder).toBe(true)
  })

  it('rejects a placeholder node with the dedicated executable-path error', () => {
    const expectPlaceholderError = (node: unknown, templateLabel: string): void => {
      try {
        compilePlan({ version: 1, name: draft.name, nodes: [node], emit: ['summary'] }, { allowedModels: [] })
      } catch (error) {
        expect(error).toBeInstanceOf(CompileError)
        expect((error as CompileError).reason).toBe('placeholder-not-executable')
        expect((error as Error).message).toContain('PLACEHOLDER_NOT_EXECUTABLE')
        expect((error as Error).message).toContain('"summary"')
        expect((error as Error).message).toContain(templateLabel)
        return
      }
      throw new Error('compilePlan accepted a placeholder node')
    }
    expectPlaceholderError(missing, '"original-summary"')
    expectPlaceholderError({ ...missing, template: '' }, '"<unknown>"')
  })

  it('keeps placeholder:false as an ordinary invalid field instead of a silent marker', () => {
    const plan = {
      version: 1,
      name: draft.name,
      nodes: [{ ...missing, placeholder: false }],
      emit: ['summary'],
    }
    try {
      compilePlan(plan, { allowedModels: [] })
    } catch (error) {
      expect(error).toBeInstanceOf(CompileError)
      expect((error as CompileError).reason).toBe('invalid-plan')
      return
    }
    throw new Error('compilePlan accepted placeholder:false')
  })

  it('never advertises placeholder in generator input or output schemas', () => {
    const configured: WorkflowTemplate = {
      name: 'configured',
      nodes: [{ id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } }],
      edges: [],
      emit: ['facts'],
    }
    const schemas = [
      buildTemplateGeneratorSchema([]),
      buildTemplateGeneratorOutputSchema([]),
      buildTemplateGeneratorSchema([configured]),
      buildTemplateGeneratorOutputSchema([configured]),
    ]
    for (const schema of schemas) expect(JSON.stringify(schema)).not.toContain('"placeholder"')
  })

  it('rejects a generated Plan that smuggles in placeholder metadata', () => {
    const plan = { version: 1, name: draft.name, nodes: [missing], emit: ['summary'] }
    try {
      generatePlan(plan, { allowedModels: [], nodeTemplates: [], workflowTemplates: [] })
    } catch (error) {
      expect(error).toBeInstanceOf(ToolArgsError)
      expect(String(error)).toContain('PLACEHOLDER_NOT_EXECUTABLE')
      expect(String(error)).toContain('"summary"')
      expect(String(error)).toContain('"original-summary"')
      return
    }
    throw new Error('generatePlan accepted a placeholder node')
  })
})
