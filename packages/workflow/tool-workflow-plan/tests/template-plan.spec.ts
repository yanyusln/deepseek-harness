import { describe, expect, it } from 'vitest'
import { buildPlanFromTemplate, TemplateError } from '../src/templates.ts'
import { CompileError, compilePlan } from '../src/compile.ts'
import { generatePlan, buildTemplateGeneratorSchema, buildTemplateGeneratorOutputSchema } from '../src/generator.ts'
import { buildGeneratorSchema } from '../src/registry.ts'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { runWorkflowGuest } from '@deepseek-ai/dsh-workflow-ptc/src/guest.ts'
import type { WorkflowGuestHost } from '@deepseek-ai/dsh-workflow-ptc/src/guest-types.ts'
import { nodeTemplates, workflowTemplates } from './fixtures/template-data.ts'

describe('template plan builder and generator', () => {
  const name = workflowTemplates[0]!.name
  const config = { workflowTemplates, nodeTemplates, allowedModels: [] }

  it('builds a normalized v1 Plan with the fixed interpreter and no authoring fields', () => {
    const plan = buildPlanFromTemplate(name, workflowTemplates, nodeTemplates)
    expect(Object.keys(plan)).toEqual(['version', 'name', 'nodes', 'emit'])
    expect(plan.version).toBe(1)
    const compiled = compilePlan(plan, config)
    expect(compiled.args.emit).toEqual(['summary'])
    expect(compiled.args.nodes.map(node => node.model)).toEqual(['qwen3.5:4b', 'qwen3.5:9b', 'qwen3.5:4b'])
    expect(plan).not.toHaveProperty('edges')
    for (const node of plan.nodes) expect(node).not.toHaveProperty('template')
  })

  it('builds an inline template with default node templates and config', () => {
    const raw = { name: 'inline', nodes: [{ id: 'one', type: 'llm.text', version: 1 }], edges: [], emit: ['one'] }
    expect(buildPlanFromTemplate(raw.name, [raw])).toMatchObject({ version: 1, name: 'inline', emit: ['one'] })
  })

  it('rejects missing workflows, nodes, and node-template versions', () => {
    expect(() => buildPlanFromTemplate('missing', workflowTemplates, nodeTemplates)).toThrow(TemplateError)
    expect(() => buildPlanFromTemplate(name, workflowTemplates)).toThrow(TemplateError)
    expect(() => buildPlanFromTemplate(name, workflowTemplates, [{ ...nodeTemplates[0]!, version: 2 }])).toThrow(TemplateError)
  })

  it('rejects forward, self, and duplicate dependencies before returning a Plan', () => {
    for (const edges of [
      [{ from: 'summary', to: 'pick', as: 'facts' }],
      [{ from: 'pick', to: 'pick', as: 'facts' }],
      [{ from: 'facts', to: 'pick', as: 'facts' }, { from: 'facts', to: 'pick', as: 'facts' }],
    ]) expect(() => buildPlanFromTemplate(name, [{ ...workflowTemplates[0]!, edges }], nodeTemplates)).toThrow(CompileError)
  })

  it('runs compiled template data through the shipped guest and projects only emit results', async () => {
    const compiled = compilePlan(buildPlanFromTemplate(name, workflowTemplates, nodeTemplates), config)
    const replies = [{ facts: ['a week has seven days'] }, { pick: 'a week has seven days', why: 'familiar' }, { text: 'short summary' }]
    const prompts: string[] = []
    const host: WorkflowGuestHost = {
      begin: async () => ({ body: compiled.script, args: compiled.args, meta: compiled.meta,
        limits: { maxConcurrentAgents: 1, maxTotalAgents: 3, maxItemsPerCall: 8, syncTimeoutMs: 5000 } }),
      async startChild(request) { prompts.push(request.prompt); return { callId: prompts.length, childId: `child-${prompts.length}` } },
      async childResult({ callId }) { return { output: [], structured: replies[callId - 1]!, stopReason: 'completed' } },
      async disposeChild() { return null }, async progress() { return null },
    }
    const result = await runWorkflowGuest(host)
    expect(result.stopReason).toBe('completed')
    expect(result.agentsStarted).toBe(3)
    expect(prompts[1]).toContain('["a week has seven days"]')
    expect(result.value).toEqual({ summary: { text: 'short summary' } })
  })

  it('keeps the frozen generator schemas when no workflows are configured', () => {
    expect(buildTemplateGeneratorSchema([])).toEqual(buildGeneratorSchema())
    expect(buildTemplateGeneratorOutputSchema([])).toEqual(buildGeneratorSchema())
  })

  it('exposes parallel in both generator schemas only when explicitly allowed', () => {
    expect(buildTemplateGeneratorSchema([], [], true)).toMatchObject({
      properties: { concurrency: { type: 'string', enum: ['serial', 'parallel'] } },
    })
    expect(buildTemplateGeneratorOutputSchema(workflowTemplates, [], true)).toMatchObject({
      properties: { concurrency: { type: 'string', enum: ['serial', 'parallel'] } },
    })
    expect(buildTemplateGeneratorOutputSchema(workflowTemplates)).toMatchObject({
      properties: { concurrency: { type: 'string', enum: ['serial'] } },
    })
  })

  it('describes exclusive template selection and a complete Plan output', () => {
    const input = buildTemplateGeneratorSchema(workflowTemplates)
    expect(input).toMatchObject({ oneOf: [buildGeneratorSchema(), { required: ['template'], additionalProperties: false,
      properties: { template: { enum: [name] } } }] })
    const output = buildTemplateGeneratorOutputSchema(workflowTemplates)
    expect(output).toMatchObject({ required: ['version', 'name', 'nodes', 'emit'] })
    expect(JSON.stringify(output)).not.toMatch(/"(template|script|code|js)"/)
    expect(JSON.stringify(output)).toContain('provider')
  })

  it('normalizes direct Plans and template selections through the same compiler', () => {
    const expected = buildPlanFromTemplate(name, workflowTemplates, nodeTemplates)
    expect(generatePlan({ template: name }, config)).toEqual(expected)
    const direct = { version: 1, name: 'one', nodes: [{ id: 'one', type: 'llm.text', version: 1 }], emit: ['one'] }
    expect(generatePlan(direct, config)).toEqual(direct)
  })

  it('rejects invalid selection forms and malformed direct Plans with INVALID_ARGS', () => {
    for (const input of [null, 1, [], {}, { template: '' }, { template: 1 }, { template: name, nodes: [] },
      { template: name, script: 'blocked' }, { template: 'missing' }]) {
      try { generatePlan(input, config); throw new Error('expected rejection') }
      catch (error) { expect(error).toBeInstanceOf(ToolArgsError); expect(error).toMatchObject({ code: 'INVALID_ARGS' }) }
    }
  })

  it('authorizes template routes and retains compilation failures as cause', () => {
    const route = { provider: 'ollama-local', model: 'qwen3.5:9b' }
    const routed = [{ ...nodeTemplates[0]!, model: route }, nodeTemplates[1]!]
    expect(generatePlan({ template: name }, { ...config, nodeTemplates: routed, allowedModels: [route] }).nodes[0]).toMatchObject(route)
    try { generatePlan({ template: name }, { ...config, nodeTemplates: routed }); throw new Error('expected rejection') }
    catch (error) { expect(error).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS', cause: { code: 'template-route-not-allowed' } }) }
    const explicit = { version: 1, name: 'one', nodes: [{ id: 'one', type: 'llm.text', version: 1, ...route }], emit: ['one'] }
    expect(() => generatePlan(explicit, { ...config, allowedModels: [route] })).toThrow('is not allowed')
  })
})
