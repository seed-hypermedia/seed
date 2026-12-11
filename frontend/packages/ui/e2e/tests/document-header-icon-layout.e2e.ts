import {expect, test} from '@playwright/test'

for (const ordinary of [false, true]) {
  for (const cover of [false, true]) {
    for (const summary of [false, true]) {
      for (const {width, dark} of [
        {width: 1280, dark: false},
        {width: 768, dark: true},
      ]) {
        // When both optional fields exist there are no add buttons to position.
        if (cover && summary) continue
        test(`${
          ordinary ? 'document' : 'home'
        } icon actions align at the bottom: cover=${cover} summary=${summary} ${width}px`, async ({page}, testInfo) => {
          await page.setViewportSize({width, height: 900})
          const params = new URLSearchParams({icon: '', width: 'S'})
          if (ordinary) params.set('ordinary', '')
          if (cover) params.set('cover', '')
          if (summary) params.set('summary', '')
          if (dark) params.set('dark', '')
          await page.goto(`/document-header.html?${params}`)
          const title = page.getByRole('textbox', {name: 'Document title', exact: true})
          await title.hover()
          const actions = page.locator('[data-document-metadata-affordances]')
          await expect(actions).toHaveCSS('opacity', '1')
          await page.screenshot({path: testInfo.outputPath('header-layout.png')})

          const icon = await page.getByRole('button', {name: 'Change document icon', exact: true}).boundingBox()
          const titleBounds = await title.boundingBox()
          for (const button of await actions.getByRole('button').all()) {
            const bounds = await button.boundingBox()
            expect(bounds!.x).toBeGreaterThanOrEqual(icon!.x + icon!.width + 12)
            expect(Math.abs(bounds!.y + bounds!.height - (icon!.y + icon!.height))).toBeLessThanOrEqual(1)
            expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(titleBounds!.x + titleBounds!.width)
          }

          // Controls remain reachable when moving from the title into their row.
          const firstAction = actions.getByRole('button').first()
          await firstAction.hover()
          await expect(actions).toHaveCSS('opacity', '1')
          if (!summary) {
            await page.getByRole('button', {name: 'Add document summary', exact: true}).click()
            await expect(page.getByRole('textbox', {name: 'Document summary', exact: true})).toBeFocused()
          } else {
            await page.getByRole('button', {name: 'Add document cover image', exact: true}).click()
            await expect(page.getByText('Choose an image from your computer', {exact: true})).toBeVisible()
          }
        })
      }
    }
  }
}
