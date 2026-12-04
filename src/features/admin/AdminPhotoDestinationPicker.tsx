import { useRef, useState, type FormEvent } from 'react'
import { Dialog } from '../../components/ui/Dialog'
import type { PhotoDestination } from '../../domain/bulk-product-photos'
import {
  normalizePhotoName,
  photoDestinationKey,
} from '../../domain/bulk-product-photos'
import { adminService } from '../../services/admin-service'
import { getAdminErrorMessage } from '../../services/admin-messages'
import { photoDestinations } from '../../services/bulk-product-photos'
import {
  loadAdminProductsByIds,
  readAdminCatalogChoices,
} from '../../services/catalog-admin-service'
import { isRemoteCatalog } from '../../services/catalog-source'

interface Choice {
  id: string
  name: string
  brandName: string
}

export function AdminPhotoDestinationPicker({
  filename,
  onSelect,
  onClose,
}: {
  filename: string
  onSelect: (destination: PhotoDestination) => void
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const [searched, setSearched] = useState(false)
  const [choices, setChoices] = useState<Choice[]>([])
  const [destinations, setDestinations] = useState<PhotoDestination[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [total, setTotal] = useState(0)
  const running = useRef(false)

  async function run(action: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (cause) {
      setError(getAdminErrorMessage(cause).description)
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const term = search.trim()
    if (!term) return
    void run(async () => {
      setSearched(false)
      setChoices([])
      setDestinations([])
      if (isRemoteCatalog) {
        const result = await readAdminCatalogChoices({
          search: term,
          limit: 10,
        })
        setChoices(result.items)
        setTotal(result.total)
      } else {
        const { products, brands } = adminService.getSnapshot()
        const name = normalizePhotoName(term)
        const results = products.filter(
          ({ product }) =>
            normalizePhotoName(product.name).includes(name) ||
            product.variants.some((variant) =>
              variant.sku?.includes(term.toUpperCase()),
            ),
        )
        setTotal(results.length)
        setChoices(
          results.slice(0, 10).map(({ product }) => ({
            id: product.id,
            name: product.name,
            brandName:
              brands.find((brand) => brand.id === product.brandId)?.name ?? '',
          })),
        )
      }
      setSearched(true)
    })
  }

  return (
    <Dialog
      open
      id="bulk-photo-destination"
      title="Asignar fotografía"
      closeDisabled={busy}
      onClose={onClose}
    >
      <div className="admin-bulk-photo-picker">
        <p className="admin-bulk-photo-filename">{filename}</p>
        <form className="admin-product-import__controls" onSubmit={find}>
          <label>
            Nombre o SKU
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              maxLength={120}
              required
              disabled={busy}
            />
          </label>
          <button
            className="button button--secondary"
            type="submit"
            disabled={busy}
          >
            Buscar
          </button>
        </form>
        {busy && <p role="status">Consultando productos…</p>}
        {error && (
          <p role="alert" className="admin-product-import__error">
            {error}
          </p>
        )}
        {!destinations.length && searched && !busy && (
          <p role="status">
            {total === 0
              ? 'No encontramos productos.'
              : total > choices.length
                ? `Mostramos ${choices.length} de ${total}. Acota la búsqueda con el SKU o el nombre.`
                : `${total} productos encontrados.`}
          </p>
        )}
        {destinations.length ? (
          <ul className="admin-bulk-photo-choices">
            {destinations.map((target) => (
              <li key={photoDestinationKey(target)}>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => onSelect(target)}
                >
                  {target.variantId
                    ? `${target.variantLabel}${target.sku ? ` · ${target.sku}` : ''}`
                    : 'Galería general'}{' '}
                  · {target.productName}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="admin-bulk-photo-choices">
            {choices.map((choice) => (
              <li key={choice.id}>
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const [record] = await loadAdminProductsByIds([choice.id])
                      if (!record) {
                        setError('El producto ya no está disponible.')
                        return
                      }
                      setDestinations(
                        photoDestinations(record, choice.brandName),
                      )
                    })
                  }
                >
                  {choice.name}
                  {choice.brandName ? ` · ${choice.brandName}` : ''}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  )
}
