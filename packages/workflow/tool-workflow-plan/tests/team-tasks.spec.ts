import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Plan } from '../src/compile.ts'
import { Config as ToolPlanConfig, teamTasksAvailable } from '../src/index.ts'
import {
  buildTeamTasks,
  nodeForAgentLabel,
  resultDescription,
  TEAM_TASK_DESCRIPTION_LIMIT,
  type TeamTaskSpec,
} from '../src/team-tasks.ts'

function spec(nodeId: string, agentLabel: string, phase?: string): TeamTaskSpec {
  return {
    nodeId,
    agentLabel,
    ...(phase === undefined ? {} : { phase }),
    subject: nodeId,
    description: '',
    blockedBy: [],
    emit: false,
  }
}

describe('team-tasks', () => {
  it('maps a validated Plan into stable dependency-ordered task specs', () => {
    const plan: Plan = {
      version: 1,
      name: 'mirror',
      nodes: [
        { id: 'facts', type: 'facts.list', version: 1, phase: 'Facts' },
        {
          id: 'draft',
          type: 'llm.text',
          version: 1,
          label: 'Draft',
          phase: 'Compose',
          inputs: [{ from: 'facts', as: 'facts' }, { from: 'facts', as: 'topic' }],
        },
        {
          id: 'pick',
          type: 'verdict',
          version: 1,
          label: 'Pick',
          inputs: [{ from: 'facts', as: 'facts' }, { from: 'draft', as: 'instruction' }],
        },
        { id: 'tail', type: 'llm.text', version: 1 },
      ],
      emit: ['draft', 'pick'],
    }

    expect(buildTeamTasks(plan, plan.emit)).toEqual([
      {
        nodeId: 'facts',
        agentLabel: 'facts',
        phase: 'Facts',
        subject: 'facts',
        description: 'facts.list v1 — Facts',
        blockedBy: [],
        emit: false,
      },
      {
        nodeId: 'draft',
        agentLabel: 'Draft',
        phase: 'Compose',
        subject: 'draft',
        description: 'llm.text v1 — Draft',
        blockedBy: ['facts'],
        emit: true,
      },
      {
        nodeId: 'pick',
        agentLabel: 'Pick',
        subject: 'pick',
        description: 'verdict v1 — Pick',
        blockedBy: ['facts', 'draft'],
        emit: true,
      },
      {
        nodeId: 'tail',
        agentLabel: 'tail',
        subject: 'tail',
        description: 'llm.text v1 — tail',
        blockedBy: [],
        emit: false,
      },
    ])
    expect(buildTeamTasks(plan, ['facts']).map(task => task.emit)).toEqual([true, false, false, false])
  })

  it('bounds task descriptions to the Team board limit', () => {
    const plan: Plan = {
      version: 1,
      name: 'long-label',
      nodes: [{ id: 'n', type: 'llm.text', version: 1, label: 'x'.repeat(20_000) }],
      emit: ['n'],
    }
    const [task] = buildTeamTasks(plan, plan.emit)
    expect(task!.description).toHaveLength(TEAM_TASK_DESCRIPTION_LIMIT)
    expect(task!.description.endsWith('…')).toBe(true)
  })

  it('renders emitted results within the requested and board limits', () => {
    expect(resultDescription({ pick: 'a' }, 100)).toBe('{"pick":"a"}')
    expect(resultDescription(undefined, 100)).toBe('undefined')
    expect(resultDescription('abcdef', 3)).toBe('"a…')
    expect(resultDescription('x'.repeat(20_000), 99_999)).toHaveLength(TEAM_TASK_DESCRIPTION_LIMIT)
  })

  it('resolves unique agent labels and uses phase only to break ties', () => {
    const specs = [spec('a', 'shared', 'First'), spec('b', 'shared', 'Second'), spec('c', 'other')]
    expect(nodeForAgentLabel(specs, 'missing')).toBeUndefined()
    expect(nodeForAgentLabel(specs, 'other')?.nodeId).toBe('c')
    expect(nodeForAgentLabel(specs, 'shared')).toBeUndefined()
    expect(nodeForAgentLabel(specs, 'shared', 'Second')?.nodeId).toBe('b')
    expect(nodeForAgentLabel(specs, 'shared', 'Third')).toBeUndefined()
  })
})

describe('team task availability', () => {
  const caller = { id: 'caller-agent' } as unknown as Agent

  it('defaults teamTasks to disabled with result write-back enabled', () => {
    expect(new ToolPlanConfig({}).teamTasks).toEqual({ enabled: false, writeResults: true })
    expect(new ToolPlanConfig({ teamTasks: { enabled: true, writeResults: false } }).teamTasks).toEqual({
      enabled: true,
      writeResults: false,
    })
  })

  it('does not read the Team service when the mirror is disabled', () => {
    const get = vi.fn(() => { throw new Error('agentTeams must not be read') })
    const ctx = { get } as unknown as Context
    expect(teamTasksAvailable(ctx, caller, { enabled: false, writeResults: true })).toBe(false)
    expect(get).not.toHaveBeenCalled()
  })

  it('accepts an enabled mirror only with the service and Team mode on', () => {
    const isEnabled = vi.fn(() => true)
    const ctx = { get: vi.fn(() => ({ isEnabled })) } as unknown as Context
    expect(teamTasksAvailable(ctx, caller, { enabled: true, writeResults: true })).toBe(true)
    expect(isEnabled).toHaveBeenCalledWith(caller)
  })

  it('fails fast when the service is missing or Team mode is off', () => {
    const missing = { get: vi.fn(() => undefined) } as unknown as Context
    expect(() => teamTasksAvailable(missing, caller, { enabled: true, writeResults: true }))
      .toThrow(/agentTeams service/)
    const disabled = { get: vi.fn(() => ({ isEnabled: () => false })) } as unknown as Context
    expect(() => teamTasksAvailable(disabled, caller, { enabled: true, writeResults: true }))
      .toThrow(/Team mode enabled/)
  })
})
