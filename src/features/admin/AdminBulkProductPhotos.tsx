import { useEffect, useMemo, useRef, useState } from 'react'
import {
  MAX_BULK_PHOTOS,
  MAX_GALLERY_PHOTOS,
  photoDestinationKey,
  type PhotoDestination,
  type PhotoGalleryChange,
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
import { prepareProductPhoto } from '../../services/product-photo-upload'
import { invalidateSupabaseStorefront } from '../../services/storefront-repository'
import { AdminPhotoDestinationPicker } from './AdminPhotoDestinationPicker'
import { useAdminNotice } from './AdminNoticeProvider'
import './admin-bulk-product-photos.css'

interface GalleryPlan {
  destination: PhotoDestination
  rows: BulkPhotoRow[]
}
interface ProductPlan {
  galleries: GalleryPlan[]
}
const pageSize = 12
const accepted = '.jpg,.jpeg,.png,.webp,.avif'

function planPhotos(rows: BulkPhotoRow[], saved: Set<number>) {
  const galleries = new Map<string, GalleryPlan>()
  const issues = new Map<number, string>()
  const positions = new Map<number, number>()
  const imported = new Set(
    rows.flatMap((row) =>
      saved.has(row.id) && row.destination
        ? [photoDestinationKey(row.destination)]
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
    const key = photoDestinationKey(row.destination)
    if (imported.has(key)) {
      issues.set(
        row.id,
        'Esta galería ya se guardó. Usa un nuevo lote para reemplazarla.',
      )
      continue
    }
    const existing = galleries.get(key)
    if (existing) existing.rows.push(row)
    else galleries.set(key, { destination: row.destination, rows: [row] })
  }
  const products = new Map<string, ProductPlan>()
  for (const gallery of galleries.values()) {
    const orders = new Set<number>()
    const hashes = new Set<string>()
    gallery.rows.sort((a, b) => a.order - b.order || a.id - b.id)
    for (const row of gallery.rows) {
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
    if (gallery.rows.length > MAX_GALLERY_PHOTOS)
      for (const row of gallery.rows)
        if (!issues.has(row.id))
          issues.set(row.id, 'Máximo cuatro fotos por galería.')
    if (gallery.rows.some((row) => issues.has(row.id))) {
      for (const row of gallery.rows)
        if (!issues.has(row.id))
          issues.set(row.id, 'Revisa las otras fotos de esta galería.')
      continue
    }
    gallery.rows.forEach((row, index) => positions.set(row.id, index + 1))
    const id = gallery.destination.productId
    const product = products.get(id)
    if (product) product.galleries.push(gallery)
    else products.set(id, { galleries: [gallery] })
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
  const assignmentTrigger = useRef<HTMLButtonElement>(null)
  const hasFilePicker =
    typeof HTMLInputElement !== 'undefined' &&
    'webkitdirectory' in HTMLInputElement.prototype
  useEffect(() => () => lifecycle.current?.abort(), [])
  const plan = useMemo(() => planPhotos(rows, saved), [rows, saved])
  const visible = issuesOnly
    ? rows.filter((row) => plan.issues.has(row.id) || failures.has(row.id))
    : rows
  const pages = Math.max(1, Math.ceil(visible.length / pageSize))
  const page = Math.min(rowPage, pages)
  const excluded = rows.filter((row) => row.excluded).length
  const ready = plan.positions.size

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
      setStatus('Revisa las coincidencias antes de importar.')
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
        description: `Se guardarán hasta ${ready} fotos. Cada galería incluida se reemplazará en el orden mostrado. Las filas excluidas o por corregir no se importarán.`,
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
      for (const { galleries } of plan.products.values()) {
        if (stop.current || operation.signal.aborted) break
        const targets = galleries.filter((gallery) =>
          gallery.rows.every((row) => !succeeded.has(row.id)),
        )
        const first = targets[0]?.destination
        if (!first) continue
        const productRows = targets.flatMap((gallery) => gallery.rows)
        const changes: PhotoGalleryChange[] = []
        let fileError = false
        for (const { destination, rows: photos } of targets) {
          const images: string[] = []
          for (const row of photos) {
            operation.signal.throwIfAborted()
            failed.delete(row.id)
            try {
              let source = uploaded.current.get(row.digest!)
              if (!source) {
                source = await prepareProductPhoto(row.file, 'gallery')
                operation.signal.throwIfAborted()
                if (writer) {
                  source = (
                    await uploadManagedImage(
                      source,
                      'product-gallery',
                      writer.mediaActor,
                    )
                  ).src
                  uploaded.current.set(row.digest!, source)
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
          changes.push({ variantId: destination.variantId, images })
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
            : 'Revisión de la importación disponible.',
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
      <p className="admin-product-import__hint">
        Nombra tus fotos como <strong>SKU_1.webp</strong> o{' '}
        <strong>Nombre del producto_1.webp</strong>. Hasta{' '}
        {isRemoteCatalog ? MAX_BULK_PHOTOS : 40} archivos y cuatro fotos por
        galería. Si el producto no tiene fotos generales, se usarán las de su
        primera presentación importada.
      </p>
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
        <>
          <div className="admin-bulk-photo-summary">
            <p>
              {ready} por importar · {saved.size} guardadas · {plan.issues.size}{' '}
              por corregir · {failures.size} con error · {excluded} omitidas
            </p>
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
            className="admin-bulk-photo-list"
            aria-label="Vista previa de coincidencias"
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
                          ? destinationLabel(row.destination)
                          : 'Destino pendiente'}
                      </small>
                      <small
                        className={
                          problem && !complete && !row.excluded
                            ? 'admin-product-import__error'
                            : undefined
                        }
                      >
                        {complete
                          ? 'Guardada'
                          : row.excluded
                            ? 'Omitida'
                            : (problem ??
                              (position === 1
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
          {visible.length === 0 && <p role="status">No hay incidencias.</p>}
          {pages > 1 && (
            <div
              className="admin-product-import__controls"
              aria-label="Páginas de fotografías"
            >
              <button
                type="button"
                className="button button--secondary"
                disabled={page === 1}
                onClick={() => setRowPage(page - 1)}
              >
                Anterior
              </button>
              <span>
                {page} de {pages}
              </span>
              <button
                type="button"
                className="button button--secondary"
                disabled={page === pages}
                onClick={() => setRowPage(page + 1)}
              >
                Siguiente
              </button>
            </div>
          )}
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
        </>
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
  changes: PhotoGalleryChange[],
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
    !detail.gallery.length && !changes.some((change) => change.variantId === null)
  for (const change of changes) {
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
  const result = adminService.saveProduct({
    ...record,
    product: { ...record.product, image: detail.gallery[0]?.image ?? '' },
    detail,
  })
  if (result.kind === 'validation')
    throw new UserFacingError('validation', result.message)
  await adminService.flush()
}
