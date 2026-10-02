import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/**
 * Error body of api-spec §4. `code` is stable and machine-readable; `message` is for a person and
 * may change; `details` depends on the code.
 */
export class ApiError extends Error {
  override name = 'ApiError'
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

export function errorBody(code: string, message: string, details?: Record<string, unknown>) {
  return { error: details ? { code, message, details } : { code, message } }
}

export function sendError(c: Context, e: ApiError) {
  return c.json(errorBody(e.code, e.message, e.details), e.status)
}

export const badRequest = (message: string, details?: Record<string, unknown>) => new ApiError(400, 'invalid_request', message, details)
export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`)
export const unprocessable = (code: string, message: string, details?: Record<string, unknown>) => new ApiError(422, code, message, details)
