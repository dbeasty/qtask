/**
 * The cloud side: an authenticated, per-user view of the hub engine. Who may pull and push
 * what is decided by `HubAuthorizer` (authorizer.ts).
 */

import { Router, type Request, type Response } from 'express';
import { getHubEngine } from './runtime.js';
import { HubAuthorizer } from './authorizer.js';
import { BlobService, BlobStore } from './blobs.js';
import type { SyncEngine } from './engine.js';

export { HubAuthorizer, EXECUTOR_TASK_FIELDS } from './authorizer.js';

/**
 * The hub's photo bytes: its own object storage, the upload size limits. One per hub engine.
 * Config and storage are loaded on first use, so importing the router stays free of them.
 */
const hubBlobStores = new WeakMap<SyncEngine, BlobStore>();
export async function hubBlobStore(engine: SyncEngine): Promise<BlobStore> {
  let blobs = hubBlobStores.get(engine);
  if (!blobs) {
    const { config } = await import('../config/index.js');
    const { getObjectStorage } = await import('../services/storage/index.js');
    blobs =
      hubBlobStores.get(engine) ??
      new BlobStore({
        engine,
        storage: () => getObjectStorage(),
        limits: { maxFullBytes: config.attachments.maxPhotoBytes, maxThumbBytes: config.attachments.maxThumbBytes },
      });
    hubBlobStores.set(engine, blobs);
  }
  return blobs;
}

/** Express router for `/api/sync`. Mount behind `requireAuth`. */
export function createSyncRouter(): Router {
  const router = Router();

  function serviceFor(req: Request, res: Response) {
    const engine = getHubEngine();
    if (!engine) {
      res.status(503).json({ error: 'Sync is not enabled on this server' });
      return undefined;
    }
    const userId = req.auth!.userId;
    return engine.service(new HubAuthorizer(engine.store, userId));
  }

  router.post('/hello', async (req, res, next) => {
    try {
      const service = serviceFor(req, res);
      if (service) res.json(await service.hello(req.body));
    } catch (error) {
      next(error);
    }
  });

  router.post('/pull', async (req, res, next) => {
    try {
      const service = serviceFor(req, res);
      if (!service) return;
      const { from, cursor, limit, sig } = req.body ?? {};
      if (typeof from !== 'string' || typeof cursor !== 'number' || typeof limit !== 'number') {
        res.status(400).json({ error: 'from, cursor and limit are required' });
        return;
      }
      res.json(await service.pull({ from, cursor, limit, sig: typeof sig === 'string' ? sig : undefined }));
    } catch (error) {
      next(error);
    }
  });

  router.post('/push', async (req, res, next) => {
    try {
      const service = serviceFor(req, res);
      if (!service) return;
      const { from, docs, more } = req.body ?? {};
      if (typeof from !== 'string' || !Array.isArray(docs)) {
        res.status(400).json({ error: 'from and docs are required' });
        return;
      }
      res.json(await service.push({ from, docs, more: more === true }));
    } catch (error) {
      next(error);
    }
  });

  // Photo bytes (shopping plan Phase 8b): a reconnecting device fetches what it lacks and
  // pushes what it captured offline. Served and stored only for attachments the caller may read.
  async function blobServiceFor(req: Request, res: Response) {
    const engine = getHubEngine();
    if (!engine) {
      res.status(503).json({ error: 'Sync is not enabled on this server' });
      return undefined;
    }
    return new BlobService(await hubBlobStore(engine), { authorizer: new HubAuthorizer(engine.store, req.auth!.userId), kind: 'http' });
  }

  for (const op of ['need', 'get', 'put'] as const) {
    router.post(`/blobs/${op}`, async (req, res, next) => {
      try {
        const service = await blobServiceFor(req, res);
        if (!service) return;
        const body = req.body ?? {};
        const list = op === 'put' ? body.blobs : body.refs;
        if (!Array.isArray(list)) {
          res.status(400).json({ error: op === 'put' ? 'blobs is required' : 'refs is required' });
          return;
        }
        if (op === 'need') res.json(await service.blobNeed({ refs: list }));
        else if (op === 'get') res.json(await service.blobGet({ refs: list, maxBytes: typeof body.maxBytes === 'number' ? body.maxBytes : undefined }));
        else res.json(await service.blobPut({ blobs: list }));
      } catch (error) {
        next(error);
      }
    });
  }

  // Liveness for the device's "can I reach the hub" check; deliberately says nothing
  // about how much data the server holds.
  router.get('/status', (req, res) => {
    const engine = getHubEngine();
    if (!engine) {
      res.status(503).json({ error: 'Sync is not enabled on this server' });
      return;
    }
    res.json({ role: engine.role, nodeId: engine.nodeId, serverTime: new Date().toISOString() });
  });

  return router;
}
