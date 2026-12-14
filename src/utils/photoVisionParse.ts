/**
 * Parsing the vision model's answers and matching receipt lines to a list (docs/Shopping_Plan.md
 * §5.7). Pure functions, so they are tested without a model.
 *
 * Parsing is strict about shape — the answer must be one JSON object with the expected array —
 * and forgiving about values: prices may come as "$3.49" or "3,49", quantities as "2", and
 * entries that make no sense are dropped instead of failing the whole read.
 */

import { MATERIAL_TEXT_LIMITS } from './materialLine.js';
import { normalizeUnit } from './shoppingParse.js';

export class VisionParseError extends Error {
  constructor(message = 'The vision model returned an unreadable answer') {
    super(message);
    this.name = 'VisionParseError';
  }
}

/** Caps on what one photo can propose, so a confused model cannot flood the review sheet. */
export const MAX_PROPOSED_ITEMS = 100;
export const MAX_RECEIPT_LINES = 150;

/** The single JSON object in the model's answer (models wrap JSON in prose or code fences). */
export function extractJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new VisionParseError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    throw new VisionParseError();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new VisionParseError();
  return parsed as Record<string, unknown>;
}

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
}

/** A non-negative finite number from 3.49, "3.49", "$3.49", "3,49 €"; undefined otherwise. */
export function parseAmount(value: unknown): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const cleaned = value.replace(/[^\d.,-]/g, '');
    if (!/\d/.test(cleaned)) return undefined;
    // "1,234.56" → 1234.56; "3,49" → 3.49
    const normalized = /,\d{1,2}$/.test(cleaned) && !cleaned.includes('.')
      ? cleaned.replace(',', '.')
      : cleaned.replace(/,/g, '');
    n = Number(normalized);
  } else {
    return undefined;
  }
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return undefined;
  return Math.round(n * 100) / 100;
}

function parseQuantity(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value.replace(',', '.').trim()) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > 100_000) return undefined;
  return n;
}

function arrayField(obj: Record<string, unknown>, ...names: string[]): unknown[] {
  for (const name of names) {
    if (Array.isArray(obj[name])) return obj[name] as unknown[];
  }
  throw new VisionParseError();
}

export interface ParsedItem {
  description: string;
  quantity?: number;
  unit?: string;
}

/** `{"items":[{"description","quantity","unit"}]}` — a handwritten list, whiteboard or guide. */
export function parseItemsAnswer(text: string): ParsedItem[] {
  const obj = extractJsonObject(text);
  const out: ParsedItem[] = [];
  const seen = new Set<string>();
  for (const entry of arrayField(obj, 'items')) {
    const raw = typeof entry === 'string' ? { description: entry } : entry;
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const description = cleanString(item.description ?? item.name ?? item.item, MATERIAL_TEXT_LIMITS.description);
    if (!description) continue;
    const key = description.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed: ParsedItem = { description };
    const quantity = parseQuantity(item.quantity ?? item.qty);
    if (quantity !== undefined) parsed.quantity = quantity;
    const unitText = cleanString(item.unit, MATERIAL_TEXT_LIMITS.unit);
    if (unitText) parsed.unit = normalizeUnit(unitText) ?? unitText;
    out.push(parsed);
    if (out.length >= MAX_PROPOSED_ITEMS) break;
  }
  return out;
}

export interface ParsedReceiptLine {
  text: string;
  quantity?: number;
  /** Price per unit when printed, else the line total divided by quantity. */
  unitPrice?: number;
  /** Line total as printed. */
  price?: number;
}

export interface ParsedReceipt {
  store?: string;
  total?: number;
  lines: ParsedReceiptLine[];
}

const NOT_AN_ITEM = /^(sub\s*total|total|tax|vat|gst|hst|change|cash|visa|mastercard|amex|debit|credit|balance|tender|discount total|savings|you saved)\b/i;

/** `{"store","total","lines":[{"text","quantity","unitPrice","price"}]}`. */
export function parseReceiptAnswer(text: string): ParsedReceipt {
  const obj = extractJsonObject(text);
  const lines: ParsedReceiptLine[] = [];
  for (const entry of arrayField(obj, 'lines', 'items')) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const lineText = cleanString(raw.text ?? raw.description ?? raw.name, MATERIAL_TEXT_LIMITS.description);
    if (!lineText || NOT_AN_ITEM.test(lineText)) continue;
    const line: ParsedReceiptLine = { text: lineText };
    const quantity = parseQuantity(raw.quantity ?? raw.qty);
    if (quantity !== undefined) line.quantity = quantity;
    const price = parseAmount(raw.price ?? raw.total ?? raw.amount);
    if (price !== undefined) line.price = price;
    const unitPrice = parseAmount(raw.unitPrice ?? raw.unit_price);
    if (unitPrice !== undefined) line.unitPrice = unitPrice;
    else if (price !== undefined) line.unitPrice = Math.round((price / (quantity ?? 1)) * 100) / 100;
    if (line.unitPrice === undefined) continue;
    lines.push(line);
    if (lines.length >= MAX_RECEIPT_LINES) break;
  }
  const receipt: ParsedReceipt = { lines };
  const store = cleanString(obj.store, MATERIAL_TEXT_LIMITS.store);
  if (store) receipt.store = store;
  const total = parseAmount(obj.total);
  if (total !== undefined) receipt.total = total;
  return receipt;
}

export interface ParsedShelfTag {
  product?: string;
  price?: number;
  priceUnit?: string;
  location?: string;
}

/** `{"product","price","unit","aisle","bay"}`. A tag with neither product nor price is unreadable. */
export function parseShelfTagAnswer(text: string): ParsedShelfTag {
  const obj = extractJsonObject(text);
  const tag: ParsedShelfTag = {};
  const product = cleanString(obj.product ?? obj.description ?? obj.name, MATERIAL_TEXT_LIMITS.description);
  if (product) tag.product = product;
  const price = parseAmount(obj.price);
  if (price !== undefined) tag.price = price;
  const priceUnit = cleanString(obj.unit, MATERIAL_TEXT_LIMITS.unit);
  if (priceUnit) tag.priceUnit = priceUnit;
  const aisle = cleanString(obj.aisle, 40);
  const bay = cleanString(obj.bay ?? obj.section, 40);
  const location = [
    aisle ? (/^aisle\b/i.test(aisle) ? aisle : `Aisle ${aisle}`) : undefined,
    bay ? (/^(bay|section)\b/i.test(bay) ? bay : `Bay ${bay}`) : undefined,
  ].filter(Boolean).join(' · ');
  if (location) tag.location = location;
  if (tag.product === undefined && tag.price === undefined) throw new VisionParseError();
  return tag;
}

// ---------------------------------------------------------------------------------------------
// Matching receipt text to list lines.

/** Receipt shorthand worth expanding before comparing. */
const ABBREVIATIONS: Record<string, string> = {
  grk: 'greek', yog: 'yogurt', yogrt: 'yogurt', ygrt: 'yogurt', org: 'organic', bnls: 'boneless',
  sknls: 'skinless', chkn: 'chicken', chk: 'chicken', brst: 'breast', bnna: 'banana', bnn: 'banana',
  tom: 'tomato', tmto: 'tomato', ptato: 'potato', pot: 'potato', lg: 'large', sm: 'small',
  med: 'medium', wht: 'white', whl: 'whole', wh: 'whole', mlk: 'milk', choc: 'chocolate',
  vgtbl: 'vegetable', veg: 'vegetable', crm: 'cream', chs: 'cheese', bttr: 'butter', brd: 'bread',
  ckn: 'chicken', grnd: 'ground', bf: 'beef', ppr: 'paper', twl: 'towel', twls: 'towels',
  shngl: 'shingle', shngls: 'shingles', galv: 'galvanized', rfg: 'roofing', nls: 'nails',
};

/** Words that say nothing about which item it is. */
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'with', 'for', 'pk', 'ea', 'each', 'ct', 'x']);

/** Lower-case words, punctuation and sizes ("500g", "2%") dropped, shorthand expanded, plurals folded. */
export function normalizeForMatch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !/\d/.test(word))
    .map((word) => ABBREVIATIONS[word] ?? word)
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith('es') && !word.endsWith('ses') ? word.slice(0, -2) : word))
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
}

function bigrams(text: string): string[] {
  const s = ` ${text} `;
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

function dice(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  let shared = 0;
  for (const y of b) {
    const n = counts.get(y) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(y, n - 1);
    }
  }
  return (2 * shared) / (a.length + b.length);
}

/** Two words are the same when equal or one is a 3+ letter prefix of the other ("yog" / "yogurt"). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && long.startsWith(short);
}

/**
 * How alike a receipt line and a list line are, 0..1: the better of word overlap (with prefix
 * matches for receipt truncation) and character-bigram overlap of the normalised text.
 */
export function matchScore(receiptText: string, lineText: string): number {
  const a = normalizeForMatch(receiptText);
  const b = normalizeForMatch(lineText);
  if (a.length === 0 || b.length === 0) return 0;
  let shared = 0;
  const used = new Set<number>();
  for (const word of a) {
    const index = b.findIndex((other, i) => !used.has(i) && sameWord(word, other));
    if (index >= 0) {
      used.add(index);
      shared++;
    }
  }
  const words = (2 * shared) / (a.length + b.length);
  const chars = dice(bigrams(a.join(' ')), bigrams(b.join(' ')));
  return Math.round(Math.max(words, chars) * 100) / 100;
}

/** Below this, a receipt line is reported as unmatched rather than guessed. */
export const MATCH_THRESHOLD = 0.5;

export interface MatchCandidate {
  lineId: string;
  subtaskPath: string[];
  description: string;
  actualUnitPrice?: number;
  /** How many of the unit the list line is for (12 eggs, 1.5 kg). */
  quantity?: number;
}

/**
 * What was paid per unit *of the list line*. A receipt prints one carton of eggs at 2.95 where
 * the list says 12 eggs, and the list multiplies by its own quantity, so a single receipt line
 * is spread over it. A receipt that counts for itself (quantity above 1, its own unit price, or
 * the same line printed several times) is already per unit.
 */
export function paidPerUnit(line: ParsedReceiptLine, listQuantity: number | undefined, receipt: ParsedReceiptLine[]): number | undefined {
  const counted =
    (line.quantity !== undefined && line.quantity > 1) ||
    (line.unitPrice !== undefined && line.price !== undefined && line.unitPrice !== line.price) ||
    receipt.filter((other) => other.text === line.text).length > 1;
  if (counted || line.price === undefined || !listQuantity || listQuantity <= 0) return line.unitPrice;
  return Math.round((line.price / listQuantity) * 10_000) / 10_000;
}

export interface ReceiptMatch<L extends ParsedReceiptLine = ParsedReceiptLine> {
  line: MatchCandidate;
  receipt: L;
  score: number;
}

/**
 * Pairs receipt lines with list lines, best pairs first, each used at most once. Receipt lines
 * left over (or below the threshold) are returned as unmatched.
 */
export function matchReceiptLines<L extends ParsedReceiptLine>(
  receipt: L[],
  candidates: MatchCandidate[],
  threshold = MATCH_THRESHOLD
): { matches: Array<ReceiptMatch<L>>; unmatched: L[] } {
  const pairs: Array<{ r: number; c: number; score: number }> = [];
  receipt.forEach((line, r) => {
    candidates.forEach((candidate, c) => {
      const score = matchScore(line.text, candidate.description);
      if (score >= threshold) pairs.push({ r, c, score });
    });
  });
  pairs.sort((x, y) => y.score - x.score || x.r - y.r || x.c - y.c);
  const usedReceipt = new Set<number>();
  const usedCandidate = new Set<number>();
  const matches: Array<ReceiptMatch<L>> = [];
  for (const pair of pairs) {
    if (usedReceipt.has(pair.r) || usedCandidate.has(pair.c)) continue;
    usedReceipt.add(pair.r);
    usedCandidate.add(pair.c);
    matches.push({ line: candidates[pair.c]!, receipt: receipt[pair.r]!, score: pair.score });
  }
  matches.sort((x, y) => receipt.indexOf(x.receipt) - receipt.indexOf(y.receipt));
  return { matches, unmatched: receipt.filter((_, r) => !usedReceipt.has(r)) };
}
