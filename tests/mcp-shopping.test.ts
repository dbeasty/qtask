import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import {
  approve,
  callMcpTool,
  commitProject,
  commitTask,
  createMcpContext,
  parseToolResult,
  reject,
  resetMcpTestData,
  stageWriteWithMeta,
} from './helpers/mcp.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-mcp-shopping-secret';
process.env.SERVE_CLIENT = 'false';

let mongo: MongoMemoryServer;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  const { connectDb } = await import('../src/db/connection.js');
  await connectDb();
});

beforeEach(async () => {
  await resetMcpTestData();
});

after(async () => {
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.js');
  stopEmbeddingWorker();
  await mongoose.disconnect();
  await mongo.stop();
});

async function materials(taskId: string) {
  const { TaskModel } = await import('../src/models/index.js');
  const task = await TaskModel.findById(taskId).lean();
  return (task?.materials ?? []) as Array<{ description: string; category?: string; note?: string; status?: string }>;
}

describe('MCP shopping tools', () => {
  it('registers the shopping tools in the right groups', async () => {
    const { MCP_READ_TOOLS, MCP_WRITE_TOOLS } = await import('../src/mcp/toolGroups.js');
    assert.equal(MCP_READ_TOOLS.has('get_shopping_list'), true);
    for (const name of ['add_shopping_items', 'update_shopping_item', 'plan_materials']) {
      assert.equal(MCP_WRITE_TOOLS.has(name), true, name);
    }
  });

  it('stages add_shopping_items and creates the default list in the active project only on approval', async () => {
    const { ctx, userId } = await createMcpContext();
    const project = await commitProject(ctx, 'Household');
    const active = await callMcpTool(ctx, 'set_active_project', { projectId: project._id });
    assert.equal(active.success, true, active.text);

    const { proposalId } = await stageWriteWithMeta(ctx, 'add_shopping_items', { items: 'milk, 2 kg apples' });
    const { TaskModel } = await import('../src/models/index.js');
    assert.equal(await TaskModel.countDocuments({ userId, kind: 'shopping' }), 0);

    const approved = JSON.parse(await approve(ctx, proposalId)) as { taskId: string; createdList: boolean };
    assert.equal(approved.createdList, true);
    const list = await TaskModel.findById(approved.taskId).lean();
    assert.deepEqual((list?.projectIds ?? []).map(String), [project._id]);
    assert.deepEqual(
      (await materials(approved.taskId)).map((line) => [line.description, line.category]),
      [
        ['milk', 'Dairy'],
        ['apples', 'Produce'],
      ]
    );

    const read = await callMcpTool(ctx, 'get_shopping_list', {});
    assert.equal(read.success, true, read.text);
    const body = parseToolResult(read.text) as { count: number; lists: Array<{ items: Array<{ lineId: string }> }> };
    assert.equal(body.count, 2);

    const { proposalId: checkOff } = await stageWriteWithMeta(ctx, 'update_shopping_item', {
      taskId: approved.taskId,
      lineId: body.lists[0]!.items[0]!.lineId,
      status: 'purchased',
    });
    assert.equal((await materials(approved.taskId)).filter((line) => line.status === 'purchased').length, 0);
    await approve(ctx, checkOff);
    assert.equal((await materials(approved.taskId)).filter((line) => line.status === 'purchased').length, 1);
  });

  it('plan_materials writes nothing until approved, and nothing when rejected', async () => {
    const { ctx } = await createMcpContext();
    const roof = await commitTask(ctx, { title: 'Fix the roof' });
    const items = [
      { description: 'Shingles', quantity: 10, unit: 'bundle', unitPrice: 35 },
      { description: 'Drip edge', quantity: 6, unitPrice: 9 },
    ];

    const rejected = await stageWriteWithMeta(ctx, 'plan_materials', { taskId: roof._id, items });
    assert.equal((await materials(roof._id)).length, 0);
    await reject(ctx, rejected.proposalId);
    assert.equal((await materials(roof._id)).length, 0);

    const staged = await stageWriteWithMeta(ctx, 'plan_materials', { taskId: roof._id, items });
    assert.equal((await materials(roof._id)).length, 0);
    const result = JSON.parse(await approve(ctx, staged.proposalId)) as { estimateTotal: number; note: string };
    assert.equal(result.estimateTotal, 404);
    assert.match(result.note, /estimate/i);
    const stored = await materials(roof._id);
    assert.deepEqual(stored.map((line) => line.category), ['Roofing', 'Roofing']);
    assert.ok(stored.every((line) => line.note?.startsWith('AI estimate')));
  });

  it('read-only keys can read lists but not stage shopping writes', async () => {
    const { ctx } = await createMcpContext('read');
    const read = await callMcpTool(ctx, 'get_shopping_list', { scope: 'all' });
    assert.equal(read.success, true, read.text);
    for (const [name, args] of [
      ['add_shopping_items', { items: 'milk' }],
      ['update_shopping_item', { taskId: '507f1f77bcf86cd799439011', lineId: '507f1f77bcf86cd799439012', status: 'purchased' }],
      ['plan_materials', { taskId: '507f1f77bcf86cd799439011', items: [{ description: 'x', quantity: 1 }] }],
    ] as const) {
      const result = await callMcpTool(ctx, name, args);
      assert.equal(result.success, false, name);
      assert.match(result.text, /read-only/i);
    }
  });
});
