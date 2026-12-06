import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './test'
import { persistedAdminState } from './product-import-fixtures'

test('Carga por carpeta y archivos revisa destinos, orden y duplicados y conserva los datos del producto', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000)
  const moduleRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/AdminBulkProductPhotos.tsx'))
      moduleRequests.push(request.url())
  })
  await page.goto('/admin/productos')
  await page.getByRole('heading', { name: 'Productos', exact: true }).waitFor()
  const productId = await page.evaluate(async () => {
    const path = '/src/services/admin-service.ts'
    const { adminService } = (await import(path)) as typeof import('../src/services/admin-service')
    const record = adminService.getSnapshot().products.find((item) => item.active && item.product.variants.length > 1)!
    const result = adminService.saveProduct({
      ...record,
      product: { ...record.product, variants: record.product.variants.map((variant, index) => ({
        ...variant, sku: `PHOTO-BULK-TEST-${index + 1}`,
      })) },
    })
    if (result.kind !== 'saved') throw new Error(result.message)
    await adminService.flush()
    return record.product.id
  })
  const before = await persistedAdminState(page)
  const record = before.products.find(({ product }) => product.id === productId)!
  const [first, second] = record.product.variants
  expect(first.sku).toBeTruthy()
  expect(second.sku).toBeTruthy()
  const feature = page.locator('details').filter({
    has: page
      .locator('summary')
      .getByText('Importar fotografías', { exact: true }),
  })
  await expect(feature.locator('summary')).toBeVisible()
  expect(moduleRequests).toHaveLength(0)
  await feature.locator('summary').click()
  const files = feature.getByLabel('Archivos de imágenes', { exact: true })
  const folder = feature.getByLabel('Carpeta de imágenes', { exact: true })
  const file2 = await readFile('public/images/petale-960.webp')
  const file1 = await readFile('public/images/cedre-960.webp')
  const general = await readFile('public/images/ambre-960.webp')
  const folderPath = testInfo.outputPath('photo-folder')
  await mkdir(folderPath, { recursive: true })
  await writeFile(join(folderPath, `${record.product.name}_1.webp`), general)
  await folder.setInputFiles(folderPath)
  const reviewButton = feature.getByRole('button', { name: 'Revisar archivos' })
  const review = page.getByRole('dialog', { name: 'Revisar archivos' })
  const row = (filename: string) =>
    review
      .getByRole('list', { name: 'Vista previa de coincidencias' })
      .getByRole('listitem')
      .filter({ hasText: filename })
  await expect(feature.getByText('1 por importar', { exact: true })).toBeVisible()
  await expect(feature.locator('.admin-bulk-photo-list')).toHaveCount(0)
  await reviewButton.press('Enter')
  await expect(row(`${record.product.name}_1.webp`)).toContainText(
    'Galería general',
  )
  await page.keyboard.press('Escape')
  await expect(reviewButton).toBeFocused()
  const names = [
    `${first.sku}_2.webp`,
    `${first.sku}_1.webp`,
    `${first.sku}_3.webp`,
  ]
  const payload = (name: string, buffer: Buffer) => ({
    name,
    buffer,
    mimeType: 'image/webp',
  })
  await files.setInputFiles([
    payload(names[0], file2),
    payload(names[1], file1),
    payload(names[2], file2),
    payload('sin-coincidencia.webp', general),
    payload('roto.webp', Buffer.from('no es una foto')),
  ])
  await expect(feature.getByText(/por corregir/)).toBeVisible()
  await reviewButton.click()
  await review.getByLabel('Ver solo incidencias').check()
  await expect(row(names[2])).toContainText('Archivo duplicado')
  await expect(row('roto.webp')).toContainText('Imagen dañada')
  await expect(row('sin-coincidencia.webp')).toContainText('Sin coincidencia')
  await review.getByLabel('Ver solo incidencias').uncheck()
  await row(names[2])
    .getByRole('button', { name: `Omitir ${names[2]}` })
    .click()
  await expect(row(names[1])).toContainText('Principal')
  await expect(row(names[0])).toContainText('Foto 2')
  await row('sin-coincidencia.webp')
    .getByRole('button', { name: 'Asignar sin-coincidencia.webp' })
    .click()
  const picker = page.getByRole('dialog', { name: 'Asignar fotografía' })
  await picker.getByLabel('Nombre o SKU').fill(record.product.name)
  await picker.getByRole('button', { name: 'Buscar', exact: true }).click()
  const choices = picker.getByRole('list').getByRole('button')
  await expect(choices).toHaveCount(1)
  await choices.first().click()
  await picker.getByRole('button', { name: /Galería general/ }).click()
  await expect(row('sin-coincidencia.webp')).toContainText('Galería general')
  for (const width of [360, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(() => review.evaluate((element) => {
      const { left, right, bottom } = element.getBoundingClientRect()
      return left >= 0 && right <= innerWidth && bottom <= innerHeight &&
        element.scrollWidth <= element.clientWidth + 1 &&
        document.documentElement.scrollWidth <= innerWidth + 1
    })).toBe(true)
  }
  await review.getByRole('button', { name: 'Cerrar', exact: true }).click()
  await expect(reviewButton).toBeFocused()
  const importButton = feature.getByRole('button', {
    name: 'Importar fotografías',
    exact: true,
  })
  await importButton.click()
  const confirm = page.getByRole('alertdialog', {
    name: '¿Importar las fotografías revisadas?',
  })
  await confirm.getByRole('button', { name: 'Cancelar' }).click()
  expect((await persistedAdminState(page)).products).toEqual(before.products)
  await importButton.click()
  await confirm.getByRole('button', { name: 'Importar fotografías' }).click()
  await expect(feature.getByText(/3 guardadas/)).toBeVisible()
  const after = await persistedAdminState(page)
  const updated = after.products.find(
    (item) => item.product.id === record.product.id,
  )!
  expect(updated.product.variants).toEqual(record.product.variants)
  expect(updated.detail.olfactoryImage).toBe(record.detail.olfactoryImage)
  expect(updated.detail.variantGalleries?.[first.id]).toHaveLength(2)
  expect(updated.detail.gallery).toHaveLength(1)
  const variantCover = updated.detail.variantGalleries![first.id][0].image
  await page.goto(`/producto/${record.product.slug}`)
  const cover = page.locator('.product-gallery-frame.is-active img')
  await expect(cover).toHaveAttribute('src', variantCover)
  await page.locator(`input[type="radio"][value="${second.id}"]`).check()
  await expect(cover).toHaveAttribute('src', updated.detail.gallery[0].image)
})
