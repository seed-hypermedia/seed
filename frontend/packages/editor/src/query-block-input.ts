/**
 * Re-export of {@link getQueryBlockInput} from `@shm/shared/query-block-input`.
 * The implementation moved to `@shm/shared` so the web loader and the UI
 * package can import it without entering the editor block-spec import cycle.
 * Existing `@shm/editor/query-block-input` imports keep working.
 */
export {
  getQueryBlockInput,
  resolveQueryIncludes,
  defaultQueryIncludes,
  defaultQuerySort,
  defaultQueryFilters,
  type QueryBlockInputProps,
  type QueryBlockContainer,
} from '@shm/shared/query-block-input'
