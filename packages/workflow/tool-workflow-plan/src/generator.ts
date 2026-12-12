/** Generator template selection and normalized Plan output through the ordinary compiler. @module */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { buildConcurrencySchema, buildGeneratorSchema, type SchemaObject, type NodeTypeDefinition } from './registry.ts'
import { compilePlan, validatePlan, type Plan } from './compile.ts'
import { buildPlanFromTemplate, type NodeTemplate, type WorkflowTemplate, type TemplateValidationConfig } from './templates.ts'

/** Profile templates and routes available to generator template selection. */
export interface GeneratorConfig extends TemplateValidationConfig {
  readonly nodeTemplates: readonly NodeTemplate[]
  readonly workflowTemplates: readonly WorkflowTemplate[]
}

/**
 * Describe either a direct generated Plan or an exclusive configured-template selection.
 * @param templates - Available workflow templates; an empty list keeps the frozen generator schema.
 * @param dataNodes - Profile-owned definitions that extend ready types and prompt slots.
 * @param allowParallel - Whether the profile explicitly enabled parallel with two distinct allowed routes.
 * @returns The generator input schema; template selection accepts only the template name.
 */
export function buildTemplateGeneratorSchema(
  templates: readonly WorkflowTemplate[], dataNodes: readonly NodeTypeDefinition[] = [], allowParallel = false,
): SchemaObject {
  const direct = buildGeneratorSchema(dataNodes, allowParallel)
  if (templates.length === 0) return direct
  return {
    type: 'object',
    oneOf: [direct, {
      type: 'object', additionalProperties: false, required: ['template'],
      properties: { template: { type: 'string', enum: templates.map(template => template.name) } },
    }],
  }
}

/**
 * Describe normalized template output including registry-valid slots, metadata, and explicit routes.
 * @param templates - Available workflows; an empty list keeps the frozen direct-Plan output schema.
 * @param dataNodes - Profile-owned definitions available for direct generation.
 * @param allowParallel - Whether the profile explicitly enabled parallel with two distinct allowed routes.
 * @returns A Plan schema without template references, code, or script fields.
 */
export function buildTemplateGeneratorOutputSchema(
  templates: readonly WorkflowTemplate[], dataNodes: readonly NodeTypeDefinition[] = [], allowParallel = false,
): SchemaObject {
  if (templates.length === 0) return buildGeneratorSchema(dataNodes, allowParallel)
  return {
    type: 'object', additionalProperties: false, required: ['version', 'name', 'nodes', 'emit'],
    properties: {
      version: { type: 'integer', const: 1 }, name: { type: 'string' },
      concurrency: buildConcurrencySchema(allowParallel),
      nodes: { type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['id', 'type', 'version'],
        properties: {
          id: { type: 'string' }, type: { type: 'string' }, version: { type: 'integer' },
          slots: { type: 'object', additionalProperties: true },
          inputs: { type: 'array', items: {
            type: 'object', additionalProperties: false, required: ['from', 'as'],
            properties: { from: { type: 'string' }, as: { type: 'string' } },
          } },
          onError: { type: 'string', enum: ['abort', 'skip', 'retry'] },
          phase: { type: 'string' }, label: { type: 'string' },
          provider: { type: 'string' }, model: { type: 'string' },
        },
      } },
      emit: { type: 'array', items: { type: 'string' } },
    },
  }
}

/**
 * Normalize a direct Plan or expand one template, then dry-run the same compiler used by execution.
 * @param input - Untrusted generator arguments; template mode permits only a non-empty template name.
 * @param config - Profile templates and routes authorised for template expansion.
 * @returns A normalized v1 Plan that workflow_plan can execute unchanged.
 * @throws ToolArgsError for selection, resolution, validation, or compilation failures; starts no engine.
 */
export function generatePlan(input: unknown, config: GeneratorConfig): Plan {
  try {
    let plan = input
    let selectedTemplate = false
    if (typeof input === 'object' && input !== null && !Array.isArray(input) && 'template' in input) {
      if (Object.keys(input).length !== 1 || typeof input.template !== 'string' || input.template.length === 0) {
        throw new ToolArgsError(['template selection requires only a non-empty template name'])
      }
      plan = buildPlanFromTemplate(input.template, config.workflowTemplates, config.nodeTemplates, config)
      selectedTemplate = true
    }
    const validated = validatePlan(plan, config)
    if (!selectedTemplate && validated.nodes.some(node => node.provider !== undefined || node.model !== undefined)) {
      throw new ToolArgsError(['an explicit route is not allowed in direct Plan generation'])
    }
    compilePlan(validated, config)
    return validated
  } catch (error) {
    if (error instanceof ToolArgsError) throw error
    const failure = new ToolArgsError([String(error)])
    failure.cause = error
    throw failure
  }
}
