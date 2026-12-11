import type { NodeTemplate, WorkflowTemplate } from '../../src/templates.ts'

export const nodeTemplates: NodeTemplate[] = [
  { name: 'seven-facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } },
  { name: 'short-summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize briefly.' } },
]

export const workflowTemplates: WorkflowTemplate[] = [{
  name: 'facts-pick-summary',
  nodes: [
    { id: 'facts', type: 'facts.list', version: 1, template: 'seven-facts' },
    { id: 'pick', type: 'verdict', version: 1, onError: 'abort', label: 'Choose one' },
    { id: 'summary', type: 'llm.text', version: 1, template: 'short-summary' },
  ],
  edges: [{ from: 'facts', to: 'pick', as: 'facts' }],
  emit: ['summary'],
}]
