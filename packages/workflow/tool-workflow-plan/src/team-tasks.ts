/**
 * Pure Team-board projection helpers for workflow Plan nodes.
 * The board mirrors Plan progress and results; it never selects routes or prompts.
 * @module @deepseek-ai/dsh-tool-workflow-plan/team-tasks
 */

import type { Plan, PlanNode } from './compile.ts'

/** Maximum description length accepted by the Team task board. */
export const TEAM_TASK_DESCRIPTION_LIMIT = 16_384

/** Resolved configuration for the optional Team-board mirror. */
export interface TeamTaskConfig {
  /** Create and lifecycle a mirrored task per Plan node only when true. */
  readonly enabled: boolean
  /** Write emitted node results back into their task descriptions when true. */
  readonly writeResults: boolean
}

/** Runtime binding from one Plan node to the Team task created for it. */
export interface TeamTaskBinding {
  /** Stable Plan node id used as the task subject. */
  readonly nodeId: string
  /** Team task id returned by `createTask`. */
  readonly taskId: string
  /** Revision last observed for the task; callers must carry it into CAS updates. */
  readonly revision: number
}

/** Pure, service-independent description of one task to create before engine start. */
export interface TeamTaskSpec {
  /** Stable Plan node id and Team task subject. */
  readonly nodeId: string
  /** Display label emitted by the interpreter for this node. */
  readonly agentLabel: string
  /** Optional display phase used to disambiguate repeated labels. */
  readonly phase?: string
  /** Stable Team task subject; identical to the node id. */
  readonly subject: string
  /** Bounded initial Team task description. */
  readonly description: string
  /** Earlier node ids referenced by `inputs[].from`, in first-seen order. */
  readonly blockedBy: readonly string[]
  /** Whether this node's result is selected by the Plan emit list. */
  readonly emit: boolean
}

/** Clip text to a positive character budget, replacing a clipped tail with an ellipsis. */
function clipText(value: string, maxChars: number): string {
  const limit = Math.max(1, Math.floor(maxChars))
  if (value.length <= limit) return value
  return `${value.slice(0, limit - 1)}…`
}

/** Serialize a result value, falling back to its string form for non-JSON values. */
function stringifyResult(value: unknown): string {
  const json = JSON.stringify(value) as string | undefined
  return json ?? String(value)
}

/** Render the initial task description for one Plan node. */
function taskDescription(node: PlanNode): string {
  const detail = node.label ?? node.phase ?? node.id
  return clipText(`${node.type} v${node.version} — ${detail}`, TEAM_TASK_DESCRIPTION_LIMIT)
}

/**
 * Map a validated Plan into bounded, dependency-ordered Team task specifications.
 * @param plan - Validated declarative Plan whose nodes are already in execution order.
 * @param emit - Node ids whose results the run returns; used only to mark result targets.
 * @returns One immutable task specification per Plan node, in Plan order.
 */
export function buildTeamTasks(plan: Plan, emit: readonly string[]): readonly TeamTaskSpec[] {
  const emitted = new Set(emit)
  return plan.nodes.map(node => ({
    nodeId: node.id,
    agentLabel: node.label ?? node.id,
    ...(node.phase === undefined ? {} : { phase: node.phase }),
    subject: node.id,
    description: taskDescription(node),
    blockedBy: [...new Set((node.inputs ?? []).map(input => input.from))],
    emit: emitted.has(node.id),
  }))
}

/**
 * Render one emitted result into a Team task description within the board limit.
 * @param value - JSON result value emitted by the workflow run.
 * @param maxChars - Caller ceiling; the board's 16384-character limit still wins.
 * @returns A non-empty JSON-derived description clipped to the effective limit.
 */
export function resultDescription(value: unknown, maxChars: number): string {
  return clipText(stringifyResult(value), Math.min(maxChars, TEAM_TASK_DESCRIPTION_LIMIT))
}

/**
 * Resolve the task spec for one interpreter agent event, rejecting ambiguous labels.
 * @param specs - Task specs built from the same Plan as the run.
 * @param label - `WorkflowAgentInfo.label`, normally `node.label ?? node.id`.
 * @param phase - Optional `WorkflowAgentInfo.phase` used only to separate repeated labels.
 * @returns The unique matching spec, or undefined when no unique match exists.
 */
export function nodeForAgentLabel(
  specs: readonly TeamTaskSpec[],
  label: string,
  phase?: string,
): TeamTaskSpec | undefined {
  const matches = specs.filter(spec => spec.agentLabel === label)
  if (matches.length === 0) return undefined
  if (matches.length === 1) return matches[0]
  const discriminated = phase === undefined ? matches : matches.filter(spec => spec.phase === phase)
  return discriminated.length === 1 ? discriminated[0] : undefined
}
