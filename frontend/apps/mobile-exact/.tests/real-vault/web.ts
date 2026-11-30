/**
 * Drives the REAL web vault UI (vault/src/frontend, served by the real server) with Chromium, the way
 * a person does: email + emailed code, password, recovery words, profile, accounts, device approval.
 * Uses playwright-core with the browsers already cached in ~/Library/Caches/ms-playwright.
 */
import {homedir} from 'node:os'
import {join} from 'node:path'
import {chromium, type Browser, type BrowserContext, type Page} from 'playwright-core'

process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), 'Library/Caches/ms-playwright')

export type Codes = (email: string) => Promise<string>

let shared: Browser | null = null
export async function browser(): Promise<Browser> {
  shared ??= await chromium.launch({headless: process.env.REAL_VAULT_HEADED !== '1'})
  return shared
}
export async function closeBrowser(): Promise<void> {
  await shared?.close()
  shared = null
}

const PRINCIPAL = /#\/a\/(z6Mk[1-9A-HJ-NP-Za-km-z]+)/

/** One person's browser session on the vault (its own cookies and storage). */
export class WebVault {
  private constructor(
    readonly context: BrowserContext,
    readonly page: Page,
    readonly vaultUrl: string,
    readonly email: string,
    readonly password: string,
    private codes: Codes,
  ) {}

  static async open(vaultUrl: string, email: string, password: string, codes: Codes): Promise<WebVault> {
    const context = await (await browser()).newContext()
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    return new WebVault(context, page, vaultUrl, email, password, codes)
  }

  async close(): Promise<void> {
    await this.context.close()
  }

  async screenshot(path: string): Promise<void> {
    await this.page.screenshot({path})
  }

  private async submitEmail(): Promise<void> {
    await this.page.goto(this.vaultUrl)
    await this.page.locator('#email').fill(this.email)
    await this.page.locator('button[type=submit]').click()
  }

  /** New account: email, emailed code, password, recovery words, and a first profile named `name`. */
  async signUp(name: string): Promise<string> {
    await this.submitEmail()
    await this.page.waitForURL(/\/verify\/pending/)
    const code = await this.codes(this.email)
    await this.page.locator('form input').first().click()
    await this.page.keyboard.type(code)
    try {
      await this.page.getByText('Use a password').click()
    } catch (error) {
      await this.page.screenshot({path: `/tmp/real-vault-signup-${Date.now()}.png`})
      throw new Error(
        `signup stalled at ${this.page.url()}: ${(await this.page.locator('body').innerText()).slice(0, 300)}`,
      )
    }
    await this.page.locator('#password').fill(this.password)
    await this.page.locator('#confirm-password').fill(this.password)
    await this.page.locator('button[type=submit]').click()
    await this.page.getByRole('button', {name: "I've saved my words"}).click()
    await this.page.getByRole('button', {name: 'Continue'}).click()
    return await this.createProfile(name)
  }

  private async createProfile(name: string): Promise<string> {
    await this.page.locator('#account-profile-name').fill(name)
    await this.page.getByRole('button', {name: 'Create profile'}).click()
    await this.page.waitForURL(PRINCIPAL)
    return PRINCIPAL.exec(this.page.url())![1]!
  }

  /**
   * Gets past whatever stands between a navigation and `target`: the email form (signed out) and the
   * password form (signed in, but a page load dropped the in-memory key, "Unlock your vault").
   */
  private async reach(target: ReturnType<Page['locator']>): Promise<void> {
    const email = this.page.locator('#email')
    const password = this.page.locator('input[type=password]')
    const passwordOption = this.page.getByRole('button', {name: 'Sign in with password'})
    const visible = async (deadline = Date.now() + 20_000) => {
      while (Date.now() < deadline) {
        for (const candidate of [target.first(), email, password, passwordOption])
          if (await candidate.isVisible()) return
        await this.page.waitForTimeout(150)
      }
      throw new Error(`timed out at ${this.page.url()}`)
    }
    for (let step = 0; step < 4; step++) {
      await visible()
      if (await target.first().isVisible()) return
      if (await email.isVisible()) {
        await email.fill(this.email)
        await this.page.locator('button[type=submit]').click()
        await passwordOption.waitFor()
      }
      if (await passwordOption.isVisible()) {
        await passwordOption.click()
        await password.waitFor()
      }
      if (await password.isVisible()) {
        await password.fill(this.password)
        await this.page
          .getByRole('button', {name: /unlock|sign in|continue|log in/i})
          .first()
          .click()
        await password.waitFor({state: 'hidden'})
      }
    }
    await target.first().waitFor()
  }

  /** Existing account in a fresh browser: email, then password. */
  async signIn(): Promise<void> {
    await this.page.goto(this.vaultUrl)
    await this.reach(this.page.getByRole('button', {name: 'Add account'}))
  }

  /** "Add account" in the sidebar, as a user creates another identity. */
  async addAccount(name: string): Promise<string> {
    await this.home()
    const before = await this.principals()
    await this.page.getByRole('button', {name: 'Add account'}).click()
    await this.page.locator('#account-profile-name').fill(name)
    await this.page.getByRole('button', {name: 'Create Account'}).click()
    for (let i = 0; i < 100; i++) {
      const added = (await this.principals()).find((p) => !before.includes(p))
      if (added) return added
      await this.page.waitForTimeout(200)
    }
    throw new Error('the new account did not appear in the web vault')
  }

  /** The signed-in home; `reload` re-reads the vault from the server (a fresh page load). */
  async home(reload = false): Promise<void> {
    if (reload || new URL(this.page.url()).pathname !== new URL(this.vaultUrl).pathname)
      await this.page.goto(this.vaultUrl)
    await this.reach(this.page.getByRole('button', {name: 'Add account'}))
  }

  /** The sidebar account list: one row per account, then "Add account". */
  private accountList() {
    return this.page.getByRole('button', {name: 'Add account'}).locator('xpath=..')
  }

  /** Principals of every account the web vault lists, in sidebar order. */
  async principals(): Promise<string[]> {
    await this.home()
    const values = await this.accountList()
      .locator('[data-jdenticon-value^="hm://"]')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-jdenticon-value')!.slice('hm://'.length)))
    return [...new Set(values)]
  }

  /** Delete an account through its "Account options" menu. */
  async deleteAccount(principal: string): Promise<void> {
    await this.home()
    const row = this.accountList()
      .locator(':scope > div')
      .filter({has: this.page.locator(`[data-jdenticon-value="hm://${principal}"]`)})
    await row.hover()
    await row.getByRole('button', {name: 'Account options'}).click()
    await this.page.getByRole('menuitem', {name: /delete|remove/i}).click()
    const confirm = this.page.getByRole('alertdialog').getByRole('button', {name: /delete|remove/i})
    if (await confirm.count()) await confirm.click()
    for (let j = 0; j < 100; j++) {
      if (!(await this.principals()).includes(principal)) return
      await this.page.waitForTimeout(200)
    }
    throw new Error(`account ${principal} is still listed after deleting it`)
  }

  /**
   * Approve a device-connect link exactly as a person does: open the URL the app showed, then
   * confirm. Signs in first if this browser has no session.
   */
  async approveConnect(connectUrl: string): Promise<void> {
    await this.page.goto(connectUrl)
    // The vault titles the approval button "Join <site name>" with the name the device sent.
    const approve = this.page.getByRole('button', {name: /^(join |connect|approve|allow)/i})
    await this.reach(approve)
    await approve.first().click()
    await this.page.waitForURL(/\/connect\/success/)
  }

  async signOut(): Promise<void> {
    await this.context.clearCookies()
  }
}
