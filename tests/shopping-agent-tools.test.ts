import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-shopping-agent-tools-secret';

let mongo: MongoMemoryServer;
const originalFetch = globalThis.fetch;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  const { connectDb } = await import('../src/db/connection.js');
  await connectDb();
});

after(async () => {
  globalThis.fetch = originalFetch;
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.js');
  stopEmbeddingWorker();
  await mongoose.disconnect();
  await mongo.stop();
});

type Line = {
  _id: string;
  description: string;
  quantity: number;
  unit?: string;
  category?: string;
  status?: string;
  note?: string;
  unitPrice: number;
  actualUnitPrice?: number;
};

async function user() {
  const { UserModel } = await import('../src/models/index.js');
  const doc = await UserModel.create({
    email: `shop-${randomUUID()}@example.com`,
    passwordHash: 'unused',
    emailVerified: true,
  });
  return String(doc._id);
}

async function project(ownerId: string, name: string) {
  const { projectService } = await import('../src/services/projectService.js');
  const created = await projectService.createProject(ownerId, name);
  return String((created as { _id: unknown })._id);
}

async function share(projectId: string, userId: string, role: 'editor' | 'executor' | 'viewer') {
  const { ProjectModel } = await import('../src/models/index.js');
  await ProjectModel.updateOne({ _id: projectId }, { $push: { collaborators: { userId, role } } });
}

async function tool(userId: string, name: string, args: Record<string, unknown>, conversationId?: string) {
  const { executeTool } = await import('../src/agent/tools.js');
  return executeTool(name, args, userId, { source: 'agent', ...(conversationId ? { conversationId } : {}) });
}

async function toolJson(userId: string, name: string, args: Record<string, unknown>) {
  const result = await tool(userId, name, args);
  assert.equal(result.success, true, result.text);
  return JSON.parse(result.text) as Record<string, any>;
}

async function lines(taskId: string): Promise<Line[]> {
  const { TaskModel } = await import('../src/models/index.js');
  const task = await TaskModel.findById(taskId).lean();
  return ((task?.materials ?? []) as unknown[]).map((line) => {
    const l = line as Record<string, unknown>;
    return { ...l, _id: String(l._id) } as Line;
  });
}

async function shoppingList(ownerId: string, title: string, projectId?: string) {
  const { taskService } = await import('../src/services/taskService.js');
  const task = await taskService.createTask(ownerId, { title, kind: 'shopping', ...(projectId ? { projectId } : {}) });
  return String(task._id);
}

describe('add_shopping_items', () => {
  it('creates "Groceries" in the given project when the user has no list, then reuses it', async () => {
    const alice = await user();
    const home = await project(alice, 'Home');

    const first = await toolJson(alice, 'add_shopping_items', { items: '2 kg apples, milk x2 and eggs', projectId: home });
    assert.equal(first.createdList, true);
    assert.equal(first.title, 'Groceries');
    assert.deepEqual(
      first.added.map((item: Line) => [item.description, item.quantity, item.unit, item.category]),
      [
        ['apples', 2, 'kg', 'Produce'],
        ['milk', 2, undefined, 'Dairy'],
        ['eggs', 1, undefined, 'Dairy'],
      ]
    );

    const { TaskModel } = await import('../src/models/index.js');
    const created = await TaskModel.findById(first.taskId).lean();
    assert.equal(created?.kind, 'shopping');
    assert.deepEqual((created?.projectIds ?? []).map(String), [home]);

    const second = await toolJson(alice, 'add_shopping_items', { items: ['bread', { description: 'Cheddar', category: 'Deli' }] });
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.createdList, undefined);
    const stored = await lines(first.taskId);
    assert.equal(stored.length, 5);
    assert.equal(stored.find((line) => line.description === 'bread')?.category, 'Bakery');
    assert.equal(stored.find((line) => line.description === 'Cheddar')?.category, 'Deli', 'explicit category wins');
  });

  it('creates the default list in the conversation project when no projectId is given', async () => {
    const alice = await user();
    const garage = await project(alice, 'Garage');
    const { ConversationModel } = await import('../src/models/index.js');
    const conversation = await ConversationModel.create({ userId: alice, title: 'Shop', projectId: garage, messages: [] });

    const result = await tool(alice, 'add_shopping_items', { items: 'wood screws' }, String(conversation._id));
    assert.equal(result.success, true, result.text);
    const body = JSON.parse(result.text);
    const { TaskModel } = await import('../src/models/index.js');
    const created = await TaskModel.findById(body.taskId).lean();
    assert.deepEqual((created?.projectIds ?? []).map(String), [garage]);
    assert.equal(body.added[0].category, 'Fasteners');
  });

  it('picks the most recently updated open list the user can edit', async () => {
    const alice = await user();
    const bob = await user();
    const home = await project(alice, 'Home');
    const older = await shoppingList(alice, 'Costco run', home);
    const newer = await shoppingList(alice, 'Weekly', home);
    const done = await shoppingList(alice, 'Old trip', home);
    const { TaskModel } = await import('../src/models/index.js');
    await TaskModel.updateOne({ _id: done }, { $set: { status: 'done' } });
    // Touch "older" so it becomes the most recently updated list.
    await toolJson(alice, 'add_shopping_items', { taskId: older, items: 'rice' });
    assert.equal((await toolJson(alice, 'add_shopping_items', { items: 'beans' })).taskId, older);

    // Bob is only an executor on Alice's lists, so they are not his default list: he gets his own.
    await share(home, bob, 'executor');
    const bobs = await toolJson(bob, 'add_shopping_items', { items: 'coffee' });
    assert.notEqual(bobs.taskId, older);
    assert.notEqual(bobs.taskId, newer);
    assert.equal(bobs.createdList, true);
  });

  it('enforces roles on an explicit list', async () => {
    const alice = await user();
    const viewer = await user();
    const executor = await user();
    const editor = await user();
    const stranger = await user();
    const home = await project(alice, 'Home');
    await share(home, viewer, 'viewer');
    await share(home, executor, 'executor');
    await share(home, editor, 'editor');
    const list = await shoppingList(alice, 'Groceries', home);

    const denied = await tool(viewer, 'add_shopping_items', { taskId: list, items: 'milk' });
    assert.equal(denied.success, false);
    assert.match(denied.text, /permission/i);
    assert.equal((await tool(executor, 'add_shopping_items', { taskId: list, items: 'milk' })).success, false);
    const missing = await tool(stranger, 'add_shopping_items', { taskId: list, items: 'milk' });
    assert.equal(missing.success, false);
    assert.match(missing.text, /not found/i);
    assert.equal((await lines(list)).length, 0);

    assert.equal((await tool(editor, 'add_shopping_items', { taskId: list, items: 'milk' })).success, true);
    assert.equal((await lines(list)).length, 1);
  });

  it('adds to a subtask when given a subtaskPath', async () => {
    const alice = await user();
    const { taskService } = await import('../src/services/taskService.js');
    const roof = await taskService.createTask(alice, { title: 'Fix the roof', subtasks: [{ title: 'Replace flashing' }] });
    const subtaskId = String((roof.subtasks as Array<{ _id: unknown }>)[0]!._id);
    const added = await toolJson(alice, 'add_shopping_items', {
      taskId: String(roof._id),
      subtaskPath: [subtaskId],
      items: [{ description: 'Step flashing', quantity: 20, unit: 'pcs' }],
    });
    assert.equal(added.added[0].category, 'Roofing');
    const listed = await toolJson(alice, 'get_shopping_list', { scope: 'task', id: String(roof._id) });
    assert.deepEqual(listed.lists[0].items[0].subtaskPath, [subtaskId]);
  });
});

describe('update_shopping_item', () => {
  it('lets an executor check items off but not rename them; viewers cannot change anything', async () => {
    const alice = await user();
    const executor = await user();
    const viewer = await user();
    const home = await project(alice, 'Home');
    await share(home, executor, 'executor');
    await share(home, viewer, 'viewer');
    const list = await shoppingList(alice, 'Groceries', home);
    const { added } = await toolJson(alice, 'add_shopping_items', { taskId: list, items: 'milk, eggs' });
    const milk = added[0].lineId as string;

    const bought = await toolJson(executor, 'update_shopping_item', {
      taskId: list,
      lineId: milk,
      status: 'bought',
      actualUnitPrice: '3.49',
    });
    assert.equal(bought.item.status, 'purchased');
    assert.equal(bought.item.actual, 3.49);
    const stored = (await lines(list)).find((line) => line._id === milk)!;
    assert.equal(stored.status, 'purchased');
    assert.equal(stored.actualUnitPrice, 3.49);

    const rename = await tool(executor, 'update_shopping_item', { taskId: list, lineId: milk, description: 'Oat milk' });
    assert.equal(rename.success, false);
    const viewerTry = await tool(viewer, 'update_shopping_item', { taskId: list, lineId: added[1].lineId, status: 'purchased' });
    assert.equal(viewerTry.success, false);
    assert.equal((await lines(list)).find((line) => line._id === added[1].lineId)!.status, undefined);

    const edited = await toolJson(alice, 'update_shopping_item', {
      taskId: list,
      lineId: added[1].lineId,
      quantity: 12,
      note: 'free range',
      unit: 'pieces',
    });
    assert.equal(edited.item.quantity, 12);
    assert.equal(edited.item.unit, 'pcs');
    assert.equal(edited.item.note, 'free range');

    const unknownLine = await tool(alice, 'update_shopping_item', {
      taskId: list,
      lineId: '507f1f77bcf86cd799439099',
      status: 'purchased',
    });
    assert.equal(unknownLine.success, false);
    assert.match(unknownLine.text, /not found/i);
  });
});

describe('get_shopping_list', () => {
  it('returns compact needed items, filtered by scope, store and status, within access', async () => {
    const alice = await user();
    const bob = await user();
    const home = await project(alice, 'Home');
    const reno = await project(alice, 'Renovation');
    const list = await shoppingList(alice, 'Groceries', home);
    const { taskService } = await import('../src/services/taskService.js');
    const roof = await taskService.createTask(alice, { title: 'Fix the roof', projectId: reno });
    const roofId = String(roof._id);

    await toolJson(alice, 'add_shopping_items', {
      taskId: list,
      items: [{ description: 'Milk', store: 'Aldi' }, { description: 'Eggs', store: 'Aldi' }, { description: 'Bread' }],
    });
    await toolJson(alice, 'add_shopping_items', {
      taskId: roofId,
      items: [{ description: 'Roofing nails', store: 'Home Depot', unitPrice: 8.5 }],
    });
    const listed = await toolJson(alice, 'get_shopping_list', { scope: 'task', id: list });
    const eggs = listed.lists[0].items.find((item: { description: string }) => item.description === 'Eggs');
    await toolJson(alice, 'update_shopping_item', { taskId: list, lineId: eggs.lineId, status: 'purchased' });

    const all = await toolJson(alice, 'get_shopping_list', {});
    assert.equal(all.scope, 'all');
    assert.equal(all.status, 'needed');
    assert.equal(all.count, 3);
    assert.deepEqual(all.lists.map((entry: { title: string }) => entry.title).sort(), ['Fix the roof', 'Groceries']);
    const groceries = all.lists.find((entry: { title: string }) => entry.title === 'Groceries');
    assert.equal(groceries.kind, 'shopping');
    // Compact: no status on needed-only output, no zero estimates, sorted by category.
    assert.deepEqual(groceries.items.map((item: Line) => item.description), ['Bread', 'Milk']);
    assert.equal(groceries.items[0].status, undefined);
    assert.equal(groceries.items[0].estimate, undefined);

    const roofOnly = await toolJson(alice, 'get_shopping_list', { scope: 'project', id: reno });
    assert.equal(roofOnly.lists.length, 1);
    assert.equal(roofOnly.lists[0].items[0].estimate, 8.5);

    const depot = await toolJson(alice, 'get_shopping_list', { store: 'home depot' });
    assert.equal(depot.count, 1);
    assert.equal(depot.lists[0].items[0].description, 'Roofing nails');

    const bought = await toolJson(alice, 'get_shopping_list', { id: list, status: 'purchased' });
    assert.equal(bought.scope, 'task');
    assert.deepEqual(bought.lists[0].items.map((item: Line) => item.description), ['Eggs']);
    const everything = await toolJson(alice, 'get_shopping_list', { id: list, status: 'any' });
    assert.equal(everything.count, 3);
    assert.ok(everything.lists[0].items.every((item: Line) => typeof item.status === 'string'));

    // Bob sees nothing of Alice's, and cannot read her list or project directly.
    assert.equal((await toolJson(bob, 'get_shopping_list', { scope: 'all' })).count, 0);
    assert.equal((await tool(bob, 'get_shopping_list', { scope: 'task', id: list })).success, false);
    assert.equal((await tool(bob, 'get_shopping_list', { scope: 'project', id: home })).success, false);
    assert.equal((await tool(alice, 'get_shopping_list', { scope: 'project' })).success, false);

    // Once shared as viewer, Bob can read it.
    await share(home, bob, 'viewer');
    assert.equal((await toolJson(bob, 'get_shopping_list', { scope: 'project', id: home })).count, 2);
  });
});

function ollamaResponse(message: Record<string, unknown>) {
  return new Response(
    [
      JSON.stringify({ message: { role: 'assistant', content: '', ...message }, done: false }),
      JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        total_duration: 1_000_000,
        prompt_eval_count: 1,
        eval_count: 1,
      }),
      '',
    ].join('\n'),
    { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }
  );
}

function mockOllama(handler: (callIndex: number) => Response) {
  let calls = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/embeddings') || url.includes('/api/embed')) {
      return new Response(JSON.stringify({ embedding: [0.1, 0.2, 0.3], embeddings: [[0.1, 0.2, 0.3]] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/chat')) {
      calls += 1;
      return handler(calls);
    }
    return new Response('unexpected fetch', { status: 500 });
  };
}

type AgentEvent = { type: string; [key: string]: unknown };

async function collect(stream: AsyncIterable<unknown>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event as AgentEvent);
  return events;
}

describe('agent: shopping proposals', () => {
  it('plan_materials is a proposal: nothing is written until the user approves', async () => {
    const alice = await user();
    const { taskService } = await import('../src/services/taskService.js');
    const { agentService } = await import('../src/services/agentService.js');
    const { conversationService } = await import('../src/services/conversationService.js');
    const roof = await taskService.createTask(alice, { title: 'Fix the roof' });
    const roofId = String(roof._id);

    mockOllama((call) =>
      call === 1
        ? ollamaResponse({
            tool_calls: [
              {
                function: {
                  name: 'plan_materials',
                  arguments: {
                    taskId: roofId,
                    items: [
                      { description: 'Architectural shingles', quantity: 10, unit: 'bundles', unitPrice: 35 },
                      { description: 'Roofing nails', quantity: 1, unit: 'box', unitPrice: 25, note: '1-1/4"' },
                    ],
                  },
                },
              },
            ],
          })
        : ollamaResponse({ content: 'Here is an estimated list.' })
    );

    const events = await collect(agentService.streamAgent(alice, 'what do I need to fix the roof?'));
    const proposal = events.find((event) => event.type === 'tool_proposal');
    assert.ok(proposal, JSON.stringify(events));
    assert.equal(proposal.name, 'plan_materials');
    assert.ok(events.some((event) => event.type === 'paused'));
    assert.equal((await lines(roofId)).length, 0, 'nothing written before approval');

    const conversationId = String((events.find((event) => event.type === 'paused') as AgentEvent).conversationId);
    mockOllama(() => ollamaResponse({ content: 'Added.' }));
    await collect(agentService.resumeAfterApproval(alice, conversationId, String(proposal.id), 'approve'));

    const stored = await lines(roofId);
    assert.deepEqual(
      stored.map((line) => [line.description, line.quantity, line.unit, line.unitPrice, line.category]),
      [
        ['Architectural shingles', 10, 'bundle', 35, 'Roofing'],
        ['Roofing nails', 1, 'box', 25, 'Roofing'],
      ]
    );
    assert.ok(stored.every((line) => line.note?.startsWith('AI estimate')));
    assert.equal(stored[1]!.note, 'AI estimate — check quantity and price · 1-1/4"');

    const conversation = await conversationService.getConversation(alice, conversationId);
    assert.equal(
      (conversation?.pendingProposals ?? []).some((p) => p.id === proposal.id && p.status === 'pending'),
      false
    );
  });

  it('a rejected plan_materials writes nothing', async () => {
    const alice = await user();
    const { taskService } = await import('../src/services/taskService.js');
    const { agentService } = await import('../src/services/agentService.js');
    const deck = await taskService.createTask(alice, { title: 'Build the deck' });
    const deckId = String(deck._id);

    mockOllama((call) =>
      call === 1
        ? ollamaResponse({
            tool_calls: [
              {
                function: {
                  name: 'plan_materials',
                  arguments: { taskId: deckId, items: [{ description: 'Deck screws', quantity: 2, unit: 'box' }] },
                },
              },
            ],
          })
        : ollamaResponse({ content: 'ok' })
    );
    const events = await collect(agentService.streamAgent(alice, 'plan the deck materials'));
    const proposal = events.find((event) => event.type === 'tool_proposal')!;
    const conversationId = String((events.find((event) => event.type === 'paused') as AgentEvent).conversationId);
    mockOllama(() => ollamaResponse({ content: 'Okay, not adding them.' }));
    await collect(agentService.resumeAfterApproval(alice, conversationId, String(proposal.id), 'reject'));
    assert.equal((await lines(deckId)).length, 0);
  });

  it('a small model\'s text tool call becomes an add_shopping_items proposal for the conversation project', async () => {
    const alice = await user();
    const home = await project(alice, 'Home');
    const { agentService } = await import('../src/services/agentService.js');
    const { TaskModel } = await import('../src/models/index.js');

    const text = `Adding those now.\n${JSON.stringify({ name: 'add_shopping_items', parameters: { items: 'milk and eggs' } })}`;
    mockOllama(() => ollamaResponse({ content: text }));

    const events = await collect(agentService.streamAgent(alice, 'add milk and eggs to groceries', undefined, home));
    const proposal = events.find((event) => event.type === 'tool_proposal');
    assert.ok(proposal, JSON.stringify(events));
    assert.equal(proposal.name, 'add_shopping_items');
    assert.equal(proposal.source, 'text_fallback');
    assert.equal(await TaskModel.countDocuments({ userId: alice, kind: 'shopping' }), 0, 'no list before approval');

    const conversationId = String(
      (events.find((event) => event.type === 'paused' || event.type === 'done') as AgentEvent).conversationId
    );
    mockOllama(() => ollamaResponse({ content: 'Added milk and eggs.' }));
    await collect(agentService.resumeAfterApproval(alice, conversationId, String(proposal.id), 'approve'));

    const list = await TaskModel.findOne({ userId: alice, kind: 'shopping' }).lean();
    assert.ok(list);
    assert.equal(list.title, 'Groceries');
    assert.deepEqual((list.projectIds ?? []).map(String), [home]);
    assert.deepEqual(
      ((list.materials ?? []) as unknown as Line[]).map((line) => [line.description, line.category]),
      [
        ['milk', 'Dairy'],
        ['eggs', 'Dairy'],
      ]
    );
  });
});
