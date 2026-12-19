// Tiny bootstrap so the V8 compile cache is enabled before the rest of the main bundle evaluates.
// The bulk of the main process lives in app-main.ts (the former main.ts), imported dynamically so
// module.enableCompileCache can take effect first.
import {markStartup} from './startup-trace'
import module from 'node:module'
import path from 'node:path'
import {userDataPath} from './app-paths'

markStartup('main-module-start')

module.enableCompileCache?.(path.join(userDataPath, 'compile-cache'))

import('./app-main')
