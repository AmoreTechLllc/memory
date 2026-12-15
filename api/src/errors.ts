// One JSON shape for every framework-level error the API returns.
export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export function apiError(code: string, message: string, details?: unknown): ApiErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } }
}

type ValidationIssue = { path?: string; message?: string }

// Field-level problems from an Elysia validation error, without the schema dump.
function validationDetails(error: unknown): ValidationIssue[] | undefined {
  const all = (error as { all?: unknown })?.all
  if (!Array.isArray(all)) return undefined
  return all.map(issue => ({
    path: typeof issue?.path === 'string' ? issue.path : undefined,
    message: typeof issue?.message === 'string' ? issue.message : undefined
  }))
}

// Status and body for an Elysia error code; unknown errors never leak their message.
export function toApiError(code: string | number, error: unknown): { status: number; body: ApiErrorBody } {
  switch (code) {
    case 'VALIDATION':
      return { status: 422, body: apiError('VALIDATION', 'Request validation failed', validationDetails(error)) }
    case 'PARSE':
      return { status: 400, body: apiError('BAD_REQUEST', 'Request body could not be parsed') }
    case 'NOT_FOUND':
      return { status: 404, body: apiError('NOT_FOUND', 'Route not found') }
    case 'INVALID_COOKIE_SIGNATURE':
      return { status: 400, body: apiError('BAD_REQUEST', 'Invalid cookie signature') }
    default:
      return { status: 500, body: apiError('INTERNAL_ERROR', 'Internal server error') }
  }
}
