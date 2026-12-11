/** Stable coded failures shared by template registration and Plan compilation. @module */
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Frozen template failure codes. */
export const TEMPLATE_ERROR_CODES = [
  'template-node-missing', 'template-version-conflict', 'template-route-not-allowed', 'code-node-not-enabled',
] as const

/** Machine-readable template failure identity. */
export type TemplateErrorCode = typeof TEMPLATE_ERROR_CODES[number]

/** Template failure retaining its code and optional original validation cause. */
export class TemplateError extends HarnessError {
  override readonly code: TemplateErrorCode
  constructor(message: string, code: TemplateErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'TemplateError'
    this.code = code
  }
}
