/**
 * Server copy of the quick-add parser in shared/src/shopping.ts (the server cannot import
 * `shared/`, its rootDir is `src/`). Keep the two in step: same units, same rules.
 * See docs/Shopping_Plan.md §5.1 and §6.
 */

export interface ParsedShoppingItem {
  description: string;
  quantity: number;
  unit?: string;
}

/** Units the parser recognises, mapped to the spelling we store. */
const UNIT_ALIASES: Record<string, string> = {
  pc: 'pcs', pcs: 'pcs', piece: 'pcs', pieces: 'pcs', ea: 'pcs', each: 'pcs',
  g: 'g', gram: 'g', grams: 'g',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  oz: 'oz', ounce: 'oz', ounces: 'oz',
  ml: 'ml', l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  gal: 'gal', gallon: 'gal', gallons: 'gal',
  pack: 'pack', packs: 'pack', pk: 'pack',
  box: 'box', boxes: 'box',
  bag: 'bag', bags: 'bag',
  bottle: 'bottle', bottles: 'bottle',
  can: 'can', cans: 'can',
  jar: 'jar', jars: 'jar',
  dozen: 'dozen', doz: 'dozen',
  bundle: 'bundle', bundles: 'bundle',
  roll: 'roll', rolls: 'roll',
  sheet: 'sheet', sheets: 'sheet',
  ft: 'ft', feet: 'ft', foot: 'ft',
  m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm',
  sqft: 'sq ft', 'sq ft': 'sq ft',
};

export function normalizeUnit(raw: string): string | undefined {
  return UNIT_ALIASES[raw.toLowerCase().replace(/\.$/, '')];
}

function parseNumber(raw: string): number | undefined {
  const fraction = /^(\d+)\/(\d+)$/.exec(raw);
  if (fraction) {
    const denominator = Number(fraction[2]);
    return denominator > 0 ? Number(fraction[1]) / denominator : undefined;
  }
  const n = Number(raw.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const NUMBER = String.raw`(\d+\/\d+|\d+(?:[.,]\d+)?)`;

/**
 * Parses one quick-add entry. Understands a leading amount with an optional unit
 * ("2 kg apples", "2kg apples", "3 x eggs", "1/2 lb ham"), a trailing multiplier
 * ("milk x2", "milk ×2", "milk *2") and plain text ("eggs" = 1). Returns null for blank input.
 */
export function parseShoppingItem(input: string): ParsedShoppingItem | null {
  const text = input.trim().replace(/^[-*•]\s+/, '').replace(/\s+/g, ' ');
  if (!text) return null;

  const trailing = new RegExp(String.raw`^(.*?)\s*[x×*]\s*${NUMBER}$`, 'i').exec(text);
  if (trailing && trailing[1]) {
    const quantity = parseNumber(trailing[2]!);
    if (quantity !== undefined) return { description: trailing[1].trim(), quantity };
  }

  const leading = new RegExp(String.raw`^${NUMBER}\s*([a-z]+\.?(?: ft)?)?\s*(?:x\s+|of\s+)?(.*)$`, 'i').exec(text);
  if (leading) {
    const quantity = parseNumber(leading[1]!);
    const unitWord = leading[2];
    let rest = (leading[3] ?? '').trim();
    let unit: string | undefined;
    if (unitWord) {
      unit = normalizeUnit(unitWord);
      if (!unit && unitWord.toLowerCase() !== 'x') rest = `${unitWord} ${rest}`.trim();
    }
    if (quantity !== undefined && rest) {
      return unit ? { description: rest, quantity, unit } : { description: rest, quantity };
    }
  }

  return { description: text, quantity: 1 };
}

/**
 * Splits pasted or typed text into entries: one per line, and within a line on commas or
 * semicolons. Decimal commas inside a number ("1,5 kg") are kept.
 */
export function parseShoppingList(input: string): ParsedShoppingItem[] {
  return input
    .split(/\r?\n/)
    .flatMap((line) => line.split(/;|,(?!\d)/))
    .map(parseShoppingItem)
    .filter((item): item is ParsedShoppingItem => item !== null);
}

/** Product names that contain "and" and must not be split into two items. */
const AND_COMPOUNDS = [
  'salt and pepper',
  'mac and cheese',
  'macaroni and cheese',
  'fish and chips',
  'sweet and sour',
  'salt and vinegar',
  'half and half',
  'peanut butter and jelly',
  'tongue and groove',
  'nuts and bolts',
  'nut and bolt',
];

/**
 * Agent-only extension: models write "milk and eggs" as often as "milk, eggs". After the usual
 * line/comma split, an entry is also split on a standalone " and " / " & ", except for known
 * product names such as "salt and pepper" or "mac and cheese".
 */
export function parseAgentShoppingText(input: string): ParsedShoppingItem[] {
  const pieces = input
    .split(/\r?\n/)
    .flatMap((line) => line.split(/;|,(?!\d)/))
    .map((piece) => piece.trim().replace(/^(?:and|&)\s+/i, ''))
    .flatMap((piece) => {
      const lower = piece.toLowerCase();
      if (AND_COMPOUNDS.some((compound) => lower.includes(compound))) return [piece];
      const parts = piece.split(/\s+(?:and|&)\s+/i).map((part) => part.trim());
      return parts.every((part) => part.length > 0) ? parts : [piece];
    });
  return pieces
    .map(parseShoppingItem)
    .filter((item): item is ParsedShoppingItem => item !== null);
}
