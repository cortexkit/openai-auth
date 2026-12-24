/**
 * Certificate failures of the requests this plugin sends itself.
 *
 * A company network that inspects HTTPS signs every connection with its own
 * certificate authority. When the host program doesn't trust it, no request
 * gets through, whatever the account, so the failure is final: it is not
 * retried, not sent with another account, and never recorded against one.
 */
import { certificateFailure } from '@cortexkit/common-auth/certificates'

export type CertificateProgram = Parameters<typeof certificateFailure>[1]

let program: CertificateProgram = 'OpenCode'

/** Names the program the text tells the person to restart. Pi sets it at startup. */
export function setCertificateProgram(name: CertificateProgram): void {
  program = name
}

/** Its message is written for the person and shown as it is. */
export class CertificateError extends Error {
  override readonly name = 'CertificateError'
  /** The runtime's own code, such as `SELF_SIGNED_CERT_IN_CHAIN`. */
  readonly code: string

  constructor(failure: { code: string; message: string }) {
    super(failure.message)
    this.code = failure.code
  }
}

// Errors from a provider or caller can run code when inspected, even by
// `instanceof`, so the errors made here are recognised by identity.
const made = new WeakSet<object>()
// A host can reduce an error to its text before asking whether to retry.
const messages = new Set<string>()

/** Whether `certificateErrorOf` made this error. */
export function isCertificateError(error: unknown): error is CertificateError {
  return typeof error === 'object' && error !== null && made.has(error)
}

/**
 * The certificate error behind a failed send, or undefined for any other
 * error. The code can sit on the error itself (Bun) or in its `cause` (Node).
 */
export function certificateErrorOf(
  error: unknown,
): CertificateError | undefined {
  if (isCertificateError(error)) return error
  const failure = certificateFailure(error, program)
  if (!failure) return undefined
  const result = new CertificateError(failure)
  made.add(result)
  messages.add(result.message)
  return result
}

/** Settles like `send`, with a certificate failure replaced by its `CertificateError`. */
export async function explainCertificates<T>(send: Promise<T>): Promise<T> {
  try {
    return await send
  } catch (error) {
    throw certificateErrorOf(error) ?? error
  }
}

/** The certificate text inside `text`, when a host or store has kept only the message. */
export function certificateTextIn(
  text: string | undefined,
): string | undefined {
  if (text === undefined) return undefined
  for (const message of messages) if (text.includes(message)) return message
  return undefined
}

/**
 * Which accounts can't serve now only because their last token refresh or
 * usage check failed on a certificate. It explains a request that no account
 * can take; it never keeps an account out of routing or delays a retry.
 */
export class CertificateFailures {
  readonly #refresh = new Map<string, CertificateError>()
  readonly #check = new Map<string, CertificateError>()

  /** Notes how a refresh or check of `id` ended; leave `error` out for a success. */
  note(
    kind: 'refresh' | 'check',
    id: string,
    error?: unknown,
  ): CertificateError | undefined {
    const failures = kind === 'refresh' ? this.#refresh : this.#check
    const failure = certificateErrorOf(error)
    if (failure) failures.set(id, failure)
    else failures.delete(id)
    return failure
  }

  /** One such failure, whichever account it belongs to. */
  any(kind: 'refresh' | 'check'): CertificateError | undefined {
    const [failure] = (
      kind === 'refresh' ? this.#refresh : this.#check
    ).values()
    return failure
  }

  /** Why `id` has no usable token (`refresh`) or no usage reading (`check`). */
  get(kind: 'refresh' | 'check', id: string): CertificateError | undefined {
    return (kind === 'refresh' ? this.#refresh : this.#check).get(id)
  }
}
