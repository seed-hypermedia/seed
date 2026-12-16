import {defineConfig} from 'vitest/config'

export default defineConfig({
  test: {
    include: ['layout-shift/budget.test.ts'],
  },
})
