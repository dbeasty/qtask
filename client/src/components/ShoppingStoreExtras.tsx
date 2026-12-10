/**
 * Shopping mode's store and grocery extras (docs/Shopping_Plan.md §5.6, §7 Phases 4 and 7):
 * "Where was it?", the walking-order editor, "you usually buy …" suggestions and usual items.
 */

import { useState, type DragEvent, type FormEvent } from 'react';
import type { CadenceSuggestion, MaterialLine, ShoppingStaple, Store, StoreLocation, StoreLocationInput } from '../types';
import { categoriesForOrdering, moveInOrder } from '../types';
import { PhotoCaptureButton } from './photos';

export interface WhereWasItProps {
  line: MaterialLine;
  store: Store;
  existing?: StoreLocation;
  taskId: string;
  subtaskPath?: string[];
  onSave: (input: StoreLocationInput) => Promise<void> | void;
  onSkip: () => void;
  onError: (message: string) => void;
}

/** One tap after check-off: aisle / section / bay / shelf photo — all optional, skippable. */
export function WhereWasItForm({ line, store, existing, taskId, subtaskPath, onSave, onSkip, onError }: WhereWasItProps) {
  const [aisle, setAisle] = useState(existing?.aisle ?? '');
  const [section, setSection] = useState(existing?.section ?? line.category ?? '');
  const [bay, setBay] = useState(existing?.bay ?? '');
  const [photoId, setPhotoId] = useState<string | undefined>(existing?.photoId);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!aisle.trim() && !section.trim() && !bay.trim() && !photoId) {
      onSkip();
      return;
    }
    setBusy(true);
    try {
      await onSave({
        item: line.description,
        aisle: aisle.trim() || null,
        section: section.trim() || null,
        bay: bay.trim() || null,
        ...(photoId ? { photoId } : {}),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="shopping-item-inline shopping-where-form" onSubmit={(event) => void submit(event)}>
      <p className="shopping-where-title">Where was <strong>{line.description}</strong> at {store.name}?</p>
      <label>
        <span>Aisle</span>
        <input value={aisle} autoFocus inputMode="text" onChange={(event) => setAisle(event.target.value)} />
      </label>
      <label>
        <span>Section</span>
        <input value={section} onChange={(event) => setSection(event.target.value)} />
      </label>
      <label>
        <span>Bay / shelf</span>
        <input value={bay} onChange={(event) => setBay(event.target.value)} />
      </label>
      <PhotoCaptureButton
        taskId={taskId}
        role="location"
        className="secondary-button"
        subtaskPath={subtaskPath}
        materialLineId={line._id}
        label={photoId ? 'Shelf photo ✓' : 'Shelf photo'}
        disabled={busy}
        onUploaded={(photo) => setPhotoId(photo._id)}
        onError={onError}
      />
      <button type="submit" className="primary-button" disabled={busy}>
        Save
      </button>
      <button type="button" className="secondary-button" disabled={busy} onClick={onSkip}>
        Skip
      </button>
    </form>
  );
}

export interface WalkingOrderEditorProps {
  store: Store;
  /** Categories on the list, so ones the store has not learned yet can be placed too. */
  listCategories: Array<string | undefined>;
  onSave: (order: string[] | null) => Promise<void> | void;
  onClose: () => void;
}

/** Drag (or ↑/↓) the store's categories into the order you walk them. */
export function WalkingOrderEditor({ store, listCategories, onSave, onClose }: WalkingOrderEditorProps) {
  const [order, setOrder] = useState(() => categoriesForOrdering(store.categoryOrder, listCategories));
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (next: string[] | null) => {
    setBusy(true);
    try {
      await onSave(next);
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (event: DragEvent, index: number) => {
    event.preventDefault();
    if (dragIndex !== null) setOrder((current) => moveInOrder(current, dragIndex, index));
    setDragIndex(null);
  };

  return (
    <div className="shopping-walk-editor" role="group" aria-label={`Walking order at ${store.name}`}>
      <p className="muted">
        {store.categoryOrderManual
          ? 'Sorted by hand.'
          : store.tripCount > 0
            ? `Learned from ${store.tripCount} trip${store.tripCount === 1 ? '' : 's'}.`
            : 'Not learned yet: finish a trip here, or sort it now.'}{' '}
        Drag categories into the order you walk the store.
      </p>
      {order.length === 0 ? (
        <p className="muted">No categories yet.</p>
      ) : (
        <ol className="shopping-walk-list">
          {order.map((category, index) => (
            <li
              key={category}
              draggable
              className={dragIndex === index ? 'dragging' : undefined}
              onDragStart={() => setDragIndex(index)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => onDrop(event, index)}
              onDragEnd={() => setDragIndex(null)}
            >
              <span className="shopping-walk-handle" aria-hidden="true">⠿</span>
              <span className="shopping-walk-name">{category}</span>
              <button
                type="button"
                aria-label={`Move ${category} up`}
                disabled={index === 0}
                onClick={() => setOrder((current) => moveInOrder(current, index, index - 1))}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Move ${category} down`}
                disabled={index === order.length - 1}
                onClick={() => setOrder((current) => moveInOrder(current, index, index + 1))}
              >
                ↓
              </button>
            </li>
          ))}
        </ol>
      )}
      <div className="shopping-walk-actions">
        <button type="button" className="primary-button" disabled={busy || order.length === 0} onClick={() => void save(order)}>
          Save order
        </button>
        {store.categoryOrderManual && (
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void save(null)}>
            Use learned order
          </button>
        )}
        <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

export interface SuggestionsPanelProps {
  suggestions: CadenceSuggestion[];
  onAdd: (suggestion: CadenceSuggestion) => void;
  onDismiss: (suggestion: CadenceSuggestion) => void;
}

/** "You usually buy milk every ~7 days, last bought 9 days ago" — add or dismiss. */
export function SuggestionsPanel({ suggestions, onAdd, onDismiss }: SuggestionsPanelProps) {
  if (suggestions.length === 0) return null;
  return (
    <section className="shopping-suggestions" aria-label="Suggestions">
      <h4 className="shopping-group-title">Due again?</h4>
      <ul>
        {suggestions.map((suggestion) => (
          <li key={suggestion.itemKey}>
            <span className="shopping-suggestion-text">
              <strong>{suggestion.description}</strong>
              <span className="shopping-item-meta">{suggestion.message}</span>
            </span>
            <button type="button" className="primary-button" onClick={() => onAdd(suggestion)}>
              Add
            </button>
            <button
              type="button"
              className="secondary-button"
              aria-label={`Dismiss ${suggestion.description}`}
              onClick={() => onDismiss(suggestion)}
            >
              Not now
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface StaplesPanelProps {
  staples: ShoppingStaple[];
  /** Items still needed on the list, to save as the usual items. */
  neededLines: MaterialLine[];
  /** Descriptions (normalised) already needed: those staples are shown as on the list. */
  onList: ReadonlySet<string>;
  canEdit: boolean;
  busy: boolean;
  onAdd: (ids?: string[]) => void;
  onSave: (staples: Array<Omit<ShoppingStaple, '_id'> & { _id?: string }>) => void;
}

/** A list's usual items: one tap to re-add all or some; editors keep the list up to date. */
export function StaplesPanel({ staples, neededLines, onList, canEdit, busy, onAdd, onSave }: StaplesPanelProps) {
  const [open, setOpen] = useState(false);
  const [unselected, setUnselected] = useState<Set<string>>(new Set());
  if (!canEdit && staples.length === 0) return null;
  const missing = staples.filter((staple) => !onList.has(staple.description.trim().toLowerCase().replace(/\s+/g, ' ')));
  const selected = missing.filter((staple) => !unselected.has(staple._id));

  const saveFromList = () => {
    const byKey = new Map(staples.map((staple) => [staple.description.toLowerCase(), staple]));
    for (const line of neededLines) {
      const key = line.description.toLowerCase();
      if (byKey.has(key)) continue;
      byKey.set(key, {
        _id: '',
        description: line.description,
        quantity: line.quantity || 1,
        ...(line.unit ? { unit: line.unit } : {}),
        ...(line.category ? { category: line.category } : {}),
        ...(line.store ? { store: line.store } : {}),
      });
    }
    onSave([...byKey.values()].map(({ _id, ...rest }) => (_id ? { _id, ...rest } : rest)));
  };

  return (
    <section className="shopping-staples" aria-label="Usual items">
      <div className="shopping-staples-bar">
        <button type="button" className="shopping-cart-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <span className={`project-toolbar-chevron${open ? ' expanded' : ''}`} aria-hidden="true">
            ›
          </span>
          Usual items ({staples.length})
        </button>
        {canEdit && missing.length > 0 && (
          <button type="button" className="secondary-button" disabled={busy} onClick={() => onAdd()}>
            Add all {missing.length}
          </button>
        )}
      </div>
      {open && (
        <div className="shopping-staples-body">
          {staples.length === 0 ? (
            <p className="muted">No usual items yet. Save what is on the list now to re-add it next time with one tap.</p>
          ) : (
            <ul>
              {staples.map((staple) => {
                const already = !missing.includes(staple);
                return (
                  <li key={staple._id}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={already || !canEdit}
                        checked={!already && !unselected.has(staple._id)}
                        onChange={(event) =>
                          setUnselected((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.delete(staple._id);
                            else next.add(staple._id);
                            return next;
                          })
                        }
                      />
                      <span>
                        {staple.quantity !== 1 || staple.unit ? `${staple.quantity}${staple.unit ? ` ${staple.unit}` : ' ×'} ` : ''}
                        {staple.description}
                        {already && <span className="shopping-item-meta"> · on the list</span>}
                      </span>
                    </label>
                    {canEdit && (
                      <button
                        type="button"
                        className="shopping-staple-remove"
                        aria-label={`Remove ${staple.description} from usual items`}
                        disabled={busy}
                        onClick={() => onSave(staples.filter((other) => other._id !== staple._id))}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {canEdit && (
            <div className="shopping-walk-actions">
              {selected.length > 0 && (
                <button
                  type="button"
                  className="primary-button"
                  disabled={busy}
                  onClick={() => onAdd(selected.map((staple) => staple._id))}
                >
                  Add {selected.length} selected
                </button>
              )}
              {neededLines.length > 0 && (
                <button type="button" className="secondary-button" disabled={busy} onClick={saveFromList}>
                  Save list as usual items
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

