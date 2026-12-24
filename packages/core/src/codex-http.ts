import { RESPONSES_LITE_HEADER } from './codex-lite'
import { isRecord } from './util/record'

/**
 * The headers of a refusal that arrives inside a stream. A WebSocket has no
 * response of its own per request, so the backend puts the quota headers of the
 * HTTP reply into the `headers` member of its `error` frame. They replace
 * `initial`, which is older: the headers of the handshake.
 */
export function codexFrameHeaders(
  initial: Headers | undefined,
  frame: Record<string, unknown>,
): Headers {
  const headers = new Headers(initial)
  if (!isRecord(frame.headers)) return headers
  for (const [key, value] of Object.entries(frame.headers)) {
    if (!/^(?:retry-after(?:-ms)?|x-codex-.+)$/i.test(key)) continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    try {
      headers.set(key, String(value))
    } catch {
      // Invalid frame headers must not suppress the refusal itself.
    }
  }
  return headers
}

// Codex marks Responses Lite per transport. WebSocket requests carry a
// request-scoped client_metadata key; HTTP requests carry a header instead.
export function hasWebSocketResponsesLiteMetadata(
  body: BodyInit | null | undefined,
) {
  if (typeof body !== 'string') return false
  try {
    const parsed = JSON.parse(body)
    return (
      isRecord(parsed) &&
      isRecord(parsed.client_metadata) &&
      parsed.client_metadata
        .ws_request_header_x_openai_internal_codex_responses_lite === 'true'
    )
  } catch {
    return false
  }
}

export function sanitizeHttpFallbackBody(body: BodyInit | null | undefined) {
  if (typeof body !== 'string') return body
  try {
    const parsed = JSON.parse(body)
    if (!isRecord(parsed) || !isRecord(parsed.client_metadata)) return body
    if (
      !(
        'x-codex-turn-metadata' in parsed.client_metadata ||
        'x-codex-ws-stream-request-start-ms' in parsed.client_metadata ||
        'ws_request_header_x_openai_internal_codex_responses_lite' in
          parsed.client_metadata
      )
    ) {
      return body
    }
    const clientMetadata = { ...parsed.client_metadata }
    delete clientMetadata['x-codex-turn-metadata']
    delete clientMetadata['x-codex-ws-stream-request-start-ms']
    delete clientMetadata.ws_request_header_x_openai_internal_codex_responses_lite
    return JSON.stringify({ ...parsed, client_metadata: clientMetadata })
  } catch {
    return body
  }
}

export function sanitizeHttpFallbackInit(init: RequestInit | undefined) {
  if (init?.method?.toUpperCase() !== 'POST') return init
  const headers = new Headers(init.headers)
  headers.set('accept', 'text/event-stream')
  headers.set('content-type', 'application/json')
  if (hasWebSocketResponsesLiteMetadata(init.body)) {
    headers.set(RESPONSES_LITE_HEADER, 'true')
  }
  return {
    ...init,
    headers,
    body: sanitizeHttpFallbackBody(init.body),
  }
}
