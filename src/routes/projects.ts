import { Router } from 'express';
import { z } from 'zod';
import { getUserId } from '../middleware/index.js';
import { validateBody } from '../middleware/validate.js';
import { projectService } from '../services/projectService.js';
import { inviteService } from '../services/inviteService.js';
import { projectStoresRouter } from './stores.js';
import { shoppingService } from '../services/shoppingService.js';
import { COLLABORATOR_ROLES, SHARE_MODES } from '../types/project.js';

export const projectsRouter = Router();

const addCollaboratorSchema = z
  .object({
    email: z.string().email().optional(),
    userId: z.string().min(1).optional(),
    role: z.enum(COLLABORATOR_ROLES).optional(),
    /**
     * Accepting also joins your household. Must be declared on every schema on the
     * invite path: zod strips unknown keys, so a missing entry here silently turns a
     * household invite into a plain project share, with no error anywhere.
     */
    addToHousehold: z.boolean().optional(),
  })
  .refine((body) => Boolean(body.email || body.userId), {
    message: 'email or userId is required',
  });

const updateCollaboratorSchema = z.object({
  role: z.enum(COLLABORATOR_ROLES),
});

const createInviteSchema = z
  .object({
    email: z.string().email().optional(),
    userId: z.string().min(1).optional(),
    role: z.enum(COLLABORATOR_ROLES).optional(),
    /**
     * Accepting also joins your household. Must be declared on every schema on the
     * invite path: zod strips unknown keys, so a missing entry here silently turns a
     * household invite into a plain project share, with no error anywhere.
     */
    addToHousehold: z.boolean().optional(),
  })
  .refine((body) => Boolean(body.email || body.userId), {
    message: 'email or userId is required',
  });

const createProjectSchema = z.object({
  name: z.string().trim().min(1, 'name is required'),
  description: z.string().optional(),
  parentId: z.string().min(1).nullable().optional(),
  /** Defaults to 'household'; ignored for a sub-project, which follows its parent. */
  shareMode: z.enum(SHARE_MODES).optional(),
  /** For 'custom': people who have already accepted an invite from you. */
  collaborators: z
    .array(z.object({ userId: z.string().min(1), role: z.enum(COLLABORATOR_ROLES).optional() }))
    .optional(),
});

projectsRouter.get('/', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const projects = await projectService.listProjects(userId);
    res.json({ projects });
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/share-contacts', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const excludeProjectId =
      typeof req.query.excludeProjectId === 'string' ? req.query.excludeProjectId : undefined;
    const contacts = await projectService.listShareContacts(userId, excludeProjectId);
    res.json({ contacts });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/', validateBody(createProjectSchema), async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { name, description, parentId, shareMode, collaborators } =
      req.body as z.infer<typeof createProjectSchema>;
    const project = await projectService.createProject(
      userId,
      name,
      description,
      undefined,
      parentId,
      {
        shareMode,
        collaborators: collaborators?.map((c) => ({ userId: c.userId, role: c.role ?? 'editor' })),
      }
    );
    res.status(201).json({ project });
  } catch (error) {
    next(error);
  }
});

projectsRouter.patch('/:id', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { name, description, notes, parentId, sortOrder, progressShare, hourlyRate, done } = req.body as {
      name?: string;
      description?: string | null;
      notes?: string | null;
      parentId?: string | null;
      sortOrder?: number;
      progressShare?: number | null;
      hourlyRate?: number | null;
      done?: boolean;
    };
    const project = await projectService.updateProject(userId, req.params.id!, {
      name,
      description,
      notes,
      parentId,
      sortOrder,
      progressShare,
      hourlyRate,
      done,
    });
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json({ project });
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/move', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { parentId, index } = req.body as { parentId?: string | null; index?: number };
    if (parentId === undefined) {
      res.status(400).json({ error: 'parentId is required (use null for root)' });
      return;
    }
    const project = await projectService.moveProject(userId, req.params.id!, {
      parentId,
      index,
    });
    res.json({ project });
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/:id', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const project = await projectService.getProject(userId, req.params.id!);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json({ project });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const result = await projectService.deleteProject(userId, req.params.id!);
    if (!result) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

projectsRouter.post(
  '/:id/collaborators',
  validateBody(addCollaboratorSchema),
  async (req, res, next) => {
    try {
      const userId = getUserId(req);
      const invite = await inviteService.createInvite(userId, String(req.params.id), req.body);
      res.status(201).json({ invite });
    } catch (error) {
      next(error);
    }
  }
);

projectsRouter.post(
  '/:id/invites',
  validateBody(createInviteSchema),
  async (req, res, next) => {
    try {
      const userId = getUserId(req);
      const invite = await inviteService.createInvite(userId, String(req.params.id), req.body);
      res.status(201).json({ invite });
    } catch (error) {
      next(error);
    }
  }
);

projectsRouter.get('/:id/invites', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const invites = await inviteService.listInvitesForProject(userId, String(req.params.id));
    res.json({ invites });
  } catch (error) {
    next(error);
  }
});

projectsRouter.delete('/:id/invites/:inviteId', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const invite = await inviteService.cancelInvite(
      userId,
      String(req.params.id),
      String(req.params.inviteId)
    );
    res.json({ invite });
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/:id/share-summary', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const summary = await projectService.getProjectShareSummary(userId, String(req.params.id));
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

projectsRouter.patch(
  '/:id/collaborators/:collaboratorUserId',
  validateBody(updateCollaboratorSchema),
  async (req, res, next) => {
    try {
      const userId = getUserId(req);
      const project = await projectService.updateCollaboratorRole(
        userId,
        String(req.params.id),
        String(req.params.collaboratorUserId),
        req.body.role
      );
      res.json({ project });
    } catch (error) {
      next(error);
    }
  }
);

projectsRouter.delete('/:id/collaborators/:collaboratorUserId', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const result = await projectService.removeCollaborator(
      userId,
      String(req.params.id),
      String(req.params.collaboratorUserId)
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/:id/summary', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const summary = await projectService.summarizeProject(userId, req.params.id!);
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

projectsRouter.get('/:id/tracking', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const tracking = await projectService.getProjectTracking(userId, req.params.id!);
    res.json({ tracking });
  } catch (error) {
    next(error);
  }
});

/** Every material line in the project subtree, duplicates merged (docs/Shopping_Plan.md §5.3). */
projectsRouter.use('/:id/stores', projectStoresRouter);

projectsRouter.get('/:id/shopping', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    res.json(await shoppingService.getProjectShopping(userId, String(req.params.id)));
  } catch (error) {
    next(error);
  }
});

projectsRouter.post('/:id/tasks/reorder', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { taskId, index } = req.body as { taskId?: string; index?: number };

    if (!taskId || typeof index !== 'number') {
      res.status(400).json({ error: 'taskId and index are required' });
      return;
    }

    const { taskService } = await import('../services/taskService.js');
    const tasks = await taskService.reorderProjectTask(userId, req.params.id!, taskId, index);
    if (!tasks) {
      res.status(404).json({ error: 'Project or task not found' });
      return;
    }
    res.json({ tasks });
  } catch (error) {
    next(error);
  }
});
