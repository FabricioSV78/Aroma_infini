import {
  filenamePhotoKey,
  MAX_BULK_PHOTOS,
  normalizePhotoName,
  PHOTO_MATCH_BATCH,
  photoSkuKey,
  type PhotoDestination,
} from '../domain/bulk-product-photos'
import {
  inspectRasterHeader,
  MEDIA_ORIGINAL_MAX_BYTES,
  validOriginalImageDimensions,
} from '../domain/media'
import type { AdminProduct } from '../types/admin'
import { UserFacingError } from '../domain/user-facing-error'
import { adminService } from './admin-service'
import { readAdminPhotoMatches } from './catalog-admin-service'
import { isRemoteCatalog } from './catalog-source'
import { getProductType, variantLabel } from '../domain/product-type'

export interface BulkPhotoRow {
  id: number
  file: File
  order: number
  key: string
  digest?: string
  destination?: PhotoDestination
  invalid?: string
  ambiguous?: boolean
  excluded?: boolean
}

const formats: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
}

export function photoDestinations(
  record: AdminProduct,
  brandName: string,
): PhotoDestination[] {
  const base = {
    productId: record.product.id,
    productName: record.product.name,
    productType: getProductType(record.product),
    version: record.version,
    brandName,
  }
  return [
    { ...base, variantId: null, variantLabel: '', sku: null },
    ...record.product.variants.map((variant) => ({
      ...base,
      variantId: variant.id,
      variantLabel: variantLabel(variant),
      sku: variant.sku ?? null,
    })),
  ]
}

function localMatches(keys: string[]): PhotoDestination[][] {
  const state = adminService.getSnapshot()
  const brands = new Map(state.brands.map((brand) => [brand.id, brand.name]))
  const skus = new Map<string, PhotoDestination>()
  const names = new Map<string, PhotoDestination[]>()
  for (const record of state.products) {
    const [general, ...variants] = photoDestinations(
      record,
      brands.get(record.product.brandId) ?? '',
    )
    for (const variant of variants) {
      if (variant.sku) skus.set(photoSkuKey(variant.sku), variant)
    }
    for (const name of new Set(
      [record.product.name, record.product.slug].map(normalizePhotoName),
    )) {
      const choices = names.get(name) ?? []
      if (choices.length < 2) names.set(name, [...choices, general])
    }
  }
  return keys.map((key) => {
    const sku = skus.get(photoSkuKey(key))
    return sku ? [sku] : (names.get(normalizePhotoName(key)) ?? [])
  })
}

async function inspectFile(
  file: File,
): Promise<{ file: File; digest?: string; invalid?: string }> {
  const mime = formats[file.name.split('.').at(-1)?.toLowerCase() ?? '']
  if (!mime || (file.type && file.type !== mime))
    return { file, invalid: 'Formato inválido. Usa JPG, PNG, WebP o AVIF.' }
  if (!file.size || file.size > MEDIA_ORIGINAL_MAX_BYTES)
    return { file, invalid: 'Archivo vacío o de más de 20 MB.' }
  try {
    const bytes = await file.arrayBuffer()
    const header = inspectRasterHeader(
      new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 2 * 1024 * 1024)),
    )
    if (
      !header ||
      header.mime !== mime ||
      header.animated ||
      !validOriginalImageDimensions(header.width, header.height)
    )
      return { file, invalid: 'Imagen dañada, animada o demasiado grande.' }
    const short = Math.min(header.width, header.height)
    const long = Math.max(header.width, header.height)
    if (short < 800 || long < 1000)
      return {
        file,
        invalid: 'La foto necesita un área útil de 800 × 1000 px.',
      }
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('')
    return {
      file: file.type
        ? file
        : new File([file], file.name, {
            type: mime,
            lastModified: file.lastModified,
          }),
      digest,
    }
  } catch {
    return { file, invalid: 'No pudimos leer este archivo.' }
  }
}

export async function reviewBulkPhotos(
  files: File[],
  progress: (checked: number) => void,
  signal: AbortSignal,
): Promise<BulkPhotoRow[]> {
  if (!files.length || files.length > MAX_BULK_PHOTOS)
    throw new UserFacingError(
      'validation',
      `Selecciona entre 1 y ${MAX_BULK_PHOTOS} archivos por lote.`,
    )
  const rows: BulkPhotoRow[] = []
  // Read and fingerprint one file at a time, without decoding a bitmap for each preview.
  for (const file of files) {
    signal.throwIfAborted()
    const name = filenamePhotoKey(file.name)
    const inspected = await inspectFile(file)
    rows.push({ id: rows.length, ...name, ...inspected })
    if (rows.length % 10 === 0 || rows.length === files.length)
      progress(rows.length)
  }
  const keys = [
    ...new Set(
      rows
        .map((row) => row.key)
        .filter((key) => key.length > 0 && key.length <= 240),
    ),
  ]
  const matches = new Map<string, PhotoDestination[]>()
  if (isRemoteCatalog) {
    for (let start = 0; start < keys.length; start += PHOTO_MATCH_BATCH) {
      signal.throwIfAborted()
      const batch = keys.slice(start, start + PHOTO_MATCH_BATCH)
      const result = await readAdminPhotoMatches(batch)
      batch.forEach((key, index) => matches.set(key, result[index]))
    }
  } else
    localMatches(keys).forEach((destinations, index) =>
      matches.set(keys[index], destinations),
    )
  signal.throwIfAborted()
  return rows.map((row) => {
    const candidates = matches.get(row.key) ?? []
    return {
      ...row,
      destination: candidates.length === 1 ? candidates[0] : undefined,
      ambiguous: candidates.length > 1,
    }
  })
}
