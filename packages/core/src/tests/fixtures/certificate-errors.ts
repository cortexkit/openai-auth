/** The errors a failed `fetch` rejects with, shaped as each runtime makes them. */

const TEXT = 'unable to verify the first certificate'
export const CERTIFICATE_CODE = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'

/** Bun: the code is on the error. */
export const bunCertificateError = () =>
  Object.assign(new TypeError(TEXT), {
    code: CERTIFICATE_CODE,
    path: 'https://chatgpt.com/secret-path',
  })

/** Node: the error says only "fetch failed", and its cause holds the code. */
export const nodeCertificateError = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error(TEXT), { code: CERTIFICATE_CODE }),
  })

export const CERTIFICATE_ERRORS = [
  ['Bun', bunCertificateError],
  ['Node', nodeCertificateError],
] as const

/** A connection that broke, which every runtime reports and may try again. */
export const connectionReset = () =>
  Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })

/** The whole text a person reads, written out so that no part of it can change. */
export const certificateText = (program: 'OpenCode' | 'Pi') =>
  `This computer's network checks HTTPS with a certificate that ${program} doesn't trust. Set NODE_EXTRA_CA_CERTS to your company's root certificate file and restart ${program}. (${CERTIFICATE_CODE})`

/** A `fetch` that counts its calls and always fails. */
export function failingFetch(fail: () => unknown) {
  const calls: string[] = []
  const impl = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      calls.push(String(input))
      throw fail()
    },
    { preconnect() {} },
  ) as typeof fetch
  return { impl, calls }
}
