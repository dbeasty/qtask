/**
 * Task photos (docs/Shopping_Plan.md §3.5):
 *
 *   GET    /api/tasks/:id/attachments?role=&materialLineId=&path=a,b   list (path='' = task's own)
 *   POST   /api/tasks/:id/attachments                                  multipart: photo, thumb?, role, path?, materialLineId?, caption?, takenAt?, width?, height?
 *   GET    /api/attachments/:attachmentId                              metadata
 *   GET    /api/attachments/:attachmentId/file | /thumb                bytes (authenticated)
 *   PATCH  /api/attachments/:attachmentId                              { caption?, role? }
 *   DELETE /api/attachments/:attachmentId
 *
 * Reading a photo with the vision model (§5.7) — proposals only, applied after review:
 *   POST   /api/attachments/:attachmentId/read                         { mode: items|receipt|shelf_tag, taskId? } → { proposal }
 *   POST   /api/attachments/:attachmentId/read/apply-items             { taskId?, subtaskPath?, items } (editor)
 *   POST   /api/attachments/:attachmentId/read/apply-prices            { taskId?, prices } (executor or better)
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config/index.js';
import { getUserId } from '../middleware/index.js';
import { validateBody } from '../middleware/validate.js';
import { attachmentService } from '../services/attachmentService.js';
import { PHOTO_READ_MODES, photoVisionService } from '../services/photoVisionService.js';
import { isPhotoRole, PHOTO_ROLES } from '../types/attachment.js';
import { HttpError } from '../utils/httpError.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    // The thumbnail's own (smaller) limit is checked by the service.
    fileSize: Math.max(config.attachments.maxPhotoBytes, config.attachments.maxThumbBytes),
    files: 2,
    fields: 20,
  },
});

function handleUploadErrors(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'Photo exceeds the maximum size' });
      return;
    }
    res.status(400).json({ error: 'Invalid upload' });
    return;
  }
  next(error);
}

function parsePath(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, 'Invalid path');
  return raw.split(',').map((id) => id.trim()).filter(Boolean);
}

function optionalNumber(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function optionalDate(raw: unknown): Date | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw new HttpError(400, 'Invalid takenAt');
  return date;
}

function taskIdOf(req: Request): string {
  return String((req.params as Record<string, string>).id);
}

/** Mounted on the tasks router: `/:id/attachments`. */
export const taskAttachmentsRouter = Router({ mergeParams: true });

taskAttachmentsRouter.get('/', async (req, res, next) => {
  try {
    const role = req.query.role;
    if (role !== undefined && !isPhotoRole(role)) throw new HttpError(400, 'Invalid role');
    const materialLineId = typeof req.query.materialLineId === 'string' ? req.query.materialLineId : undefined;
    const attachments = await attachmentService.list(getUserId(req), taskIdOf(req), {
      role: role as (typeof PHOTO_ROLES)[number] | undefined,
      materialLineId,
      subtaskPath: parsePath(req.query.path),
    });
    res.json({ attachments });
  } catch (error) {
    next(error);
  }
});

taskAttachmentsRouter.post(
  '/',
  upload.fields([
    { name: 'photo', maxCount: 1 },
    { name: 'thumb', maxCount: 1 },
  ]),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
      const photo = files.photo?.[0];
      if (!photo) throw new HttpError(400, 'photo is required');
      const thumb = files.thumb?.[0];
      const body = req.body as Record<string, unknown>;
      const role = body.role ?? 'general';
      if (!isPhotoRole(role)) throw new HttpError(400, 'Invalid role');
      const caption = typeof body.caption === 'string' ? body.caption : undefined;
      if (caption && caption.length > 500) throw new HttpError(400, 'Caption is too long');

      const attachment = await attachmentService.create(getUserId(req), taskIdOf(req), {
        photo: { buffer: photo.buffer },
        thumb: thumb ? { buffer: thumb.buffer } : undefined,
        role,
        subtaskPath: parsePath(body.path) ?? [],
        materialLineId: typeof body.materialLineId === 'string' && body.materialLineId ? body.materialLineId : undefined,
        caption,
        takenAt: optionalDate(body.takenAt),
        width: optionalNumber(body.width),
        height: optionalNumber(body.height),
      });
      res.status(201).json({ attachment });
    } catch (error) {
      next(error);
    }
  }
);
taskAttachmentsRouter.use(handleUploadErrors);

/** Mounted at `/api/attachments`. */
export const attachmentsRouter = Router();

attachmentsRouter.get('/:attachmentId', async (req, res, next) => {
  try {
    res.json({ attachment: await attachmentService.get(getUserId(req), String(req.params.attachmentId)) });
  } catch (error) {
    next(error);
  }
});

for (const variant of ['file', 'thumb'] as const) {
  attachmentsRouter.get(`/:attachmentId/${variant}`, async (req, res, next) => {
    try {
      const stored = await attachmentService.getBytes(getUserId(req), String(req.params.attachmentId), variant);
      const etag = `"${stored.sha256}${variant === 'thumb' ? '-t' : ''}"`;
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('ETag', etag);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      res.type(stored.contentType).send(stored.body);
    } catch (error) {
      next(error);
    }
  });
}

const updateSchema = z
  .object({
    caption: z.string().max(500).nullable().optional(),
    role: z.enum(PHOTO_ROLES).optional(),
  })
  .strict();

attachmentsRouter.patch('/:attachmentId', validateBody(updateSchema), async (req, res, next) => {
  try {
    const attachment = await attachmentService.update(getUserId(req), String(req.params.attachmentId), req.body);
    res.json({ attachment });
  } catch (error) {
    next(error);
  }
});

attachmentsRouter.delete('/:attachmentId', async (req, res, next) => {
  try {
    await attachmentService.delete(getUserId(req), String(req.params.attachmentId));
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');

const readSchema = z
  .object({
    mode: z.enum(PHOTO_READ_MODES),
    taskId: objectId.optional(),
  })
  .strict();

attachmentsRouter.post('/:attachmentId/read', validateBody(readSchema), async (req, res, next) => {
  try {
    const { mode, taskId } = req.body as z.infer<typeof readSchema>;
    const proposal = await photoVisionService.read(getUserId(req), String(req.params.attachmentId), mode, { taskId });
    res.json({ proposal });
  } catch (error) {
    next(error);
  }
});

const applyItemsSchema = z
  .object({
    taskId: objectId.optional(),
    subtaskPath: z.array(objectId).max(20).optional(),
    items: z
      .array(
        z
          .object({
            description: z.string().trim().min(1).max(500),
            quantity: z.number().positive().max(100_000).optional(),
            unit: z.string().trim().max(32).optional(),
            category: z.string().trim().max(64).optional(),
          })
          .strip()
      )
      .min(1)
      .max(100),
  })
  .strict();

attachmentsRouter.post('/:attachmentId/read/apply-items', validateBody(applyItemsSchema), async (req, res, next) => {
  try {
    const result = await photoVisionService.applyItems(getUserId(req), String(req.params.attachmentId), req.body);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

const applyPricesSchema = z
  .object({
    taskId: objectId.optional(),
    prices: z
      .array(
        z
          .object({
            lineId: objectId,
            subtaskPath: z.array(objectId).max(20).optional(),
            actualUnitPrice: z.number().min(0).max(1_000_000),
          })
          .strip()
      )
      .min(1)
      .max(150),
  })
  .strict();

attachmentsRouter.post('/:attachmentId/read/apply-prices', validateBody(applyPricesSchema), async (req, res, next) => {
  try {
    const result = await photoVisionService.applyPrices(getUserId(req), String(req.params.attachmentId), req.body);
    res.json(result);
  } catch (error) {
    next(error);
  }
});
