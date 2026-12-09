import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.QTASK_SKIP_DOTENV = 'true';

const OBJECT_ID = '507f1f77bcf86cd799439011';
const LINE_ID = '507f1f77bcf86cd799439022';

describe('shopping keyword categoriser', () => {
  it('puts groceries and hardware in their aisle or trade', async () => {
    const { categorizeItem } = await import('../src/utils/shoppingCategory.js');
    const cases: Array<[string, string]> = [
      ['Milk', 'Dairy'],
      ['eggs', 'Dairy'],
      ['Bananas', 'Produce'],
      ['2 kg apples', 'Produce'],
      ['Chicken thighs', 'Meat'],
      ['Sourdough bread', 'Bakery'],
      ['Ice cream', 'Frozen'],
      ['frozen peas', 'Frozen'],
      ['Peanut butter', 'Pantry'],
      ['Toilet paper', 'Household'],
      ['Toothpaste', 'Personal Care'],
      ['Architectural shingles', 'Roofing'],
      ['Roofing nails', 'Roofing'],
      ['Drip edge', 'Roofing'],
      ['Plywood sheets', 'Lumber'],
      ['2x4 studs', 'Lumber'],
      ['Deck screws', 'Fasteners'],
      ['PVC pipe', 'Plumbing'],
      ['Pipe wrench', 'Tools'],
      ['GFCI outlet', 'Electrical'],
      ['Wire nuts', 'Electrical'],
      ['Exterior paint', 'Paint'],
      ["Painter's tape", 'Paint'],
      ['Potting soil', 'Garden'],
      ['Dog food', 'Pet'],
    ];
    for (const [description, expected] of cases) {
      assert.equal(categorizeItem(description), expected, description);
    }
  });

  it('leaves unknown items uncategorised and never throws on odd text', async () => {
    const { categorizeItem } = await import('../src/utils/shoppingCategory.js');
    assert.equal(categorizeItem('Flux capacitor'), undefined);
    assert.equal(categorizeItem(''), undefined);
    assert.equal(categorizeItem('   (*)[]$^ '), undefined);
    // Word boundaries: "pot" is Garden, "potatoes" is not "pot".
    assert.equal(categorizeItem('Potatoes'), 'Produce');
  });

  it('lets an explicit category win', async () => {
    const { categoryFor } = await import('../src/utils/shoppingCategory.js');
    assert.equal(categoryFor('Milk', 'Baby'), 'Baby');
    assert.equal(categoryFor('Milk', '  '), 'Dairy');
    assert.equal(categoryFor('Milk', null), 'Dairy');
    assert.equal(categoryFor('Flux capacitor'), undefined);
  });
});

describe('server shopping parser', () => {
  it('matches the shared quick-add parser', async () => {
    const server = await import('../src/utils/shoppingParse.js');
    const shared = await import('../shared/src/shopping.js');
    const inputs = [
      '2 kg apples',
      '2kg apples',
      '3 x eggs',
      '1/2 lb ham',
      'milk x2',
      'milk ×2',
      'eggs',
      '- bread',
      '1,5 kg flour',
      '12 roofing nails',
      '3 bundles shingles',
      '10 sq ft underlayment',
    ];
    for (const input of inputs) {
      assert.deepEqual(server.parseShoppingItem(input), shared.parseShoppingItem(input), input);
    }
    const list = '2 kg apples, milk x2; eggs\n1,5 kg flour';
    assert.deepEqual(server.parseShoppingList(list), shared.parseShoppingList(list));
  });

  it('splits "and" for the agent but keeps known product names whole', async () => {
    const { parseAgentShoppingText } = await import('../src/utils/shoppingParse.js');
    assert.deepEqual(
      parseAgentShoppingText('milk and 2 dozen eggs, and bread').map((item) => item.description),
      ['milk', 'eggs', 'bread']
    );
    assert.deepEqual(
      parseAgentShoppingText('salt and pepper, mac and cheese').map((item) => item.description),
      ['salt and pepper', 'mac and cheese']
    );
    assert.deepEqual(parseAgentShoppingText('2 dozen eggs')[0], { description: 'eggs', quantity: 2, unit: 'dozen' });
  });
});

describe('shopping tools: argument repair and text tool calls', () => {
  it('parseTextToolCalls recognises every shopping tool emitted as text', async () => {
    const { parseTextToolCalls } = await import('../src/agent/parseTextToolCall.js');
    const { isWriteTool } = await import('../src/agent/toolPolicy.js');
    const text = [
      'Sure!',
      JSON.stringify({ name: 'add_shopping_items', parameters: { items: 'milk, eggs' } }),
      JSON.stringify({ name: 'update_shopping_item', arguments: { taskId: OBJECT_ID, id: LINE_ID, status: 'bought' } }),
      JSON.stringify({ function: { name: 'get_shopping_list', arguments: { taskId: OBJECT_ID } } }),
      JSON.stringify({
        name: 'plan_materials',
        parameters: { taskId: OBJECT_ID, materials: [{ name: 'Shingles', qty: '3', unit: 'bundles', price: '$32.50' }] },
      }),
    ].join('\n');
    const parsed = parseTextToolCalls(text);
    assert.deepEqual(
      parsed.map((call) => call.name),
      ['add_shopping_items', 'update_shopping_item', 'get_shopping_list', 'plan_materials']
    );

    const [add, update, list, plan] = parsed;
    assert.equal(add!.arguments.items, 'milk, eggs');
    assert.deepEqual(update!.arguments, { taskId: OBJECT_ID, lineId: LINE_ID, status: 'purchased' });
    assert.deepEqual(list!.arguments, { id: OBJECT_ID, scope: 'task' });
    assert.deepEqual(plan!.arguments.items, [
      { description: 'Shingles', quantity: 3, unit: 'bundles', unitPrice: 32.5 },
    ]);

    // The writes become approvable proposals; the read is not a write.
    assert.equal(isWriteTool('add_shopping_items'), true);
    assert.equal(isWriteTool('update_shopping_item'), true);
    assert.equal(isWriteTool('plan_materials'), true);
    assert.equal(isWriteTool('get_shopping_list'), false);
  });

  it('validates repaired arguments that small models bend', async () => {
    const { validateToolProposal } = await import('../src/agent/tools.js');

    const jsonString = validateToolProposal('add_shopping_items', {
      items: JSON.stringify([{ item: 'Milk', quantity: '2' }, 'eggs x12']),
    });
    assert.equal(jsonString.success, true, JSON.stringify(jsonString));
    if (jsonString.success) {
      assert.deepEqual(jsonString.data.items, [{ description: 'Milk', quantity: 2 }, 'eggs x12']);
    }

    const single = validateToolProposal('add_shopping_items', { item: { description: 'Bread' }, taskId: '' });
    assert.equal(single.success, true, JSON.stringify(single));
    if (single.success) assert.equal(single.data.taskId, undefined);

    const priced = validateToolProposal('update_shopping_item', {
      taskId: OBJECT_ID,
      itemId: LINE_ID,
      status: 'out of stock',
      price: '4,99',
    });
    assert.equal(priced.success, true, JSON.stringify(priced));
    if (priced.success) {
      assert.equal(priced.data.status, 'skipped');
      assert.equal(priced.data.actualUnitPrice, 4.99);
    }

    const fromText = validateToolProposal('plan_materials', {
      taskId: OBJECT_ID,
      items: '3 bundles shingles, 1 box roofing nails',
    });
    assert.equal(fromText.success, true, JSON.stringify(fromText));

    const bad = validateToolProposal('update_shopping_item', { taskId: OBJECT_ID, lineId: 'milk', status: 'purchased' });
    assert.equal(bad.success, false);

    const unknownStatus = validateToolProposal('update_shopping_item', {
      taskId: OBJECT_ID,
      lineId: LINE_ID,
      status: 'eaten',
    });
    assert.equal(unknownStatus.success, false);
  });

  it('advertises the shopping fields on materials and kind on create_task', async () => {
    const { toolDefinitions } = await import('../src/agent/tools.js');
    const create = toolDefinitions.find((tool) => tool.name === 'create_task')!;
    const properties = create.parameters.properties as Record<string, { items?: { properties?: Record<string, unknown> }; enum?: string[] }>;
    assert.deepEqual(properties.kind!.enum, ['standard', 'shopping']);
    const lineProps = properties.materials!.items!.properties!;
    for (const field of ['unit', 'category', 'store', 'status', 'note']) {
      assert.ok(field in lineProps, field);
    }
    const update = toolDefinitions.find((tool) => tool.name === 'update_task')!;
    const updateLineProps = (update.parameters.properties as typeof properties).materials!.items!.properties!;
    assert.ok('status' in updateLineProps);
  });
});
