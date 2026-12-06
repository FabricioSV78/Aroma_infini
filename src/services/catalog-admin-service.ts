import type {
  AdminBrand,
  AdminProduct,
  AdminSaveResult,
  BatchBrandSaveResult,
} from '../types/admin'
import type { ProductDiscount } from '../types/catalog'
import type { StoreFeatures } from '../domain/store-features'
import {
  brandNameKey,
  previewBrandRegistration,
} from '../domain/brand-registration'
import type { Database, Json } from '../types/database.generated'
import {
  adminService as local,
  applyRemoteCatalog,
  applyRemoteHome,
} from './admin-service'
import { isRemoteCatalog } from './catalog-source'
import { adminAuthService as authService } from './auth-service'
import { requireAdminSupabaseClient as requireSupabaseClient } from './supabase-client'
import { verifySupabaseUser } from './verified-auth-user'
import { readAdminPageBatches } from './admin-page-batches'
import {
  parseCatalogBrand,
  parseCatalogProductRecord,
} from './supabase-storefront'
import { invalidateSupabaseStorefront } from './storefront-repository'
import { UserFacingError } from './admin-messages'
import { adminListAccess } from './admin-list-access'
import { createAdminProtectedReads } from './admin-protected-read'
import type { AdminCatalogChoice, AdminCatalogChoices, AdminCatalogChoiceQuery, AdminOfferList } from '../types/admin-catalog-reads'
import type { ProductImportIdentity, ProductImportConflict, ProductImportConflictReason } from '../domain/product-import-identities'
import type { HomeContent, HomeMedia } from '../types/home'
import type { AdminProductListQuery } from '../domain/admin-list-query'
import type { AdminProductList, AdminDashboardData } from '../types/admin-lists'
import { PHOTO_MATCH_BATCH, type PhotoDestination, type ProductPhotoChanges } from '../domain/bulk-product-photos'
import { isProductType } from '../domain/product-type'
import { validateHomeContent } from '../content/home-editor'
import { uploadProductMedia } from './media-upload'
import {
  parseOlfactoryFamilyDefinitions,
  replaceOlfactoryFamilies,
  validateOlfactoryFamilyName,
  type OlfactoryFamilyDefinition,
} from '../domain/olfactory-family'
import {
  parseHomeDocument,
  prepareHomeDocument,
  publicHomeContent,
} from './home-content-service'

type RpcName = keyof Database['api']['Functions']
type RpcArgs<N extends RpcName> = Database['api']['Functions'][N]['Args']
interface Actor {
  userId: string
  token: string
  epoch: number
  accessRevision: number
}
let sessionEpoch = 0
function currentAdminOwner(): string | null {
  const state = authService.getSnapshot()
  return state.status === 'authenticated' &&
    state.session?.user.role === 'admin' &&
    !state.session.mfaRequired &&
    state.session.intent === 'account'
    ? state.session.user.id
    : null
}
let sessionOwner: string | null = currentAdminOwner()
let loadedOwner: string | null = null
let loading: Promise<void> | undefined
let loadingOwner: string | null = null
let epoch = 0
let readRevision = 0
let settingsVersion: number | null = null
const protectedReads = createAdminProtectedReads()

/** Read authorization and protected SQL execute concurrently, but no private
 * response is parsed or published until both identity checks have completed. */
async function readRpc<N extends RpcName>(name: N, args?: RpcArgs<N>) {
  const startedEpoch = sessionEpoch
  const { value: response, actor: current } = await protectedReads.read(
    `${name}:${JSON.stringify(args ?? {})}`,
    expected => requireSupabaseClient().rpc(name, args)
      .setHeader('Authorization', `Bearer ${expected.token}`),
  )
  const verified = { ...current, epoch: startedEpoch }
  await stillActor(verified)
  if (response.status === 401 || response.status === 403 || response.error?.code === '42501') clearRemoteCatalog()
  checkError(response.error, response.status, name)
  return { data: response.data, current: verified }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new UserFacingError(
      'response',
      'La respuesta del catálogo no es válida. Vuelve a cargar la página.',
    )
  return value as Record<string, unknown>
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new UserFacingError(
      'response',
      'No pudimos verificar la versión del catálogo. Vuelve a cargar la página.',
    )
  return value
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new UserFacingError('response', 'No pudimos verificar los totales del catálogo.')
  return value
}

/** Shared dictionaries are required by the native selectors and batch brand
 * registration, but no product document is needed to manage those options. */
export async function loadAdminCatalogContext(): Promise<void> {
  if (!isRemoteCatalog) return
  const { data: value, current } = await readRpc('admin_catalog_context')
  const data = object(value)
  if (!Array.isArray(data.brands))
    throw new UserFacingError('response', 'No pudimos verificar las opciones del catálogo.')
  const versions = object(data.brandVersions)
  const definitions = parseOlfactoryFamilyDefinitions(data.olfactoryFamilies, true)
  await stillActor(current)
  settingsVersion = revision(data.settingsVersion)
  const snapshot = local.getSnapshot()
  applyRemoteCatalog({
    products: snapshot.products,
    brands: data.brands.map(value => brand(value, versions[String(object(value).id)])),
    features: features(data.features),
    featuredBrandId: typeof data.featuredBrandId === 'string' ? data.featuredBrandId : null,
    olfactoryFamilies: definitions,
  })
}

function parseChoice(value: unknown): AdminCatalogChoice {
  const item = object(value)
  if (typeof item.id !== 'string' || !uuidPattern.test(item.id) || typeof item.name !== 'string' || typeof item.slug !== 'string' ||
    typeof item.brandId !== 'string' || typeof item.brandName !== 'string' ||
    typeof item.active !== 'boolean' || typeof item.published !== 'boolean' || typeof item.hasDiscount !== 'boolean' ||
    (item.sku !== null && typeof item.sku !== 'string') ||
    (item.productType !== 'perfume' && item.productType !== 'complemento'))
    throw new UserFacingError('response', 'No pudimos verificar las opciones de productos.')
  return { id: item.id, name: item.name, slug: item.slug, sku: item.sku, brandId: item.brandId, brandName: item.brandName,
    active: item.active, published: item.published, hasDiscount: item.hasDiscount, productType: item.productType, version: revision(item.version) }
}

export async function readAdminCatalogChoices(query: AdminCatalogChoiceQuery = {}): Promise<AdminCatalogChoices> {
  const { page = 1, limit = 25, ...filters } = query
  const { data: value, current } = await readRpc('admin_catalog_choices', {
    p_query: json(filters), p_page: page, p_limit: limit,
  })
  const data = object(value)
  if (!Array.isArray(data.items) || data.items.length > limit || !Array.isArray(data.selected) || data.selected.length > 100)
    throw new UserFacingError('response', 'La selección de productos está incompleta.')
  return { ownerId: current.userId, accessRevision: current.accessRevision,
    items: data.items.map(parseChoice), selected: data.selected.map(parseChoice), total: count(data.total) }
}

export async function readAdminPhotoMatches(keys: string[]): Promise<PhotoDestination[][]> {
  if (!keys.length || keys.length > PHOTO_MATCH_BATCH)
    throw new UserFacingError('validation', 'El grupo de nombres no es válido.')
  const { data } = await readRpc('admin_match_photo_names', { p_keys: keys })
  if (!Array.isArray(data) || data.length !== keys.length)
    throw new UserFacingError('response', 'No pudimos comprobar las coincidencias.')
  return data.map((matches) => {
    if (!Array.isArray(matches) || matches.length > 2)
      throw new UserFacingError('response', 'No pudimos comprobar las coincidencias.')
    return matches.map((value) => {
      const item = object(value)
      if (!isProductType(item.productType)) throw photoImportSchemaError()
      if (typeof item.productId !== 'string' || !uuidPattern.test(item.productId) ||
          typeof item.productName !== 'string' || typeof item.brandName !== 'string' ||
          typeof item.variantLabel !== 'string' || (item.sku !== null && typeof item.sku !== 'string') ||
          (item.variantId !== null && (typeof item.variantId !== 'string' || !uuidPattern.test(item.variantId))))
        throw new UserFacingError('response', 'No pudimos comprobar las coincidencias.')
      return {
        productId: item.productId,
        productName: item.productName,
        productType: item.productType,
        brandName: item.brandName,
        variantId: item.variantId,
        variantLabel: item.variantLabel,
        sku: item.sku,
        version: revision(item.version),
      }
    })
  })
}

/** Retain the verified identity across a whole run. Each write and upload still
 * passes the existing Auth, membership and version checks at the service. */
export async function createAdminPhotoWriter() {
  const current = await actor()
  return {
    mediaActor: { ...current, assertCurrent: () => stillActor(current) },
    async save(destination: PhotoDestination, changes: ProductPhotoChanges) {
      await command('admin_save_photo_galleries', {
        p_product_id: destination.productId,
        p_expected_version: revision(destination.version),
        p_galleries: json(changes),
      }, current)
    },
  }
}

export async function readAdminOfferList(page: number, limit: number, vocabularyReady?: Promise<void>): Promise<AdminOfferList> {
  const { data: value, current } = await readRpc('admin_offer_list', { p_page: page, p_limit: limit })
  // Keep the protected read concurrent with metadata, but never validate a
  // product's dynamic family codes against a dictionary still in flight.
  // This gate belongs to each caller, outside the shared unfinished RPC.
  if (vocabularyReady) {
    await vocabularyReady
    await stillActor(current)
  }
  const data = object(value)
  if (!Array.isArray(data.products) || data.products.length > limit || !Array.isArray(data.brands) ||
      typeof data.revision !== 'string' || !/^[a-f0-9]{32}$/.test(data.revision))
    throw new UserFacingError('response', 'La página de ofertas no es válida.')
  const versions = object(data.productVersions), brandVersions = object(data.brandVersions)
  return { ownerId: current.userId, accessRevision: current.accessRevision, revision: data.revision,
    products: data.products.map(value => product(value, versions[String(object(object(value).product).id)])),
    brands: data.brands.map(value => brand(value, brandVersions[String(object(value).id)])),
    total: count(data.total), availableCount: count(data.availableCount) }
}

/** Explicit IDs for a selected offer or uncertain import outcome. Missing IDs
 * remove only those records from the private partial store, never other rows. */
export async function loadAdminProductsByIds(ids: readonly string[]): Promise<AdminProduct[]> {
  const requested = [...new Set(ids)]
  if (!isRemoteCatalog) return local.getSnapshot().products.filter(record => requested.includes(record.product.id))
  if (requested.length > 100 || requested.some(id => !uuidPattern.test(id)))
    throw new UserFacingError('validation', 'Selecciona hasta cien productos por consulta.')
  const { data: value, current } = await readRpc('admin_products_by_ids', { p_ids: requested })
  const data = object(value), versions = object(data.productVersions)
  if (!Array.isArray(data.products) || data.products.length > requested.length)
    throw new UserFacingError('response', 'No pudimos verificar los productos seleccionados.')
  const found = new Set<string>()
  const records = data.products.map(value => {
    const id = object(object(value).product).id
    if (typeof id !== 'string' || !requested.includes(id) || found.has(id))
      throw new UserFacingError('response', 'El catálogo devolvió un producto inesperado.')
    found.add(id)
    return product(value, versions[id])
  })
  await stillActor(current)
  const snapshot = local.getSnapshot()
  applyRemoteCatalog({ products: [...snapshot.products.filter(record => !requested.includes(record.product.id)), ...records],
    brands: snapshot.brands, features: snapshot.features })
  return records
}

export async function readAdminImportConflicts(identities: readonly ProductImportIdentity[]): Promise<ProductImportConflict[]> {
  if (!identities.length) return []
  if (identities.length > 1000)
    throw new UserFacingError('validation', 'El archivo admite hasta mil filas de productos.')
  const { data } = await readRpc('admin_import_conflicts', { p_rows: json(identities) })
  const expected = new Set(identities.map(item => item.row))
  const seen = new Set<number>()
  if (!Array.isArray(data) || data.length > identities.length)
    throw new UserFacingError('response', 'No pudimos verificar los duplicados del archivo.')
  return data.map(value => {
    const row = object(value)
    if (typeof row.row !== 'number' || !expected.has(row.row) || seen.has(row.row) ||
      !Array.isArray(row.reasons) || !row.reasons.length || row.reasons.length > 3 ||
      row.reasons.some(reason => !['slug', 'name', 'sku'].includes(String(reason))))
      throw new UserFacingError('response', 'La validación del archivo no está completa.')
    seen.add(row.row)
    return { row: row.row, reasons: row.reasons as ProductImportConflictReason[] }
  })
}

/** A page result never masquerades as the complete shared catalog. */
export async function readAdminProductList(
  query: AdminProductListQuery, page: number, limit: number,
): Promise<AdminProductList> {
  const { data: value, current } = await readRpc('admin_product_list', {
    p_query: json(query), p_page: page, p_limit: limit,
  })
  const data = object(value)
  return parseProductPage(data, current, limit)
}
function parseProductPage(data: Record<string, unknown>, current: Actor, limit: number): AdminProductList {
  if (!Array.isArray(data.products) || data.products.length > limit || !Array.isArray(data.brands))
    throw new UserFacingError('response', 'La página del catálogo no es válida.')
  const versions = object(data.productVersions), brandVersions = object(data.brandVersions)
  const summary = object(data.summary)
  return {
    ownerId: current.userId,
    accessRevision: current.accessRevision,
    products: data.products.map(value => product(value, versions[String(object(object(value).product).id)])),
    brands: data.brands.map(value => brand(value, brandVersions[String(object(value).id)])),
    features: features(data.features), total: count(data.total),
    summary: { products: count(summary.products), stock: count(summary.stock), alerts: count(summary.alerts), soldOut: count(summary.soldOut) },
  }
}

/** Editors need their own record and defined selector options, not every photo
 * and variant of every other product. Legacy full-snapshot consumers stay intact. */
export async function loadAdminProductEditor(id?: string): Promise<void> {
  if (!isRemoteCatalog) return
  const { data: value, current } = await readRpc('admin_product_list', {
    p_query: id ? { id } : {}, p_mode: 'editor',
  })
  const data = object(value)
  if (!Array.isArray(data.products) || data.products.length > 1 || !Array.isArray(data.brands))
    throw new UserFacingError('response', 'No pudimos verificar la ficha del producto.')
  const versions = object(data.productVersions), brandVersions = object(data.brandVersions)
  const records = data.products.map(value => product(value, versions[String(object(object(value).product).id)]))
  const definitions = parseOlfactoryFamilyDefinitions(data.olfactoryFamilies, true)
  await stillActor(current)
  const snapshot = local.getSnapshot()
  settingsVersion = revision(data.settingsVersion)
  replaceOlfactoryFamilies(definitions)
  applyRemoteCatalog({
    products: [...snapshot.products.filter(record => record.product.id !== id), ...records],
    brands: data.brands.map(value => brand(value, brandVersions[String(object(value).id)])),
    features: features(data.features),
  })
}

export async function readAdminPhotoQueue(query: AdminProductListQuery): Promise<string[]> {
  const { data: value } = await readRpc('admin_product_list', {
    p_query: json(query), p_mode: 'photo-queue',
  })
  const data = object(value)
  if (!Array.isArray(data.photoQueue) || data.photoQueue.some(id => typeof id !== 'string'))
    throw new UserFacingError('response', 'No pudimos verificar la cola de fotografías.')
  return data.photoQueue as string[]
}
export async function readAdminInventoryDashboard(): Promise<Pick<AdminDashboardData, 'ownerId' | 'accessRevision' | 'stock' | 'alertCount' | 'outAlertCount' | 'alerts'>> {
  const { data: value, current } = await readRpc('admin_product_list', { p_mode: 'dashboard' })
  const data = object(value)
  const summary = object(data.dashboard)
  if (!Array.isArray(summary.items) || summary.items.length > 5)
    throw new UserFacingError('response', 'No pudimos verificar el resumen de inventario.')
  return { ownerId: current.userId, accessRevision: current.accessRevision, stock: count(summary.stock), alertCount: count(summary.alerts), outAlertCount: count(summary.outAlerts),
    alerts: summary.items.map(value => {
      const item = object(value)
      if (typeof item.productId !== 'string' || typeof item.productName !== 'string' || typeof item.variantId !== 'string' || (item.variantLabel !== null && typeof item.variantLabel !== 'string'))
        throw new UserFacingError('response', 'La alerta de inventario no es válida.')
      return { productId: item.productId, productName: item.productName, variantId: item.variantId, ml: item.ml === null ? null : count(item.ml),
        ...(typeof item.variantLabel === 'string' ? { variantLabel: item.variantLabel } : {}), stock: count(item.stock), threshold: count(item.threshold) }
    }) }
}
function features(value: unknown): StoreFeatures {
  const settings = object(value)
  if (typeof settings.complementsEnabled !== 'boolean')
    throw new UserFacingError(
      'response',
      'No pudimos leer la configuración del catálogo.',
    )
  return { complementsEnabled: settings.complementsEnabled }
}
function catalogPage(value: unknown): Record<string, unknown> {
  const page = object(value)
  if (
    !Array.isArray(page.products) ||
    page.products.length > 100 ||
    !Array.isArray(page.brands) ||
    !Array.isArray(page.olfactoryFamilies) ||
    typeof page.total !== 'number' ||
    !Number.isSafeInteger(page.total) ||
    page.total < 0 ||
    page.total > 10000 ||
    (page.total > 0 && page.products.length === 0)
  )
    throw new UserFacingError(
      'response',
      'La respuesta del catálogo está incompleta o no es válida. Vuelve a cargarlo.',
    )
  object(page.productVersions)
  object(page.brandVersions)
  features(page.features)
  revision(page.settingsVersion)
  return page
}
function product(value: unknown, version: unknown): AdminProduct {
  const source = object(value)
  if (
    typeof source.active !== 'boolean' ||
    typeof source.lowStockThreshold !== 'number' ||
    !Number.isSafeInteger(source.lowStockThreshold) ||
    source.lowStockThreshold < 0
  )
    throw new UserFacingError(
      'response',
      'No pudimos leer el producto. Vuelve a cargar la página.',
    )
  return {
    ...parseCatalogProductRecord(source, true),
    active: source.active,
    lowStockThreshold: source.lowStockThreshold,
    version: revision(version),
  }
}
function brand(value: unknown, version: unknown): AdminBrand {
  const source = object(value)
  if (typeof source.active !== 'boolean')
    throw new UserFacingError('response', 'No pudimos leer la marca.')
  return {
    ...parseCatalogBrand(source),
    active: source.active,
    version: revision(version),
  }
}

function sessionError(): never {
  adminListAccess.invalidate()
  throw new UserFacingError(
    'session',
    'Tu sesión administrativa cambió. Inicia sesión de nuevo antes de continuar.',
  )
}
async function actor(): Promise<Actor> {
  const startedEpoch = sessionEpoch
  const accessRevision = adminListAccess.getSnapshot()
  const state = authService.getSnapshot()
  if (
    state.status !== 'authenticated' ||
    state.session?.user.role !== 'admin' ||
    state.session.mfaRequired ||
    state.session.intent !== 'account'
  )
    sessionError()
  const userId = state.session.user.id
  const client = requireSupabaseClient()
  const { data: current, error } = await client.auth.getSession()
  if (error || !current.session || current.session.user.id !== userId)
    sessionError()
  const token = current.session.access_token
  const verified = await verifySupabaseUser(token, 'admin')
  if (verified.error || verified.data.user?.id !== userId) sessionError()
  const expected = { userId, token, epoch: startedEpoch, accessRevision }
  await stillActor(expected)
  return expected
}
async function stillActor(expected: Actor) {
  const state = authService.getSnapshot()
  const { data, error } = await requireSupabaseClient().auth.getSession()
  if (
    error ||
    expected.epoch !== sessionEpoch ||
    expected.accessRevision !== adminListAccess.getSnapshot() ||
    state.status !== 'authenticated' ||
    state.session?.user.id !== expected.userId ||
    state.session.user.role !== 'admin' ||
    state.session.mfaRequired ||
    data.session?.user.id !== expected.userId
  )
    sessionError()
}

function photoImportSchemaError() {
  return new UserFacingError(
    'response',
    'La carga por lotes aún no está habilitada en este entorno. Solicita la actualización de Supabase o sube las fotos desde la ficha del producto.',
  )
}

function checkError(error: { code?: string } | null, status: number, name: RpcName): void {
  if (!error) return
  if (error.code === 'PGRST202' &&
      (name === 'admin_match_photo_names' || name === 'admin_save_photo_galleries'))
    throw photoImportSchemaError()
  if (error.code === 'PT410')
    throw new UserFacingError(
      'media-retired',
      'Una imagen provisional ya fue eliminada. Sube una nueva para ese apartado; tus cambios aún no se han publicado.',
    )
  if (
    status === 401 ||
    status === 403 ||
    ['42501', 'PGRST301', 'PGRST302', 'PGRST303'].includes(error.code ?? '')
  )
    sessionError()
  if (error.code === 'PT409' || error.code === '40001')
    throw new UserFacingError(
      'conflict',
      'Otra persona modificó este registro. Conserva tus cambios y vuelve a abrirlo para revisar la versión actual.',
    )
  if (error.code === '23505')
    throw new UserFacingError(
      'duplicate',
      'Ya existe un producto, marca, URL o SKU con esos datos. Revisa el registro antes de guardar.',
    )
  if (error.code === '23503')
    throw new UserFacingError(
      'referenced',
      'Este registro está asociado a otros datos. Revisa sus productos y referencias antes de cambiarlo.',
    )
  if (['22023', '23514', '23502', '22P02', '22003'].includes(error.code ?? ''))
    throw new UserFacingError(
      'validation',
      'Revisa los campos del registro: marca, presentaciones, precios, descuento e imágenes almacenadas.',
    )
  throw new UserFacingError(
    'network',
    'No pudimos confirmar el guardado con Supabase. Conserva tus datos y revisa el listado antes de volver a intentarlo.',
  )
}

async function rpc<N extends RpcName>(
  name: N,
  args: RpcArgs<N> | undefined,
  expected: Actor,
): Promise<unknown> {
  await stillActor(expected)
  const response = await requireSupabaseClient()
    .rpc(name, args)
    .setHeader('Authorization', `Bearer ${expected.token}`)
  await stillActor(expected)
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.error?.code === '42501'
  )
    clearRemoteCatalog()
  if (response.error?.code === 'PT409' || response.error?.code === '40001') {
    // A conflict invalidates the private collection marker; the next scoped
    // route/detail read obtains the current row without downloading everything.
    loadedOwner = null
    protectedReads.invalidate()
  }
  checkError(response.error, response.status, name)
  return response.data
}

function invalidateCatalogReads() {
  protectedReads.invalidate()
  loadedOwner = null
  readRevision++
  loading = undefined
  loadingOwner = null
}
/** Only the SQL association/write invalidates reads; preparation/R2 uploads do not. */
async function command<N extends RpcName>(
  name: N,
  args: RpcArgs<N> | undefined,
  expected: Actor,
): Promise<unknown> {
  invalidateCatalogReads()
  try {
    return await rpc(name, args, expected)
  } finally {
    // Also obsolete reads started while the write was awaiting its response.
    invalidateCatalogReads()
  }
}

function clearRemoteCatalog() {
  protectedReads.invalidate()
  epoch++
  loadedOwner = null
  settingsVersion = null
  loading = undefined
  loadingOwner = null
  applyRemoteCatalog({
    products: [],
    brands: [],
    features: { complementsEnabled: false },
  })
}

/** Reuse only the complete, already-authorized in-memory catalog of this
 * still-valid owner. This is not an authorization result or a write shortcut. */
export function hasCurrentAdminCatalog(): boolean {
  if (!isRemoteCatalog || !loadedOwner) return false
  const state = authService.getSnapshot()
  return (
    state.status === 'authenticated' &&
    state.session?.user.id === loadedOwner &&
    state.session.user.role === 'admin' &&
    state.session.intent === 'account' &&
    !state.session.mfaRequired &&
    state.session.expiresAt > Date.now()
  )
}

/** Home is loaded only for its editor; other admin lists need no editorial payload. */
export async function loadAdminHome(): Promise<void> {
  if (!isRemoteCatalog) return
  // Both protected reads are independent. Await both before applying the Home,
  // rather than starting its document after the metadata/identity round trip.
  const [, { data: value, current }] = await Promise.all([
    loadAdminCatalogContext(), readRpc('admin_home_document'),
  ])
  const home = parseHomeDocument(
    value,
    local.getSnapshot().homeContent.featuredBrandId,
  )
  await stillActor(current)
  applyRemoteHome(home, settingsVersion ?? undefined)
}
if (isRemoteCatalog)
  authService.subscribe(() => {
    const state = authService.getSnapshot()
    const currentOwner =
      state.status === 'authenticated' &&
      state.session?.user.role === 'admin' &&
      !state.session.mfaRequired &&
      state.session.intent === 'account'
        ? state.session.user.id
        : null
    if (sessionOwner !== currentOwner) {
      sessionOwner = currentOwner
      sessionEpoch++
      // Editors can hold one verified row without ever loading a full snapshot.
      // That partial state is just as private as loadedOwner's complete state.
      clearRemoteCatalog()
    }
    if (
      loadedOwner &&
      (state.status !== 'authenticated' ||
        state.session?.user.id !== loadedOwner ||
        state.session.user.role !== 'admin' ||
        state.session.mfaRequired)
    )
      clearRemoteCatalog()
  })

/** Loads only the authorized catalog; never copies browser fixtures into SQL. */
export async function loadAdminCatalog(force = false): Promise<void> {
  if (!isRemoteCatalog) return
  const current = await actor()
  if (loadedOwner === current.userId && !force) return
  if (loading && loadingOwner === current.userId) return loading
  const started = ++epoch
  const startedReadRevision = readRevision
  const operation = (async () => {
    const products: AdminProduct[] = []
    let brands: AdminBrand[] = []
    let selectedFeatures: StoreFeatures = { complementsEnabled: false }
    let selectedVersion = 0
    let featuredBrandId: string | null = null
    let olfactoryFamilies: OlfactoryFamilyDefinition[] = []
    const ids = new Set<string>()
    const { pages, total } = await readAdminPageBatches(
      async (offset) =>
        catalogPage(
          await rpc(
            'admin_catalog_page',
            { p_limit: 100, p_offset: offset },
            current,
          ),
        ),
      (page) => page.total,
      () => {
        throw new UserFacingError(
          'response',
          'El catálogo cambió durante la carga o excede el límite de esta consulta. Vuelve a cargarlo.',
        )
      },
    )
    for (const [index, page] of pages.entries()) {
      const offset = index * 100
      if (
        !Array.isArray(page.products) ||
        !Array.isArray(page.brands) ||
        typeof page.total !== 'number' ||
        !Number.isSafeInteger(page.total) ||
        page.total < 0 ||
        page.total > 10000 ||
        page.total !== total
      )
        throw new UserFacingError(
          'response',
          'El catálogo cambió durante la carga o excede el límite de esta consulta. Vuelve a cargarlo.',
        )
      const versions = object(page.productVersions)
      const pageFamilies = parseOlfactoryFamilyDefinitions(
        page.olfactoryFamilies,
        true,
      )
      if (offset === 0) olfactoryFamilies = pageFamilies
      else if (
        JSON.stringify(pageFamilies) !== JSON.stringify(olfactoryFamilies)
      )
        throw new UserFacingError(
          'response',
          'Las familias cambiaron durante la carga. Vuelve a intentarlo.',
        )
      await stillActor(current)
      if (startedReadRevision !== readRevision) return
      replaceOlfactoryFamilies(olfactoryFamilies)
      const brandVersions = object(page.brandVersions)
      const records = page.products.map((entry) => {
        const id = object(object(entry).product).id
        if (typeof id !== 'string')
          throw new UserFacingError(
            'response',
            'El producto no tiene un identificador válido.',
          )
        const record = product(entry, versions[id])
        if (ids.has(id))
          throw new UserFacingError(
            'response',
            'El catálogo cambió durante la carga. Vuelve a cargarlo.',
          )
        ids.add(id)
        return record
      })
      if (records.length > 100 || (records.length === 0 && offset < total))
        throw new UserFacingError(
          'response',
          'La respuesta del catálogo está incompleta.',
        )
      products.push(...records)
      if (offset === 0) {
        brands = page.brands.map((entry) => {
          const id = object(entry).id
          if (typeof id !== 'string')
            throw new UserFacingError(
              'response',
              'La marca no tiene un identificador válido.',
            )
          return brand(entry, brandVersions[id])
        })
        selectedFeatures = features(page.features)
        selectedVersion = revision(page.settingsVersion)
        featuredBrandId =
          typeof page.featuredBrandId === 'string' ? page.featuredBrandId : null
      }
    }
    if (products.length !== total)
      throw new UserFacingError(
        'response',
        'El catálogo está incompleto. Vuelve a cargarlo.',
      )
    await stillActor(current)
    if (startedReadRevision !== readRevision) return
    if (started !== epoch) sessionError()
    loadedOwner = current.userId
    settingsVersion = selectedVersion
    applyRemoteCatalog({
      products,
      brands,
      features: selectedFeatures,
      featuredBrandId,
      olfactoryFamilies,
    })
  })()
  loading = operation
  loadingOwner = current.userId
  try {
    await operation
  } finally {
    if (loading === operation) {
      loading = undefined
      loadingOwner = null
    }
  }
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const draftIds = new Map<string, string>()
function canonicalId(id: string) {
  if (uuidPattern.test(id)) return id
  let canonical = draftIds.get(id)
  if (!canonical) {
    canonical = crypto.randomUUID()
    draftIds.set(id, canonical)
  }
  return canonical
}
function writeRecord(record: AdminProduct): AdminProduct {
  return {
    ...record,
    newest: Math.min(2147483647, Math.max(0, Math.trunc(record.newest))),
    product: {
      ...record.product,
      id: canonicalId(record.product.id),
      variants: record.product.variants.map((variant) => ({
        ...variant,
        id: canonicalId(variant.id),
      })),
    },
  }
}
function json(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}
function mediaError(record: AdminProduct): AdminSaveResult | null {
  if (
    [
      record.product.image,
      record.detail.olfactoryImage,
      ...record.detail.gallery.map((image) => image.image),
    ].some((image) => image && /^(data:|blob:)/i.test(image))
  )
    return {
      kind: 'validation',
      message:
        'Las fotografías nuevas necesitan almacenamiento permanente. La conexión con R2 está pendiente; conserva tus archivos.',
    }
  return null
}
async function savedProduct(value: unknown, current: Actor) {
  const result = object(value)
  const record = product(result.record, result.version)
  await stillActor(current)
  const snapshot = local.getSnapshot()
  applyRemoteCatalog({
    products: [
      ...snapshot.products.filter(
        (item) => item.product.id !== record.product.id,
      ),
      record,
    ],
    brands: snapshot.brands,
    features: snapshot.features,
  })
  invalidateSupabaseStorefront()
  return { kind: 'saved' as const }
}

/** Match the reviewed command, allowing only server-issued product/variant SKUs.
 * Sorting by UUID avoids treating the SQL row order as an import difference. */
function sameImportedRecord(saved: AdminProduct, requested: AdminProduct) {
  const variants = new Map(
    saved.product.variants.map((item) => [item.id, item]),
  )
  const expected = product(
    {
      ...requested,
      product: {
        ...requested.product,
        sku: saved.product.sku,
        olfactoryFamilies: requested.product.olfactoryFamilies ?? [],
        discount: requested.product.discount ?? null,
        variants: requested.product.variants.map((variant) => ({
          ...variant,
          sku: variant.sku || variants.get(variant.id)?.sku,
        })),
      },
    },
    saved.version,
  )
  const ordered = (record: AdminProduct) => ({
    ...record,
    product: {
      ...record.product,
      variants: [...record.product.variants].sort((left, right) =>
        left.id.localeCompare(right.id),
      ),
    },
  })
  return JSON.stringify(ordered(saved)) === JSON.stringify(ordered(expected))
}

async function confirmImportedProducts(
  value: unknown,
  requested: readonly AdminProduct[],
  current: Actor,
) {
  const response = object(value)
  const versions = object(response.productVersions)
  const ids = new Set(requested.map((record) => record.product.id))
  if (
    !Array.isArray(response.products) ||
    response.products.length !== requested.length ||
    ids.size !== requested.length
  )
    throw new UserFacingError(
      'response',
      'No pudimos verificar todos los productos importados. Revisa el listado antes de reintentar.',
    )
  const confirmed = response.products.map((entry) => {
    const id = object(object(entry).product).id
    if (typeof id !== 'string' || !ids.delete(id))
      throw new UserFacingError(
        'response',
        'La importación devolvió un producto inesperado. Revisa el listado.',
      )
    return product(entry, versions[id])
  })
  const expected = new Map(
    requested.map((record) => [record.product.id, record]),
  )
  if (
    confirmed.some(
      (record) =>
        record.version !== 1 ||
        !sameImportedRecord(record, expected.get(record.product.id)!),
    )
  )
    throw new UserFacingError(
      'response',
      'No pudimos confirmar los datos revisados de la importación. Revisa el listado antes de reintentar.',
    )
  await stillActor(current)
  const snapshot = local.getSnapshot()
  const replaced = new Set(confirmed.map((record) => record.product.id))
  applyRemoteCatalog({
    products: [
      ...snapshot.products.filter((record) => !replaced.has(record.product.id)),
      ...confirmed,
    ],
    brands: snapshot.brands,
    features: snapshot.features,
  })
  invalidateSupabaseStorefront()
}

export const catalogAdminService = {
  ...local,
  async saveOlfactoryFamily(input: {
    label: string
    code?: string
    active: boolean
    version?: number
  }): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.saveOlfactoryFamily(input)
    const invalid = validateOlfactoryFamilyName(input.label, input.code)
    if (invalid) return { kind: 'validation', message: invalid }
    const current = await actor()
    try {
      await command(
        'admin_save_olfactory_family',
        {
          p_label: input.label,
          p_code: input.code,
          p_active: input.active,
          p_expected_version: input.version,
        },
        current,
      )
    } catch (error) {
      if (error instanceof UserFacingError && error.code === 'duplicate')
        return {
          kind: 'validation',
          message:
            'Ya existe una familia con ese nombre. Revisa el listado antes de guardar.',
        }
      throw error
    }
    await stillActor(current)
    const olfactoryFamilies = parseOlfactoryFamilyDefinitions(
      await rpc('admin_olfactory_families', undefined, current),
      true,
    )
    const snapshot = local.getSnapshot()
    applyRemoteCatalog({
      products: snapshot.products,
      brands: snapshot.brands,
      features: snapshot.features,
      olfactoryFamilies,
    })
    invalidateSupabaseStorefront()
    return { kind: 'saved' }
  },
  async deleteOlfactoryFamily(
    code: string,
    version: number,
  ): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.deleteOlfactoryFamily(code, version)
    const current = await actor()
    await command(
      'admin_delete_olfactory_family',
      { p_code: code, p_expected_version: version },
      current,
    )
    await stillActor(current)
    const olfactoryFamilies = parseOlfactoryFamilyDefinitions(
      await rpc('admin_olfactory_families', undefined, current),
      true,
    )
    const snapshot = local.getSnapshot()
    applyRemoteCatalog({
      products: snapshot.products,
      brands: snapshot.brands,
      features: snapshot.features,
      olfactoryFamilies,
    })
    invalidateSupabaseStorefront()
    return { kind: 'saved' }
  },
  async saveProduct(record: AdminProduct, listContext?: { query: AdminProductListQuery; page: number; limit: number }): Promise<AdminSaveResult & { page?: AdminProductList }> {
    if (!isRemoteCatalog) return local.saveProduct(record)
    const current = await actor()
    record = await uploadProductMedia(record, {
      ...current,
      assertCurrent: () => stillActor(current),
    })
    const response = await command(
        listContext ? 'admin_save_product_page' : 'admin_save_product',
        {
          p_record: json(writeRecord(record)),
          p_expected_version: record.version ?? undefined,
          ...(listContext ? { p_query: json(listContext.query), p_page: listContext.page, p_limit: listContext.limit } : {}),
        },
        current,
      )
    const result = await savedProduct(response, current)
    return { ...result, ...(listContext ? { page: parseProductPage(object(object(response).page), current, listContext.limit) } : {}) }
  },
  async deleteProduct(id: string, expectedVersion?: number): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.deleteProduct(id)
    const current = await actor()
    try {
      await command(
        'admin_delete_product',
        { p_id: id, p_expected_version: revision(expectedVersion) },
        current,
      )
    } catch (error) {
      if (error instanceof UserFacingError && error.code === 'referenced')
        throw new UserFacingError(
          'referenced',
          'No se puede eliminar un producto vinculado a pedidos o recomendaciones. Retira las recomendaciones o desactívalo para ocultarlo conservando el historial de pedidos.',
        )
      if (error instanceof UserFacingError && error.code === 'network')
        throw new UserFacingError(
          'network',
          'No pudimos confirmar la eliminación. Revisa el listado de productos antes de volver a intentarlo.',
        )
      throw error
    }
    await stillActor(current)
    const snapshot = local.getSnapshot()
    applyRemoteCatalog({
      products: snapshot.products.filter((record) => record.product.id !== id),
      brands: snapshot.brands,
      features: snapshot.features,
    })
    invalidateSupabaseStorefront()
    return { kind: 'saved' }
  },
  async setProductActive(
    id: string,
    active: boolean,
    currentRecord?: AdminProduct,
    listContext?: { query: AdminProductListQuery; page: number; limit: number },
  ): Promise<AdminSaveResult & { page?: AdminProductList }> {
    if (!isRemoteCatalog) return local.setProductActive(id, active)
    const record = currentRecord?.product.id === id ? currentRecord : local
      .getSnapshot()
      .products.find((item) => item.product.id === id)
    if (!record)
      return {
        kind: 'validation',
        message: 'El producto ya no existe. Vuelve a cargar el catálogo.',
      }
    return catalogAdminService.saveProduct({ ...record, active }, listContext)
  },
  async saveProductDiscount(
    id: string,
    discount: ProductDiscount | null,
    expectedVersion?: number,
  ): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.saveProductDiscount(id, discount)
    const record = local
      .getSnapshot()
      .products.find((item) => item.product.id === id)
    if (!record && expectedVersion === undefined)
      return { kind: 'validation', message: 'El producto ya no existe.' }
    const current = await actor()
    return savedProduct(
      await command(
        'admin_save_offer',
        {
          p_product_id: id,
          p_offer: json(discount),
          p_expected_version: revision(expectedVersion ?? record!.version),
        },
        current,
      ),
      current,
    )
  },
  async saveBrand(record: AdminBrand): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.saveBrand(record)
    const current = await actor()
    await command(
      'admin_save_brand',
      {
        p_brand: json({ ...record, id: canonicalId(record.id) }),
        p_expected_version: record.version ?? undefined,
      },
      current,
    )
    invalidateSupabaseStorefront()
    await loadAdminCatalogContext()
    return { kind: 'saved' }
  },
  async setBrandActive(id: string, active: boolean): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.setBrandActive(id, active)
    const snapshot = local.getSnapshot()
    const record = snapshot.brands.find((item) => item.id === id)
    if (!record)
      return { kind: 'validation', message: 'La marca ya no existe.' }
    // A partial private store cannot establish that all associated products
    // are inactive. The existing atomic SQL command remains the authority.
    return catalogAdminService.saveBrand({ ...record, active })
  },
  async saveBrandsBatch(
    text: string,
    expectedRevision: number,
  ): Promise<BatchBrandSaveResult> {
    if (!isRemoteCatalog) return local.saveBrandsBatch(text, expectedRevision)
    const snapshot = local.getSnapshot()
    if (snapshot.revision !== expectedRevision)
      return {
        kind: 'validation',
        message:
          'Las marcas cambiaron. Vuelve a revisar la lista antes de guardar.',
      }
    const preview = previewBrandRegistration(text, snapshot.brands)
    if (!preview.valid || preview.limitExceeded)
      return {
        kind: 'validation',
        message:
          'Revisa la lista y registra hasta 1000 marcas nuevas por operación.',
      }
    const current = await actor()
    const response = object(
      await command(
        'admin_register_brands',
        { p_names: preview.rows.map((row) => row.name) },
        current,
      ),
    )
    if (!Array.isArray(response.created))
      throw new UserFacingError(
        'response',
        'No pudimos verificar las marcas creadas. Revisa el listado antes de volver a intentarlo.',
      )
    const versions = object(response.versions)
    const created = response.created.map((entry) =>
      brand(entry, versions[String(object(entry).id)]),
    )
    const createdByName = new Map(
      created.map((entry) => [brandNameKey(entry.name), entry]),
    )
    const errors = new Map<number, string>()
    if (!Array.isArray(response.errors) || !Array.isArray(response.existing))
      throw new UserFacingError(
        'response',
        'No pudimos verificar el resultado. Revisa el listado de marcas antes de volver a intentarlo.',
      )
    for (const error of response.errors) {
      const entry = object(error)
      if (typeof entry.line !== 'number' || !Number.isInteger(entry.line))
        throw new UserFacingError(
          'response',
          'El resultado de marcas está incompleto. Revisa el listado.',
        )
      errors.set(
        entry.line,
        'No se pudo registrar esta marca. Revisa su nombre.',
      )
    }
    const existingNames = new Set(
      response.existing.map((name) => brandNameKey(String(name))),
    )
    const actual = {
      ...preview,
      valid: 0,
      existing: 0,
      duplicate: 0,
      error: 0,
      rows: preview.rows.map((row, index) => {
        const saved = createdByName.get(brandNameKey(row.name))
        const failure = errors.get(index + 1)
        const result =
          row.status === 'valid'
            ? {
                ...row,
                status: saved
                  ? ('valid' as const)
                  : failure || !existingNames.has(brandNameKey(row.name))
                    ? ('error' as const)
                    : ('existing' as const),
                slug: saved?.slug ?? row.slug,
                message: saved
                  ? 'Registrada.'
                  : (failure ??
                    (existingNames.has(brandNameKey(row.name))
                      ? 'Esta marca ya está registrada.'
                      : 'No pudimos confirmar esta marca. Revisa el listado.')),
              }
            : row
        return result
      }),
    }
    for (const row of actual.rows) actual[row.status]++
    invalidateSupabaseStorefront()
    await loadAdminCatalogContext()
    return { kind: 'saved', created, preview: actual }
  },
  async saveProductsBatch(
    records: readonly AdminProduct[],
    expectedRevision: number,
  ): Promise<AdminSaveResult> {
    if (!isRemoteCatalog)
      return local.saveProductsBatch(records, expectedRevision)
    if (local.getSnapshot().revision !== expectedRevision)
      return {
        kind: 'validation',
        message:
          'El catálogo cambió. Vuelve a revisar el archivo antes de importar.',
      }
    for (const record of records) {
      const error = mediaError(record)
      if (error) return error
    }
    const current = await actor()
    const requested = records.map(writeRecord)
    try {
      const response = await command(
        'admin_import_products',
        { p_records: json(requested) },
        current,
      )
      await confirmImportedProducts(response, requested, current)
    } catch (error) {
      if (
        error instanceof UserFacingError &&
        ['session', 'validation', 'referenced'].includes(error.code)
      )
        throw error
      // A lost response can follow a committed transaction. Read the same
      // UUIDs; never manufacture new IDs or repeat a successful import blindly.
      try {
        const found = new Map<string, AdminProduct>()
        for (let offset = 0; offset < requested.length; offset += 100) {
          const confirmedPage = await loadAdminProductsByIds(requested.slice(offset, offset + 100).map(record => record.product.id))
          for (const record of confirmedPage) found.set(record.product.id, record)
        }
        await stillActor(current)
        const confirmed = requested.map((record) =>
          found.get(record.product.id),
        )
        if (
          confirmed.every(
            (record, index) =>
              record?.version === 1 &&
              sameImportedRecord(record, requested[index]),
          )
        ) {
          invalidateSupabaseStorefront()
          return { kind: 'saved' }
        }
      } catch {
        // Preserve the original failure and reviewed file if reconciliation
        // cannot establish the complete exact operation for the same actor.
      }
      throw error
    }
    return { kind: 'saved' }
  },
  async saveStoreFeatures(value: StoreFeatures): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.saveStoreFeatures(value)
    const current = await actor()
    const response = object(
      await command(
        'admin_save_features',
        {
          p_complements_enabled: value.complementsEnabled,
          p_expected_version: revision(settingsVersion),
        },
        current,
      ),
    )
    const snapshot = local.getSnapshot()
    settingsVersion = revision(response.version)
    applyRemoteCatalog({
      products: snapshot.products,
      brands: snapshot.brands,
      features: features(response.features),
    })
    invalidateSupabaseStorefront()
    return { kind: 'saved' }
  },
  async saveHome(
    media: HomeMedia,
    content: HomeContent,
    value?: StoreFeatures,
    expectedHomeVersion?: number,
    expectedSettingsVersion?: number,
  ): Promise<AdminSaveResult> {
    if (!isRemoteCatalog) return local.saveHome(media, content, value)
    const invalid = validateHomeContent(content)
    if (invalid) return { kind: 'validation', message: invalid }
    const snapshot = local.getSnapshot()
    const homeVersion = expectedHomeVersion ?? snapshot.homeVersion
    const homeSettingsVersion =
      expectedSettingsVersion ?? snapshot.homeSettingsVersion
    if (
      typeof homeVersion !== 'number' ||
      !Number.isSafeInteger(homeVersion) ||
      homeVersion < 0 ||
      typeof homeSettingsVersion !== 'number' ||
      !Number.isSafeInteger(homeSettingsVersion) ||
      homeSettingsVersion < 1
    )
      throw new UserFacingError(
        'response',
        'Vuelve a cargar el editor del Home antes de guardar los cambios.',
      )
    const current = await actor()
    const selectedFeatures = value ?? snapshot.features
    const prepared = await prepareHomeDocument(media, content, {
      userId: current.userId,
      token: current.token,
      assertCurrent: () => stillActor(current),
    })
    const response = object(
      await command(
        'admin_save_home',
        {
          p_media: json(prepared.media),
          p_content: json(prepared.content),
          p_complements_enabled: selectedFeatures.complementsEnabled,
          p_featured_brand_id: content.featuredBrandId ?? undefined,
          p_expected_version: homeVersion,
          p_expected_settings_version: homeSettingsVersion,
        },
        current,
      ),
    )
    const canonicalHome = parseHomeDocument(
      response.home,
      content.featuredBrandId,
    )
    await stillActor(current)
    settingsVersion = revision(response.settingsVersion)
    const canonicalFeatures = features(response.features)
    const latest = local.getSnapshot()
    applyRemoteCatalog({
      products: latest.products,
      brands: latest.brands,
      features: canonicalFeatures,
      featuredBrandId: content.featuredBrandId,
    })
    applyRemoteHome(canonicalHome, settingsVersion)
    invalidateSupabaseStorefront()
    publicHomeContent.confirm(canonicalHome)
    return { kind: 'saved' }
  },
}
