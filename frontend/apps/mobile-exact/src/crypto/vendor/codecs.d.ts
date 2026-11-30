/** Canonical client CBOR, with upstream undefined token encoding. */
export function encode(value: unknown): Uint8Array
/** Canonical DAG-CBOR, rejecting undefined. */
export function strictEncode(value: unknown): Uint8Array
/** Strict DAG-CBOR decode including CID tag 42. */
export function decode<T = unknown>(bytes: Uint8Array): T
/** Pure gzip; explicit mtime is required. */
export function gzipSync(bytes: Uint8Array, options: {mtime: number}): Uint8Array
/** Pure gzip decompression. */
export function gunzipSync(bytes: Uint8Array): Uint8Array
