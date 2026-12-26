/** A body as text, or null when it is longer than `maxBytes`. */
export async function readTextCapped(response: Response, maxBytes: number): Promise<string | null> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      return null
    }
  }

  const body = response.body
  if (!body) return null

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let bytesRead = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done || !value) break

      bytesRead += value.byteLength
      if (bytesRead > maxBytes) {
        return null
      }

      chunks.push(value)
    }
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
  }

  const merged = new Uint8Array(bytesRead)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return new TextDecoder().decode(merged)
}

export async function readJsonBodyCapped(response: Response, maxBytes: number): Promise<Record<string, unknown> | null> {
  const raw = await readTextCapped(response, maxBytes)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}
