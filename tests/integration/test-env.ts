/**
 * Test environment setup for integration tests.
 * Manages the full test stack (daemon + web server).
 */

import {execSync} from 'child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import path from 'path'
import {seedTestFixtures, writeFixtureWebConfig} from '../../frontend/apps/cli/src/test/fixture-seed'
import {DaemonConfig, DaemonInstance, spawnDaemon} from './daemon'
import {buildWebApp, startWebServer, WebServerConfig, WebServerInstance} from './web-server'

/**
 * Kill any process listening on the given port.
 * This ensures clean test runs even if previous tests crashed.
 */
function killProcessOnPort(port: number): void {
  try {
    // Get PIDs of processes using the port
    const result = execSync(`lsof -ti :${port}`, {encoding: 'utf-8'}).trim()
    if (result) {
      const pids = result.split('\n').filter(Boolean)
      for (const pid of pids) {
        try {
          execSync(`kill -9 ${pid}`, {stdio: 'ignore'})
          console.log(`[Cleanup] Killed process ${pid} on port ${port}`)
        } catch {
          // Process may have already exited
        }
      }
      // Give OS time to release the port
      execSync('sleep 0.5')
    }
  } catch {
    // No process on port, which is fine
  }
}

export type TestEnvConfig = {
  isolated?: boolean
  serverMode?: boolean
  // Web server port
  webPort?: number
  // Daemon ports
  daemonHttpPort?: number
  daemonGrpcPort?: number
  daemonP2pPort?: number
  daemonAllowedOrigins?: string[]
  // Skip building (for faster iteration)
  skipBuild?: boolean
  // Announced by the web server via /hm/api/config notifyServiceHost
  notifyServiceHost?: string
  /**
   * Run the web server as a gateway that hosts many sites under subdomains of localhost,
   * with its admin API (/hm/api/admin) open to this secret. The fixture site stays the root site.
   */
  gatewayAdminSecret?: string
  /** The app environment the web app offers by default (its SEED_AGENT_SERVER_URL). */
  agentServerUrl?: string
}

export type TestEnv = {
  daemon: DaemonInstance
  web: WebServerInstance
  cleanup: () => Promise<void>
}

// Default ports for integration tests (avoid common dev ports)
const DEFAULT_WEB_PORT = 3399
const DEFAULT_DAEMON_HTTP_PORT = 59001
const DEFAULT_DAEMON_GRPC_PORT = 59002
const DEFAULT_DAEMON_P2P_PORT = 59003

export async function setupTestEnv(config: TestEnvConfig = {}): Promise<TestEnv> {
  const webPort = config.webPort ?? DEFAULT_WEB_PORT
  const daemonHttpPort = config.daemonHttpPort ?? DEFAULT_DAEMON_HTTP_PORT
  const daemonGrpcPort = config.daemonGrpcPort ?? DEFAULT_DAEMON_GRPC_PORT
  const daemonP2pPort = config.daemonP2pPort ?? DEFAULT_DAEMON_P2P_PORT

  const daemonDataDir = mkdtempSync(path.join(tmpdir(), 'seed-integration-daemon-'))
  const webDataDir = mkdtempSync(path.join(tmpdir(), 'seed-integration-web-'))
  writeFixtureWebConfig(webDataDir)
  if (config.gatewayAdminSecret) {
    const rootConfig = JSON.parse(readFileSync(path.join(webDataDir, 'config.json'), 'utf-8'))
    writeFileSync(
      path.join(webDataDir, 'service-config.json'),
      JSON.stringify({rootHostname: 'localhost', rootConfig, namedServices: {}}),
    )
  }

  console.log('=== Setting up test environment ===')
  console.log(`Web port: ${webPort}`)
  console.log(`Daemon HTTP port: ${daemonHttpPort}`)
  console.log(`Daemon gRPC port: ${daemonGrpcPort}`)
  console.log(`Daemon P2P port: ${daemonP2pPort}`)
  console.log(`Daemon data dir: ${daemonDataDir}`)
  console.log(`Web data dir: ${webDataDir}`)

  // 0. Clean up any lingering processes from previous test runs
  console.log('[Cleanup] Checking for lingering processes on test ports...')
  killProcessOnPort(webPort)
  killProcessOnPort(daemonHttpPort)
  killProcessOnPort(daemonGrpcPort)
  killProcessOnPort(daemonP2pPort)

  // 1. Build web app (unless skipped)
  if (!config.skipBuild) {
    await buildWebApp()
  }

  // 2. Start daemon
  const daemonConfig: DaemonConfig = {
    isolated: config.isolated,
    serverMode: config.serverMode,
    httpPort: daemonHttpPort,
    grpcPort: daemonGrpcPort,
    p2pPort: daemonP2pPort,
    dataDir: daemonDataDir,
    ...(config.daemonAllowedOrigins ? {allowedOrigins: config.daemonAllowedOrigins} : {}),
  }
  const daemon = await spawnDaemon(daemonConfig)
  try {
    await daemon.waitForReady()
  } catch (error) {
    await daemon.kill()
    rmSync(daemonDataDir, {recursive: true, force: true})
    rmSync(webDataDir, {recursive: true, force: true})
    throw error
  }

  // 3. Start web server
  const webConfig: WebServerConfig = {
    port: webPort,
    daemonHttpPort,
    dataDir: webDataDir,
    ...(config.notifyServiceHost ? {notifyServiceHost: config.notifyServiceHost} : {}),
    ...(config.gatewayAdminSecret ? {serviceAdminSecret: config.gatewayAdminSecret} : {}),
    ...(config.agentServerUrl ? {agentServerUrl: config.agentServerUrl} : {}),
  }
  let web: WebServerInstance | undefined
  try {
    web = await startWebServer(webConfig)
    await web.waitForReady()
    await seedTestFixtures(web.baseUrl)
  } catch (error) {
    if (web) await web.kill()
    await daemon.kill()
    rmSync(daemonDataDir, {recursive: true, force: true})
    rmSync(webDataDir, {recursive: true, force: true})
    throw error
  }

  console.log('=== Test environment ready ===')
  console.log(`Web server: ${web!.baseUrl}`)

  let cleanupPromise: Promise<void> | undefined
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = (async () => {
      process.off('SIGINT', cleanup)
      process.off('SIGTERM', cleanup)
      console.log('=== Cleaning up test environment ===')
      await Promise.all([web!.kill(), daemon.kill()])
      rmSync(daemonDataDir, {recursive: true, force: true})
      rmSync(webDataDir, {recursive: true, force: true})
    })()
    return cleanupPromise
  }

  // Handle process exit
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)

  return {
    daemon,
    web: web!,
    cleanup,
  }
}
