import { TypeCompiler } from '@sinclair/typebox/compiler'
import { ValueErrorType } from '@sinclair/typebox/errors'
import type { Static, TSchema } from '@sinclair/typebox'

import type {
  ToolInputSchema,
  ToolInputValidator,
  ToolValidationIssue,
  ToolValidationResult,
} from './tool-types.mts'

const MAX_VALIDATION_ISSUES = 5
const MAX_VALIDATION_PATH_LENGTH = 80

export interface ToolSchemaDefinition {
  readonly inputSchema: ToolInputSchema
  readonly validateInput: ToolInputValidator
}

// `refine` checks rules JSON Schema can't state without a top-level
// `oneOf`/`anyOf`, which some MCP clients reject, such as "exactly one of
// these fields". It runs only on input the schema accepted, and returns the
// issues it finds; an empty list means the input is valid.
export function defineToolSchema<Schema extends TSchema & { type: 'object' }>(
  schema: Schema,
  refine?: ((value: Static<Schema>) => ToolValidationIssue[]) | undefined,
): ToolSchemaDefinition {
  const validator = TypeCompiler.Compile(schema)
  return Object.setPrototypeOf(
    {
      inputSchema: schema,
      validateInput(value: unknown) {
        if (validator.Check(value)) {
          const issues = refine?.(value).slice(0, MAX_VALIDATION_ISSUES) ?? []
          return Object.setPrototypeOf(
            issues.length === 0 ? { valid: true } : { valid: false, issues },
            null,
          )
        }
        const issues: ToolValidationIssue[] = []
        for (const error of validator.Errors(value)) {
          if (issues.length >= MAX_VALIDATION_ISSUES) {
            break
          }
          issues.push(
            Object.setPrototypeOf(
              {
                path: formatValidationPath(error.path),
                reason: formatValidationReason(error.type),
              },
              null,
            ),
          )
        }
        return Object.setPrototypeOf({ valid: false, issues }, null)
      },
    },
    null,
  )
}

export function formatToolValidationFailure(
  result: Extract<ToolValidationResult, { valid: false }>,
): string {
  const fields = result.issues.map(issue => `${issue.path} (${issue.reason})`)
  return `Invalid tool arguments. Validation failed at: ${fields.join(', ')}`
}

export function formatValidationPath(path: string): string {
  let safePath = ''
  for (const character of path) {
    const codePoint = character.codePointAt(0)
    safePath +=
      codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)
        ? '?'
        : character
  }
  return safePath.slice(0, MAX_VALIDATION_PATH_LENGTH) || '/'
}

export function formatValidationReason(type: ValueErrorType): string {
  switch (type) {
    case ValueErrorType.ObjectAdditionalProperties:
      return 'unknown field'
    case ValueErrorType.ObjectRequiredProperty:
      return 'required field'
    default:
      return 'schema constraint'
  }
}
