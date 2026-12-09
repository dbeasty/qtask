/**
 * Deterministic keyword categoriser for shopping items (docs/Shopping_Plan.md §6). Cheap,
 * offline and model-free, so it works the same with a small local model as with a large one.
 * It only fills a category when none was given: an explicit category always wins.
 *
 * Matching: the description is lower-cased and split into words; every keyword (a word or a
 * phrase, plural "s"/"es" allowed on its last word) that occurs is a candidate, and the
 * longest keyword wins. That is what makes "ice cream" Frozen rather than Dairy, "peanut
 * butter" Pantry, "roofing nails" Roofing and "pipe wrench" Tools. Ties go to the category
 * listed first.
 */

export const SHOPPING_CATEGORIES = [
  'Produce',
  'Dairy',
  'Meat',
  'Seafood',
  'Bakery',
  'Frozen',
  'Pantry',
  'Beverages',
  'Snacks',
  'Household',
  'Personal Care',
  'Baby',
  'Pet',
  'Roofing',
  'Lumber',
  'Fasteners',
  'Plumbing',
  'Electrical',
  'Paint',
  'Tools',
  'Garden',
] as const;

export type ShoppingCategory = (typeof SHOPPING_CATEGORIES)[number];

const KEYWORDS: Record<ShoppingCategory, string[]> = {
  Produce: [
    'apple', 'banana', 'orange', 'lemon', 'lime', 'grape', 'pear', 'peach', 'plum', 'cherry',
    'cherries', 'berry', 'berries', 'strawberry', 'strawberries', 'blueberry', 'blueberries',
    'raspberry', 'raspberries', 'melon', 'watermelon', 'pineapple', 'mango', 'kiwi', 'avocado',
    'tomato', 'tomatoes', 'potato', 'potatoes', 'sweet potato', 'onion', 'garlic', 'ginger',
    'carrot', 'celery', 'cucumber', 'lettuce', 'spinach', 'kale', 'cabbage', 'broccoli',
    'cauliflower', 'zucchini', 'pepper', 'bell pepper', 'chili', 'mushroom', 'corn', 'peas',
    'green beans', 'asparagus', 'herbs', 'parsley', 'cilantro', 'basil', 'mint', 'scallion',
    'leek', 'radish', 'beet', 'squash', 'pumpkin', 'salad', 'fruit', 'vegetable', 'veg', 'veggies',
  ],
  Dairy: [
    'milk', 'butter', 'cheese', 'cheddar', 'mozzarella', 'parmesan', 'feta', 'yogurt', 'yoghurt',
    'cream', 'sour cream', 'cream cheese', 'cottage cheese', 'egg', 'eggs', 'kefir', 'ghee',
    'creamer', 'almond milk', 'oat milk', 'soy milk',
  ],
  Meat: [
    'chicken', 'beef', 'pork', 'lamb', 'turkey', 'bacon', 'ham', 'sausage', 'steak', 'mince',
    'ground beef', 'ground turkey', 'meatballs', 'salami', 'pepperoni', 'hot dog', 'ribs',
    'chops', 'chicken breast', 'chicken thighs', 'deli meat',
  ],
  Seafood: ['fish', 'salmon', 'tuna steak', 'cod', 'tilapia', 'shrimp', 'prawn', 'crab', 'lobster', 'mussels', 'scallops', 'seafood'],
  Bakery: [
    'bread', 'baguette', 'bagel', 'bun', 'roll', 'croissant', 'muffin', 'tortilla', 'pita',
    'cake', 'pie', 'donut', 'doughnut', 'sourdough', 'brioche', 'naan',
  ],
  Frozen: [
    'frozen', 'ice cream', 'ice', 'popsicle', 'frozen pizza', 'frozen peas', 'frozen vegetables',
    'fish sticks', 'waffles frozen', 'sorbet', 'gelato',
  ],
  Pantry: [
    'rice', 'pasta', 'spaghetti', 'noodles', 'flour', 'sugar', 'salt', 'oil', 'olive oil',
    'vinegar', 'cereal', 'oats', 'oatmeal', 'beans', 'lentils', 'chickpeas', 'canned', 'soup',
    'stock', 'broth', 'chicken stock', 'sauce', 'tomato sauce', 'pasta sauce', 'ketchup',
    'mustard', 'mayo', 'mayonnaise', 'honey', 'jam', 'peanut butter', 'nutella', 'spice',
    'spices', 'cinnamon', 'paprika', 'black pepper', 'salt and pepper', 'baking soda',
    'baking powder', 'yeast', 'vanilla', 'tuna', 'coffee beans', 'tea bags', 'syrup',
    'maple syrup', 'cornstarch', 'quinoa', 'couscous', 'mac and cheese',
  ],
  Beverages: [
    'water', 'sparkling water', 'juice', 'orange juice', 'soda', 'cola', 'coffee', 'tea',
    'beer', 'wine', 'lemonade', 'kombucha', 'energy drink', 'sports drink',
  ],
  Snacks: ['chips', 'crisps', 'crackers', 'cookies', 'biscuits', 'chocolate', 'candy', 'popcorn', 'pretzels', 'nuts', 'granola bar', 'snack'],
  Household: [
    'paper towels', 'toilet paper', 'tissues', 'napkins', 'trash bags', 'bin bags',
    'garbage bags', 'dish soap', 'dishwasher tablets', 'detergent', 'laundry detergent',
    'fabric softener', 'bleach', 'cleaner', 'sponge', 'aluminum foil', 'foil', 'plastic wrap',
    'cling film', 'zip bags', 'batteries', 'light bulb', 'candles', 'matches',
  ],
  'Personal Care': [
    'shampoo', 'conditioner', 'soap', 'body wash', 'toothpaste', 'toothbrush', 'floss',
    'deodorant', 'razor', 'shaving cream', 'lotion', 'sunscreen', 'tampons', 'pads',
    'cotton pads', 'mouthwash', 'vitamins', 'painkillers', 'ibuprofen', 'band aids', 'plasters',
  ],
  Baby: ['diapers', 'nappies', 'baby wipes', 'wipes', 'formula', 'baby food'],
  Pet: ['dog food', 'cat food', 'cat litter', 'litter', 'pet food', 'dog treats', 'cat treats'],
  Roofing: [
    'shingle', 'shingles', 'architectural shingles', 'roofing', 'roofing nails', 'roofing felt',
    'underlayment', 'tar paper', 'flashing', 'drip edge', 'ridge cap', 'ridge vent',
    'roof cement', 'roofing cement', 'gutter', 'downspout', 'ice and water shield',
  ],
  Lumber: [
    'lumber', 'plywood', 'osb', 'board', 'boards', '2x4', '2x6', '2x8', '2x10', '4x4', 'stud',
    'joist', 'beam', 'decking', 'mdf', 'particle board', 'drywall', 'sheetrock', 'timber',
    'trim', 'molding', 'moulding', 'baseboard', 'dowel',
  ],
  Fasteners: [
    'nail', 'nails', 'screw', 'screws', 'bolt', 'bolts', 'nut', 'washer', 'washers', 'anchor',
    'anchors', 'rivet', 'staple', 'staples', 'deck screws', 'wood screws', 'drywall screws',
    'lag bolt', 'hinge', 'bracket', 'joist hanger', 'nuts and bolts',
  ],
  Plumbing: [
    'pipe', 'pvc', 'pex', 'copper pipe', 'fitting', 'elbow', 'coupling', 'valve', 'shutoff valve',
    'faucet', 'tap', 'drain', 'p trap', 'trap', 'toilet', 'flapper', 'wax ring', 'plumber tape',
    'teflon tape', 'pipe cement', 'primer pvc', 'hose', 'water heater', 'sink', 'shower head',
  ],
  Electrical: [
    'wire', 'cable', 'romex', 'outlet', 'receptacle', 'switch', 'breaker', 'circuit breaker',
    'junction box', 'electrical box', 'conduit', 'wire nuts', 'electrical tape', 'gfci',
    'extension cord', 'power strip', 'light fixture', 'dimmer', 'led bulb', 'bulb', 'plug',
  ],
  Paint: [
    'paint', 'primer', 'stain', 'varnish', 'polyurethane', 'paint brush', 'brush', 'roller',
    'paint roller', 'roller cover', 'paint tray', 'painters tape', 'painter tape', 'masking tape',
    'drop cloth', 'caulk', 'spackle', 'putty', 'wood filler', 'sealant', 'sandpaper',
  ],
  Tools: [
    'hammer', 'drill', 'drill bit', 'drill bits', 'saw', 'circular saw', 'hand saw', 'jigsaw',
    'screwdriver', 'wrench', 'pipe wrench', 'pliers', 'level', 'tape measure', 'utility knife',
    'chisel', 'clamp', 'ladder', 'stud finder', 'sander', 'crowbar', 'pry bar', 'nail gun',
    'staple gun', 'caulk gun', 'shovel', 'wheelbarrow', 'gloves', 'safety glasses', 'toolbox',
  ],
  Garden: [
    'soil', 'potting soil', 'compost', 'mulch', 'fertilizer', 'seeds', 'plant', 'plants',
    'grass seed', 'planter', 'pot', 'garden hose', 'weed killer', 'rake', 'pruners',
  ],
};

interface CompiledKeyword {
  category: ShoppingCategory;
  length: number;
  order: number;
  pattern: RegExp;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED: CompiledKeyword[] = SHOPPING_CATEGORIES.flatMap((category, order) =>
  KEYWORDS[category].map((keyword) => ({
    category,
    length: keyword.length,
    order,
    pattern: new RegExp(`(?:^|\\s)${escapeRegex(keyword).replace(/ /g, '\\s+')}(?:s|es)?(?=\\s|$)`),
  }))
);

function normalizeDescription(description: string): string {
  return description
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * The best category for an item description, or undefined when no keyword matches.
 * Never throws; safe to call on any user or model text.
 */
export function categorizeItem(description: string): ShoppingCategory | undefined {
  const text = normalizeDescription(description);
  if (!text) return undefined;
  let best: CompiledKeyword | undefined;
  for (const keyword of COMPILED) {
    if (!keyword.pattern.test(text)) continue;
    if (
      !best ||
      keyword.length > best.length ||
      (keyword.length === best.length && keyword.order < best.order)
    ) {
      best = keyword;
    }
  }
  return best?.category;
}

/** An explicit category wins (trimmed); otherwise the keyword guess, if any. */
export function categoryFor(description: string, explicit?: string | null): string | undefined {
  const given = typeof explicit === 'string' ? explicit.trim() : '';
  if (given) return given;
  return categorizeItem(description);
}
