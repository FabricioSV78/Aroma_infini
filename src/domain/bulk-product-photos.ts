import { normalizeSku } from './product-identity'

export const MAX_BULK_PHOTOS = 500
export const PHOTO_MATCH_BATCH = 100
export const MAX_GALLERY_PHOTOS = 4

export interface PhotoDestination {
  productId: string
  productName: string
  brandName: string
  variantId: string | null
  variantLabel: string
  sku: string | null
  version?: number
}

export interface PhotoGalleryChange {
  variantId: string | null
  images: string[]
}

export function filenamePhotoKey(filename: string) {
  const stem = filename.replace(/\.[^.]+$/, '').trim()
  const numbered = /^(.*)_(\d{1,4})$/.exec(stem)
  return {
    key: (numbered?.[1] ?? stem).trim(),
    order: numbered ? Number(numbered[2]) : 1,
  }
}

export function normalizePhotoName(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim()
}

export function photoSkuKey(value: string) {
  return normalizeSku(value)
}

export function photoDestinationKey(destination: PhotoDestination) {
  return destination.variantId ?? destination.productId
}
