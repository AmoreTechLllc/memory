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
      // Elysia 1.2 can fail while building the validation error for a body that matched none of the schema's
      // checks (a string where an object was expected, as a text/plain request sends): that is still a bad
      // request, not a server fault.
      if (isValidationErrorConstructionFault(error)) {
        return { status: 422, body: apiError('VALIDATION', 'Request validation failed') }
      }
      if (isDatabaseBusy(error)) return { status: 503, body: apiError('SERVICE_UNAVAILABLE', 'Too busy to answer, try again in a moment') }
      return { status: 500, body: apiError('INTERNAL_ERROR', 'Internal server error') }
  }
}

const DATABASE_BUSY = new Set(['57014', '57P01', '57P02', '57P03', '53300'])
const NO_CONNECTION = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'])

/** A query that got no connection in time (db/client), that took too long, or that came while the database starts, stops or is away. */
export function isDatabaseBusy(error: unknown): boolean {
  let ofQuery = false
  for (let at = error, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth++) {
    const code = String((at as { code?: unknown }).code ?? '')
    if (DATABASE_BUSY.has(code)) return true
    if (at.message === 'timeout exceeded when trying to connect' || at.message.startsWith('Connection terminated')) return true
    // Other servers can be away as well: these say so of the database only under a query of ours.
    ofQuery ||= at.message.startsWith('Failed query')
    if (ofQuery && NO_CONNECTION.has(code)) return true
  }
  return false
}

function isValidationErrorConstructionFault(error: unknown): boolean {
  return error instanceof TypeError && typeof error.stack === 'string' && /\bnew ValidationError\b/.test(error.stack)
}

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'VALIDATION',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT'
}

export function errorCodeForStatus(status: number): string {
  return CODE_BY_STATUS[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST')
}

function isApiErrorBody(body: unknown): body is ApiErrorBody {
  const error = (body as { error?: unknown } | null)?.error as { code?: unknown; message?: unknown } | undefined
  return typeof error === 'object' && error !== null && typeof error.code === 'string' && typeof error.message === 'string'
}

// The standard body for a route's own error value: a string, `{ error: string, ...extra }`, or anything else.
export function toApiErrorBody(status: number, body: unknown, statusText = ''): ApiErrorBody {
  if (isApiErrorBody(body)) return body
  const code = errorCodeForStatus(status)
  const fallback = statusText || code
  if (typeof body === 'string') return apiError(code, body.trim() || fallback)
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { error, message, ...rest } = body as Record<string, unknown>
    const text = typeof error === 'string' ? error : typeof message === 'string' ? message : fallback
    const details = typeof error === 'string' && typeof message === 'string' ? { message, ...rest } : rest
    return apiError(code, text, Object.keys(details).length ? details : undefined)
  }
  return apiError(code, fallback, body ?? undefined)
}

// Rewrites a 4xx/5xx text or JSON response into the standard error body, keeping status and headers.
export async function normalizeErrorResponse(response: Response): Promise<Response> {
  if (response.status < 400) return response
  const type = response.headers.get('content-type') ?? ''
  const isJson = type.includes('json')
  if (type && !isJson && !type.startsWith('text/plain')) return response

  const text = await response.text()
  let body: unknown = text
  if (isJson && text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }

  const headers = new Headers(response.headers)
  headers.set('content-type', 'application/json; charset=utf-8')
  headers.delete('content-length')
  return new Response(JSON.stringify(toApiErrorBody(response.status, body, response.statusText)), {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

// A 400 for an app request whose JSON body does not parse; null when the body is fine or not JSON.
// Elysia reports a bad body as a bare SyntaxError, which would otherwise become a 500.
/**
 * A POST with a JSON content type and no body (the frontend sends these for
 * actions without parameters) makes Elysia's JSON parser throw, which answered
 * 500. Such a request is passed on with no content type, so the route sees an
 * empty body.
 */
export async function withoutEmptyJsonBody(request: Request): Promise<Request> {
  if (request.method === 'GET' || request.method === 'HEAD') return request
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/([a-z.+-]*\+)?json\b/i.test(contentType)) return request
  const text = await request.clone().text()
  if (text.trim()) return request
  const headers = new Headers(request.headers)
  headers.delete('content-type')
  headers.delete('content-length')
  return new Request(request.url, { method: request.method, headers })
}

export async function invalidJsonResponse(request: Request): Promise<Response | null> {
  if (request.method === 'GET' || request.method === 'HEAD') return null
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/([a-z.+-]*\+)?json\b/i.test(contentType)) return null
  const text = await request.clone().text()
  if (!text.trim()) return null
  try {
    JSON.parse(text)
    return null
  } catch {
    return Response.json(apiError('BAD_REQUEST', 'The request body is not valid JSON'), { status: 400 })
  }
}
