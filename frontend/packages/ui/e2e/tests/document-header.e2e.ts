import {expect, test} from '@playwright/test'

for (const width of [1280, 390]) {
  test(`home metadata controls at ${width}px`, async ({page}, testInfo) => {
    await page.setViewportSize({width, height: 900})
    await page.goto('/document-header.html')
    const title = page.getByRole('textbox', {name: 'Document title', exact: true})
    await expect(title).toBeVisible()
    await title.hover()
    if (width >= 768) await expect(page.locator('[data-document-metadata-affordances]')).toHaveCSS('opacity', '1')
    await page.screenshot({
      path: testInfo.outputPath(`home-header-empty-${width}.png`),
      clip: {x: 0, y: 0, width, height: 420},
    })
    if (width < 768) {
      await expect(page.getByRole('button', {name: 'Add document icon', exact: true})).toBeHidden()
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await expect(page.getByRole('menuitem')).toHaveCount(3)
      await page.getByRole('menuitem', {name: 'Add Summary'}).click()
    } else {
      await title.hover()
      await expect(page.getByRole('button', {name: 'Add document icon', exact: true})).toHaveCount(1)
      await expect(page.getByRole('button', {name: 'Add document cover image', exact: true})).toHaveCount(1)
      await expect(page.getByRole('button', {name: 'Add document metadata'})).toBeHidden()
      await page.getByRole('button', {name: 'Add document summary'}).click()
    }
    await expect(page.getByRole('textbox', {name: 'Document summary'})).toBeFocused()
    await page.getByRole('textbox', {name: 'Document summary'}).fill('Notes and ideas')

    if (width < 768) {
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await page.getByRole('menuitem', {name: 'Add icon'}).click()
    } else {
      await title.hover()
      await page.getByRole('button', {name: 'Add document icon', exact: true}).click()
    }
    await page.getByRole('searchbox', {name: 'Search emoji'}).fill('sunflower')
    await page.getByRole('button', {name: 'sunflower', exact: true}).click()
    await expect(page.getByRole('button', {name: 'Change document icon'})).toBeVisible()
    await expect(page.getByRole('button', {name: 'Add document icon', exact: true})).toHaveCount(0)

    if (width < 768) {
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await expect(page.getByRole('menuitem')).toHaveCount(1)
      await page.getByRole('menuitem', {name: 'Add cover image'}).click()
    } else {
      await title.hover()
      await page.getByRole('button', {name: 'Add document cover image', exact: true}).click()
    }
    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 1200
      canvas.height = 400
      const context = canvas.getContext('2d')!
      context.fillStyle = '#d5e8e0'
      context.fillRect(0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png').split(',')[1]!
    })
    await page
      .getByLabel('Choose document cover image')
      .setInputFiles({name: 'cover.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64')})
    await expect(page.getByRole('img', {name: 'Document cover', exact: true})).toBeVisible()
    await expect(page.getByRole('button', {name: 'Add document metadata'})).toHaveCount(0)
    await title.hover()
    await page.screenshot({path: testInfo.outputPath(`home-header-${width}.png`)})

    await page.getByRole('button', {name: 'Change document icon'}).hover()
    await page.getByRole('button', {name: 'Remove document icon', exact: true}).click()
    await expect(page.getByRole('button', {name: 'Change document icon'})).toHaveCount(0)
    if (width < 768) {
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await expect(page.getByRole('menuitem')).toHaveCount(1)
      await expect(page.getByRole('menuitem', {name: 'Add icon'})).toBeVisible()
    } else {
      await title.hover()
      await expect(page.getByRole('button', {name: 'Add document icon', exact: true})).toHaveCount(1)
    }
  })
}

test('readers have no metadata editing controls', async ({page}) => {
  await page.goto('/document-header.html?readOnly')
  await expect(page.getByText('My Space', {exact: true})).toBeVisible()
  await expect(page.getByRole('button')).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
})

for (const width of [1280, 390]) {
  test(`first home publication at ${width}px`, async ({page}, testInfo) => {
    await page.setViewportSize({width, height: 900})
    await page.goto('/document-header.html?firstPublish&empty&temporary&cover')
    const title = page.getByPlaceholder('Introduce your space here')
    const summary = page.getByPlaceholder('Add a summary of what your space is about')
    await expect(title).toBeVisible()
    await expect(summary).toBeVisible()
    await expect(page.getByRole('button', {name: 'Add document summary'})).toHaveCount(0)
    await summary.focus()
    await title.focus()
    await expect(summary).toBeVisible()
    if (width < 768) {
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await expect(page.getByRole('menuitem', {name: 'Add Summary'})).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toBeHidden()
    }
    await expect(title).toHaveCSS('font-size', width < 768 ? '30px' : '60px')
    await expect(summary).toHaveCSS('font-size', '24px')
    // Long empty placeholders must fit without clipping on narrow screens.
    expect(await title.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
    expect(await summary.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
    await page.screenshot({
      path: testInfo.outputPath(`first-home-${width}.png`),
      animations: 'disabled',
      clip: {x: 0, y: 0, width, height: 650},
    })
    await page.getByRole('button', {name: 'Publish home'}).click()
    await expect(summary).toHaveCount(0)
    if (width < 768) {
      await page.getByRole('button', {name: 'Add document metadata'}).click()
      await page.getByRole('menuitem', {name: 'Add Summary'}).click()
    } else {
      await title.hover()
      await page.getByRole('button', {name: 'Add document summary'}).click()
    }
    await expect(summary).toBeFocused()
  })

  for (const mode of ['', '&readOnly', '&readOnly&dark']) {
    test(`short home cover stays connected at ${width}px ${mode}`, async ({page}, testInfo) => {
      await page.setViewportSize({width, height: 900})
      await page.goto(`/document-header.html?cover${mode}`)
      const cover = await page.getByRole('img', {name: 'Document cover', exact: true}).boundingBox()
      const content = await page.getByTestId('header-content').boundingBox()
      expect(content!.y).toBeGreaterThanOrEqual(cover!.y + cover!.height)
      const surface = await page.getByTestId('header-content').evaluate((el) => {
        const header = el.parentElement!.previousElementSibling!.firstElementChild!
        const headerBounds = header.getBoundingClientRect()
        const contentBounds = el.getBoundingClientRect()
        const headerStyle = getComputedStyle(header)
        return {
          headerBottom: headerBounds.bottom,
          contentTop: contentBounds.top,
          headerColor: headerStyle.backgroundColor,
          contentColor: getComputedStyle(el).backgroundColor,
          bottomRadius: headerStyle.borderBottomLeftRadius,
        }
      })
      expect(surface.headerBottom).toBe(surface.contentTop)
      expect(surface.headerColor).toBe(surface.contentColor)
      expect(surface.bottomRadius).toBe('0px')
      await page.screenshot({
        path: testInfo.outputPath('connected-home-cover.png'),
        clip: {x: 0, y: 0, width, height: 500},
      })
    })
  }
}

test('published home typography matches editing and ordinary documents keep their sizes', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 900})
  await page.goto('/document-header.html?summary&readOnly')
  await expect(page.getByText('My Space', {exact: true})).toHaveCSS('font-size', '60px')
  await expect(page.getByText('Notes and ideas', {exact: true})).toHaveCSS('font-size', '24px')
  await page.goto('/document-header.html?ordinary&firstPublish&empty')
  await expect(page.getByPlaceholder('Document Title')).toHaveCSS('font-size', '36px')
  await expect(page.getByRole('textbox', {name: 'Document summary'})).toHaveCount(0)
})

for (const preset of [
  {width: 'S', home: 700, document: 600},
  {width: 'M', home: 900, document: 700},
  {width: 'L', home: 1100, document: 900},
]) {
  test(`home and ordinary document columns use their own ${preset.width} width`, async ({page}) => {
    await page.setViewportSize({width: 1280, height: 900})
    for (const ordinary of [false, true]) {
      await page.goto(`/document-header.html?width=${preset.width}${ordinary ? '&ordinary' : '&temporary'}`)
      const content = page.getByTestId('header-content')
      await expect(content).toBeVisible()
      const bounds = await content.boundingBox()
      expect(bounds!.width).toBe(ordinary ? preset.document : preset.home)
      const header = await content.evaluate((el) => {
        const header = el.parentElement!.previousElementSibling!.firstElementChild!
        const bounds = header.getBoundingClientRect()
        const padding = Number.parseFloat(getComputedStyle(header).paddingLeft)
        return {width: bounds.width, x: bounds.x, padding}
      })
      expect(header.width).toBe(bounds!.width + (ordinary ? 0 : 32))
      expect(header.padding).toBe(ordinary ? 16 : 32)
      // Larger Home padding must preserve the text width and alignment with the body.
      expect(header.x + header.padding).toBe(bounds!.x + 16)
      expect(header.width - header.padding * 2).toBe(bounds!.width - 32)
    }
    for (const viewportWidth of [390, 768, 900]) {
      await page.setViewportSize({width: viewportWidth, height: 900})
      await page.goto(`/document-header.html?width=${preset.width}`)
      await expect(page.getByTestId('header-content')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewportWidth)
    }
  })
}
