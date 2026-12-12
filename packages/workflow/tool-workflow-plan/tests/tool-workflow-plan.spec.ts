import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { MemorySessionDataService, createInboxStub, createUnpublishedSession, unsupportedModel, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type JsonSchemaNode, type ToolCallParent, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { WorkflowEngine } from '@deepseek-ai/dsh-workflow'
import type { WorkflowResult, WorkflowRun, WorkflowStartRequest } from '@deepseek-ai/dsh-workflow'
import type { WorkflowRunId } from '@deepseek-ai/dsh-workflow/types'
import type { JobId, JobToolCall } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { runWorkflowGuest } from '@deepseek-ai/dsh-workflow-ptc/src/guest.ts'
import type { WorkflowGuestHost, WorkflowProgress } from '@deepseek-ai/dsh-workflow-ptc/src/guest-types.ts'
import type { ChildResult, ChildStartRequest, WorkerInit } from '@deepseek-ai/dsh-workflow-ptc/src/types.ts'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import PtcWorkflowEngine from '@deepseek-ai/dsh-workflow-ptc'
import { mountWorkflowRuntime } from '../../workflow-ptc/tests/setup.ts'
import { CompileError, compilePlan, type CompileConfig, type Plan } from '../src/compile.ts'
import { INTERPRETER_SCRIPT } from '../src/interpreter.ts'
import * as toolPlan from '../src/index.ts'
import { Config as ToolPlanConfig } from '../src/index.ts'
import {
  RegistryError,
  buildGeneratorSchema,
  listGeneratorNodeTypes,
  resolveNodeType,
} from '../src/registry.ts'
import { TemplateError, applyNodeTemplate, resolveNodeTemplate, validateNodeTemplate, type NodeTemplate, type TemplateErrorCode } from '../src/templates.ts'
import { nodeTemplates as fixtureNodeTemplates, workflowTemplates as fixtureWorkflowTemplates } from './fixtures/template-data.ts'
import { customDataNode, customCodeNode, customRoute, customWorkflow } from './fixtures/custom-data.ts'

describe('registry', () => {
  it('resolves the three ready node types', () => {
    expect(resolveNodeType('llm.text', 1).type).toBe('llm.text')
    expect(resolveNodeType('facts.list', 1).type).toBe('facts.list')
    expect(resolveNodeType('verdict', 1).type).toBe('verdict')
  })

  it('keeps the three output schemas exact', () => {
    expect(resolveNodeType('llm.text', 1).outputSchema).toEqual({
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    })
    expect(resolveNodeType('facts.list', 1).outputSchema).toEqual({
      type: 'object',
      properties: { facts: { type: 'array', items: { type: 'string' } } },
      required: ['facts'],
      additionalProperties: false,
    })
    expect(resolveNodeType('verdict', 1).outputSchema).toEqual({
      type: 'object',
      properties: { pick: { type: 'string' }, why: { type: 'string' } },
      required: ['pick', 'why'],
      additionalProperties: false,
    })
  })

  it('exposes only ready types to generators, in a fixed order', () => {
    expect(listGeneratorNodeTypes().map(definition => definition.type)).toEqual([
      'llm.text',
      'facts.list',
      'verdict',
    ])
  })

  it('builds the frozen generator schema from ready types and prompt slots', () => {
    const first = buildGeneratorSchema()
    const second = buildGeneratorSchema()
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(first).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['version', 'name', 'nodes', 'emit'],
      properties: {
        version: { type: 'integer', const: 1 },
        name: { type: 'string' },
        concurrency: { type: 'string', enum: ['serial'] },
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'type', 'version'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['llm.text', 'facts.list', 'verdict'] },
              version: { type: 'integer', const: 1 },
              slots: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  instruction: { type: 'string' },
                  topic: { type: 'string' },
                  facts: { type: 'string' },
                },
              },
              inputs: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['from', 'as'],
                  properties: {
                    from: { type: 'string' },
                    as: { type: 'string', enum: ['instruction', 'topic', 'facts'] },
                  },
                },
              },
            },
          },
        },
        emit: { type: 'array', items: { type: 'string' } },
      },
    })
  })

  it('advertises parallel in the generator schema only when explicitly allowed', () => {
    expect(buildGeneratorSchema([], true).properties).toHaveProperty('concurrency', { type: 'string', enum: ['serial', 'parallel'] })
    expect(buildGeneratorSchema().properties).toHaveProperty('concurrency', { type: 'string', enum: ['serial'] })
  })

  it('rejects an unknown node type', () => {
    expect(() => resolveNodeType('nope', 1)).toThrow(RegistryError)
    try {
      resolveNodeType('nope', 1)
    } catch (error) {
      expect((error as RegistryError).reason).toBe('unknown-type')
    }
  })

  it('rejects a version mismatch', () => {
    expect(() => resolveNodeType('llm.text', 2)).toThrow(RegistryError)
    try {
      resolveNodeType('llm.text', 2)
    } catch (error) {
      expect((error as RegistryError).reason).toBe('version-mismatch')
    }
  })

  it('rejects a planned node type', () => {
    expect(() => resolveNodeType('web.search', 1)).toThrow(RegistryError)
    try {
      resolveNodeType('web.search', 1)
    } catch (error) {
      expect((error as RegistryError).reason).toBe('not-ready')
    }
  })
})

interface InterpreterNode {
  id: string
  promptTemplate: string
  slots?: Record<string, unknown>
  inputs?: Array<{ from: string; as: string }>
  outputSchema?: Record<string, unknown>
  provider?: string
  model?: string
  phase?: string
  onError?: 'abort' | 'skip' | 'retry'
  maxRetries?: number
}

type ChildReply = (request: ChildStartRequest, callId: number) => ChildResult | Promise<ChildResult>

function guest(
  nodes: InterpreterNode[],
  emit: string[],
  reply: ChildReply,
  concurrency: 'serial' | 'parallel' = 'serial',
  waves: readonly (readonly string[])[] = [nodes.map(node => node.id)],
) {
  const requests: ChildStartRequest[] = []
  const events: WorkflowProgress[] = []
  const disposed: number[] = []
  const init: WorkerInit = {
    meta: { name: 'plan-interpreter', description: 'interpreter behavior tests' },
    body: INTERPRETER_SCRIPT,
    args: { nodes, emit, concurrency, waves: waves.map(wave => [...wave]) },
    limits: { maxConcurrentAgents: concurrency === 'parallel' ? 8 : 1, maxTotalAgents: 20, maxItemsPerCall: 8, syncTimeoutMs: 5000 },
  }
  const host: WorkflowGuestHost = {
    begin: async () => init,
    async startChild(request) {
      requests.push(request)
      return { callId: requests.length, childId: `child-${requests.length}` }
    },
    async childResult({ callId }) {
      return await reply(requests[callId - 1]!, callId)
    },
    async disposeChild({ callId }) {
      disposed.push(callId)
      return null
    },
    async progress(batch) {
      events.push(...batch)
      return null
    },
  }
  return { host, requests, events, disposed, run: () => runWorkflowGuest(host) }
}

const completed = (structured: unknown): ChildResult => ({ output: [], structured, stopReason: 'completed' })
const failed = (): ChildResult => ({ output: [], stopReason: 'failed' })

describe('interpreter', () => {
  it('keeps the fixed script data-only', () => {
    expect(INTERPRETER_SCRIPT).toContain('function fill(')
    expect(INTERPRETER_SCRIPT).toContain('await agent(prompt, opts)')
    expect(INTERPRETER_SCRIPT).not.toMatch(/\bsignal\b|process\.|setTimeout|fetch\(|require\(/)
  })

  it('runs three serial nodes with ordered calls, routes, schemas, and interpolation', async () => {
    const test = guest([
      {
        id: 'step1_facts',
        phase: 'Facts',
        provider: 'ollama-local',
        model: 'qwen3.5:4b',
        slots: { topic: 'the number seven' },
        promptTemplate: 'List facts about {{topic}}.',
        outputSchema: { type: 'object', properties: { facts: { type: 'array', items: { type: 'string' } } }, required: ['facts'], additionalProperties: false },
      },
      {
        id: 'step2_pick',
        phase: 'Pick',
        provider: 'ollama-local',
        model: 'qwen3.5:9b',
        inputs: [{ from: 'step1_facts', as: 'facts' }],
        promptTemplate: 'Pick from {{facts}}.',
        outputSchema: { type: 'object', properties: { pick: { type: 'string' }, why: { type: 'string' } }, required: ['pick', 'why'], additionalProperties: false },
      },
      {
        id: 'step3_summary',
        phase: 'Summary',
        provider: 'ollama-local',
        model: 'qwen3.5:4b',
        inputs: [{ from: 'step2_pick', as: 'pick' }],
        promptTemplate: 'Summarize {{pick}}.',
        outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
    ], ['step3_summary'], (_request, callId) => {
      if (callId === 1) return completed({ facts: ['a week has seven days'] })
      if (callId === 2) return completed({ pick: 'a week has seven days', why: 'familiar' })
      return completed({ text: 'summary: a week has seven days' })
    })

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(result.agentsStarted).toBe(3)
    expect(result.value).toEqual({ step3_summary: { text: 'summary: a week has seven days' } })
    expect(test.requests.map(request => [request.provider, request.model])).toEqual([
      ['ollama-local', 'qwen3.5:4b'],
      ['ollama-local', 'qwen3.5:9b'],
      ['ollama-local', 'qwen3.5:4b'],
    ])
    expect(test.requests[0]!.schema).toEqual({ type: 'object', properties: { facts: { type: 'array', items: { type: 'string' } } }, required: ['facts'], additionalProperties: false })
    expect(test.requests[1]!.schema).toEqual({ type: 'object', properties: { pick: { type: 'string' }, why: { type: 'string' } }, required: ['pick', 'why'], additionalProperties: false })
    expect(test.requests[2]!.schema).toEqual({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false })
    expect(test.requests[1]!.prompt).toContain('["a week has seven days"]')
    expect(test.requests[2]!.prompt).toContain('a week has seven days')
    expect(test.events).toContainEqual({ type: 'phase', title: 'Facts' })
    expect(test.disposed).toEqual([1, 2, 3])
  })

  it('interpolates strings, arrays, objects and code-looking slots as data only', async () => {
    const test = guest([{
      id: 'values',
      promptTemplate: '{{s}}|{{arr}}|{{obj}}|{{code}}',
      slots: { s: 'hello', arr: [1, 2], obj: { k: 'v' }, code: 'process.exit(1)' },
      outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    }], ['values'], request => completed({ text: request.prompt }))

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect((result.value as { values: { text: string } }).values.text).toBe('hello|[1,2]|{"k":"v"}|process.exit(1)')
  })

  it('fails loudly on a missing template slot', async () => {
    const test = guest([{
      id: 'broken',
      promptTemplate: '{{missing}}',
      slots: {},
    }], ['broken'], () => completed({ text: 'never' }))

    const result = await test.run()
    expect(result.stopReason).toBe('error')
    expect(test.requests).toHaveLength(0)
  })

  it('abort stops later nodes and never starts them', async () => {
    const test = guest([
      { id: 'first', promptTemplate: 'first', onError: 'abort' },
      { id: 'second', promptTemplate: 'second' },
    ], ['first', 'second'], (_request, callId) => callId === 1 ? failed() : completed({ text: 'never' }))

    const result = await test.run()
    expect(result.stopReason).toBe('error')
    expect(test.requests).toHaveLength(1)
  })

  it('skip writes null and continues to later nodes', async () => {
    const test = guest([
      { id: 'first', promptTemplate: 'first', onError: 'skip' },
      { id: 'second', promptTemplate: 'second', outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
    ], ['first', 'second'], (_request, callId) => callId === 1 ? failed() : completed({ text: 'after skip' }))

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(result.value).toEqual({ first: null, second: { text: 'after skip' } })
    expect(test.requests).toHaveLength(2)
  })

  it('retry succeeds on the second attempt', async () => {
    const test = guest([{
      id: 'retried',
      promptTemplate: 'retry me',
      onError: 'retry',
      maxRetries: 1,
      outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    }], ['retried'], (_request, callId) => callId === 1 ? failed() : completed({ text: 'ok' }))

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(result.value).toEqual({ retried: { text: 'ok' } })
    expect(test.requests).toHaveLength(2)
  })

  it('retry exhausts its budget and fails', async () => {
    const test = guest([{
      id: 'retried',
      promptTemplate: 'retry me',
      onError: 'retry',
      maxRetries: 1,
    }], ['retried'], () => failed())

    const result = await test.run()
    expect(result.stopReason).toBe('error')
    expect(test.requests).toHaveLength(2)
  })

  it('treats a completed child without structured output as null', async () => {
    const test = guest([{
      id: 'nullish',
      promptTemplate: 'no structured value',
      outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    }], ['nullish'], () => ({ output: [], stopReason: 'completed' }))

    const result = await test.run()
    expect(result.stopReason).toBe('error')
    expect(test.requests).toHaveLength(1)
  })

  it('returns only the emitted keys', async () => {
    const test = guest([
      { id: 'first', promptTemplate: 'first' },
      { id: 'second', promptTemplate: 'second', outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
    ], ['second'], () => completed({ text: 'kept' }))

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(result.value).toEqual({ second: { text: 'kept' } })
  })

  const textSchema = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  }

  it('runs independent nodes in one parallel wave and keeps emit order', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = 0
    const test = guest([
      { id: 'a', promptTemplate: 'a', outputSchema: textSchema },
      { id: 'b', promptTemplate: 'b', outputSchema: textSchema },
    ], ['b', 'a'], (_request, callId) => {
      started++
      if (started === 2) release()
      return gate.then(() => completed({ text: `v${callId}` }))
    }, 'parallel', [['a', 'b']])

    const result = await test.run()
    expect(started).toBe(2)
    expect(test.requests.map(request => request.prompt)).toEqual(['a', 'b'])
    expect(result.stopReason).toBe('completed')
    expect(result.value).toEqual({ b: { text: 'v2' }, a: { text: 'v1' } })
  })

  it('waits for earlier waves before interpolating dependent inputs', async () => {
    const namedSchema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' }, text: { type: 'string' } },
      required: ['a', 'b', 'text'],
      additionalProperties: false,
    }
    const test = guest([
      { id: 'a', promptTemplate: 'a', outputSchema: namedSchema },
      { id: 'b', promptTemplate: 'b', outputSchema: namedSchema },
      { id: 'c', promptTemplate: 'c {{a}} {{b}}', inputs: [{ from: 'a', as: 'a' }, { from: 'b', as: 'b' }], outputSchema: textSchema },
    ], ['c'], (_request, callId) => callId === 1
      ? completed({ a: 'v1', b: '', text: 'v1' })
      : callId === 2
        ? completed({ a: '', b: 'v2', text: 'v2' })
        : completed({ text: `v${callId}` }), 'parallel', [['a', 'b'], ['c']])

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(test.requests.map(request => request.prompt)).toEqual(['a', 'b', 'c v1 v2'])
    expect(result.value).toEqual({ c: { text: 'v3' } })
  })

  it('stops later waves when a parallel node aborts', async () => {
    const test = guest([
      { id: 'a', promptTemplate: 'a', outputSchema: textSchema },
      { id: 'b', promptTemplate: 'b', outputSchema: textSchema },
      { id: 'c', promptTemplate: 'c', outputSchema: textSchema },
    ], ['c'], (_request, callId) => callId === 1 ? failed() : completed({ text: `v${callId}` }), 'parallel', [['a', 'b'], ['c']])

    const result = await test.run()
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain('child agent returned null')
    expect(test.requests.map(request => request.prompt)).toEqual(['a', 'b'])
  })

  it('keeps skip and retry semantics inside a parallel wave', async () => {
    const test = guest([
      { id: 'a', promptTemplate: 'a', outputSchema: textSchema, onError: 'skip' },
      { id: 'b', promptTemplate: 'b', outputSchema: textSchema, onError: 'retry' },
    ], ['a', 'b'], (_request, callId) => {
      if (callId === 1 || callId === 2) return failed()
      return completed({ text: `v${callId}` })
    }, 'parallel', [['a', 'b']])

    const result = await test.run()
    expect(result.stopReason).toBe('completed')
    expect(test.requests.map(request => request.prompt)).toEqual(['a', 'b', 'b'])
    expect(result.value).toEqual({ a: null, b: { text: 'v3' } })
  })
})

describe('compile', () => {
  const config: CompileConfig = { allowedModels: [] }

  function validPlan(): Plan {
    return {
      version: 1,
      name: 'stage-b-local-serial',
      description: 'serial bridge compile fixture',
      nodes: [
        { id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' }, phase: 'Facts' },
        { id: 'pick', type: 'verdict', version: 1, inputs: [{ from: 'facts', as: 'facts' }], phase: 'Pick' },
        { id: 'summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize {{facts}} {{pick}}' }, inputs: [{ from: 'facts', as: 'facts' }, { from: 'pick', as: 'pick' }], phase: 'Summary' },
      ],
      emit: ['summary'],
    }
  }

  function expectInvalidPlan(plan: unknown, message: string): void {
    let thrown: unknown
    try {
      compilePlan(plan, config)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CompileError)
    const error = thrown as CompileError
    expect(error.reason).toBe('invalid-plan')
    expect(error.message).toContain(message)
  }

  it('rejects a non-object plan', () => {
    expectInvalidPlan(null, 'plan must be a plain object')
  })

  it('rejects a wrong plan version', () => {
    expectInvalidPlan({ ...validPlan(), version: 2 }, 'plan.version must be 1')
  })

  it('rejects an empty plan name', () => {
    expectInvalidPlan({ ...validPlan(), name: '' }, 'plan.name must be a non-empty string')
  })

  it('rejects an empty node list', () => {
    expectInvalidPlan({ ...validPlan(), nodes: [] }, 'plan.nodes must be a non-empty array')
  })

  it('rejects an empty emit list', () => {
    expectInvalidPlan({ ...validPlan(), emit: [] }, 'plan.emit must be a non-empty array')
  })

  it('rejects duplicate node ids', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[0] }] }, 'is duplicated')
  })

  it('rejects unknown top-level fields', () => {
    expectInvalidPlan({ ...validPlan(), extra: true }, 'plan has unknown field "extra"')
  })

  it('rejects unknown node fields', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], extra: true }, ...plan.nodes.slice(1)] }, 'nodes[0] has unknown field "extra"')
  })

  it('rejects node-level output schema', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], outputSchema: { type: 'object' } }, ...plan.nodes.slice(1)] }, 'nodes[0] has unknown field "outputSchema"')
  })

  it('rejects node-level prompt template', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], promptTemplate: '{{topic}}' }, ...plan.nodes.slice(1)] }, 'nodes[0] has unknown field "promptTemplate"')
  })

  it('rejects node-level script code', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], script: 'return 1' }, ...plan.nodes.slice(1)] }, 'nodes[0] has unknown field "script"')
  })

  it('rejects a missing dependency', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: 'missing', as: 'facts' }] }, plan.nodes[2]] }, 'from "missing" must reference an earlier node')
  })

  it('rejects a self dependency', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], inputs: [{ from: 'facts', as: 'facts' }] }, ...plan.nodes.slice(1)] }, 'from "facts" must reference an earlier node')
  })

  it('rejects a later dependency', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], inputs: [{ from: 'pick', as: 'pick' }] }, ...plan.nodes.slice(1)] }, 'from "pick" must reference an earlier node')
  })

  it('rejects duplicate binding names', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: 'facts', as: 'facts' }, { from: 'facts', as: 'facts' }] }, plan.nodes[2]] }, 'as "facts" is duplicated')
  })

  it('rejects a non-identifier binding name', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: 'facts', as: 'bad-name' }] }, plan.nodes[2]] }, 'as must be an identifier')
  })

  it('rejects a non-array inputs field', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], inputs: 'facts' }, ...plan.nodes.slice(1)] }, 'inputs must be an array when present')
  })

  it('rejects a malformed input binding', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: ['facts'] }, plan.nodes[2]] }, 'inputs[0] must be a plain object')
  })

  it('rejects unknown fields in an input binding', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: 'facts', as: 'facts', extra: true }] }, plan.nodes[2]] }, 'inputs[0] has unknown field "extra"')
  })

  it('rejects an empty dependency id', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: '', as: 'facts' }] }, plan.nodes[2]] }, 'from must be a non-empty string')
  })

  it('rejects an empty binding name', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], inputs: [{ from: 'facts', as: '' }] }, plan.nodes[2]] }, 'as must be an identifier')
  })

  it('uses registry default routes when the allow list is empty', () => {
    const compiled = compilePlan(validPlan(), config)
    expect(compiled.args.nodes.map(node => [node.provider, node.model])).toEqual([
      ['ollama-local', 'qwen3.5:4b'],
      ['ollama-local', 'qwen3.5:9b'],
      ['ollama-local', 'qwen3.5:4b'],
    ])
  })

  it('accepts an explicitly allowed route', () => {
    const plan = validPlan()
    const routed = { ...plan, nodes: [{ ...plan.nodes[0], provider: 'ollama-local', model: 'qwen3.5:9b' }, ...plan.nodes.slice(1)] }
    const compiled = compilePlan(routed, { allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:9b' }] })
    expect(compiled.args.nodes[0]).toMatchObject({ provider: 'ollama-local', model: 'qwen3.5:9b' })
  })

  it('rejects an explicit route outside the allow list', () => {
    const plan = validPlan()
    const routed = { ...plan, nodes: [{ ...plan.nodes[0], provider: 'ollama-local', model: 'qwen3.5:9b' }, ...plan.nodes.slice(1)] }
    let thrown: unknown
    try {
      compilePlan(routed, { allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:4b' }] })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CompileError)
    expect((thrown as CompileError).reason).toBe('route-not-allowed')
  })

  it('requires provider and model together', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], provider: 'ollama-local' }, ...plan.nodes.slice(1)] }, 'provider and model must be supplied together')
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], model: 'qwen3.5:4b' }, ...plan.nodes.slice(1)] }, 'provider and model must be supplied together')
  })

  it('rejects empty explicit provider and model values', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], provider: '', model: '' }, ...plan.nodes.slice(1)] }, 'provider and model must be non-empty strings')
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], provider: 'ollama-local', model: '' }, ...plan.nodes.slice(1)] }, 'provider and model must be non-empty strings')
  })

  it('fails fast on unknown, mismatched and planned node types', () => {
    const plan = validPlan()
    const cases: Array<[unknown, string]> = [
      [{ ...plan, nodes: [{ ...plan.nodes[0], type: 'nope' }, ...plan.nodes.slice(1)] }, 'unknown-type'],
      [{ ...plan, nodes: [{ ...plan.nodes[0], version: 2 }, ...plan.nodes.slice(1)] }, 'version-mismatch'],
      [{ ...plan, nodes: [{ ...plan.nodes[0], type: 'web.search' }, ...plan.nodes.slice(1)] }, 'not-ready'],
    ]
    for (const [candidate, reason] of cases) {
      let thrown: unknown
      try {
        compilePlan(candidate, config)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(RegistryError)
      expect((thrown as RegistryError).reason).toBe(reason)
    }
  })

  it('builds stage-a-equivalent args with schemas, routes, slots and bindings', () => {
    const plan: Plan = {
      version: 1,
      name: 'stage-a-local-serial',
      nodes: [
        { id: 'step1_facts', type: 'facts.list', version: 1, phase: 'Facts', provider: 'ollama-local', model: 'qwen3.5:4b', slots: { topic: 'the number seven' } },
        { id: 'step2_pick', type: 'verdict', version: 1, phase: 'Pick', provider: 'ollama-local', model: 'qwen3.5:9b', inputs: [{ from: 'step1_facts', as: 'facts' }] },
        { id: 'step3_summary', type: 'llm.text', version: 1, phase: 'Summary', provider: 'ollama-local', model: 'qwen3.5:4b', slots: { instruction: 'Write one short English summary.', marker: 'A-20261207-1' }, inputs: [{ from: 'step1_facts', as: 'facts' }, { from: 'step2_pick', as: 'pick' }, { from: 'step2_pick', as: 'why' }] },
      ],
      emit: ['step3_summary'],
    }
    const compiled = compilePlan(plan, {
      allowedModels: [
        { provider: 'ollama-local', model: 'qwen3.5:4b' },
        { provider: 'ollama-local', model: 'qwen3.5:9b' },
      ],
    })

    expect(compiled.args).toEqual({
      nodes: [
        {
          id: 'step1_facts',
          phase: 'Facts',
          provider: 'ollama-local',
          model: 'qwen3.5:4b',
          slots: { topic: 'the number seven' },
          promptTemplate: resolveNodeType('facts.list', 1).promptTemplate,
          outputSchema: resolveNodeType('facts.list', 1).outputSchema,
          inputs: [],
          onError: 'abort',
          maxRetries: 1,
        },
        {
          id: 'step2_pick',
          phase: 'Pick',
          provider: 'ollama-local',
          model: 'qwen3.5:9b',
          slots: {},
          promptTemplate: resolveNodeType('verdict', 1).promptTemplate,
          outputSchema: resolveNodeType('verdict', 1).outputSchema,
          inputs: [{ from: 'step1_facts', as: 'facts' }],
          onError: 'abort',
          maxRetries: 1,
        },
        {
          id: 'step3_summary',
          phase: 'Summary',
          provider: 'ollama-local',
          model: 'qwen3.5:4b',
          slots: { instruction: 'Write one short English summary.', marker: 'A-20261207-1' },
          promptTemplate: resolveNodeType('llm.text', 1).promptTemplate,
          outputSchema: resolveNodeType('llm.text', 1).outputSchema,
          inputs: [{ from: 'step1_facts', as: 'facts' }, { from: 'step2_pick', as: 'pick' }, { from: 'step2_pick', as: 'why' }],
          onError: 'abort',
          maxRetries: 1,
        },
      ],
      emit: ['step3_summary'],
      concurrency: 'serial',
      waves: [['step1_facts'], ['step2_pick'], ['step3_summary']],
    })
  })

  it('preserves an explicit onError policy on the compiled node', () => {
    const plan = validPlan()
    const compiled = compilePlan({ ...plan, nodes: [{ ...plan.nodes[0], onError: 'skip' }, ...plan.nodes.slice(1)] }, config)
    expect(compiled.args.nodes[0]).toMatchObject({ onError: 'skip', maxRetries: 1 })
  })

  it('builds meta from plan name, description and display phases', () => {
    const compiled = compilePlan(validPlan(), config)
    expect(compiled.meta).toEqual({
      name: 'stage-b-local-serial',
      description: 'serial bridge compile fixture',
      phases: [
        { title: 'Facts', detail: '1. facts.list', provider: 'ollama-local', model: 'qwen3.5:4b' },
        { title: 'Pick', detail: '2. verdict', provider: 'ollama-local', model: 'qwen3.5:9b' },
        { title: 'Summary', detail: '3. llm.text', provider: 'ollama-local', model: 'qwen3.5:4b' },
      ],
    })
  })

  it('uses a generated description when the plan omits one', () => {
    const plan = validPlan()
    const withoutDescription: Plan = { version: plan.version, name: plan.name, nodes: plan.nodes, emit: plan.emit }
    expect(compilePlan(withoutDescription, config).meta.description).toBe('Compiled workflow plan: stage-b-local-serial')
  })

  it('uses a node label in compiled args and meta while routes stay from args', () => {
    const plan = validPlan()
    const labelled = { ...plan, nodes: [{ ...plan.nodes[0], label: 'Collect facts' }, ...plan.nodes.slice(1)] }
    const compiled = compilePlan(labelled, config)
    expect(compiled.args.nodes[0]).toMatchObject({ label: 'Collect facts', provider: 'ollama-local', model: 'qwen3.5:4b' })
    expect(compiled.meta.phases[0]).toEqual({ title: 'Facts', detail: '1. Collect facts', provider: 'ollama-local', model: 'qwen3.5:4b' })
    expect(INTERPRETER_SCRIPT).toContain('node.label ?? node.id')
  })

  it('returns the fixed script and leaves frozen input untouched', () => {
    function deepFreeze(value: unknown): void {
      if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
      for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
      Object.freeze(value)
    }

    const plan = validPlan()
    deepFreeze(plan)
    const compiled = compilePlan(plan, Object.freeze({ allowedModels: [] }))

    expect(compiled.script).toBe(INTERPRETER_SCRIPT)
    expect(compiled.args.nodes).not.toBe(plan.nodes)
    expect(compiled.args.emit).not.toBe(plan.emit)
    expect(compiled.args.nodes[0]!.slots).not.toBe(plan.nodes[0]!.slots)
    expect(plan).toEqual(validPlan())
  })

  it('rejects an invalid description', () => {
    expectInvalidPlan({ ...validPlan(), description: '' }, 'description must be a non-empty string')
  })

  it('rejects a non-object node', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: ['facts', ...plan.nodes.slice(1)] }, 'nodes[0] must be a plain object')
  })

  it('rejects an empty node id', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], id: '' }, ...plan.nodes.slice(1)] }, 'nodes[0].id must be a non-empty string')
  })

  it('rejects an empty node type', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], type: '' }, ...plan.nodes.slice(1)] }, 'nodes[0].type must be a non-empty string')
  })

  it('rejects a non-positive node version', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], version: 0 }, ...plan.nodes.slice(1)] }, 'nodes[0].version must be a positive number')
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], version: '1' }, ...plan.nodes.slice(1)] }, 'nodes[0].version must be a positive number')
  })

  it('rejects invalid slots', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], slots: ['topic'] }, ...plan.nodes.slice(1)] }, 'slots must be a plain object when present')
  })

  it('rejects an invalid onError policy', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], onError: 'crash' }, ...plan.nodes.slice(1)] }, 'onError must be abort, skip, or retry')
  })

  it('rejects a non-string phase', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], phase: 1 }, ...plan.nodes.slice(1)] }, 'phase must be a string')
  })

  it('rejects a non-string label', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, nodes: [{ ...plan.nodes[0], label: 1 }, ...plan.nodes.slice(1)] }, 'label must be a string')
  })

  it('rejects invalid emit entries', () => {
    const plan = validPlan()
    expectInvalidPlan({ ...plan, emit: [''] }, 'emit "" must reference a node id')
    expectInvalidPlan({ ...plan, emit: ['missing'] }, 'emit "missing" must reference a node id')
  })

  it('falls back to the registry default phase when a node omits phase', () => {
    const plan = validPlan()
    const nodes = plan.nodes.map((node) => {
      const copy = { ...node }
      delete (copy as { phase?: string }).phase
      return copy
    })
    const compiled = compilePlan({ ...plan, nodes }, config)
    expect(compiled.args.nodes.map(node => node.phase)).toEqual(['Facts', 'Pick', 'Summary'])
    expect(compiled.meta.phases.map(phase => phase.title)).toEqual(['Facts', 'Pick', 'Summary'])
  })

  const parallelConfig: CompileConfig = {
    allowedModels: [
      { provider: 'ollama-local', model: 'qwen3.5:4b' },
      { provider: 'ollama-local', model: 'qwen3.5:9b' },
    ],
    parallel: { enabled: true },
  }

  function expectRejected(plan: unknown, selected: CompileConfig, reason: string, message: string): void {
    let thrown: unknown
    try {
      compilePlan(plan, selected)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CompileError)
    const error = thrown as CompileError
    expect(error.reason).toBe(reason)
    expect(error.message).toContain(message)
  }

  it('defaults to serial mode and exposes dependency waves for inspection', () => {
    const compiled = compilePlan(validPlan(), config)
    expect(compiled.args.concurrency).toBe('serial')
    expect(compiled.args.waves).toEqual([['facts'], ['pick'], ['summary']])
  })

  it('accepts an explicit serial mode without parallel opt-in', () => {
    const compiled = compilePlan({ ...validPlan(), concurrency: 'serial' }, config)
    expect(compiled.args.concurrency).toBe('serial')
    expect(compiled.args.waves).toEqual([['facts'], ['pick'], ['summary']])
  })

  it('rejects an invalid concurrency value', () => {
    expectInvalidPlan({ ...validPlan(), concurrency: 'race' }, 'plan.concurrency must be serial or parallel when present')
  })

  it('compiles an authorized parallel plan with dependency waves unchanged', () => {
    const compiled = compilePlan({ ...validPlan(), concurrency: 'parallel' }, parallelConfig)
    expect(compiled.args.concurrency).toBe('parallel')
    expect(compiled.args.waves).toEqual([['facts'], ['pick'], ['summary']])
  })

  it('splits an oversized independent wave at the default cap of two', () => {
    const plan: Plan = {
      ...validPlan(),
      nodes: ['a', 'b', 'c'].map(id => ({ id, type: 'facts.list', version: 1, slots: { topic: id } })),
      emit: ['a', 'b', 'c'],
    }
    const compiled = compilePlan({ ...plan, concurrency: 'parallel' }, parallelConfig)
    expect(compiled.args.waves).toEqual([['a', 'b'], ['c']])
  })

  it('honors an explicit maxNodes cap', () => {
    const plan: Plan = {
      ...validPlan(),
      nodes: ['a', 'b', 'c'].map(id => ({ id, type: 'facts.list', version: 1, slots: { topic: id } })),
      emit: ['a', 'b', 'c'],
    }
    const compiled = compilePlan({ ...plan, concurrency: 'parallel' }, {
      ...parallelConfig,
      parallel: { enabled: true, maxNodes: 3 },
    })
    expect(compiled.args.waves).toEqual([['a', 'b', 'c']])
  })

  it('rejects parallel when the opt-in is absent', () => {
    const selected: CompileConfig = { allowedModels: parallelConfig.allowedModels }
    expectRejected({ ...validPlan(), concurrency: 'parallel' }, selected, 'parallel-not-allowed', 'config.parallel.enabled')
  })

  it('rejects parallel when the opt-in is false', () => {
    const selected: CompileConfig = { allowedModels: parallelConfig.allowedModels, parallel: { enabled: false } }
    expectRejected({ ...validPlan(), concurrency: 'parallel' }, selected, 'parallel-not-allowed', 'config.parallel.enabled')
  })

  it('rejects parallel when fewer than two distinct model routes are allowed', () => {
    const selected: CompileConfig = { allowedModels: [], parallel: { enabled: true } }
    expectRejected({ ...validPlan(), concurrency: 'parallel' }, selected, 'parallel-not-allowed', 'at least two distinct allowed model routes')
  })

  it.each([0, 1.5])('rejects an invalid parallel maxNodes (%s)', (maxNodes) => {
    const selected: CompileConfig = {
      allowedModels: parallelConfig.allowedModels,
      parallel: { enabled: true, maxNodes },
    }
    expectRejected({ ...validPlan(), concurrency: 'parallel' }, selected, 'invalid-plan', 'config.parallel.maxNodes must be a positive integer')
  })
})

const testToolSignal = new AbortController().signal

class StubEngine extends WorkflowEngine {
  requests: WorkflowStartRequest[] = []
  runs: WorkflowRun[] = []
  cancels: string[] = []
  disposed = 0
  disposeError: Error | undefined
  settle!: (result: WorkflowResult) => void
  readonly settlements = new Map<WorkflowRunId, (result: WorkflowResult) => void>()

  start(request: WorkflowStartRequest): WorkflowRun {
    this.requests.push(request)
    const id = brandString<WorkflowRunId>(`run-${this.requests.length}`)
    const result = new Promise<WorkflowResult>((resolve) => { this.settle = resolve })
    this.settlements.set(id, this.settle)
    request.signal?.addEventListener('abort', () => {
      this.settleRun(id, { value: null, stopReason: 'cancelled', error: 'signal', agentsStarted: 0 })
    }, { once: true })
    const run: WorkflowRun = {
      id,
      meta: request.meta,
      result,
      cancel: (reason?: string) => {
        this.cancels.push(reason ?? 'cancelled')
        this.settleRun(id, {
          value: null,
          stopReason: 'cancelled',
          ...reason !== undefined ? { error: reason } : {},
          agentsStarted: 0,
        })
      },
      dispose: async () => {
        this.disposed += 1
        this.settlements.delete(id)
        if (this.disposeError) throw this.disposeError
      },
    }
    this.runs.push(run)
    return run
  }

  cancelRun(index: number, reason?: string): void {
    this.runs[index]!.cancel(reason)
  }

  settleRun(id: WorkflowRunId, result: WorkflowResult): void {
    const settle = this.settlements.get(id)
    if (settle === undefined) throw new Error(`unknown stub workflow ${id}`)
    settle(result)
  }

  agentStart(index: number, label: string, phase?: string): void {
    const run = this.runs[index - 1]!
    this.emitWorkflowEvent('workflow/agent-start', { id: run.id, meta: run.meta }, {
      seq: 1,
      label,
      ...(phase === undefined ? {} : { phase }),
      childId: brandString<SessionId>('child-1'),
    })
  }

  agentEnd(index: number, label: string, outcome: 'completed' | 'failed' | 'cancelled', phase?: string): void {
    const run = this.runs[index - 1]!
    this.emitWorkflowEvent('workflow/agent-end', { id: run.id, meta: run.meta }, {
      seq: 1,
      label,
      ...(phase === undefined ? {} : { phase }),
      childId: brandString<SessionId>('child-1'),
      outcome,
    })
  }

  agentStartFor(runId: WorkflowRunId, label: string): void {
    const run = this.runs[0]!
    this.emitWorkflowEvent('workflow/agent-start', { id: runId, meta: run.meta }, {
      seq: 1,
      label,
      childId: brandString<SessionId>('child-1'),
    })
  }

  agentEndFor(runId: WorkflowRunId, label: string, outcome: 'completed' | 'failed' | 'cancelled'): void {
    const run = this.runs[0]!
    this.emitWorkflowEvent('workflow/agent-end', { id: runId, meta: run.meta }, {
      seq: 1,
      label,
      childId: brandString<SessionId>('child-1'),
      outcome,
    })
  }
}

interface StubJobRequest {
  kind: string
  label: string
  owner?: string
  toolCall?: JobToolCall
  run: (job: unknown) => { cancel?: (reason?: string) => void; done: Promise<unknown> }
}

class StubJobs {
  requests: StubJobRequest[] = []
  handles: Array<{ cancel?: (reason?: string) => void; done: Promise<unknown> }> = []

  start(spec: StubJobRequest): JobId {
    this.requests.push(spec)
    const id = brandString<JobId>(`workflow_plan-${this.requests.length}`)
    const handle = spec.run({ id })
    this.handles.push(handle)
    return id
  }

  kill(index: number, reason?: string): void {
    this.handles[index]!.cancel?.(reason)
  }
}

const PLAN: Plan = {
  version: 1,
  name: 'plan-tool',
  nodes: [
    { id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } },
    { id: 'summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize {{facts}}' }, inputs: [{ from: 'facts', as: 'facts' }] },
  ],
  emit: ['summary'],
}

async function setup(options?: toolPlan.Config & { jobs?: boolean }) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(StubEngine)
  const jobs = new StubJobs()
  if (options?.jobs !== false) ctx.provide('jobs', jobs as never)
  const { jobs: _jobs, ...config } = options ?? {}
  const fiber = await ctx.plugin(toolPlan, config)
  const engine = ctx.workflowEngine as StubEngine
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('caller') })
  const parent = { id: session.id } as Agent
  return { ctx, engine, jobs, parent, session, fiber }
}

function execute(ctx: Context, args: unknown, name = 'workflow_plan', extra?: {
  agent?: Agent
  signal?: AbortSignal
  parent?: ToolCallParent
}): Promise<ToolExecutionResult> {
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>('call-1'),
    name,
    arguments: args,
    ...extra?.agent ? { agent: extra.agent } : {},
    ...extra?.signal ? { signal: extra.signal } : {},
    ...extra?.parent ? { parent: extra.parent } : {},
  })
}

describe('tool registration and lifecycle', () => {
  it('generates custom data Plans and forwards their registered prompts, schema and route', async () => {
    const { ctx, engine, parent } = await setup({ allowedModels: [customRoute], dataNodes: [customDataNode],
      workflowTemplates: [customWorkflow], codeNodes: [customCodeNode] })
    const generator = ctx.tools.get('workflow_plan_generate')!
    expect(generator.description).toContain('custom.summary')
    expect(ctx.tools.get('workflow_plan')!.description).toContain('custom.summary v2')
    expect(generator.description).not.toContain('custom.code')
    const direct = { version: 1, name: 'direct-custom', nodes: [...customWorkflow.nodes], emit: ['summary'] }
    for (const input of [direct, { template: 'custom-summary' }]) {
      const generated = await execute(ctx, input, 'workflow_plan_generate')
      expect(generated.isError, JSON.stringify(generated)).toBe(false)
      const plan = JSON.parse((generated.content[0] as { text: string }).text) as Plan
      expect(JSON.stringify(plan)).not.toContain('outputSchema')
      const forwarded = await execute(ctx, { plan, run_in_background: true }, 'workflow_plan', { agent: parent })
      expect(forwarded.isError).toBe(false)
    }
    expect(engine.requests).toHaveLength(2)
    expect(engine.requests[0]!.args).toMatchObject({ nodes: [{ promptTemplate: customDataNode.promptTemplate,
      outputSchema: customDataNode.outputSchema, ...customRoute }] })
  })

  it('preserves code-node-not-enabled and starts no engine for recorded code types', async () => {
    const { ctx, engine, parent } = await setup({ codeNodes: [customCodeNode] })
    const plan = { version: 1, name: 'code', nodes: [{ id: 'code', type: customCodeNode.type, version: 1 }], emit: ['code'] }
    const result = await execute(ctx, { plan }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { code: 'code-node-not-enabled' } })
    const generated = await execute(ctx, plan, 'workflow_plan_generate')
    expect(generated.isError).toBe(true)
    expect(engine.requests).toHaveLength(0)
  })

  it('unloads custom definitions and loads independent replacement profiles', async () => {
    const { ctx, fiber } = await setup({ allowedModels: [customRoute], dataNodes: [customDataNode] })
    const plan = { version: 1, name: 'custom', nodes: [...customWorkflow.nodes], emit: ['summary'] }
    expect((await execute(ctx, plan, 'workflow_plan_generate')).isError).toBe(false)
    await fiber.dispose()
    expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
    const empty = await ctx.plugin(toolPlan, {})
    expect(ctx.tools.get('workflow_plan_generate')!.description).not.toContain('custom.summary')
    expect((await execute(ctx, plan, 'workflow_plan_generate')).isError).toBe(true)
    expect(listGeneratorNodeTypes()).toHaveLength(3)
    await empty.dispose()
    await ctx.plugin(toolPlan, { allowedModels: [customRoute], dataNodes: [{ ...customDataNode, promptTemplate: 'Changed {{pick}} {{why}}.' }] })
    expect((await execute(ctx, plan, 'workflow_plan_generate')).isError).toBe(false)
  })

  it('loads profile workflows and returns a template Plan that the execution tool runs unchanged', async () => {
    const { ctx, engine, parent } = await setup({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: fixtureWorkflowTemplates })
    const generator = ctx.tools.get('workflow_plan_generate')!
    expect(generator.description).toContain('Available workflow templates: ["facts-pick-summary"]')
    expect(generator.parameters).toMatchObject({ oneOf: [expect.anything(), { required: ['template'],
      properties: { template: { enum: ['facts-pick-summary'] } } }] })
    const generated = await execute(ctx, { template: 'facts-pick-summary' }, 'workflow_plan_generate')
    expect(generated.isError, JSON.stringify(generated)).toBe(false)
    expect(engine.requests).toHaveLength(0)
    const plan = JSON.parse((generated.content[0] as { text: string }).text) as Plan
    expect(plan.version).toBe(1)
    expect(plan.nodes.map(node => node.id)).toEqual(['facts', 'pick', 'summary'])
    expect(plan.nodes[1]).toMatchObject({ label: 'Choose one', onError: 'abort' })
    expect(plan.emit).toEqual(['summary'])
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:workflow_plan_generate')).toBe(false)
    const forwarded = await execute(ctx, { plan, run_in_background: true }, 'workflow_plan', { agent: parent })
    expect(forwarded.isError).toBe(false)
    expect(engine.requests).toHaveLength(1)
    expect(engine.requests[0]!.args).toMatchObject({ emit: ['summary'], nodes: [{}, { inputs: [{ from: 'facts', as: 'facts' }] }, {}] })
    const direct = await execute(ctx, PLAN, 'workflow_plan_generate')
    expect(direct.isError).toBe(false)
    expect(JSON.parse((direct.content[0] as { text: string }).text)).toEqual(PLAN)
  })

  it('copies workflow config and rejects invalid definitions before tool registration', () => {
    const config = new ToolPlanConfig({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: fixtureWorkflowTemplates })
    expect(config.workflowTemplates).toEqual(fixtureWorkflowTemplates)
    expect(config.workflowTemplates?.[0]).not.toBe(fixtureWorkflowTemplates[0])
    expect(config.workflowTemplates?.[0]?.nodes).not.toBe(fixtureWorkflowTemplates[0]!.nodes)
    for (const workflow of [
      { ...fixtureWorkflowTemplates[0]!, script: 'blocked' },
      { ...fixtureWorkflowTemplates[0]!, edges: [{ from: 'summary', to: 'pick', as: 'facts' }] },
      { ...fixtureWorkflowTemplates[0]!, nodes: [{ id: 'unknown', type: 'missing', version: 1 }], edges: [], emit: ['unknown'] },
    ]) expect(() => new ToolPlanConfig({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: [workflow] })).toThrow()
    expect(() => new ToolPlanConfig({ nodeTemplates: fixtureNodeTemplates,
      workflowTemplates: [fixtureWorkflowTemplates[0]!, fixtureWorkflowTemplates[0]!] })).toThrow('conflicting definitions')
    expect(() => new ToolPlanConfig({ workflowTemplates: fixtureWorkflowTemplates })).toThrow('seven-facts')
  })

  it('returns authorized template routes and non-string slots without weakening direct-Plan generation', async () => {
    const route = { provider: 'ollama-local', model: 'qwen3.5:9b' }
    const templates = [{ ...fixtureNodeTemplates[0]!, model: route, slots: { topic: 'seven', count: 0, enabled: false } }, fixtureNodeTemplates[1]!]
    const { ctx, engine } = await setup({ nodeTemplates: templates, workflowTemplates: fixtureWorkflowTemplates, allowedModels: [route] })
    const generated = await execute(ctx, { template: 'facts-pick-summary' }, 'workflow_plan_generate')
    expect(generated.isError, JSON.stringify(generated)).toBe(false)
    const plan = JSON.parse((generated.content[0] as { text: string }).text) as Plan
    expect(plan.nodes[0]).toMatchObject({ ...route, slots: { count: 0, enabled: false } })
    expect(engine.requests).toHaveLength(0)
    const invalid = await execute(ctx, { ...PLAN, nodes: [{ ...PLAN.nodes[0]!, ...route }, ...PLAN.nodes.slice(1)] }, 'workflow_plan_generate')
    expect(invalid.isError).toBe(true)
  })

  it('rejects unknown or mixed template selections with no engine start', async () => {
    const { ctx, engine } = await setup({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: fixtureWorkflowTemplates })
    for (const input of [{ template: 'missing' }, { template: '' }, { template: 'facts-pick-summary', script: 'blocked' },
      { ...PLAN, template: 'facts-pick-summary' }, {}]) {
      const result = await execute(ctx, input, 'workflow_plan_generate')
      expect(result.isError).toBe(true)
      expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    }
    expect(engine.requests).toHaveLength(0)
  })

  it('removes template guidance on unload and isolates replacement profiles', async () => {
    const { ctx, fiber } = await setup({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: fixtureWorkflowTemplates })
    await fiber.dispose()
    expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
    await ctx.plugin(toolPlan, { nodeTemplates: fixtureNodeTemplates, workflowTemplates: [{ ...fixtureWorkflowTemplates[0]!, name: 'replacement' }] })
    const generator = ctx.tools.get('workflow_plan_generate')!
    expect(generator.description).toContain('["replacement"]')
    expect(generator.description).not.toContain('facts-pick-summary')
    expect(JSON.stringify(generator.parameters)).not.toContain('facts-pick-summary')
    expect((await execute(ctx, { template: 'facts-pick-summary' }, 'workflow_plan_generate')).isError).toBe(true)
  })

  it('pins the configured generator schema, description and expanded Plan result', async () => {
    const { ctx } = await setup({ nodeTemplates: fixtureNodeTemplates, workflowTemplates: fixtureWorkflowTemplates })
    const generator = ctx.tools.get('workflow_plan_generate')!
    const result = await execute(ctx, { template: 'facts-pick-summary' }, 'workflow_plan_generate')
    expect({ description: generator.description, parameters: generator.parameters, output: generator.output?.schema,
      content: result.content }).toMatchSnapshot()
  })

  it('advertises parallel only after explicit opt-in with two distinct allowed routes', async () => {
    const routes = [
      { provider: 'ollama-local', model: 'qwen3.5:4b' },
      { provider: 'ollama-local', model: 'qwen3.5:9b' },
    ]
    for (const options of [{}, { allowedModels: routes }, { parallel: { enabled: true }, allowedModels: [routes[0]!] }]) {
      const { ctx } = await setup(options)
      const generator = ctx.tools.get('workflow_plan_generate')!
      const parameters = generator.parameters as { properties: Record<string, { enum?: string[] }> }
      expect(parameters.properties.concurrency?.enum).toEqual(['serial'])
      expect(generator.description).toContain('Parallel concurrency is unavailable in this profile')
    }
    const { ctx } = await setup({ parallel: { enabled: true }, allowedModels: routes })
    const generator = ctx.tools.get('workflow_plan_generate')!
    const parameters = generator.parameters as { properties: Record<string, { enum?: string[] }> }
    expect(parameters.properties.concurrency?.enum).toEqual(['serial', 'parallel'])
    expect(generator.description).toContain('Parallel concurrency is enabled in this profile')
  })

  it('dry-runs parallel generated plans only through the configured gate', async () => {
    const routes = [
      { provider: 'ollama-local', model: 'qwen3.5:4b' },
      { provider: 'ollama-local', model: 'qwen3.5:9b' },
    ]
    const parallelPlan = { ...PLAN, concurrency: 'parallel' as const }
    const blocked = await setup()
    const rejected = await execute(blocked.ctx, parallelPlan, 'workflow_plan_generate')
    expect(rejected.isError).toBe(true)
    expect((rejected.content[0] as { text: string }).text).toContain('config.parallel.enabled')

    const insufficient = await setup({ parallel: { enabled: true }, allowedModels: [routes[0]!] })
    const routeRejected = await execute(insufficient.ctx, parallelPlan, 'workflow_plan_generate')
    expect(routeRejected.isError).toBe(true)
    expect((routeRejected.content[0] as { text: string }).text).toContain('at least two distinct allowed model routes')

    const allowed = await setup({ parallel: { enabled: true }, allowedModels: routes })
    const accepted = await execute(allowed.ctx, parallelPlan, 'workflow_plan_generate')
    expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false)
    expect(JSON.parse((accepted.content[0] as { text: string }).text)).toEqual(parallelPlan)
  })

  it('resolves schemastery Config defaults', () => {
    expect(new ToolPlanConfig(undefined)).toEqual(new ToolPlanConfig({}))
    expect(new ToolPlanConfig({})).toEqual({
      toolName: 'workflow_plan',
      maxResultChars: 50_000,
      enableRunInBackground: true,
      allowedModels: [],
      nodeTemplates: [],
      workflowTemplates: [],
      dataNodes: [],
      codeNodes: [],
      parallel: { enabled: false, maxNodes: 2 },
      teamTasks: { enabled: false, writeResults: true },
    })
    expect(new ToolPlanConfig({
      toolName: 'custom_plan',
      maxResultChars: 123,
      enableRunInBackground: false,
      allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:9b' }],
      parallel: { enabled: true, maxNodes: 4 },
      teamTasks: { enabled: true, writeResults: false },
    })).toEqual({
      toolName: 'custom_plan',
      maxResultChars: 123,
      enableRunInBackground: false,
      allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:9b' }],
      nodeTemplates: [],
      workflowTemplates: [],
      dataNodes: [],
      codeNodes: [],
      parallel: { enabled: true, maxNodes: 4 },
      teamTasks: { enabled: true, writeResults: false },
    })
  })

  it('loads and copies profile templates with the configured route allow-list', async () => {
    const route = { provider: 'ollama-local', model: 'qwen3.5:9b' }
    const template: NodeTemplate = { name: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' }, schema: 'items.v1', model: route }
    const config = new ToolPlanConfig({ nodeTemplates: [template], allowedModels: [route] })
    expect(config.nodeTemplates).toEqual([template])
    expect(config.nodeTemplates?.[0]).not.toBe(template)
    expect(config.nodeTemplates?.[0]?.slots).not.toBe(template.slots)
    const { ctx, engine } = await setup(config)
    expect(ctx.tools.get('workflow_plan')).toBeDefined()
    expect(ctx.tools.get('workflow_plan_generate')).toBeDefined()
    expect(engine.requests).toEqual([])
  })

  it('rejects invalid profile template data before tool registration', () => {
    const template = { name: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } }
    for (const [raw, code] of [
      [null, 'template-node-missing'],
      [{ ...template, type: 'missing' }, 'template-node-missing'],
      [{ ...template, type: 'web.search' }, 'template-node-missing'],
      [{ ...template, version: 2 }, 'template-version-conflict'],
      [{ ...template, schema: 'pick.v1' }, 'template-version-conflict'],
      [{ ...template, script: 'return 1' }, 'code-node-not-enabled'],
      [{ ...template, slots: { topic: 'seven', code: 'x' } }, 'code-node-not-enabled'],
      [{ ...template, model: { provider: 'ollama-local', model: 'qwen3.5:9b' } }, 'template-route-not-allowed'],
    ] as const) {
      expect(() => Schema.resolve({ nodeTemplates: [raw] }, ToolPlanConfig, {})).toThrow(expect.objectContaining({ name: 'TemplateError', code }))
    }
    expect(() => Schema.resolve({ nodeTemplates: {} }, ToolPlanConfig, {})).toThrow()
  })

  it('removes tools on unload and reloads with an independent empty template configuration', async () => {
    const template: NodeTemplate = { name: 'facts', type: 'facts.list', version: 1, slots: { topic: 'profile default' } }
    const firstConfig = new ToolPlanConfig({ nodeTemplates: [template] })
    const { ctx, fiber, engine, parent } = await setup(firstConfig)
    await fiber.dispose()
    expect(ctx.tools.get('workflow_plan')).toBeUndefined()
    expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:workflow_plan')).toBe(false)
    const secondConfig = new ToolPlanConfig({})
    expect(secondConfig.nodeTemplates).toEqual([])
    expect(() => resolveNodeTemplate('facts', secondConfig.nodeTemplates!)).toThrow(expect.objectContaining({ code: 'template-node-missing' }))
    await ctx.plugin(toolPlan, secondConfig)
    expect(ctx.tools.get('workflow_plan')).toBeDefined()
    expect(ctx.tools.get('workflow_plan_generate')).toBeDefined()
    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(false)
    expect(engine.requests[0]?.args).toMatchObject({ nodes: [{ slots: { topic: 'seven' } }, { slots: { instruction: 'Summarize {{facts}}' } }] })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await vi.waitFor(() => { expect(engine.disposed).toBe(1) })
  })

  it('registers the background job under the workflow_plan kind', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(false)
    expect(jobs.requests.map(request => request.kind)).toEqual(['workflow_plan'])
    expect(jobs.requests[0]!.label).toBe('plan-tool')
    jobs.kill(0)
    await vi.waitFor(() => { expect(engine.disposed).toBe(1) })
  })

  it('registers a plan-only prompt section under the configured tool name and removes it on unload', async () => {
    const { ctx, fiber } = await setup({ toolName: 'custom_plan' })
    const sections = (await ctx.systemPrompt.assemble()).sections
    const section = sections.find(candidate => candidate.name === 'tool:custom_plan')
    expect(section?.text).toContain('Plan JSON')
    expect(section?.text).toContain('custom_plan')

    await fiber.dispose()
    const after = (await ctx.systemPrompt.assemble()).sections
    expect(after.some(candidate => candidate.name === 'tool:custom_plan')).toBe(false)
  })

  it('exposes only plan and run_in_background as tool parameters', async () => {
    const { ctx } = await setup()
    const tool = ctx.tools.get('workflow_plan')!
    const parameters = JSON.stringify(tool.parameters)
    expect(parameters).toContain('"plan"')
    expect(parameters).toContain('"run_in_background"')
    expect(parameters).not.toContain('"script"')
    expect(tool.description).toContain('Plan JSON')
  })

  it('compiles the plan, starts one engine run and renders the completed value', async () => {
    const { ctx, engine, parent } = await setup()
    const controller = new AbortController()
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent, signal: controller.signal })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    expect(engine.requests[0]).toMatchObject({
      script: INTERPRETER_SCRIPT,
      meta: { name: 'plan-tool' },
      parent,
    })
    expect(engine.requests[0]!.signal).toBe(controller.signal)
    const args = engine.requests[0]!.args as { nodes: unknown[]; emit: string[]; concurrency: string; waves: string[][] }
    expect(args.emit).toEqual(['summary'])
    expect(args.concurrency).toBe('serial')
    expect(args.waves).toEqual([['facts'], ['summary']])

    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    const result = await pending
    expect(result.isError).toBe(false)
    expect(engine.disposed).toBe(1)
    expect((result.content[0] as { text: string }).text).toContain('workflow plan "plan-tool" completed')
    expect((result.content[0] as { text: string }).text).toContain('ok')
  })

  it('maps a failed foreground run to an isError result and still disposes', async () => {
    const { ctx, engine, parent } = await setup()
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: null, stopReason: 'error', error: 'boom', agentsStarted: 1 })
    const result = await pending
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('workflow plan run failed: boom')
    expect(engine.disposed).toBe(1)
  })

  it('bridges caller abort to run.cancel and disposes the run', async () => {
    const { ctx, engine, parent } = await setup()
    const controller = new AbortController()
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent, signal: controller.signal })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    controller.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(engine.cancels).toContain('parent step aborted')
    expect(engine.disposed).toBe(1)
  })

  it('renders a foreground cancellation without a reason', async () => {
    const { ctx, engine, parent } = await setup()
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.cancelRun(0)
    const result = await pending
    const text = (result.content[0] as { text: string }).text
    expect(result.isError).toBe(true)
    expect(text).toContain('workflow plan run was cancelled')
    expect(text).not.toContain('(signal)')
    expect(engine.disposed).toBe(1)
  })

  it('settles a completed background run and disposes it', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(false)
    expect(engine.requests).toHaveLength(1)
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    const outcome = await jobs.handles[0]!.done as { status: string; result?: string }
    expect(outcome.status).toBe('completed')
    expect(outcome.result).toContain('"text": "ok"')
    expect(engine.disposed).toBe(1)
  })

  it('settles a failed background run and disposes it', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    engine.settle({ value: null, stopReason: 'error', error: 'boom', agentsStarted: 0 })
    const outcome = await jobs.handles[0]!.done as { status: string; detail?: string }
    expect(outcome).toMatchObject({ status: 'failed', detail: 'boom' })
    expect(engine.disposed).toBe(1)
  })

  it('settles a killed background run and disposes it', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    jobs.kill(0, 'job killed')
    const outcome = await jobs.handles[0]!.done as { status: string }
    expect(outcome.status).toBe('killed')
    expect(engine.cancels).toContain('job killed')
    expect(engine.disposed).toBe(1)
  })

  it('rejects run_in_background when the switch is disabled', async () => {
    const { ctx, engine, parent } = await setup({ enableRunInBackground: false })
    const tool = ctx.tools.get('workflow_plan')!
    expect(JSON.stringify(tool.parameters)).not.toContain('run_in_background')

    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('run_in_background is disabled')
    expect(engine.requests).toHaveLength(0)
  })

  it('fails clearly when background jobs are unavailable', async () => {
    const { ctx, engine, parent } = await setup({ jobs: false })
    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('background jobs unavailable')
    expect(engine.requests).toHaveLength(0)
  })

  it('returns a plan validation error without starting the engine', async () => {
    const { ctx, engine, parent } = await setup()
    const result = await execute(ctx, { plan: { ...PLAN, version: 2 } }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('plan.version must be 1')
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(engine.requests).toHaveLength(0)
  })

  it('rejects an explicit route outside allowedModels before engine start', async () => {
    const { ctx, engine, parent } = await setup()
    const routed: Plan = {
      ...PLAN,
      nodes: [{ ...PLAN.nodes[0]!, provider: 'ollama-local', model: 'qwen3.5:9b' }, ...PLAN.nodes.slice(1)],
    }
    const result = await execute(ctx, { plan: routed }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('route "ollama-local/qwen3.5:9b" is not allowed')
    expect(engine.requests).toHaveLength(0)
  })

  it('rejects an unauthorized parallel plan before the engine starts', async () => {
    const { ctx, engine, parent } = await setup()
    const result = await execute(ctx, { plan: { ...PLAN, concurrency: 'parallel' } }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('config.parallel.enabled')
    expect(engine.requests).toHaveLength(0)
  })

  it('rejects a parallel plan when the profile allows only one model route', async () => {
    const { ctx, engine, parent } = await setup({
      parallel: { enabled: true },
      allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:4b' }],
    })
    const result = await execute(ctx, { plan: { ...PLAN, concurrency: 'parallel' } }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('at least two distinct allowed model routes')
    expect(engine.requests).toHaveLength(0)
  })

  it('registers the default and custom tool names and removes them on unload', async () => {
    const { ctx: defaultCtx } = await setup()
    expect(defaultCtx.tools.get('workflow_plan')).toBeDefined()

    const { ctx, fiber } = await setup({ toolName: 'custom_plan' })
    expect(ctx.tools.get('custom_plan')).toBeDefined()
    expect(ctx.tools.get('workflow_plan')).toBeUndefined()

    await fiber.dispose()
    expect(ctx.tools.get('custom_plan')).toBeUndefined()
  })

  it('registers the generator tool with the frozen schema and no script parameter', async () => {
    const { ctx, fiber } = await setup({ toolName: 'custom_plan' })
    const generator = ctx.tools.get('workflow_plan_generate')
    expect(generator).toBeDefined()
    expect(generator!.parameters).toEqual(buildGeneratorSchema())
    expect(generator!.description).toContain('never include a `script` field')

    const parameters = generator!.parameters as { properties: Record<string, unknown> }
    expect(parameters.properties).not.toHaveProperty('script')
    const nodes = parameters.properties.nodes as { items: { properties: Record<string, unknown> } }
    expect(nodes.items.properties).not.toHaveProperty('script')

    const result = await execute(ctx, PLAN, 'workflow_plan_generate')
    expect(result.isError).toBe(false)

    const sections = (await ctx.systemPrompt.assemble()).sections
    expect(sections.some(section => section.name === 'tool:workflow_plan_generate')).toBe(false)

    await fiber.dispose()
    expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
  })

  it('dry-runs generated plans and rejects invalid ones before starting a workflow', async () => {
    const { ctx, engine } = await setup()
    const valid = await execute(ctx, PLAN, 'workflow_plan_generate')
    expect(valid.isError).toBe(false)
    expect(engine.requests).toHaveLength(0)

    const invalid = await execute(ctx, { ...PLAN, emit: ['missing'] }, 'workflow_plan_generate')
    expect(invalid.isError).toBe(true)
    expect((invalid.content[0] as { text: string }).text).toContain('emit "missing" must reference a node id')
    expect(engine.requests).toHaveLength(0)
  })

  it('returns a normalized plan that workflow_plan can run unchanged', async () => {
    const { ctx, engine, parent } = await setup()
    const reordered = {
      emit: PLAN.emit,
      nodes: PLAN.nodes,
      name: PLAN.name,
      version: PLAN.version,
    }
    const generated = await execute(ctx, reordered, 'workflow_plan_generate')
    expect(generated.isError).toBe(false)

    const normalized = JSON.parse((generated.content[0] as { text: string }).text) as Plan
    expect(Object.keys(normalized)).toEqual(['version', 'name', 'nodes', 'emit'])
    expect(normalized).toEqual(PLAN)

    const forwarded = await execute(ctx, { plan: normalized, run_in_background: true }, 'workflow_plan', { agent: parent })
    expect(forwarded.isError).toBe(false)
    expect(engine.requests).toHaveLength(1)
  })

  it('exposes only whitelisted generator fields and ready types through a real Context', async () => {
    const { ctx, fiber } = await setup({ toolName: 'custom_plan' })
    expect(ctx.tools.get('custom_plan')).toBeDefined()
    const generator = ctx.tools.get('workflow_plan_generate')
    expect(generator).toBeDefined()

    const parameters = generator!.parameters as JsonSchemaNode
    expect(parameters.type).toBe('object')
    expect(parameters.additionalProperties).toBe(false)
    expect(parameters.required).toEqual(['version', 'name', 'nodes', 'emit'])
    expect(Object.keys(parameters.properties!)).toEqual(['version', 'name', 'concurrency', 'nodes', 'emit'])

    const node = parameters.properties!.nodes!.items as JsonSchemaNode
    expect(node.additionalProperties).toBe(false)
    expect(node.required).toEqual(['id', 'type', 'version'])
    expect(Object.keys(node.properties!)).toEqual(['id', 'type', 'version', 'slots', 'inputs'])
    expect((node.properties!.type as JsonSchemaNode).enum).toEqual(['llm.text', 'facts.list', 'verdict'])
    expect(Object.keys((node.properties!.slots as JsonSchemaNode).properties!)).toEqual(['instruction', 'topic', 'facts'])

    const input = node.properties!.inputs!.items as JsonSchemaNode
    expect(input.additionalProperties).toBe(false)
    expect(input.required).toEqual(['from', 'as'])
    expect(Object.keys(input.properties!)).toEqual(['from', 'as'])
    expect((input.properties!.as as JsonSchemaNode).enum).toEqual(['instruction', 'topic', 'facts'])

    expect(JSON.stringify(parameters)).not.toContain('web.search')
    expect(listGeneratorNodeTypes().map(definition => definition.type)).toEqual(['llm.text', 'facts.list', 'verdict'])

    await fiber.dispose()
    expect(ctx.tools.get('custom_plan')).toBeUndefined()
    expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
  })

  it('dry-runs a valid generated plan and rejects generator-contract violations', async () => {
    const { ctx, engine } = await setup()

    const valid = await execute(ctx, PLAN, 'workflow_plan_generate')
    expect(valid.isError).toBe(false)
    expect(JSON.parse((valid.content[0] as { text: string }).text)).toEqual(PLAN)
    expect(engine.requests).toHaveLength(0)

    const cases: Array<[string, unknown, string]> = [
      [
        'unknown type',
        { ...PLAN, nodes: PLAN.nodes.map((node, index) => index === 0 ? { ...node, type: 'nope' } : node) },
        'unknown node type "nope"',
      ],
      [
        'planned type',
        { ...PLAN, nodes: PLAN.nodes.map((node, index) => index === 0 ? { ...node, type: 'web.search' } : node) },
        'node type "web.search" version 1 is planned',
      ],
      [
        'version mismatch',
        { ...PLAN, nodes: PLAN.nodes.map((node, index) => index === 0 ? { ...node, version: 2 } : node) },
        'node type "facts.list" has no version 2',
      ],
      [
        'forward dependency',
        { ...PLAN, nodes: PLAN.nodes.map((node, index) => index === 0 ? { ...node, inputs: [{ from: 'summary', as: 'facts' }] } : node) },
        'nodes[0].inputs[0].from "summary" must reference an earlier node',
      ],
      ['unknown field', { ...PLAN, script: 'return 1' }, 'plan has unknown field "script"'],
    ]

    for (const [label, plan, message] of cases) {
      const result = await execute(ctx, plan, 'workflow_plan_generate')
      expect(result.isError, label).toBe(true)
      expect((result.content[0] as { text: string }).text, label).toContain(message)
    }
    expect(engine.requests).toHaveLength(0)
  })

  it('requires a calling agent', async () => {
    const { ctx, engine } = await setup()
    const result = await execute(ctx, { plan: PLAN })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('requires a calling agent')
    expect(engine.requests).toHaveLength(0)
  })

  it('presents cards and falls back to a generic plan title', async () => {
    const { ctx } = await setup()
    const tool = ctx.tools.get('workflow_plan')!
    const call = tool.presentCall!({ plan: {} })
    expect(call).toMatchObject({ card: 'generic', title: 'workflow_plan: plan', rawInput: '{}' })
    expect(tool.presentCall!({ plan: { name: 123 } })).toMatchObject({ title: 'workflow_plan: plan' })
    expect(tool.presentResult!({ plan: PLAN }, { content: [], isError: false })).toEqual({ card: 'generic' })
  })

  it('maps an unknown node type registry error without starting the engine', async () => {
    const { ctx, engine, parent } = await setup()
    const bad: Plan = { ...PLAN, nodes: [{ ...PLAN.nodes[0]!, type: 'nope' }, ...PLAN.nodes.slice(1)] }
    const result = await execute(ctx, { plan: bad }, 'workflow_plan', { agent: parent })

    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('unknown node type "nope"')
    expect(engine.requests).toHaveLength(0)
  })

  it('uses fallback wording for an error without detail', async () => {
    const { ctx, engine, parent } = await setup()
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: null, stopReason: 'error', agentsStarted: 0 })
    const result = await pending
    expect((result.content[0] as { text: string }).text).toContain('workflow plan run failed: unknown error')
  })

  it('truncates a foreground result and uses the singular agent count', async () => {
    const { ctx, engine, parent } = await setup({ maxResultChars: 20 })
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })

    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'a very long summary value' } }, stopReason: 'completed', agentsStarted: 1 })
    const text = (await pending).content[0] as { text: string }
    expect(text.text).toContain('1 agent')
    expect(text.text).toContain('[truncated:')
  })

  it('settles a background cancel without an explicit reason', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    jobs.kill(0)
    const outcome = await jobs.handles[0]!.done as { status: string }
    expect(outcome.status).toBe('killed')
    expect(engine.cancels).toContain('background workflow plan job killed')
    expect(engine.disposed).toBe(1)
  })

  it('settles a failed background run without detail', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })

    engine.settle({ value: null, stopReason: 'error', agentsStarted: 0 })
    const outcome = await jobs.handles[0]!.done as { status: string; detail?: string }
    expect(outcome).toMatchObject({ status: 'failed', detail: 'unknown error' })
    expect(engine.disposed).toBe(1)
  })

  it('warns on a background dispose failure and still reports completion', async () => {
    const { ctx, engine, jobs, parent } = await setup()
    const warnings: string[] = []
    ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
    engine.disposeError = new Error('dispose failed')

    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 1 })
    const outcome = await jobs.handles[0]!.done as { status: string; result?: string }
    expect(outcome.status).toBe('completed')
    expect(outcome.result).toContain('1 agent')
    expect(warnings.some(message => message.includes('dispose failed'))).toBe(true)
  })
})

describe('composition with the sandboxed PTC workflow engine', () => {
  const parallelConfig: toolPlan.Config = {
    parallel: { enabled: true },
    allowedModels: [
      { provider: 'ollama-local', model: 'qwen3.5:4b' },
      { provider: 'ollama-local', model: 'qwen3.5:9b' },
    ],
  }
  const labelledPlan: Plan = {
    version: 1,
    name: 'ptc-parallel-plan',
    nodes: [
      { id: 'facts', label: 'facts', type: 'facts.list', version: 1, slots: { topic: 'the number seven' } },
      { id: 'pick', label: 'pick', type: 'verdict', version: 1, inputs: [{ from: 'facts', as: 'facts' }] },
      { id: 'summary', label: 'summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize briefly.' } },
    ],
    emit: ['facts', 'pick', 'summary'],
  }
  const replies: Record<string, ChildResult> = {
    facts: completed({ facts: ['a week has seven days'] }),
    pick: completed({ pick: 'a week has seven days', why: 'familiar' }),
    summary: completed({ text: 'summary: a week has seven days' }),
  }

  function emittedValue(text: string): unknown {
    const marker = 'Return value:\n'
    const index = text.indexOf(marker)
    if (index < 0) throw new Error(`missing emitted value in: ${text}`)
    return JSON.parse(text.slice(index + marker.length))
  }

  function nodeLabelOf(prompt: unknown): string {
    const blocks = Array.isArray(prompt) ? prompt as readonly { type?: string; text?: string }[] : []
    const text = blocks.find(block => block.type === 'text')?.text ?? ''
    if (text.startsWith('List exactly three short')) return 'facts'
    if (text.startsWith('Here are the facts')) return 'pick'
    if (text.startsWith('Summarize')) return 'summary'
    return 'unknown'
  }

  async function runPtcPlan(plan: Plan, options: { failLabel?: string } = {}) {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)

    const starts: string[] = []
    ctx.subagents.registerProvider({
      name: 'spawn',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      async start(request) {
        const label = nodeLabelOf(request.prompt)
        starts.push(label)
        const child = label === options.failLabel ? failed() : replies[label] ?? failed()
        return {
          id: brandString<SessionId>(`plan-child-${starts.length}`),
          result: Promise.resolve({
            output: child.output,
            structured: child.structured,
            stopReason: child.stopReason === 'completed' ? 'completed' : 'error',
          }),
          dispose: () => Promise.resolve(),
        }
      },
    })

    await mountWorkflowRuntime(ctx)
    await ctx.plugin(PtcWorkflowEngine, { maxConcurrentAgents: 4 })
    await ctx.plugin(toolPlan, parallelConfig)
    const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('plan-caller') })
    const parent: Agent = {
      id: session.id,
      options: {},
      session,
      model: unsupportedModel(),
      inbox: createInboxStub(),
      status: 'idle',
      ctx,
      send: () => {},
      followup: () => {},
      steer: () => {},
      inject: () => {},
      cancel: () => {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    await ctx.agents.register(parent)

    const result = await execute(ctx, { plan }, 'workflow_plan', { agent: parent })
    const text = (result.content[0] as { text?: string } | undefined)?.text ?? ''
    return { starts, result, text }
  }

  it('runs a three-node plan through workflow-ptc with serial routes and registry schemas', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)

    const starts: unknown[] = []
    const replies = [
      { facts: ['a week has seven days'] },
      { pick: 'a week has seven days', why: 'familiar' },
      { text: 'summary: a week has seven days' },
    ]
    ctx.subagents.registerProvider({
      name: 'spawn',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      async start(request) {
        const index = starts.length
        starts.push(request)
        return {
          id: brandString<SessionId>(`plan-child-${index + 1}`),
          result: Promise.resolve({ output: [], structured: replies[index]!, stopReason: 'completed' as const }),
          dispose: () => Promise.resolve(),
        }
      },
    })

    await mountWorkflowRuntime(ctx)
    await ctx.plugin(PtcWorkflowEngine, {})
    await ctx.plugin(toolPlan, {})
    const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('plan-caller') })
    const parent: Agent = {
      id: session.id,
      options: {},
      session,
      model: unsupportedModel(),
      inbox: createInboxStub(),
      status: 'idle',
      ctx,
      send: () => {},
      followup: () => {},
      steer: () => {},
      inject: () => {},
      cancel: () => {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    await ctx.agents.register(parent)

    const plan: Plan = {
      version: 1,
      name: 'ptc-serial-plan',
      nodes: [
        { id: 'facts', type: 'facts.list', version: 1, slots: { topic: 'the number seven' } },
        { id: 'pick', type: 'verdict', version: 1, inputs: [{ from: 'facts', as: 'facts' }] },
        { id: 'summary', type: 'llm.text', version: 1, slots: { instruction: 'Summarize the selected fact.' } },
      ],
      emit: ['summary'],
    }

    const generated = await execute(ctx, plan, 'workflow_plan_generate')
    expect(generated.isError, JSON.stringify(generated)).toBe(false)
    expect(starts).toHaveLength(0)
    const generatedPlan = JSON.parse((generated.content[0] as { text: string }).text) as Plan
    expect(generatedPlan).toEqual(plan)

    const result = await execute(ctx, { plan: generatedPlan }, 'workflow_plan', { agent: parent })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect((result.content[0] as { text: string }).text).toContain('summary: a week has seven days')
    expect(starts).toHaveLength(3)
    expect(starts[0]).toMatchObject({
      prompt: [{ type: 'text', text: 'List exactly three short, true facts about the number seven in English. Each fact must be one sentence. Submit the facts using structured_output.' }],
      outputSchema: {
        type: 'object',
        properties: { facts: { type: 'array', items: { type: 'string' } } },
        required: ['facts'],
        additionalProperties: false,
      },
      agentOptions: { provider: 'ollama-local', model: 'qwen3.5:4b' },
    })
    expect(starts[1]).toMatchObject({
      prompt: [{ type: 'text', text: 'Here are the facts from the preceding node: ["a week has seven days"]. Select one interesting fact. Set pick to an exact, verbatim copy of that fact, and why to one short sentence explaining your choice. Submit with structured_output.' }],
      outputSchema: {
        type: 'object',
        properties: { pick: { type: 'string' }, why: { type: 'string' } },
        required: ['pick', 'why'],
        additionalProperties: false,
      },
      agentOptions: { provider: 'ollama-local', model: 'qwen3.5:9b' },
    })
    expect(starts[2]).toMatchObject({
      prompt: [{ type: 'text', text: 'Summarize the selected fact.\nSubmit the text field using structured_output.' }],
      outputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      agentOptions: { provider: 'ollama-local', model: 'qwen3.5:4b' },
    })
  }, 30_000)

  it('returns the same emitted value for one Plan in real PTC serial and parallel modes', async () => {
    const serial = await runPtcPlan(labelledPlan)
    expect(serial.result.isError, serial.text).toBe(false)
    const parallel = await runPtcPlan({ ...labelledPlan, concurrency: 'parallel' })
    expect(parallel.result.isError, parallel.text).toBe(false)

    expect(serial.starts).toEqual(['facts', 'pick', 'summary'])
    expect(parallel.starts).toEqual(['facts', 'summary', 'pick'])

    const expected = {
      facts: { facts: ['a week has seven days'] },
      pick: { pick: 'a week has seven days', why: 'familiar' },
      summary: { text: 'summary: a week has seven days' },
    }
    expect(emittedValue(serial.text)).toEqual(expected)
    expect(emittedValue(parallel.text)).toEqual(expected)
  }, 30_000)

  it('keeps abort failure semantics when one parallel wave node fails in real PTC', async () => {
    const serial = await runPtcPlan(labelledPlan, { failLabel: 'facts' })
    const parallel = await runPtcPlan({ ...labelledPlan, concurrency: 'parallel' }, { failLabel: 'facts' })

    expect(serial.result.isError).toBe(true)
    expect(parallel.result.isError).toBe(true)
    expect(serial.starts).toEqual(['facts'])
    expect(parallel.starts).toEqual(['facts', 'summary'])
    const firstLine = (text: string): string => text.split('\n')[0] ?? text
    expect(firstLine(serial.text)).toBe('Error: workflow plan run failed: Error: child agent returned null')
    expect(firstLine(parallel.text)).toBe(firstLine(serial.text))
  }, 30_000)
})

describe('node templates', () => {
  const base = () => ({ name: 'facts', type: 'facts.list', version: 1, slots: { topic: 'seven' } })

  function expectTemplateError(run: () => unknown, code: TemplateErrorCode): void {
    try {
      run()
    } catch (error) {
      expect(error).toBeInstanceOf(TemplateError)
      expect((error as TemplateError).name).toBe('TemplateError')
      expect((error as TemplateError).code).toBe(code)
      return
    }
    throw new Error(`expected TemplateError ${code}`)
  }

  it('validates a minimal template and copies its slots', () => {
    const raw = base()
    const result = validateNodeTemplate(raw)
    expect(result).toEqual(raw)
    expect(result.slots).not.toBe(raw.slots)
  })

  it('validates a registry schema id and an allowed explicit route', () => {
    const result = validateNodeTemplate({
      ...base(),
      schema: 'items.v1',
      model: { provider: 'ollama-local', model: 'qwen3.5:4b' },
    }, { allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:4b' }] })
    expect(result.schema).toBe('items.v1')
    expect(result.model).toEqual({ provider: 'ollama-local', model: 'qwen3.5:4b' })
  })

  it('rejects non-objects and unknown fields', () => {
    expectTemplateError(() => validateNodeTemplate(null), 'template-node-missing')
    expectTemplateError(() => validateNodeTemplate({ ...base(), extra: 1 }), 'template-node-missing')
  })

  it('rejects code, script, and js fields at both levels', () => {
    for (const key of ['code', 'script', 'js']) {
      expectTemplateError(() => validateNodeTemplate({ ...base(), [key]: 'x' }), 'code-node-not-enabled')
      expectTemplateError(() => validateNodeTemplate({ ...base(), slots: { topic: 'seven', [key]: 'x' } }), 'code-node-not-enabled')
    }
  })

  it('requires name, type, and plain slots', () => {
    expectTemplateError(() => validateNodeTemplate({ ...base(), name: '' }), 'template-node-missing')
    expectTemplateError(() => validateNodeTemplate({ ...base(), type: '' }), 'template-node-missing')
    expectTemplateError(() => validateNodeTemplate({ ...base(), slots: [] }), 'template-node-missing')
  })

  it('rejects versions that are not positive integers', () => {
    expectTemplateError(() => validateNodeTemplate({ ...base(), version: '1' }), 'template-version-conflict')
    expectTemplateError(() => validateNodeTemplate({ ...base(), version: 1.5 }), 'template-version-conflict')
    expectTemplateError(() => validateNodeTemplate({ ...base(), version: 0 }), 'template-version-conflict')
  })

  it('rejects unknown, planned, and version-mismatched registry types', () => {
    expectTemplateError(() => validateNodeTemplate({ ...base(), type: 'nope' }), 'template-node-missing')
    expectTemplateError(() => validateNodeTemplate({ ...base(), type: 'web.search' }), 'template-node-missing')
    expectTemplateError(() => validateNodeTemplate({ ...base(), version: 2 }), 'template-version-conflict')
  })

  it('rejects a schema id that does not match the registry entry', () => {
    expectTemplateError(() => validateNodeTemplate({ ...base(), schema: 'pick.v1' }), 'template-version-conflict')
  })

  it('rejects malformed and unauthorised model routes', () => {
    expectTemplateError(() => validateNodeTemplate({ ...base(), model: 'qwen3.5:4b' }), 'template-route-not-allowed')
    expectTemplateError(() => validateNodeTemplate({ ...base(), model: { provider: '', model: 'qwen3.5:4b' } }), 'template-route-not-allowed')
    expectTemplateError(() => validateNodeTemplate({ ...base(), model: { provider: 'ollama-local', model: '' } }), 'template-route-not-allowed')
    expectTemplateError(() => validateNodeTemplate({
      ...base(),
      model: { provider: 'ollama-local', model: 'qwen3.5:9b' },
    }, { allowedModels: [{ provider: 'ollama-local', model: 'qwen3.5:4b' }] }), 'template-route-not-allowed')
  })

  it('resolves a named template and rejects empty, missing, or conflicting entries', () => {
    const template = validateNodeTemplate(base())
    expect(resolveNodeTemplate('facts', [template])).toEqual(template)
    expectTemplateError(() => resolveNodeTemplate('', [template]), 'template-node-missing')
    expectTemplateError(() => resolveNodeTemplate('missing', [template]), 'template-node-missing')
    expectTemplateError(() => resolveNodeTemplate('facts', [
      template,
      { ...template, version: 2 },
    ]), 'template-version-conflict')
  })

  it('merges default slots with explicit slots taking precedence without mutating inputs', () => {
    const template = Object.freeze({ ...base(), slots: Object.freeze({ topic: 'seven', count: 3, enabled: true }) })
    const node = Object.freeze({
      id: 'facts1', type: 'facts.list', version: 1,
      slots: Object.freeze({ topic: '', count: 0, enabled: false, extra: null }),
      inputs: Object.freeze([]), onError: 'skip' as const, phase: 'Custom', label: 'Facts',
    })
    const result = applyNodeTemplate(node, template)
    expect(result).toEqual({ ...node, slots: { topic: '', count: 0, enabled: false, extra: null } })
    expect(result).not.toBe(node)
    expect(result.slots).not.toBe(node.slots)
    expect(result.slots).not.toBe(template.slots)
    expect(template.slots).toEqual({ topic: 'seven', count: 3, enabled: true })
    const inherited = applyNodeTemplate({ id: 'facts2', type: 'facts.list', version: 1 }, template)
    expect(inherited.slots).toEqual(template.slots)
    expect(inherited.slots).not.toBe(template.slots)
    expect(compilePlan({ version: 1, name: 'defaults', nodes: [inherited], emit: ['facts2'] }, { allowedModels: [] }).args.nodes[0]?.slots)
      .toEqual(template.slots)
  })

  it('retains unmatched defaults and replaces each overridden slot as a whole value', () => {
    const template = { ...base(), slots: { topic: 'seven', options: { count: 3, language: 'en' }, tags: ['default'] } }
    const result = applyNodeTemplate({
      id: 'facts1', type: 'facts.list', version: 1, slots: { options: { count: 1 }, tags: [] },
    }, template)
    expect(result.slots).toEqual({ topic: 'seven', options: { count: 1 }, tags: [] })
    expect(template.slots.options).toEqual({ count: 3, language: 'en' })
  })

  it('rejects applying a template to a different node type or version', () => {
    for (const node of [
      { id: 'wrong-type', type: 'llm.text', version: 1 },
      { id: 'wrong-version', type: 'facts.list', version: 2 },
    ]) {
      expectTemplateError(() => applyNodeTemplate(node, base()), 'template-version-conflict')
      expect(() => applyNodeTemplate(node, base())).toThrow(`node "${node.id}"`)
      expect(() => applyNodeTemplate(node, base())).toThrow('template "facts" facts.list v1')
    }
  })

  it('inherits authorised template routes and preserves explicit node routes for compilation', () => {
    const route = { provider: 'ollama-local', model: 'qwen3.5:9b' }
    const override = { provider: 'ollama-local', model: 'qwen3.5:4b' }
    const config = { allowedModels: [route, override] }
    const template = { ...base(), model: route }
    const node = { id: 'facts1', type: 'facts.list', version: 1 }
    expect(resolveNodeTemplate('facts', [template], config)).toEqual(template)
    expectTemplateError(() => resolveNodeTemplate('facts', [template]), 'template-route-not-allowed')
    expectTemplateError(() => applyNodeTemplate(node, template), 'template-route-not-allowed')
    expect(applyNodeTemplate(node, template, config)).toEqual({ ...node, ...route, slots: template.slots })
    const explicit = applyNodeTemplate({ ...node, ...override }, template, config)
    expect(explicit).toEqual({ ...node, ...override, slots: template.slots })
    const partial = applyNodeTemplate({ ...node, provider: 'other' }, template, config)
    expect(partial.model).toBeUndefined()
    expect(() => compilePlan({ version: 1, name: 'partial', nodes: [partial], emit: ['facts1'] }, config)).toThrow('provider and model must be supplied together')
    expect(() => compilePlan({ version: 1, name: 'override', nodes: [explicit], emit: ['facts1'] }, { allowedModels: [route] })).toThrow('is not allowed')
    const modelOnly = applyNodeTemplate({ ...node, model: 'other' }, template, config)
    expect(modelOnly.provider).toBeUndefined()
    expect(() => compilePlan({ version: 1, name: 'model-only', nodes: [modelOnly], emit: ['facts1'] }, config)).toThrow('provider and model must be supplied together')
    expect(compilePlan({ version: 1, name: 'inherited', nodes: [applyNodeTemplate(node, template, config)], emit: ['facts1'] }, config).args.nodes[0])
      .toMatchObject(route)
  })
})

describe('placeholder execution boundary', () => {
  it('rejects placeholder plans at both tool boundaries without starting the engine', async () => {
    const { ctx, engine, parent } = await setup()
    const plan = {
      version: 1,
      name: 'repair-summary',
      nodes: [{
        id: 'summary', type: 'unavailable.summary', version: 3, placeholder: true,
        template: 'original-summary', slots: { instruction: 'Summarize the fact.' },
      }],
      emit: ['summary'],
    }

    const executed = await execute(ctx, { plan }, 'workflow_plan', { agent: parent })
    expect(executed.isError).toBe(true)
    expect(JSON.stringify(executed.content)).toContain('PLACEHOLDER_NOT_EXECUTABLE')
    expect(JSON.stringify(executed.content)).toContain('original-summary')

    const generated = await execute(ctx, plan, 'workflow_plan_generate')
    expect(generated.isError).toBe(true)
    expect(JSON.stringify(generated.content)).toContain('PLACEHOLDER_NOT_EXECUTABLE')
    expect(engine.requests).toHaveLength(0)
  })
})

describe('team task board mirror', () => {
  interface TeamRequest {
    readonly subject: string
    readonly description: string
    readonly blockedBy: readonly string[]
    readonly writeScopes: readonly string[]
  }

  interface TeamUpdate {
    readonly taskId: string
    readonly expectedRevision: number
    readonly action: 'claim' | 'release' | 'complete' | 'edit'
    readonly description?: string
  }

  function teamStub(failAt?: number) {
    const order: string[] = []
    const created: TeamRequest[] = []
    let count = 0
    const service = {
      isEnabled: vi.fn(() => true),
      createTask: vi.fn(async (_caller: Agent, request: TeamRequest) => {
        order.push(`create:${request.subject}`)
        created.push(request)
        count += 1
        if (count === failAt) throw new Error('task board rejected')
        return { id: `task-${count}`, revision: 1 }
      }),
      updateTask: vi.fn(async (_caller: Agent, _request: TeamUpdate) => ({ id: 'task-released', revision: 2 })),
    }
    return { service, order, created }
  }

  function trackStart(engine: StubEngine, order: string[]): void {
    const start = engine.start.bind(engine)
    const spy = vi.spyOn(engine, 'start').mockImplementation((request) => {
      order.push('start')
      return start(request)
    })
    onTestFinished(() => { spy.mockRestore() })
  }

  it('creates all tasks before a foreground run and maps dependencies to task ids', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service, order, created } = teamStub()
    ctx.provide('agentTeams', service as never)
    trackStart(engine, order)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await pending

    expect(service.isEnabled).toHaveBeenCalledWith(parent)
    expect(order).toEqual(['create:facts', 'create:summary', 'start'])
    expect(created).toEqual([
      { subject: 'facts', description: 'facts.list v1 — facts', blockedBy: [], writeScopes: [] },
      { subject: 'summary', description: 'llm.text v1 — summary', blockedBy: ['task-1'], writeScopes: [] },
    ])
  })

  it('creates all tasks before a background run starts its job', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service, order, created } = teamStub()
    ctx.provide('agentTeams', service as never)
    trackStart(engine, order)
    const result = await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(false)
    expect(order).toEqual(['create:facts', 'create:summary', 'start'])
    expect(created.map(task => task.subject)).toEqual(['facts', 'summary'])
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
  })

  it('releases partial tasks and starts no engine when creation fails', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service, order } = teamStub(2)
    ctx.provide('agentTeams', service as never)
    const result = await execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('task board rejected')
    expect(order).toEqual(['create:facts', 'create:summary'])
    expect(service.updateTask).toHaveBeenCalledWith(parent, {
      taskId: 'task-1',
      expectedRevision: 1,
      action: 'release',
    })
    expect(engine.requests).toHaveLength(0)
  })

  it('does not touch the Team service when the mirror is disabled', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await pending
    expect(service.isEnabled).not.toHaveBeenCalled()
    expect(service.createTask).not.toHaveBeenCalled()
    expect(service.updateTask).not.toHaveBeenCalled()
  })

  function mutations(service: ReturnType<typeof teamStub>['service']): unknown[][] {
    return service.updateTask.mock.calls.map(([, request]) => [request.taskId, request.action, request.expectedRevision])
  }

  it('claims and completes each node task from agent lifecycle events', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    engine.agentEnd(1, 'facts', 'completed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.agentStart(1, 'summary')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
    engine.agentEnd(1, 'summary', 'completed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(4) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await pending

    expect(mutations(service)).toEqual([
      ['task-1', 'claim', 1],
      ['task-1', 'complete', 2],
      ['task-2', 'claim', 1],
      ['task-2', 'complete', 2],
    ])
  })

  it('releases a failed node and any unfinished node on a failed run', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    engine.agentEnd(1, 'facts', 'failed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.settle({ value: null, stopReason: 'error', error: 'boom', agentsStarted: 1 })
    const result = await pending
    expect(result.isError).toBe(true)
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
    expect(mutations(service)).toEqual([
      ['task-1', 'claim', 1],
      ['task-1', 'release', 2],
      ['task-2', 'release', 1],
    ])
  })

  it('uses phase to disambiguate repeated agent labels', async () => {
    const plan: Plan = {
      version: 1,
      name: 'duplicate-labels',
      nodes: [
        { id: 'first', type: 'facts.list', version: 1, label: 'shared', phase: 'First' },
        { id: 'second', type: 'llm.text', version: 1, label: 'shared', phase: 'Second' },
      ],
      emit: ['second'],
    }
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStart(1, 'shared', 'Second')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    expect(mutations(service)).toEqual([['task-2', 'claim', 1]])
    engine.agentEnd(1, 'shared', 'completed', 'Second')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.settle({ value: { second: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 1 })
    await pending
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
    expect(mutations(service)[2]).toEqual(['task-1', 'release', 1])
  })

  it('releases unfinished tasks when a background job is killed and detaches after disposal', async () => {
    const { ctx, engine, jobs, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    jobs.kill(0)
    const outcome = await jobs.handles[0]!.done as { status: string }
    expect(outcome.status).toBe('killed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
    expect(mutations(service)).toEqual([
      ['task-1', 'claim', 1],
      ['task-1', 'release', 2],
      ['task-2', 'release', 1],
    ])
    engine.agentStart(1, 'facts')
    await Promise.resolve()
    expect(service.updateTask).toHaveBeenCalledTimes(3)
  })

  it('does not claim a task from a late event after listeners are removed', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    service.updateTask.mockRejectedValueOnce(new Error('release failed'))
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await pending
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.agentStart(1, 'facts')
    await Promise.resolve()
    expect(mutations(service).filter(([, action]) => action === 'claim')).toEqual([])
    expect(service.updateTask).toHaveBeenCalledTimes(2)
  })

  function edits(service: ReturnType<typeof teamStub>['service']): TeamUpdate[] {
    return service.updateTask.mock.calls.map(([, request]) => request).filter(request => request.action === 'edit')
  }

  it('writes only emitted results and respects maxResultChars', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true }, maxResultChars: 30 })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({
      value: { summary: { text: 'a-very-long-summary-value' } },
      stopReason: 'completed',
      agentsStarted: 2,
    })
    const result = await pending
    expect(result.isError).toBe(false)
    await vi.waitFor(() => { expect(edits(service)).toHaveLength(1) })
    expect(edits(service)[0]).toMatchObject({ taskId: 'task-2', action: 'edit' })
    expect(edits(service)[0]!.description).toHaveLength(30)
    expect(edits(service)[0]!.description).toContain('a-very')
  })

  it('caps a very large emitted result at the Team description limit', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'x'.repeat(20_000) } }, stopReason: 'completed', agentsStarted: 2 })
    await pending
    await vi.waitFor(() => { expect(edits(service)).toHaveLength(1) })
    expect(edits(service)[0]!.description).toHaveLength(16_384)
  })

  it('warns but keeps a successful result when description write-back fails', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true } })
    const { service } = teamStub()
    service.updateTask.mockImplementation(async (_caller, request) => {
      if (request.action === 'edit') throw new Error('board edit failed')
      return { id: 'task-ok', revision: request.expectedRevision + 1 }
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    onTestFinished(() => { warn.mockRestore() })
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    const result = await pending
    expect(result.isError).toBe(false)
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('board edit failed')) })
    expect(edits(service)).toHaveLength(1)
  })

  it('skips write-back when disabled, when the result is not an object, or when emit keys are absent', async () => {
    const disabled = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const disabledService = teamStub().service
    disabled.ctx.provide('agentTeams', disabledService as never)
    const disabledPending = execute(disabled.ctx, { plan: PLAN }, 'workflow_plan', { agent: disabled.parent })
    await vi.waitFor(() => { expect(disabled.engine.requests).toHaveLength(1) })
    disabled.engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await disabledPending
    await vi.waitFor(() => { expect(disabledService.updateTask).toHaveBeenCalled() })
    expect(edits(disabledService)).toEqual([])

    const nullResult = await setup({ teamTasks: { enabled: true } })
    const nullService = teamStub().service
    nullResult.ctx.provide('agentTeams', nullService as never)
    const nullPending = execute(nullResult.ctx, { plan: PLAN }, 'workflow_plan', { agent: nullResult.parent })
    await vi.waitFor(() => { expect(nullResult.engine.requests).toHaveLength(1) })
    nullResult.engine.settle({ value: null, stopReason: 'completed', agentsStarted: 0 })
    await nullPending
    await vi.waitFor(() => { expect(nullService.updateTask).toHaveBeenCalled() })
    expect(edits(nullService)).toEqual([])

    const missingKey = await setup({ teamTasks: { enabled: true } })
    const missingService = teamStub().service
    missingKey.ctx.provide('agentTeams', missingService as never)
    const missingPending = execute(missingKey.ctx, { plan: PLAN }, 'workflow_plan', { agent: missingKey.parent })
    await vi.waitFor(() => { expect(missingKey.engine.requests).toHaveLength(1) })
    missingKey.engine.settle({ value: { unrelated: 1 }, stopReason: 'completed', agentsStarted: 0 })
    await missingPending
    await vi.waitFor(() => { expect(missingService.updateTask).toHaveBeenCalled() })
    expect(edits(missingService)).toEqual([])
  })

  it('ignores foreign run ids, unknown labels, and repeated lifecycle states', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStartFor(brandString<WorkflowRunId>('run-other'), 'facts')
    engine.agentStart(1, 'unknown')
    await Promise.resolve()
    expect(service.updateTask).not.toHaveBeenCalled()

    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    engine.agentStart(1, 'facts')
    await Promise.resolve()
    expect(service.updateTask).toHaveBeenCalledTimes(1)

    engine.agentEndFor(brandString<WorkflowRunId>('run-other'), 'facts', 'completed')
    engine.agentEnd(1, 'unknown', 'completed')
    await Promise.resolve()
    expect(service.updateTask).toHaveBeenCalledTimes(1)

    engine.agentEnd(1, 'facts', 'completed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.agentEnd(1, 'facts', 'completed')
    await Promise.resolve()
    expect(service.updateTask).toHaveBeenCalledTimes(2)

    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    await pending
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
    expect(mutations(service)).toEqual([
      ['task-1', 'claim', 1],
      ['task-1', 'complete', 2],
      ['task-2', 'release', 1],
    ])
  })

  it('ignores an end event after a task was released', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(1) })
    engine.agentEnd(1, 'facts', 'failed')
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(2) })
    engine.agentEnd(1, 'facts', 'completed')
    await Promise.resolve()
    expect(service.updateTask).toHaveBeenCalledTimes(2)

    engine.settle({ value: null, stopReason: 'error', error: 'boom', agentsStarted: 1 })
    const result = await pending
    expect(result.isError).toBe(true)
    await vi.waitFor(() => { expect(service.updateTask).toHaveBeenCalledTimes(3) })
  })

  it('warns when a lifecycle mutation fails without affecting the run result', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true, writeResults: false } })
    const { service } = teamStub()
    service.updateTask.mockRejectedValueOnce(new Error('claim failed'))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    onTestFinished(() => { warn.mockRestore() })
    ctx.provide('agentTeams', service as never)
    const pending = execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    await vi.waitFor(() => { expect(engine.requests).toHaveLength(1) })

    engine.agentStart(1, 'facts')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('claim failed')) })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    const result = await pending
    expect(result.isError).toBe(false)
  })

  it('warns when creation cleanup fails and still refuses to start the engine', async () => {
    const { ctx, engine, parent } = await setup({ teamTasks: { enabled: true } })
    const { service } = teamStub(2)
    service.updateTask.mockRejectedValueOnce(new Error('cleanup failed'))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    onTestFinished(() => { warn.mockRestore() })
    ctx.provide('agentTeams', service as never)

    const result = await execute(ctx, { plan: PLAN }, 'workflow_plan', { agent: parent })
    expect(result.isError).toBe(true)
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup failed')) })
    expect(engine.requests).toHaveLength(0)
  })

  it('writes background results and warns when a background edit fails', async () => {
    const { ctx, engine, jobs, parent } = await setup({ teamTasks: { enabled: true } })
    const { service } = teamStub()
    service.updateTask.mockImplementation(async (_caller, request) => {
      if (request.action === 'edit') throw new Error('background edit failed')
      return { id: 'task-ok', revision: request.expectedRevision + 1 }
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => ctx.logger)
    onTestFinished(() => { warn.mockRestore() })
    ctx.provide('agentTeams', service as never)

    await execute(ctx, { plan: PLAN, run_in_background: true }, 'workflow_plan', { agent: parent })
    engine.settle({ value: { summary: { text: 'ok' } }, stopReason: 'completed', agentsStarted: 2 })
    const outcome = await jobs.handles[0]!.done as { status: string }
    expect(outcome.status).toBe('completed')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('background edit failed')) })
    expect(edits(service)).toHaveLength(1)
  })
})
