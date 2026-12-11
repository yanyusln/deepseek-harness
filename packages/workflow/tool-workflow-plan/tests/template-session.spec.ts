import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk, type LlmResolvedModelInfo, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  mountAgentLoopTestDependencies, mountAgentLoopTestHarness, MemorySessionDataService,
  provideWorkingDirectoryFixture, replaySessionFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import PtcWorkflowEngine from '@deepseek-ai/dsh-workflow-ptc'
import { mountWorkflowRuntime } from '../../workflow-ptc/tests/setup.ts'
import * as toolPlan from '../src/index.ts'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

interface Recording { header: SessionHeader; events: readonly SessionEvent[] }

function recordedToolData(events: readonly SessionEvent[]) {
  return events.flatMap<{ type: string; data: unknown }>((event) => {
    if (event.type === 'tool/call') return [{ type: event.type, data: event.data }]
    if (event.type !== 'tool/result') return []
    const { id: _id, ...message } = event.data.message
    return [{ type: event.type, data: { ...event.data, message } }]
  })
}

class RecordedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly call: { callId: ToolCallId; name: string; arguments: string }) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: this.call.callId, name: this.call.name, argumentsDelta: this.call.arguments }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: this.call.callId, name: this.call.name, arguments: this.call.arguments } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Plan ready.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Plan ready.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

describe('template profile session', () => {
  for (const profile of [
    { directory: 'templates', recording: 'template-generator', title: 'boots YAML through app-boot and replays a recorded native generator call in a real AgentLoop', type: 'llm.text' },
    { directory: 'custom-nodes', recording: 'custom-generator', title: 'boots inline custom data and inert code metadata and replays a native generator call', type: 'custom.summary' },
  ]) {
    it(profile.title, async () => {
      const recordingPath = fileURLToPath(new URL(`./fixtures/${profile.recording}.session.json`, import.meta.url))
      let recording: Recording | undefined
      if (existsSync(recordingPath)) recording = JSON.parse(readFileSync(recordingPath, 'utf8')) as Recording
      const recordedCall = recording?.events.find(event => event.type === 'tool/call')
      let call = {
        callId: brandString<ToolCallId>('template-selection'), name: 'workflow_plan_generate', arguments: '{"template":"facts-pick-summary"}',
      }
      if (recordedCall?.type === 'tool/call') call = recordedCall.data
      const adapter = new RecordedAdapter(call)
      const storage = await mkdtemp(join(tmpdir(), 'dsh-template-session-'))
      let ownedContext: Context | undefined = undefined
      onTestFinished(async () => {
        try { await ownedContext?.fiber.dispose() }
        finally { await rm(storage, { recursive: true, force: true }) }
      })
      const profilePath = join(storage, 'cordis.yml')
      writeFileSync(profilePath, readFileSync(new URL(`./profiles/${profile.directory}/cordis.yml`, import.meta.url)))
      const ctx = await boot('template-profile-test', profilePath, undefined, async (ctx) => {
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(JsonlPersistence, { root: join(storage, 'sessions'), compression: 'none' })
        provideWorkingDirectoryFixture(ctx)
        await ctx.plugin(SubagentRuntime)
        await mountWorkflowRuntime(ctx)
        await ctx.plugin(PtcWorkflowEngine)
        ctx.loader.builtins.workflowPlan = toolPlan
      })
      ownedContext = ctx
      expect(ctx.tools.get('workflow_plan_generate')).toBeDefined()
      const start = vi.spyOn(ctx.workflowEngine, 'start')
      const harness = await mountAgentLoopTestHarness(ctx)
      ctx.llm.registerAdapter(['recorded'], adapter)
      const agent = await harness.create(SessionId('template-generator-session'), { provider: 'recorded', model: 'recorded' })
      const idle = Promise.withResolvers<undefined>()
      const off = ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent && status === 'idle') idle.resolve(undefined)
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Generate the facts-pick-summary template.' }], source: { kind: 'user' } }))
      await idle.promise
      off()
      expect(start).not.toHaveBeenCalled()
      expect(adapter.requests).toHaveLength(2)
      const actual: Recording = { header: agent.session.header, events: agent.session.snapshotEvents() }
      const modelEvents = actual.events.filter(event => event.type === 'tool/call' || event.type === 'tool/result')
      expect(modelEvents).toHaveLength(2)
      expect(modelEvents[1], JSON.stringify(modelEvents)).toMatchObject({ type: 'tool/result', data: { message: { isError: false } } })
      const result = modelEvents[1]
      if (result?.type !== 'tool/result') throw new Error('missing recorded tool result')
      const text = result.data.message.content.find(block => block.type === 'text')
      if (text?.type !== 'text') throw new Error('missing Plan text')
      expect(JSON.parse(text.text)).toMatchObject({ version: 1, nodes: [{}, {}, { type: profile.type }], emit: ['summary'] })
      expect(JSON.stringify(adapter.requests[0]!.tools)).not.toContain('custom.code')
      expect({ tools: adapter.requests[0]!.tools, events: recordedToolData(modelEvents) }).toMatchSnapshot()
      if (process.env.DSH_RECORD_TEMPLATE_SESSION === '1') writeFileSync(recordingPath, JSON.stringify(actual, null, 2) + '\n')
      const saved = JSON.parse(readFileSync(recordingPath, 'utf8')) as Recording
      const replayContext = ctx.isolate('sessionData')
      await replayContext.plugin(MemorySessionDataService)
      const restored = replaySessionFixture(replayContext, { id: saved.header.id, header: saved.header, events: saved.events,
        inheritedEventCount: SessionLogOffset(0), eventState: 'detached' })
      const expected = restored.snapshotEvents().filter(event => event.type === 'tool/call' || event.type === 'tool/result')
      expect(recordedToolData(modelEvents)).toEqual(recordedToolData(expected))
      const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'workflow-plan-templates')!
      await entry.fiber!.dispose()
      expect(ctx.tools.get('workflow_plan_generate')).toBeUndefined()
    }, 30_000)
  }
})
