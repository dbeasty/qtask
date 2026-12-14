/**
 * Reading task photos with the local vision model (docs/Shopping_Plan.md §5.7):
 *
 *   - `items`     a handwritten list, whiteboard or guide page → proposed lines
 *   - `receipt`   a receipt → `actualUnitPrice` for the list's purchased lines, plus what didn't match
 *   - `shelf_tag` a shelf label → price (and aisle / bay as plain text)
 *
 * Reading only ever returns a proposal. Nothing is written until the user has reviewed it and
 * sends back what they kept to `apply*`, which writes through the per-item service methods
 * (`taskService.addMaterial` / `updateMaterial`), so role rules and the per-item save lock apply
 * exactly as for typing it in. Same request / parse / error pattern as feedbackVisionService.ts,
 * with an `llmMetrics` call type per kind of read.
 */

import { config } from '../config/index.js';
import type { AttachmentDoc, TaskDoc } from '../data/documents.js';
import { roleAtLeast, type ProjectRole } from '../types/project.js';
import { HttpError } from '../utils/httpError.js';
import { lineStatus } from '../utils/materialLine.js';
import {
  matchReceiptLines,
  matchScore,
  paidPerUnit,
  MATCH_THRESHOLD,
  parseItemsAnswer,
  parseReceiptAnswer,
  parseShelfTagAnswer,
  VisionParseError,
  type MatchCandidate,
} from '../utils/photoVisionParse.js';
import { categoryFor } from '../utils/shoppingCategory.js';
import { attachmentDocs } from './attachmentCascade.js';
import { createLlmCallTracker, type LlmCallType, type OllamaTimingFields } from './llmMetrics.js';
import { getObjectStorage } from './storage/index.js';
import { taskService } from './taskService.js';

export const PHOTO_READ_MODES = ['items', 'receipt', 'shelf_tag'] as const;
export type PhotoReadMode = (typeof PHOTO_READ_MODES)[number];

export function isPhotoReadMode(value: unknown): value is PhotoReadMode {
  return typeof value === 'string' && (PHOTO_READ_MODES as readonly string[]).includes(value);
}

/** `PHOTO_VISION_ENABLED=false` turns photo reading off (read at call time, like the health flags). */
export function isPhotoVisionEnabled(): boolean {
  return process.env.PHOTO_VISION_ENABLED !== 'false';
}

function visionTimeoutMs(): number {
  const raw = Number.parseInt(process.env.PHOTO_VISION_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 90_000;
}

export const PHOTO_VISION_UNAVAILABLE = 'Reading photos is unavailable right now. Please try again later.';
export const PHOTO_VISION_DISABLED = 'Reading photos is turned off on this server.';

/** Who may read a photo in each mode: the same role that may apply the result. */
const MODE_ROLE: Record<PhotoReadMode, ProjectRole> = {
  items: 'editor',
  receipt: 'executor',
  shelf_tag: 'executor',
};

const CALL_TYPES: Record<PhotoReadMode, LlmCallType> = {
  items: 'photo_items',
  receipt: 'photo_receipt',
  shelf_tag: 'photo_shelf_tag',
};

const PROMPTS: Record<PhotoReadMode, string> = {
  items: `This photo shows a shopping list, a whiteboard, a note, or a page listing materials.
Read every item written on it. Do not invent items that are not written.
Return ONLY valid JSON with this shape:
{"items": [{"description": string, "quantity": number, "unit": string}]}
quantity and unit are optional: include them only when written (e.g. "2 kg apples" → quantity 2, unit "kg").
If nothing is readable, return {"items": []}.`,
  receipt: `This photo shows a shop receipt. Read each purchased line.
Return ONLY valid JSON with this shape:
{"store": string, "total": number, "lines": [{"text": string, "quantity": number, "unitPrice": number, "price": number}]}
text is the item text exactly as printed. price is the line total; unitPrice the price per item when printed.
Leave out tax, totals, payments and change. Numbers without currency symbols.
If nothing is readable, return {"lines": []}.`,
  shelf_tag: `This photo shows a shelf price label in a store.
Return ONLY valid JSON with this shape:
{"product": string, "price": number, "unit": string, "aisle": string, "bay": string}
price is the shelf price as a number without currency symbol; unit is what it is per ("each", "lb", "kg") if printed.
aisle and bay only when printed on the label. Omit any field you cannot read.`,
};

export class PhotoVisionError extends HttpError {
  constructor(statusCode: number, message: string) {
    super(statusCode, message);
    this.name = 'PhotoVisionError';
  }
}

/** The raw text answer of the vision model for one image and prompt. */
export type PhotoVisionModel = (input: {
  image: Buffer;
  contentType: string;
  prompt: string;
  mode: PhotoReadMode;
  userId: string;
  taskId: string;
}) => Promise<{ text: string; model: string }>;

/** Calls Ollama's chat API with the configured vision model; 503 on anything but an answer. */
export const ollamaPhotoVisionModel: PhotoVisionModel = async ({ image, prompt, mode, userId, taskId }) => {
  const model = config.ollama.visionModel;
  const tracker = createLlmCallTracker({ callType: CALL_TYPES[mode], source: 'photo_vision', model, userId, taskId });
  const body = {
    model,
    stream: false,
    format: 'json',
    messages: [{ role: 'user', content: prompt, images: [image.toString('base64')] }],
  };

  let response: Response;
  try {
    response = await fetch(`${config.ollama.visionBaseUrl.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(visionTimeoutMs()),
    });
  } catch (error) {
    tracker.fail(error);
    throw new PhotoVisionError(503, PHOTO_VISION_UNAVAILABLE);
  }
  if (!response.ok) {
    tracker.fail(new Error(`HTTP ${response.status}`), response.status);
    throw new PhotoVisionError(503, PHOTO_VISION_UNAVAILABLE);
  }
  let payload: { message?: { content?: string } } & OllamaTimingFields;
  try {
    payload = (await response.json()) as typeof payload;
  } catch (error) {
    tracker.fail(error, response.status);
    throw new PhotoVisionError(503, PHOTO_VISION_UNAVAILABLE);
  }
  tracker.complete(response.status, payload);
  const text = payload.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    throw new PhotoVisionError(502, 'The vision model returned an empty answer');
  }
  return { text, model };
};

let modelOverride: PhotoVisionModel | null = null;

export function setPhotoVisionModelForTests(model: PhotoVisionModel | null): void {
  modelOverride = model;
}

// ---------------------------------------------------------------------------------------------
// Proposal shapes (mirrored for clients in shared/src/photoVision.ts).

export interface ProposedItem {
  description: string;
  quantity?: number;
  unit?: string;
  category?: string;
}

export interface ProposedPrice {
  lineId: string;
  subtaskPath: string[];
  description: string;
  sourceText: string;
  quantity?: number;
  actualUnitPrice: number;
  currentActualUnitPrice?: number;
  score: number;
}

interface ProposalBase {
  attachmentId: string;
  taskId: string;
  model: string;
}

export type PhotoProposal =
  | (ProposalBase & { mode: 'items'; items: ProposedItem[] })
  | (ProposalBase & {
      mode: 'receipt';
      store?: string;
      total?: number;
      prices: ProposedPrice[];
      unmatched: Array<{ text: string; price?: number; quantity?: number }>;
    })
  | (ProposalBase & {
      mode: 'shelf_tag';
      product?: string;
      price?: number;
      priceUnit?: string;
      location?: string;
      prices: ProposedPrice[];
    });

type Line = Record<string, unknown>;

/** Every material line of the task and its subtasks, with the path to its owner. */
function linesOf(task: TaskDoc, keep: (line: Line) => boolean): MatchCandidate[] {
  const out: MatchCandidate[] = [];
  const walk = (node: Record<string, unknown>, path: string[]) => {
    for (const line of Array.isArray(node.materials) ? (node.materials as Line[]) : []) {
      if (!keep(line)) continue;
      const actual = Number(line.actualUnitPrice);
      out.push({
        lineId: String(line._id),
        subtaskPath: path,
        description: String(line.description ?? ''),
        ...(Number(line.quantity) > 0 ? { quantity: Number(line.quantity) } : {}),
        ...(line.actualUnitPrice != null && Number.isFinite(actual) ? { actualUnitPrice: actual } : {}),
      });
    }
    for (const child of Array.isArray(node.subtasks) ? (node.subtasks as Array<Record<string, unknown>>) : []) {
      walk(child, [...path, String(child._id)]);
    }
  };
  walk(task as unknown as Record<string, unknown>, []);
  return out;
}

export interface ReadPhotoOptions {
  /** The list to propose for / match against; defaults to the photo's own task. */
  taskId?: string;
}

export class PhotoVisionService {
  /** The photo, after checking the caller can see it (404 otherwise). */
  private async loadAttachment(userId: string, attachmentId: string): Promise<AttachmentDoc> {
    const doc = await attachmentDocs().findById(attachmentId);
    if (!doc) throw new HttpError(404, 'Photo not found');
    await taskService.assertTaskAccess(userId, doc.taskId, 'viewer');
    return doc;
  }

  /** The target list, with the role the mode needs (403 below it). */
  private async loadTarget(userId: string, taskId: string, minRole: ProjectRole) {
    const { task, role } = await taskService.assertTaskAccess(userId, taskId, 'viewer');
    if (!roleAtLeast(role, minRole)) {
      throw new HttpError(403, minRole === 'editor' ? 'Only editors can add items to this list' : 'You cannot record prices on this list');
    }
    return task;
  }

  /** Runs the vision model over the photo and returns a proposal. Writes nothing. */
  async read(userId: string, attachmentId: string, mode: PhotoReadMode, options: ReadPhotoOptions = {}): Promise<PhotoProposal> {
    const attachment = await this.loadAttachment(userId, attachmentId);
    const taskId = options.taskId ?? attachment.taskId;
    const task = await this.loadTarget(userId, taskId, MODE_ROLE[mode]);
    if (!isPhotoVisionEnabled()) throw new PhotoVisionError(503, PHOTO_VISION_DISABLED);

    const stored = await getObjectStorage().get(attachment.storageKey);
    if (!stored) throw new HttpError(404, 'Photo bytes not found');

    const { text, model } = await (modelOverride ?? ollamaPhotoVisionModel)({
      image: stored.body,
      contentType: stored.contentType,
      prompt: PROMPTS[mode],
      mode,
      userId,
      taskId,
    });

    try {
      const base = { attachmentId: String(attachment._id), taskId, model };
      if (mode === 'items') {
        const items = parseItemsAnswer(text).map((item): ProposedItem => {
          const category = categoryFor(item.description);
          return { ...item, ...(category ? { category } : {}) };
        });
        return { ...base, mode, items };
      }
      if (mode === 'receipt') {
        const receipt = parseReceiptAnswer(text);
        const purchased = linesOf(task, (line) => lineStatus(line) === 'purchased');
        const { matches, unmatched } = matchReceiptLines(receipt.lines, purchased);
        return {
          ...base,
          mode,
          ...(receipt.store ? { store: receipt.store } : {}),
          ...(receipt.total !== undefined ? { total: receipt.total } : {}),
          prices: matches.map(({ line, receipt: r, score }) => ({
            lineId: line.lineId,
            subtaskPath: line.subtaskPath,
            description: line.description,
            sourceText: r.text,
            ...(r.quantity !== undefined ? { quantity: r.quantity } : {}),
            actualUnitPrice: paidPerUnit(r, line.quantity, receipt.lines)!,
            ...(line.actualUnitPrice !== undefined ? { currentActualUnitPrice: line.actualUnitPrice } : {}),
            score,
          })),
          unmatched: unmatched.map((r) => ({
            text: r.text,
            ...(r.price !== undefined ? { price: r.price } : {}),
            ...(r.quantity !== undefined ? { quantity: r.quantity } : {}),
          })),
        };
      }
      const tag = parseShelfTagAnswer(text);
      return { ...base, mode, ...tag, prices: this.shelfTagTarget(task, attachment, tag) };
    } catch (error) {
      if (error instanceof VisionParseError) throw new PhotoVisionError(502, error.message);
      throw error;
    }
  }

  /** The line a shelf-tag price goes on: the photo's own line, else the closest open line. */
  private shelfTagTarget(
    task: TaskDoc,
    attachment: AttachmentDoc,
    tag: { product?: string; price?: number }
  ): ProposedPrice[] {
    if (tag.price === undefined) return [];
    const lines = linesOf(task, (line) => lineStatus(line) === 'needed' || lineStatus(line) === 'purchased');
    let best: { line: MatchCandidate; score: number } | undefined;
    if (attachment.taskId === String(task._id) && attachment.materialLineId) {
      const own = lines.find((line) => line.lineId === attachment.materialLineId);
      if (own) best = { line: own, score: 1 };
    }
    if (!best && tag.product) {
      for (const line of lines) {
        const score = matchScore(tag.product, line.description);
        if (score >= MATCH_THRESHOLD && (!best || score > best.score)) best = { line, score };
      }
    }
    if (!best) return [];
    return [
      {
        lineId: best.line.lineId,
        subtaskPath: best.line.subtaskPath,
        description: best.line.description,
        sourceText: tag.product ?? '',
        actualUnitPrice: tag.price,
        ...(best.line.actualUnitPrice !== undefined ? { currentActualUnitPrice: best.line.actualUnitPrice } : {}),
        score: best.score,
      },
    ];
  }

  /**
   * Adds the items the user kept, one per-item write each (editor). Checked up front so a
   * viewer's apply writes nothing; returns the list after the last write.
   */
  async applyItems(
    userId: string,
    attachmentId: string,
    input: { taskId?: string; subtaskPath?: string[]; items: ProposedItem[] }
  ) {
    const attachment = await this.loadAttachment(userId, attachmentId);
    const taskId = input.taskId ?? attachment.taskId;
    const task = await this.loadTarget(userId, taskId, 'editor');
    const subtaskPath = input.subtaskPath ?? [];
    taskService.assertSubtaskPathExists(task as never, subtaskPath);
    let latest: unknown = null;
    for (const item of input.items) {
      const category = categoryFor(item.description, item.category);
      const result = await taskService.addMaterial(userId, taskId, subtaskPath, {
        description: item.description.trim(),
        quantity: item.quantity ?? 1,
        unitPrice: 0,
        ...(item.unit ? { unit: item.unit } : {}),
        ...(category ? { category } : {}),
      });
      if (!result) throw new HttpError(404, 'Task not found');
      latest = result.task;
    }
    return { task: latest, added: input.items.length };
  }

  /** Records the prices the user kept as `actualUnitPrice` (executor or better). */
  async applyPrices(
    userId: string,
    attachmentId: string,
    input: { taskId?: string; prices: Array<{ lineId: string; subtaskPath?: string[]; actualUnitPrice: number }> }
  ) {
    const attachment = await this.loadAttachment(userId, attachmentId);
    const taskId = input.taskId ?? attachment.taskId;
    const task = await this.loadTarget(userId, taskId, 'executor');
    const known = new Set(linesOf(task, () => true).map((line) => `${line.subtaskPath.join(',')}|${line.lineId}`));
    for (const price of input.prices) {
      if (!known.has(`${(price.subtaskPath ?? []).join(',')}|${price.lineId}`)) {
        throw new HttpError(404, 'Material line not found');
      }
    }
    let latest: unknown = null;
    for (const price of input.prices) {
      const result = await taskService.updateMaterial(userId, taskId, price.subtaskPath ?? [], price.lineId, {
        actualUnitPrice: price.actualUnitPrice,
      });
      if (!result) throw new HttpError(404, 'Task not found');
      latest = result.task;
    }
    return { task: latest, updated: input.prices.length };
  }
}

export const photoVisionService = new PhotoVisionService();
