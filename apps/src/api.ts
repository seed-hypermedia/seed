import type {ErrorResponse} from '@seed-hypermedia/apps-protocol'
export type * from '@seed-hypermedia/apps-protocol'

/** Error with an HTTP status code for API responses. */
export class APIError extends Error {
  /** HTTP status code for the error response. */
  readonly status: number
  /** Machine-readable cause, sent as `ErrorResponse.code` when set. */
  readonly code?: ErrorResponse['code']

  constructor(status: number, message: string, code?: ErrorResponse['code']) {
    super(message)
    this.status = status
    if (code) this.code = code
  }
}
