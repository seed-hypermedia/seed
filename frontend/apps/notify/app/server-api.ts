import {decode as cborDecode} from '@ipld/dag-cbor'
import {corsJson} from './utils/cors'
import {captureException} from './sentry'

export class APIError extends Error {
  constructor(
    message: string,
    public status: number = 500,
    /** A stable word for the failure, for a client that reacts to it. Sent beside the message. */
    public code?: string,
  ) {
    super(message)
  }
}

export class NotFoundError extends APIError {
  constructor(message?: string) {
    super(message ?? 'Not found', 404)
  }
}

export class BadRequestError extends APIError {
  constructor(message?: string) {
    super(message ?? 'Bad request', 400)
  }
}

/** A route handler: a standard Request in, a Response out. */
export type Handler = (request: Request) => Response | Promise<Response>

/** Wraps a handler for a signed CBOR POST body; the result is returned as JSON, errors as `{error}`. */
export function cborApiAction<RequestType, ResultType>(handler: (data: RequestType) => ResultType): Handler {
  return async (request) => {
    try {
      const cborData = await request.arrayBuffer()
      const data: RequestType = cborDecode(new Uint8Array(cborData))
      const result = await handler(data)
      return corsJson(result)
    } catch (e: unknown) {
      if (e instanceof APIError) {
        return corsJson({error: e.message, ...(e.code ? {code: e.code} : {})}, {status: e.status})
      }
      // Clients swallow this response, so report it the way the rest of the service reports failures.
      captureException(e)
      return corsJson({error: e instanceof Error ? e.message : 'Unknown error'}, {status: 500})
    }
  }
}
