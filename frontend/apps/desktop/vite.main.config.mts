import {sentryVitePlugin} from '@sentry/vite-plugin'
import {readFileSync} from 'node:fs'
import path from 'path'
import {defineConfig, type Plugin} from 'vite'
import tsConfigPaths from 'vite-tsconfig-paths'
import electronRelease from './electron-release.json'
import desktopPackage from './package.json'

if (electronRelease.version !== desktopPackage.devDependencies.electron) {
  throw new Error('Update electron-release.json with the pinned Electron release date before building')
}

const extensions = ['.web.tsx', '.tsx', '.web.ts', '.ts', '.web.jsx', '.jsx', '.web.js', '.js', '.css', '.json', '.mjs']

/**
 * Emits the bundled adblocker filter engine as a sibling asset `browser-filter-engine.json`
 * next to main.js, instead of inlining the 5.6 MB base64 string into the main bundle. The main
 * process reads it lazily from disk on first use (see browser-content-blocker.ts).
 */
function browserFilterEngineAsset(): Plugin {
  const enginePath = path.resolve(__dirname, 'src/browser-filter-lists/engine.json')
  return {
    name: 'seed-browser-filter-engine-asset',
    apply: 'build',
    generateBundle() {
      this.emitFile({type: 'asset', fileName: 'browser-filter-engine.json', source: readFileSync(enginePath, 'utf8')})
    },
  }
}

// https://vitejs.dev/config
export default defineConfig(({command, mode}) => {
  // Load env file based on `mode` in the current working directory.
  // Set the third parameter to '' to load all env regardless of the `VITE_` prefix.
  return {
    define: {
      __ELECTRON_RELEASE_DATE__: JSON.stringify(electronRelease.releasedAt),
      __SENTRY_DSN__: JSON.stringify(process.env.VITE_DESKTOP_SENTRY_DSN || ''),
      __FORCE_LOADING_WINDOW__: JSON.stringify(process.env.VITE_FORCE_LOADING_WINDOW),
      __SEED_P2P_TESTNET_NAME__: JSON.stringify(process.env.SEED_P2P_TESTNET_NAME || ''),

      // Electron Forge environment variables for main process
      MAIN_WINDOW_VITE_DEV_SERVER_URL: JSON.stringify(process.env.MAIN_WINDOW_VITE_DEV_SERVER_URL),
      MAIN_WINDOW_VITE_NAME: JSON.stringify(process.env.MAIN_WINDOW_VITE_NAME),
      FIND_IN_PAGE_VITE_DEV_SERVER_URL: JSON.stringify(process.env.FIND_IN_PAGE_VITE_DEV_SERVER_URL),
      FIND_IN_PAGE_VITE_NAME: JSON.stringify(process.env.FIND_IN_PAGE_VITE_NAME),
      LOADING_WINDOW_VITE_DEV_SERVER_URL: JSON.stringify(process.env.LOADING_WINDOW_VITE_DEV_SERVER_URL),
      LOADING_WINDOW_VITE_NAME: JSON.stringify(process.env.LOADING_WINDOW_VITE_NAME),
    },
    publicDir: 'assets',
    build: {
      sourcemap: !((process.platform === 'win32' || process.arch === 'arm64') && process.env.CI),
      rollupOptions: {
        external: ['electron', /canvas\.node$/],
        /**
         * Ignore "use client" waning since we are not using SSR
         * @see {@link https://github.com/TanStack/query/pull/5161#issuecomment-1477389761 Preserve 'use client' directives TanStack/query#5161}
         */
        onwarn(warning, warn) {
          if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes(`"use client"`)) {
            return
          }
          warn(warning)
        },
      },
    },
    resolve: {
      // Some libs that can run in both Web and Node.js, such as `axios`, we need to tell Vite to build them in Node.js.
      browserField: false,
      mainFields: ['module', 'jsnext:main', 'jsnext'],
      extensions,
      dedupe: [
        '@shm/shared',
        '@shm/shared/*',
        '@shm/editor',
        '@shm/editor/*',
        '@shm/ui',
        '@shm/ui/*',
        'react',
        'react-dom',
      ],
      alias: {
        '@shm/shared': path.resolve(__dirname, '../../packages/shared/src'),
        '@shm/editor': path.resolve(__dirname, '../../packages/editor/src'),
        '@shm/ui': path.resolve(__dirname, '../../packages/ui/src'),
      },
    },
    plugins:
      command == 'build' && process.env.SENTRY_AUTH_TOKEN
        ? [
            tsConfigPaths({
              root: '../../',
            }),
            browserFilterEngineAsset(),
            sentryVitePlugin({
              authToken: process.env.SENTRY_AUTH_TOKEN,
              org: 'mintter',
              project: 'seed-electron',
              telemetry: false,
              applicationKey: 'seed-electron-main',
              release: {
                name: process.env.VITE_VERSION || undefined,
                setCommits: {auto: true, ignoreMissing: true, ignoreEmpty: true},
              },
              sourcemaps: {},
            }),
          ]
        : [
            tsConfigPaths({
              root: '../../',
            }),
            browserFilterEngineAsset(),
          ],
    optimizeDeps: {
      esbuildOptions: {
        resolveExtensions: extensions,
      },
    },
  }
})
