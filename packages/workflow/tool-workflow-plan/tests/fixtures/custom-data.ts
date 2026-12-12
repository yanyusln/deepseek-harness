import type { DataNodeTemplate, CodeNodeDescriptor, WorkflowTemplate } from '../../src/templates.ts'

export const customRoute = { provider: 'ollama-local', model: 'qwen3.5:4b' }
export const customDataNode: DataNodeTemplate = {
  type: 'custom.summary', version: 2, promptTemplate: 'Summarize {{pick}}: {{why}}.',
  outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  defaultProvider: customRoute.provider, defaultModel: customRoute.model, defaultPhase: 'Custom summary', status: 'ready',
}
export const customCodeNode: CodeNodeDescriptor = {
  type: 'custom.code', version: 1, coordinates: { package: '@example/nodes', export: 'CodeNode' },
  checksum: 'a'.repeat(64), enabled: false,
}
export const customWorkflow: WorkflowTemplate = {
  name: 'custom-summary', nodes: [{ id: 'summary', type: 'custom.summary', version: 2, slots: { pick: 'seven', why: 'familiar' } }],
  edges: [], emit: ['summary'],
}
