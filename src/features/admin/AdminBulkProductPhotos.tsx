import { useEffect, useMemo, useRef, useState } from 'react'
import { Dialog } from '../../components/ui/Dialog'
import {
  MAX_BULK_PHOTOS,
  MAX_GALLERY_PHOTOS,
  photoDestinationKey,
  type PhotoDestination,
  type ProductPhotoChanges,
} from '../../domain/bulk-product-photos'
import { adminService } from '../../services/admin-service'
import {
  getAdminErrorMessage,
  UserFacingError,
} from '../../services/admin-messages'
import {
  reviewBulkPhotos,
  type BulkPhotoRow,
} from '../../services/bulk-product-photos'
import { createAdminPhotoWriter } from '../../services/catalog-admin-service'
import { isRemoteCatalog } from '../../services/catalog-source'
import { uploadManagedImage } from '../../services/media-upload'
import { prepareProductPhoto, type ProductPhotoRole } from '../../services/product-photo-upload'
import { invalidateSupabaseStorefront } from '../../services/storefront-repository'
import { AdminPhotoDestinationPicker } from './AdminPhotoDestinationPicker'
import { AdminPagination } from './AdminPagination'
import { useAdminNotice } from './AdminNoticeProvider'
import './admin-bulk-product-photos.css'

interface PhotoGroup {
  destination: PhotoDestination
  rows: BulkPhotoRow[]
  role: ProductPhotoRole
}
interface ProductPlan {
  groups: PhotoGroup[]
}
const pageSize = 12
const accepted = '.jpg,.jpeg,.png,.webp,.avif'

function photoRole(order: number, destination: PhotoDestination): ProductPhotoRole {
  return order === 5 && destination.productType === 'perfume' ? 'olfactory' : 'gallery'
}

function photoGroupKey(destination: PhotoDestination, role: ProductPhotoRole) {
  return role === 'olfactory'
    ? `${destination.productId}:olfactory`
    : photoDestinationKey(destination)
}

function planPhotos(rows: BulkPhotoRow[], saved: Set<number>) {
  const groups = new Map<string, PhotoGroup>()
  const issues = new Map<number, string>()
  const positions = new Map<number, number | 'olfactory'>()
  const imported = new Set(
    rows.flatMap((row) =>
      saved.has(row.id) && row.destination
        ? [photoGroupKey(row.destination, photoRole(row.order, row.destination))]
        : [],
    ),
  )
  for (const row of rows) {
    if (row.excluded || saved.has(row.id)) continue
    if (row.invalid) issues.set(row.id, row.invalid)
    if (!row.destination) {
      if (!row.invalid)
        issues.set(
          row.id,
          row.ambiguous
            ? 'Varias coincidencias. Elige el destino.'
            : 'Sin coincidencia.',
        )
      continue
    }
    const role = photoRole(row.order, row.destination)
    const key = photoGroupKey(row.destination, role)
    if (imported.has(key)) {
      issues.set(
        row.id,
        'Este destino ya se guardó. Usa un nuevo lote para reemplazarlo.',
      )
      continue
    }
    const existing = groups.get(key)
    if (existing) existing.rows.push(row)
    else groups.set(key, { destination: row.destination, rows: [row], role })
  }
  const products = new Map<string, ProductPlan>()
  for (const group of groups.values()) {
    const { destination, rows: photos, role } = group
    const orders = new Set<number>()
    const hashes = new Set<string>()
    photos.sort((a, b) => a.order - b.order || a.id - b.id)
    for (const row of photos) {
      if (row.invalid) continue
      if (row.order < 1 || !Number.isInteger(row.order))
        issues.set(row.id, 'Indica un orden válido.')
      else if (hashes.has(row.digest!))
        issues.set(row.id, 'Archivo duplicado en esta galería.')
      else if (orders.has(row.order))
        issues.set(row.id, 'Orden duplicado en esta galería.')
      orders.add(row.order)
      hashes.add(row.digest!)
    }
    if (role === 'olfactory' && photos.length > 1) {
      for (const row of photos)
        issues.set(row.id, 'Elige una sola imagen olfativa por perfume.')
    } else if (photos.length > MAX_GALLERY_PHOTOS) {
      for (const row of photos)
        if (!issues.has(row.id)) issues.set(row.id, 'Máximo cuatro fotos por galería.')
    }
    if (photos.some((row) => issues.has(row.id))) {
      for (const row of photos)
        if (!issues.has(row.id))
          issues.set(row.id, 'Revisa las otras fotos de esta galería.')
      continue
    }
    photos.forEach((row, index) =>
      positions.set(row.id, role === 'olfactory' ? 'olfactory' : index + 1),
    )
    const id = destination.productId
    const product = products.get(id)
    if (product) product.groups.push(group)
    else products.set(id, { groups: [group] })
  }
  return { products, issues, positions }
}

const destinationLabel = (target: PhotoDestination) =>
  [
    target.brandName,
    target.productName,
    target.variantId ? target.variantLabel : 'Galería general',
    target.sku,
  ]
    .filter(Boolean)
    .join(' · ')

export function AdminBulkProductPhotos({
  onImported,
}: {
  onImported: () => void
}) {
  const notice = useAdminNotice()
  const [rows, setRows] = useState<BulkPhotoRow[]>([])
  const [reviewOpen, setReviewOpen] = useState(false)
  const [rowPage, setRowPage] = useState(1)
  const [issuesOnly, setIssuesOnly] = useState(false)
  const [assignment, setAssignment] = useState<BulkPhotoRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<{
    done: number
    total: number
  } | null>(null)
  const [saved, setSaved] = useState<Set<number>>(new Set())
  const [failures, setFailures] = useState<Map<number, string>>(new Map())
  const lifecycle = useRef<AbortController | null>(null)
  const intent = useRef(false)
  const uploaded = useRef(new Map<string, string>())
  const stop = useRef(false)
  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const reviewTrigger = useRef<HTMLButtonElement>(null)
  const assignmentTrigger = useRef<HTMLButtonElement>(null)
  const hasFilePicker =
    typeof HTMLInputElement !== 'undefined' &&
    'webkitdirectory' in HTMLInputElement.prototype
  useEffect(() => () => lifecycle.current?.abort(), [])
  const plan = useMemo(() => planPhotos(rows, saved), [rows, saved])
  const visible = reviewOpen && issuesOnly
    ? rows.filter((row) => plan.issues.has(row.id) || failures.has(row.id))
    : rows
  const pages = Math.max(1, Math.ceil(visible.length / pageSize))
  const page = Math.min(rowPage, pages)
  const excluded = rows.filter((row) => row.excluded).length
  const ready = plan.positions.size
  const counts = [
    ready && `${ready} por importar`,
    saved.size && `${saved.size} guardadas`,
    plan.issues.size && `${plan.issues.size} por corregir`,
    failures.size && `${failures.size} con error`,
    excluded && `${excluded} omitidas`,
  ]
    .filter(Boolean)
    .join(' · ')

  function begin() {
    const operation = new AbortController()
    lifecycle.current = operation
    setBusy(true)
    setError('')
    return operation
  }

  async function selectFiles(input: HTMLInputElement) {
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (!files.length || lifecycle.current || intent.current) return
    if (!isRemoteCatalog && files.length > 40) {
      setError('El catálogo local admite hasta 40 fotos por lote.')
      return
    }
    const operation = begin()
    setStatus('Revisando archivos…')
    try {
      const reviewed = await reviewBulkPhotos(
        files,
        (count) => {
          if (!operation.signal.aborted)
            setStatus(`Revisando archivos · ${count} de ${files.length}`)
        },
        operation.signal,
      )
      setRows(reviewed)
      setRowPage(1)
      setIssuesOnly(false)
      setSaved(new Set())
      setFailures(new Map())
      setProgress(null)
      uploaded.current.clear()
      setStatus('')
    } catch (cause) {
      if (!operation.signal.aborted) {
        setStatus('')
        setError(getAdminErrorMessage(cause, 'image').description)
      }
    } finally {
      if (!operation.signal.aborted) setBusy(false)
      lifecycle.current = null
    }
  }

  function editRow(row: BulkPhotoRow, update: Partial<BulkPhotoRow>) {
    setRows((current) =>
      current.map((item) =>
        item.id === row.id ? { ...item, ...update } : item,
      ),
    )
    setFailures((current) => {
      const next = new Map(current)
      next.delete(row.id)
      return next
    })
  }

  async function importPhotos() {
    if (intent.current || lifecycle.current || !ready) return
    intent.current = true
    try {
      const confirmed = await notice.confirm({
        title: '¿Importar las fotografías revisadas?',
        description: `Se guardarán hasta ${ready} fotos. Se reemplazarán las galerías e imágenes olfativas seleccionadas. Las filas excluidas o por corregir no se importarán.`,
        confirmLabel: 'Importar fotografías',
      })
      if (!confirmed) return
      await upload()
    } finally {
      intent.current = false
    }
  }

  async function upload() {
    const operation = begin()
    stop.current = false
    setProgress({ done: 0, total: ready })
    setStatus('Preparando fotografías…')
    let done = 0
    let committed = 0
    const succeeded = new Set(saved)
    const failed = new Map(failures)
    try {
      const writer = isRemoteCatalog ? await createAdminPhotoWriter() : null
      // At most one decode and one transfer at a time. Each product gets one
      // atomic association write after all of its selected photos are ready.
      for (const { groups } of plan.products.values()) {
        if (stop.current || operation.signal.aborted) break
        const targets = groups.filter((group) =>
          group.rows.every((row) => !succeeded.has(row.id)),
        )
        const first = targets[0]?.destination
        if (!first) continue
        const productRows = targets.flatMap((group) => group.rows)
        const changes: ProductPhotoChanges = { galleries: [] }
        let fileError = false
        for (const { destination, rows: photos, role } of targets) {
          const images: string[] = []
          for (const row of photos) {
            operation.signal.throwIfAborted()
            failed.delete(row.id)
            try {
              const uploadKey = `${role}:${row.digest}`
              let source = uploaded.current.get(uploadKey)
              if (!source) {
                source = await prepareProductPhoto(row.file, role)
                operation.signal.throwIfAborted()
                if (writer) {
                  source = (
                    await uploadManagedImage(
                      source,
                      role === 'olfactory' ? 'product-olfactory' : 'product-gallery',
                      writer.mediaActor,
                    )
                  ).src
                  uploaded.current.set(uploadKey, source)
                }
              }
              images.push(source)
            } catch (cause) {
              if (
                operation.signal.aborted ||
                (cause instanceof UserFacingError && cause.code === 'session')
              )
                throw cause
              failed.set(
                row.id,
                getAdminErrorMessage(cause, 'image').description,
              )
              fileError = true
              if (
                cause instanceof UserFacingError &&
                cause.code === 'media-rate-limit'
              ) {
                stop.current = true
                break
              }
            }
            if (!stop.current && !operation.signal.aborted)
              setStatus(`Procesando · ${row.file.name}`)
          }
          if (role === 'olfactory') changes.olfactoryImage = images[0]
          else changes.galleries.push({ variantId: destination.variantId, images })
          if (fileError && stop.current) break
        }
        try {
          operation.signal.throwIfAborted()
          if (fileError)
            throw new UserFacingError(
              'validation',
              'Corrige la foto con error para guardar las galerías del producto.',
            )
          if (writer) {
            // Never silently adopt a newer version from a manually assigned row.
            const version = Math.min(
              ...targets.map(({ destination }) => destination.version ?? 0),
            )
            await writer.save({ ...first, version }, changes)
          } else {
            await saveLocal(first, changes)
          }
          productRows.forEach((row) => succeeded.add(row.id))
          committed += productRows.length
        } catch (cause) {
          if (
            operation.signal.aborted ||
            (cause instanceof UserFacingError && cause.code === 'session')
          )
            throw cause
          const message = getAdminErrorMessage(cause).description
          for (const row of productRows)
            if (!failed.has(row.id)) failed.set(row.id, message)
        }
        done += productRows.length
        if (!operation.signal.aborted) {
          setSaved(new Set(succeeded))
          setFailures(new Map(failed))
          setProgress({ done, total: ready })
        }
      }
    } catch (cause) {
      if (!operation.signal.aborted)
        setError(getAdminErrorMessage(cause, 'image').description)
    } finally {
      if (isRemoteCatalog && committed) invalidateSupabaseStorefront()
      if (!operation.signal.aborted) {
        setBusy(false)
        setStatus(
          stop.current
            ? 'Importación detenida. Puedes continuar con las fotos pendientes.'
            : '',
        )
        if (committed) onImported()
      }
      lifecycle.current = null
    }
  }

  const showPicker = (row: BulkPhotoRow, trigger: HTMLButtonElement) => {
    assignmentTrigger.current = trigger
    setAssignment(row)
  }
  const closePicker = () => {
    setAssignment(null)
    requestAnimationFrame(() => assignmentTrigger.current?.focus())
  }

  return (
    <div
      className="admin-product-import__body admin-bulk-product-photos"
      aria-busy={busy}
    >
      <div className="admin-product-import__controls">
        <button
          type="button"
          className="button button--secondary"
          disabled={busy}
          onClick={() => filesInput.current?.click()}
        >
          Seleccionar imágenes
        </button>
        {hasFilePicker && (
          <button
            type="button"
            className="button button--secondary"
            disabled={busy}
            onClick={() => folderInput.current?.click()}
          >
            Seleccionar carpeta
          </button>
        )}
        <input
          ref={filesInput}
          type="file"
          multiple
          accept={accepted}
          hidden
          aria-label="Archivos de imágenes"
          onChange={(event) => void selectFiles(event.currentTarget)}
        />
        <input
          ref={folderInput}
          type="file"
          {...{ webkitdirectory: '' }}
          multiple
          hidden
          aria-label="Carpeta de imágenes"
          onChange={(event) => void selectFiles(event.currentTarget)}
        />
      </div>
      {!rows.length && (
        <p className="admin-product-import__hint">
          Usa el SKU o el nombre seguido del orden, como <strong>1003_1.png</strong>.
          En perfumes, <strong>_5</strong> identifica la imagen olfativa (mínimo
          960 × 1200 px). Hasta {isRemoteCatalog ? MAX_BULK_PHOTOS : 40} archivos.
        </p>
      )}
      {status && (
        <p role="status" className="admin-product-import__progress">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="admin-product-import__error">
          {error}
        </p>
      )}
      {progress && (
        <div className="admin-bulk-photo-progress">
          <label>
            Fotos procesadas · {progress.done} de {progress.total}
            <progress value={progress.done} max={progress.total} />
          </label>
          {busy && (
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                stop.current = true
                setStatus('La carga se detendrá al terminar este producto.')
              }}
            >
              Detener al terminar este producto
            </button>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div className="admin-bulk-photo-summary">
          <p role="status">
            <strong>
              {rows.length} {rows.length === 1 ? 'archivo' : 'archivos'}
            </strong>
            <span>{counts}</span>
          </p>
          <div className="admin-bulk-photo-actions">
            <button
              ref={reviewTrigger}
              type="button"
              className="button button--secondary"
              aria-haspopup="dialog"
              disabled={busy}
              onClick={() => setReviewOpen(true)}
            >
              Revisar archivos
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={busy || !ready}
              onClick={() => void importPhotos()}
            >
              {failures.size
                ? 'Reintentar fotos pendientes'
                : 'Importar fotografías'}
            </button>
          </div>
        </div>
      )}
      {reviewOpen && (
        <Dialog
          open
          id="bulk-photo-review"
          title="Revisar archivos"
          className="admin-product-import__dialog admin-bulk-photo-review"
          returnFocusRef={reviewTrigger}
          onClose={() => setReviewOpen(false)}
        >
          <div className="admin-bulk-photo-review-tools">
            <p>{counts}</p>
            <label className="admin-check">
              <input
                type="checkbox"
                checked={issuesOnly}
                onChange={(event) => {
                  setIssuesOnly(event.target.checked)
                  setRowPage(1)
                }}
              />
              Ver solo incidencias
            </label>
          </div>
          <ul
            key={`${issuesOnly}:${page}`}
            className="admin-bulk-photo-list"
            aria-label="Vista previa de coincidencias"
            tabIndex={visible.length ? 0 : undefined}
          >
            {visible
              .slice((page - 1) * pageSize, page * pageSize)
              .map((row) => {
                const complete = saved.has(row.id)
                const problem = failures.get(row.id) ?? plan.issues.get(row.id)
                const position = plan.positions.get(row.id)
                return (
                  <li key={row.id}>
                    <div>
                      <strong className="admin-bulk-photo-filename">
                        {row.file.name}
                      </strong>
                      <small>
                        {row.destination
                          ? position === 'olfactory'
                            ? row.destination.productName
                            : destinationLabel(row.destination)
                          : 'Destino pendiente'}
                      </small>
                      <small
                        className={
                          problem && !complete && !row.excluded
                            ? 'admin-bulk-photo-issue'
                            : undefined
                        }
                      >
                        {complete
                          ? 'Guardada'
                          : row.excluded
                            ? 'Omitida'
                            : (problem ??
                              (position === 'olfactory'
                                ? 'Imagen olfativa'
                                : position === 1
                                  ? 'Principal'
                                  : `Foto ${position}`))}
                      </small>
                    </div>
                    {!complete && (
                      <div className="admin-bulk-photo-row-actions">
                        {!row.invalid && !row.excluded && (
                          <>
                            <label>
                              Orden
                              <input
                                type="number"
                                min={1}
                                max={9999}
                                value={row.order || ''}
                                aria-label={`Orden de ${row.file.name}`}
                                disabled={busy}
                                onChange={(event) =>
                                  editRow(row, {
                                    order: Number(event.target.value),
                                  })
                                }
                              />
                            </label>
                            <button
                              type="button"
                              className="button button--secondary"
                              disabled={busy}
                              aria-label={`Asignar ${row.file.name}`}
                              onClick={(event) =>
                                showPicker(row, event.currentTarget)
                              }
                            >
                              {row.destination ? 'Cambiar' : 'Asignar'}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="button button--secondary"
                          disabled={busy}
                          aria-label={`${row.excluded ? 'Incluir' : 'Omitir'} ${row.file.name}`}
                          onClick={() =>
                            editRow(row, { excluded: !row.excluded })
                          }
                        >
                          {row.excluded ? 'Incluir' : 'Omitir'}
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
          </ul>
          {visible.length === 0 && (
            <p role="status" className="admin-product-import__empty">
              No hay incidencias.
            </p>
          )}
          <AdminPagination
            label="fotografías"
            page={page}
            totalPages={pages}
            totalItems={visible.length}
            from={(page - 1) * pageSize + 1}
            to={Math.min(page * pageSize, visible.length)}
            onPageChange={setRowPage}
          />
        </Dialog>
      )}
      {assignment && (
        <AdminPhotoDestinationPicker
          filename={assignment.file.name}
          onClose={closePicker}
          onSelect={(destination) => {
            editRow(assignment, { destination, ambiguous: false })
            closePicker()
          }}
        />
      )}
    </div>
  )
}

async function saveLocal(
  target: PhotoDestination,
  changes: ProductPhotoChanges,
) {
  const record = adminService
    .getSnapshot()
    .products.find(({ product }) => product.id === target.productId)
  if (!record)
    throw new UserFacingError(
      'validation',
      'Este producto ya no está disponible.',
    )
  const detail = {
    ...record.detail,
    variantGalleries: { ...record.detail.variantGalleries },
  }
  let seedGeneral =
    !detail.gallery.length && !changes.galleries.some((change) => change.variantId === null)
  for (const change of changes.galleries) {
    const gallery = change.images.map((image, index) => ({
      image,
      alt: `${record.product.name} · ${index + 1}`,
      framing: 'full' as const,
    }))
    if (change.variantId) {
      if (
        !record.product.variants.some(
          (variant) => variant.id === change.variantId,
        )
      )
        throw new UserFacingError(
          'validation',
          'La presentación ya no está disponible.',
        )
      detail.variantGalleries[change.variantId] = gallery
    }
    if (!change.variantId || seedGeneral) {
      detail.gallery = gallery
      seedGeneral = false
    }
  }
  if (changes.olfactoryImage) detail.olfactoryImage = changes.olfactoryImage
  const result = adminService.saveProduct({
    ...record,
    product: { ...record.product, image: detail.gallery[0]?.image ?? '' },
    detail,
  })
  if (result.kind === 'validation')
    throw new UserFacingError('validation', result.message)
  await adminService.flush()
}
