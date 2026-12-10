/**
 * Reading a photo with the vision model (docs/Shopping_Plan.md §5.7): the proposal shapes the
 * server returns and which "Read this photo" actions a client offers. A proposal is only ever a
 * suggestion: nothing is written until the user reviews it and applies what they keep.
 */

import type { PhotoRole } from './attachments';

export type PhotoReadMode = 'items' | 'receipt' | 'shelf_tag';

export const PHOTO_READ_MODES: readonly PhotoReadMode[] = ['items', 'receipt', 'shelf_tag'];

export const PHOTO_READ_LABELS: Record<PhotoReadMode, string> = {
  items: 'Read list → items',
  receipt: 'Read receipt → prices',
  shelf_tag: 'Read shelf tag → price',
};

export interface ProposedItem {
  description: string;
  quantity?: number;
  unit?: string;
  category?: string;
}

export interface ProposedPrice {
  lineId: string;
  /** `[]` = a line on the task itself. */
  subtaskPath: string[];
  /** The list line's description. */
  description: string;
  /** What the receipt / tag said. */
  sourceText: string;
  quantity?: number;
  actualUnitPrice: number;
  currentActualUnitPrice?: number;
  /** 0..1, how closely the receipt text matched the line. */
  score: number;
}

export interface UnmatchedReceiptLine {
  text: string;
  price?: number;
  quantity?: number;
}

export interface ItemsProposal {
  mode: 'items';
  attachmentId: string;
  taskId: string;
  model: string;
  items: ProposedItem[];
}

export interface ReceiptProposal {
  mode: 'receipt';
  attachmentId: string;
  taskId: string;
  model: string;
  store?: string;
  total?: number;
  prices: ProposedPrice[];
  unmatched: UnmatchedReceiptLine[];
}

export interface ShelfTagProposal {
  mode: 'shelf_tag';
  attachmentId: string;
  taskId: string;
  model: string;
  product?: string;
  price?: number;
  /** e.g. "lb", "each" — what the price is per, as printed. */
  priceUnit?: string;
  /** Aisle / bay as printed, e.g. "Aisle 24 · Bay B4". A plain proposal field; not stored. */
  location?: string;
  /** The line the price would go on (the photo's own line, else the closest match). */
  prices: ProposedPrice[];
}

export type PhotoProposal = ItemsProposal | ReceiptProposal | ShelfTagProposal;

/** The read actions worth offering for a photo of this role, most likely first. */
export function photoReadModesFor(
  role: PhotoRole,
  access: { canEdit: boolean; canUpdateStatus: boolean }
): PhotoReadMode[] {
  const canItems = access.canEdit;
  const canPrices = access.canEdit || access.canUpdateStatus;
  const order: PhotoReadMode[] =
    role === 'receipt'
      ? ['receipt']
      : role === 'location' || role === 'purchased'
        ? ['shelf_tag']
        : role === 'reference' || role === 'general'
          ? ['items', 'shelf_tag']
          : [];
  return order.filter((mode) => (mode === 'items' ? canItems : canPrices));
}
