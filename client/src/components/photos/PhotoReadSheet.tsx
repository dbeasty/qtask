/**
 * Review sheet for "Read this photo" (docs/Shopping_Plan.md §5.7). The vision model's reading is
 * only a proposal: the user edits or un-ticks lines, and only what is still ticked is applied.
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { applyPhotoItems, applyPhotoPrices, readPhoto } from '../../api/photoVision';
import { PHOTO_READ_LABELS, type Attachment, type PhotoProposal, type PhotoReadMode, type Task } from '../../types';

interface Props {
  photo: Attachment;
  mode: PhotoReadMode;
  /** Where new items go: the node the panel shows. */
  subtaskPath: string[];
  onApplied: (task: Task) => void;
  onClose: () => void;
}

interface ItemRow {
  keep: boolean;
  description: string;
  quantity: string;
  unit: string;
  category?: string;
}

interface PriceRow {
  keep: boolean;
  lineId: string;
  subtaskPath: string[];
  description: string;
  sourceText: string;
  price: string;
  current?: number;
}

function money(value: number): string {
  return value.toFixed(2);
}

function parseNumber(text: string): number | undefined {
  const n = Number(text.replace(',', '.').trim());
  return text.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function PhotoReadSheet({ photo, mode, subtaskPath, onApplied, onClose }: Props) {
  const [proposal, setProposal] = useState<PhotoProposal | null>(null);
  const [items, setItems] = useState<ItemRow[]>([]);
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    readPhoto(photo._id, mode)
      .then((result) => {
        if (cancelled) return;
        setProposal(result);
        if (result.mode === 'items') {
          setItems(
            result.items.map((item) => ({
              keep: true,
              description: item.description,
              quantity: item.quantity !== undefined ? String(item.quantity) : '',
              unit: item.unit ?? '',
              category: item.category,
            }))
          );
        } else {
          setPrices(
            result.prices.map((price) => ({
              keep: true,
              lineId: price.lineId,
              subtaskPath: price.subtaskPath,
              description: price.description,
              sourceText: price.sourceText,
              price: money(price.actualUnitPrice),
              current: price.currentActualUnitPrice,
            }))
          );
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read the photo');
      });
    return () => {
      cancelled = true;
    };
  }, [photo._id, mode]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const keptItems = items.filter((row) => row.keep && row.description.trim());
  const keptPrices = prices.filter((row) => row.keep && parseNumber(row.price) !== undefined);
  const count = mode === 'items' ? keptItems.length : keptPrices.length;

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'items') {
        const result = await applyPhotoItems(photo._id, {
          subtaskPath,
          items: keptItems.map((row) => {
            const quantity = parseNumber(row.quantity);
            return {
              description: row.description.trim(),
              ...(quantity && quantity > 0 ? { quantity } : {}),
              ...(row.unit.trim() ? { unit: row.unit.trim() } : {}),
              ...(row.category ? { category: row.category } : {}),
            };
          }),
        });
        onApplied(result.task);
      } else {
        const result = await applyPhotoPrices(photo._id, {
          prices: keptPrices.map((row) => ({
            lineId: row.lineId,
            subtaskPath: row.subtaskPath,
            actualUnitPrice: parseNumber(row.price)!,
          })),
        });
        onApplied(result.task);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply');
    } finally {
      setBusy(false);
    }
  };

  const setItem = (index: number, patch: Partial<ItemRow>) =>
    setItems((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const setPrice = (index: number, patch: Partial<PriceRow>) =>
    setPrices((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return createPortal(
    <div className="auth-dialog-backdrop photo-read-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="auth-dialog auth-dialog-wide photo-read-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="photo-read-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="photo-read-title">{PHOTO_READ_LABELS[mode]}</h2>
        <p className="photo-read-hint">
          Suggestions from the photo — check them. Nothing changes until you apply.
        </p>

        {!proposal && !error && <p className="photo-read-loading" role="status">Reading the photo…</p>}

        {proposal?.mode === 'items' &&
          (items.length === 0 ? (
            <p className="photo-read-empty">No items could be read from this photo.</p>
          ) : (
            <ul className="photo-read-list">
              {items.map((row, index) => (
                <li key={index} className={row.keep ? undefined : 'photo-read-dropped'}>
                  <input
                    type="checkbox"
                    aria-label={`Keep ${row.description}`}
                    checked={row.keep}
                    onChange={(event) => setItem(index, { keep: event.target.checked })}
                  />
                  <input
                    type="text"
                    inputMode="decimal"
                    className="photo-read-qty"
                    aria-label="Quantity"
                    placeholder="1"
                    value={row.quantity}
                    onChange={(event) => setItem(index, { quantity: event.target.value })}
                  />
                  <input
                    type="text"
                    className="photo-read-unit"
                    aria-label="Unit"
                    placeholder="unit"
                    value={row.unit}
                    maxLength={32}
                    onChange={(event) => setItem(index, { unit: event.target.value })}
                  />
                  <input
                    type="text"
                    className="photo-read-description"
                    aria-label="Item"
                    value={row.description}
                    maxLength={500}
                    onChange={(event) => setItem(index, { description: event.target.value })}
                  />
                </li>
              ))}
            </ul>
          ))}

        {proposal && proposal.mode !== 'items' && (
          <>
            {proposal.mode === 'shelf_tag' && (
              <dl className="photo-read-tag">
                {proposal.product && (
                  <>
                    <dt>Product</dt>
                    <dd>{proposal.product}</dd>
                  </>
                )}
                {proposal.price !== undefined && (
                  <>
                    <dt>Price</dt>
                    <dd>
                      {money(proposal.price)}
                      {proposal.priceUnit ? ` / ${proposal.priceUnit}` : ''}
                    </dd>
                  </>
                )}
                {proposal.location && (
                  <>
                    <dt>Where</dt>
                    <dd>{proposal.location}</dd>
                  </>
                )}
              </dl>
            )}
            {proposal.mode === 'receipt' && (proposal.store || proposal.total !== undefined) && (
              <p className="photo-read-hint">
                {proposal.store}
                {proposal.store && proposal.total !== undefined ? ' · ' : ''}
                {proposal.total !== undefined ? `Total ${money(proposal.total)}` : ''}
              </p>
            )}
            {prices.length === 0 ? (
              <p className="photo-read-empty">
                {proposal.mode === 'receipt'
                  ? 'No receipt line matched a bought item on this list.'
                  : 'No item on this list matches this tag.'}
              </p>
            ) : (
              <ul className="photo-read-list">
                {prices.map((row, index) => (
                  <li key={row.lineId} className={row.keep ? undefined : 'photo-read-dropped'}>
                    <input
                      type="checkbox"
                      aria-label={`Use price for ${row.description}`}
                      checked={row.keep}
                      onChange={(event) => setPrice(index, { keep: event.target.checked })}
                    />
                    <span className="photo-read-line">
                      <strong>{row.description}</strong>
                      {row.sourceText && <span className="photo-read-source">“{row.sourceText}”</span>}
                      {row.current !== undefined && (
                        <span className="photo-read-source">now {money(row.current)}</span>
                      )}
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className="photo-read-price"
                      aria-label={`Price per unit for ${row.description}`}
                      value={row.price}
                      onChange={(event) => setPrice(index, { price: event.target.value })}
                    />
                  </li>
                ))}
              </ul>
            )}
            {proposal.mode === 'receipt' && proposal.unmatched.length > 0 && (
              <details className="photo-read-unmatched">
                <summary>Not on the list ({proposal.unmatched.length})</summary>
                <ul>
                  {proposal.unmatched.map((line, index) => (
                    <li key={index}>
                      {line.text}
                      {line.price !== undefined ? ` — ${money(line.price)}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}

        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}

        <div className="photo-read-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary-button" disabled={busy || !proposal || count === 0} onClick={() => void apply()}>
            {mode === 'items' ? `Add ${count} item${count === 1 ? '' : 's'}` : `Apply ${count} price${count === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
