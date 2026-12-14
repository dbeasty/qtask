/**
 * Reading task photos with the vision model (docs/Shopping_Plan.md §5.7, Phase 6b), against a
 * stubbed model: answer parsing (incl. malformed output), receipt matching, the role rules for
 * reading and applying, that nothing is written before apply, the disabled / unavailable model,
 * and the approval-gated `read_photo` agent tool.
 *
 * Runs on any data backend (QTASK_TEST_BACKEND=kdb) and storage backend (STORAGE_BACKEND=kdb).
 */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { Express } from 'express';
import request, { serve } from './helpers/http.js';
import { waitForNewestToken } from './helpers/testEmail.js';
import { jpegWithExif } from './helpers/testImages.ts';
import {
  extractJsonObject,
  matchReceiptLines,
  matchScore,
  paidPerUnit,
  normalizeForMatch,
  parseAmount,
  parseItemsAnswer,
  parseReceiptAnswer,
  parseShelfTagAnswer,
  VisionParseError,
} from '../src/utils/photoVisionParse.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-for-ci-only';
process.env.SERVE_CLIENT = 'false';
// Nothing listens here: the real (unstubbed) model call must fail fast and degrade to a 503.
process.env.OLLAMA_VISION_BASE_URL = 'http://127.0.0.1:9';
process.env.PHOTO_VISION_TIMEOUT_MS = '2000';

describe('vision answer parsing', () => {
  it('finds the JSON object in prose and code fences, and rejects anything else', () => {
    assert.deepEqual(extractJsonObject('Sure! ```json\n{"items": []}\n```'), { items: [] });
    for (const bad of ['', 'no json here', '{"items": [', '[1,2,3]', '{broken: yes}']) {
      assert.throws(() => extractJsonObject(bad), VisionParseError, bad);
    }
  });

  it('reads prices in the forms models write them', () => {
    assert.equal(parseAmount(3.49), 3.49);
    assert.equal(parseAmount('$3.49'), 3.49);
    assert.equal(parseAmount('3,49 €'), 3.49);
    assert.equal(parseAmount('1,234.50'), 1234.5);
    assert.equal(parseAmount('free'), undefined);
    assert.equal(parseAmount(-2), undefined);
    assert.equal(parseAmount(Number.NaN), undefined);
    assert.equal(parseAmount(null), undefined);
  });

  it('parses list items, dropping junk and duplicates', () => {
    const items = parseItemsAnswer(
      JSON.stringify({
        items: [
          { description: '  Milk ', quantity: 2, unit: 'litres' },
          'eggs',
          { description: 'milk' },
          { description: '' },
          { quantity: 3 },
          42,
          { name: 'Roofing nails', qty: '1', unit: 'box' },
          { description: 'Bananas', quantity: -1 },
        ],
      })
    );
    assert.deepEqual(items, [
      { description: 'Milk', quantity: 2, unit: 'l' },
      { description: 'eggs' },
      { description: 'Roofing nails', quantity: 1, unit: 'box' },
      { description: 'Bananas' },
    ]);
    assert.deepEqual(parseItemsAnswer('{"items": []}'), []);
    assert.throws(() => parseItemsAnswer('{"things": ["milk"]}'), VisionParseError);
    assert.throws(() => parseItemsAnswer('{"items": "milk, eggs"}'), VisionParseError);
  });

  it('parses receipts: unit price from the line total, totals and payments skipped', () => {
    const receipt = parseReceiptAnswer(
      JSON.stringify({
        store: 'Corner Shop',
        total: '$12.47',
        lines: [
          { text: 'GRK YOGURT 500G', quantity: 2, price: '5.98' },
          { text: 'ROOFING NAILS 1LB', unitPrice: 6.49, price: 6.49 },
          { text: 'SUBTOTAL', price: 12.47 },
          { text: 'VISA', price: 12.47 },
          { text: 'MYSTERY', price: 'n/a' },
          { price: 1 },
        ],
      })
    );
    assert.equal(receipt.store, 'Corner Shop');
    assert.equal(receipt.total, 12.47);
    assert.deepEqual(receipt.lines, [
      { text: 'GRK YOGURT 500G', quantity: 2, price: 5.98, unitPrice: 2.99 },
      { text: 'ROOFING NAILS 1LB', price: 6.49, unitPrice: 6.49 },
    ]);
    assert.throws(() => parseReceiptAnswer('{"store": "x"}'), VisionParseError);
  });

  it('parses shelf tags with aisle and bay as one plain location', () => {
    assert.deepEqual(parseShelfTagAnswer('{"product": "Roofing nails 1 lb", "price": "$6.49", "unit": "each", "aisle": "24", "bay": "B4"}'), {
      product: 'Roofing nails 1 lb',
      price: 6.49,
      priceUnit: 'each',
      location: 'Aisle 24 · Bay B4',
    });
    assert.deepEqual(parseShelfTagAnswer('{"price": 2}'), { price: 2 });
    assert.throws(() => parseShelfTagAnswer('{"aisle": "3"}'), VisionParseError);
  });
});

describe('receipt matching', () => {
  it('normalises receipt shorthand, sizes and plurals', () => {
    assert.deepEqual(normalizeForMatch('GRK YOGURT 500G'), ['greek', 'yogurt']);
    assert.deepEqual(normalizeForMatch('Bananas, organic'), ['banana', 'organic']);
    assert.deepEqual(normalizeForMatch('2% Milk'), ['milk']);
  });

  it('scores the same item highly and different items low', () => {
    assert.ok(matchScore('GRK YOGURT 500G', 'Greek yogurt') >= 0.9);
    assert.ok(matchScore('ROOFING NAILS 1LB', 'Roofing nails') >= 0.9);
    assert.ok(matchScore('BANANAS', 'Banana') >= 0.9);
    assert.ok(matchScore('CHOC CHIP COOKIES', 'Milk') < 0.5);
    assert.equal(matchScore('1234', 'Milk'), 0);
  });

  it('pairs each receipt line with at most one list line, best pairs first', () => {
    const candidates = [
      { lineId: 'a', subtaskPath: [], description: 'Greek yogurt' },
      { lineId: 'b', subtaskPath: [], description: 'Plain yogurt' },
      { lineId: 'c', subtaskPath: ['s1'], description: 'Roofing nails' },
    ];
    const { matches, unmatched } = matchReceiptLines(
      [
        { text: 'YOGURT PLAIN', unitPrice: 1.5 },
        { text: 'GRK YOGURT', unitPrice: 2.99 },
        { text: 'RFG NLS', unitPrice: 6.49 },
        { text: 'CHOC CHIP COOKIES', unitPrice: 3 },
      ],
      candidates
    );
    assert.deepEqual(
      matches.map((m) => [m.receipt.text, m.line.lineId]),
      [
        ['YOGURT PLAIN', 'b'],
        ['GRK YOGURT', 'a'],
        ['RFG NLS', 'c'],
      ]
    );
    assert.deepEqual(unmatched.map((line) => line.text), ['CHOC CHIP COOKIES']);
  });

  it('spreads one receipt line over the quantity on the list, so the total stays what was paid', () => {
    const per = (line: object, quantity: number, more: object[] = []) =>
      paidPerUnit(line as never, quantity, [line, ...more] as never);
    assert.equal(per({ text: 'EGGS FREE RNG 12', quantity: 1, price: 2.95, unitPrice: 2.95 }, 12), 0.2458);
    assert.equal(per({ text: 'CHICKEN BRST', price: 11.25, unitPrice: 11.25 }, 1.5), 7.5);
    assert.equal(per({ text: 'MILK', quantity: 2, price: 3.1, unitPrice: 1.55 }, 2), 1.55);
    assert.equal(per({ text: 'YOGURT', quantity: 2, price: 5.98, unitPrice: 2.99 }, 3), 2.99, 'the receipt counts for itself');
    const milk = { text: 'MILK', price: 1.5, unitPrice: 1.5 };
    assert.equal(per(milk, 2, [{ ...milk }]), 1.5, 'the same item scanned twice');
    assert.equal(per({ text: 'NAILS', unitPrice: 6.49 }, 2), 6.49);
  });
});

let mongo: MongoMemoryServer;
let app: Express;
let storageRoot: string;
let testStorage: import('./helpers/testObjectStorage.ts').TestObjectStorage;
type Vision = typeof import('../src/services/photoVisionService.js');
let vision: Vision;

/** What the stubbed model answers next, and every call it got. */
let answer = '{}';
const calls: Array<{ mode: string; bytes: number; userId: string }> = [];

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qtask-photo-vision-'));
  const { createTestObjectStorage } = await import('./helpers/testObjectStorage.ts');
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  testStorage = await createTestObjectStorage(storageRoot, Number(process.env.KDB_TEST_PORT_STORAGE_PHOTO_VISION ?? 7931));
  setObjectStorageForTests(testStorage.storage);
  const { createApp } = await import('../src/app.js');
  app = await serve(await createApp({ connect: true, startWorker: false }));
  vision = await import('../src/services/photoVisionService.js');
});

after(async () => {
  vision?.setPhotoVisionModelForTests(null);
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.js');
  stopEmbeddingWorker();
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  setObjectStorageForTests(null);
  await testStorage.stop();
  await fs.rm(storageRoot, { recursive: true, force: true });
  await mongoose.disconnect();
  await mongo.stop();
});

function stubModel() {
  vision.setPhotoVisionModelForTests(async ({ image, mode, userId }) => {
    calls.push({ mode, bytes: image.length, userId });
    return { text: answer, model: 'stub-vision' };
  });
}

async function registerAndVerify(email: string, password = 'password1234') {
  const { testEmailOutbox } = await import('../src/services/emailService.js');
  const previous = testEmailOutbox.verification.length;
  await request(app).post('/api/auth/register').send({ email, password, acceptLegal: true }).expect(201);
  const token = await waitForNewestToken(() => testEmailOutbox.verification, previous);
  await request(app).post('/api/auth/verify-email').send({ token }).expect(200);
  const login = await request(app).post('/api/auth/login').send({ email, password }).expect(200);
  const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`).expect(200);
  return { token: login.body.token as string, userId: me.body.user.id as string, email };
}

type User = Awaited<ReturnType<typeof registerAndVerify>>;
type Line = { _id: string; description: string; quantity: number; unit?: string; status?: string; actualUnitPrice?: number; category?: string };

function auth(user: User) {
  return { Authorization: `Bearer ${user.token}` };
}

async function invite(owner: User, invitee: User, projectId: string, role: 'editor' | 'executor' | 'viewer') {
  const res = await request(app)
    .post(`/api/projects/${projectId}/collaborators`)
    .set(auth(owner))
    .send({ email: invitee.email, role })
    .expect(201);
  await request(app).post(`/api/invites/${res.body.invite._id}/accept`).set(auth(invitee)).expect(200);
}

async function getTask(user: User, taskId: string) {
  const res = await request(app).get(`/api/tasks/${taskId}`).set(auth(user)).expect(200);
  return (res.body.task ?? res.body) as { _id: string; materials: Line[]; subtasks: Array<{ _id: string; materials?: Line[] }> };
}

async function uploadPhoto(user: User, taskId: string, role: string, materialLineId?: string) {
  const req = request(app).post(`/api/tasks/${taskId}/attachments`).set(auth(user)).field('role', role);
  if (materialLineId) req.field('materialLineId', materialLineId);
  req.attach('photo', jpegWithExif(), { filename: 'photo.jpg', contentType: 'image/jpeg' });
  const res = await req.expect(201);
  return res.body.attachment._id as string;
}

function read(user: User, attachmentId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/attachments/${attachmentId}/read`).set(auth(user)).send(body);
}

describe('reading photos', () => {
  let owner: User;
  let editor: User;
  let executor: User;
  let viewer: User;
  let outsider: User;
  let projectId: string;
  let taskId: string;
  let lineIds: Record<string, string>;
  let subtaskId: string;

  before(async () => {
    owner = await registerAndVerify('vision-owner@example.com');
    editor = await registerAndVerify('vision-editor@example.com');
    executor = await registerAndVerify('vision-executor@example.com');
    viewer = await registerAndVerify('vision-viewer@example.com');
    outsider = await registerAndVerify('vision-outsider@example.com');
    const res = await request(app).post('/api/projects').set(auth(owner)).send({ name: 'Home' }).expect(201);
    projectId = res.body.project._id;
    await invite(owner, editor, projectId, 'editor');
    await invite(owner, executor, projectId, 'executor');
    await invite(owner, viewer, projectId, 'viewer');

    const created = await request(app)
      .post('/api/tasks')
      .set(auth(owner))
      .send({
        title: 'Groceries',
        kind: 'shopping',
        projectId,
        materials: [
          { description: 'Greek yogurt', quantity: 2, unitPrice: 2.5, status: 'purchased' },
          { description: 'Bananas', quantity: 6, unitPrice: 0.3, status: 'purchased' },
          { description: 'Milk', quantity: 1, unitPrice: 1.2 },
        ],
        subtasks: [{ title: 'Hardware', materials: [{ description: 'Roofing nails', quantity: 1, unitPrice: 6, status: 'purchased' }] }],
      })
      .expect(201);
    const task = created.body.task as { _id: string; materials: Line[]; subtasks: Array<{ _id: string; materials: Line[] }> };
    taskId = task._id;
    subtaskId = task.subtasks[0]!._id;
    lineIds = Object.fromEntries(
      [...task.materials, ...task.subtasks[0]!.materials].map((line) => [line.description, line._id])
    );
  });

  beforeEach(() => {
    calls.length = 0;
    delete process.env.PHOTO_VISION_ENABLED;
    stubModel();
  });

  it('proposes items from a list photo and writes nothing until applied', async () => {
    const photoId = await uploadPhoto(owner, taskId, 'reference');
    answer = 'Here you go: {"items": [{"description": "Eggs", "quantity": 12}, {"description": "Bread"}, {"description": "Paint brush", "quantity": "2", "unit": "pcs"}]}';
    const before = await getTask(owner, taskId);

    const res = await read(editor, photoId, { mode: 'items' }).expect(200);
    const proposal = res.body.proposal;
    assert.equal(proposal.mode, 'items');
    assert.equal(proposal.taskId, taskId);
    assert.equal(proposal.attachmentId, photoId);
    assert.equal(proposal.model, 'stub-vision');
    assert.deepEqual(
      proposal.items.map((item: { description: string; quantity?: number }) => [item.description, item.quantity]),
      [['Eggs', 12], ['Bread', undefined], ['Paint brush', 2]]
    );
    assert.ok(proposal.items[0].category, 'categorised');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.mode, 'items');
    assert.ok(calls[0]!.bytes > 0, 'model got the stored photo');
    assert.deepEqual(await getTask(owner, taskId), before, 'reading wrote nothing');

    // The user drops "Paint brush" and fixes the egg count before applying.
    const applied = await request(app)
      .post(`/api/attachments/${photoId}/read/apply-items`)
      .set(auth(editor))
      .send({ items: [{ description: 'Eggs', quantity: 6 }, { description: 'Bread', category: 'Bakery' }] })
      .expect(200);
    assert.equal(applied.body.added, 2);
    const after = await getTask(owner, taskId);
    const added = after.materials.filter((line) => ['Eggs', 'Bread'].includes(line.description));
    assert.deepEqual(added.map((line) => [line.description, line.quantity]), [['Eggs', 6], ['Bread', 1]]);
    assert.equal(added[1]!.category, 'Bakery');
    assert.ok(!after.materials.some((line) => line.description === 'Paint brush'));

    // Into a subtask, too.
    await request(app)
      .post(`/api/attachments/${photoId}/read/apply-items`)
      .set(auth(owner))
      .send({ subtaskPath: [subtaskId], items: [{ description: 'Flashing' }] })
      .expect(200);
    const withSub = await getTask(owner, taskId);
    assert.ok(withSub.subtasks[0]!.materials!.some((line) => line.description === 'Flashing'));
  });

  it('matches a receipt to purchased lines and applies only the prices kept', async () => {
    const photoId = await uploadPhoto(executor, taskId, 'receipt');
    answer = JSON.stringify({
      store: 'Corner Shop',
      total: 18.95,
      lines: [
        { text: 'GRK YOGURT 500G', quantity: 2, price: 5.98 },
        { text: 'BANANAS', price: 1.74, quantity: 6 },
        { text: 'RFG NAILS 1LB', price: 6.49 },
        { text: 'MILK 2%', price: 1.29 },
        { text: 'CHOC CHIP COOKIES', price: 3.45 },
        { text: 'TOTAL', price: 18.95 },
      ],
    });
    const before = await getTask(owner, taskId);

    const res = await read(executor, photoId, { mode: 'receipt' }).expect(200);
    const proposal = res.body.proposal;
    assert.equal(proposal.mode, 'receipt');
    assert.equal(proposal.store, 'Corner Shop');
    assert.equal(proposal.total, 18.95);
    const byLine = Object.fromEntries(
      proposal.prices.map((p: { lineId: string; actualUnitPrice: number; subtaskPath: string[] }) => [p.lineId, p])
    );
    assert.equal(byLine[lineIds['Greek yogurt']!].actualUnitPrice, 2.99);
    assert.equal(byLine[lineIds['Bananas']!].actualUnitPrice, 0.29);
    assert.equal(byLine[lineIds['Roofing nails']!].actualUnitPrice, 6.49);
    assert.deepEqual(byLine[lineIds['Roofing nails']!].subtaskPath, [subtaskId]);
    assert.equal(byLine[lineIds['Milk']!], undefined, 'still-needed lines are not matched');
    assert.deepEqual(
      proposal.unmatched.map((u: { text: string }) => u.text),
      ['MILK 2%', 'CHOC CHIP COOKIES']
    );
    assert.deepEqual(await getTask(owner, taskId), before, 'reading wrote nothing');

    // The shopper un-ticks the bananas and applies the rest.
    const kept = proposal.prices.filter((p: { lineId: string }) => p.lineId !== lineIds['Bananas']);
    const applied = await request(app)
      .post(`/api/attachments/${photoId}/read/apply-prices`)
      .set(auth(executor))
      .send({ prices: kept.map((p: Record<string, unknown>) => ({ lineId: p.lineId, subtaskPath: p.subtaskPath, actualUnitPrice: p.actualUnitPrice })) })
      .expect(200);
    assert.equal(applied.body.updated, 2);
    const after = await getTask(owner, taskId);
    const line = (id: string) =>
      [...after.materials, ...(after.subtasks[0]!.materials ?? [])].find((candidate) => candidate._id === id)!;
    assert.equal(line(lineIds['Greek yogurt']!).actualUnitPrice, 2.99);
    assert.equal(line(lineIds['Roofing nails']!).actualUnitPrice, 6.49);
    assert.equal(line(lineIds['Bananas']!).actualUnitPrice, undefined);

    // A line that is not on the list is refused before anything is written.
    await request(app)
      .post(`/api/attachments/${photoId}/read/apply-prices`)
      .set(auth(executor))
      .send({ prices: [{ lineId: lineIds['Bananas'], actualUnitPrice: 9 }, { lineId: '0123456789abcdef01234567', actualUnitPrice: 1 }] })
      .expect(404);
    assert.equal(line(lineIds['Bananas']!).actualUnitPrice, undefined);
    assert.equal((await getTask(owner, taskId)).materials.find((l) => l._id === lineIds['Bananas'])!.actualUnitPrice, undefined);
  });

  it('reads a shelf tag into a price for the photo\'s own line, with aisle and bay', async () => {
    const photoId = await uploadPhoto(executor, taskId, 'location', lineIds['Milk']);
    answer = '{"product": "Organic whole milk 1L", "price": "1.49", "unit": "each", "aisle": "Aisle 7", "bay": "3"}';
    const res = await read(executor, photoId, { mode: 'shelf_tag' }).expect(200);
    const proposal = res.body.proposal;
    assert.equal(proposal.price, 1.49);
    assert.equal(proposal.location, 'Aisle 7 · Bay 3');
    assert.deepEqual(
      proposal.prices.map((p: { lineId: string; actualUnitPrice: number }) => [p.lineId, p.actualUnitPrice]),
      [[lineIds['Milk'], 1.49]]
    );

    // Without a line on the photo, the closest open line by name.
    const loose = await uploadPhoto(executor, taskId, 'location');
    answer = '{"product": "GRK YOGURT", "price": 3.19}';
    const looseRes = await read(executor, loose, { mode: 'shelf_tag' }).expect(200);
    assert.equal(looseRes.body.proposal.prices[0].lineId, lineIds['Greek yogurt']);
    answer = '{"product": "Garden hose", "price": 30}';
    const none = await read(executor, loose, { mode: 'shelf_tag' }).expect(200);
    assert.deepEqual(none.body.proposal.prices, []);
  });

  it('holds reading and applying to the roles that may write the result', async () => {
    const photoId = await uploadPhoto(owner, taskId, 'general');
    answer = '{"items": [{"description": "Eggs"}], "lines": []}';
    const before = await getTask(owner, taskId);

    // Items need an editor; prices an executor; a viewer may do neither; outsiders see nothing.
    await read(executor, photoId, { mode: 'items' }).expect(403);
    await read(viewer, photoId, { mode: 'items' }).expect(403);
    await read(viewer, photoId, { mode: 'receipt' }).expect(403);
    await read(outsider, photoId, { mode: 'receipt' }).expect(404);
    await read(executor, photoId, { mode: 'receipt' }).expect(200);
    assert.equal(calls.length, 1, 'refused reads never reach the model');

    await request(app)
      .post(`/api/attachments/${photoId}/read/apply-items`)
      .set(auth(executor))
      .send({ items: [{ description: 'Eggs' }] })
      .expect(403);
    await request(app)
      .post(`/api/attachments/${photoId}/read/apply-prices`)
      .set(auth(viewer))
      .send({ prices: [{ lineId: lineIds['Milk'], actualUnitPrice: 1 }] })
      .expect(403);
    await request(app)
      .post(`/api/attachments/${photoId}/read/apply-prices`)
      .set(auth(outsider))
      .send({ prices: [{ lineId: lineIds['Milk'], actualUnitPrice: 1 }] })
      .expect(404);
    assert.deepEqual(await getTask(owner, taskId), before, 'refused applies wrote nothing');

    // Bad bodies.
    await read(owner, photoId, { mode: 'barcode' }).expect(400);
    await read(owner, photoId, { mode: 'items', extra: true }).expect(400);
    await request(app).post(`/api/attachments/${photoId}/read/apply-items`).set(auth(owner)).send({ items: [] }).expect(400);
  });

  it('answers 502 on malformed model output and writes nothing', async () => {
    const photoId = await uploadPhoto(owner, taskId, 'receipt');
    const before = await getTask(owner, taskId);
    for (const bad of ['I cannot read this image.', '{"lines": "GRK YOGURT 2.99"}', '{"lines": [', '']) {
      answer = bad;
      const res = await read(owner, photoId, { mode: 'receipt' });
      assert.equal(res.status, 502, `${JSON.stringify(bad)} → ${res.status}`);
      assert.match(res.body.error, /unreadable/);
    }
    assert.deepEqual(await getTask(owner, taskId), before);
  });

  it('answers 503 when photo reading is turned off, without calling the model', async () => {
    const photoId = await uploadPhoto(owner, taskId, 'reference');
    process.env.PHOTO_VISION_ENABLED = 'false';
    const health = await request(app).get('/health').expect(200);
    assert.equal(health.body.features.photoVision, false);
    const res = await read(owner, photoId, { mode: 'items' }).expect(503);
    assert.match(res.body.error, /turned off/);
    assert.equal(calls.length, 0);
    delete process.env.PHOTO_VISION_ENABLED;
    assert.equal((await request(app).get('/health').expect(200)).body.features.photoVision, true);
  });

  it('answers 503 when the vision model cannot be reached', async () => {
    const photoId = await uploadPhoto(owner, taskId, 'reference');
    vision.setPhotoVisionModelForTests(null);
    const res = await read(owner, photoId, { mode: 'items' }).expect(503);
    assert.match(res.body.error, /unavailable/);
  });

  describe('read_photo agent tool', () => {
    async function tool(user: User, args: Record<string, unknown>) {
      const { executeTool } = await import('../src/agent/tools.js');
      return executeTool('read_photo', args, user.userId, { source: 'agent' });
    }

    it('is a write tool that needs approval, in the agent and over MCP', async () => {
      const { isWriteTool, KNOWN_TOOL_NAMES } = await import('../src/agent/toolPolicy.js');
      const { MCP_WRITE_TOOLS } = await import('../src/mcp/toolGroups.js');
      assert.equal(isWriteTool('read_photo'), true);
      assert.ok(KNOWN_TOOL_NAMES.includes('read_photo'));
      assert.ok(MCP_WRITE_TOOLS.has('read_photo'));
    });

    it('returns a proposal for a photo, or the task\'s newest matching photo, and writes nothing', async () => {
      await uploadPhoto(owner, taskId, 'receipt');
      const newest = await uploadPhoto(owner, taskId, 'receipt');
      answer = '{"lines": [{"text": "BANANAS 6", "price": 1.8, "quantity": 6}]}';
      const before = await getTask(owner, taskId);

      const result = await tool(owner, { mode: 'receipt', taskId });
      assert.equal(result.success, true, result.text);
      const body = JSON.parse(result.text);
      assert.equal(body.proposal.attachmentId, newest);
      assert.equal(body.proposal.prices[0].lineId, lineIds['Bananas']);
      assert.equal(body.proposal.prices[0].actualUnitPrice, 0.3);
      assert.match(body.note, /Nothing was written/);
      assert.deepEqual(await getTask(owner, taskId), before);

      // Small-model argument shapes.
      const photoId = await uploadPhoto(owner, taskId, 'reference');
      answer = '{"items": ["Eggs"]}';
      const viaAlias = await tool(owner, { mode: 'shopping list', photoId });
      assert.equal(viaAlias.success, true, viaAlias.text);
      assert.equal(JSON.parse(viaAlias.text).proposal.items[0].description, 'Eggs');

      // Role rules hold through the tool too.
      const denied = await tool(viewer, { mode: 'items', attachmentId: photoId });
      assert.equal(denied.success, false);
      const noPhoto = await tool(owner, { mode: 'receipt' });
      assert.equal(noPhoto.success, false);
    });
  });
});
