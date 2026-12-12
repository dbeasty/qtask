import { Router } from 'express';
import { z } from 'zod';
import { getUserId } from '../middleware/index.js';
import { validateBody } from '../middleware/validate.js';
import { householdService } from '../services/householdService.js';
import { COLLABORATOR_ROLES, type CollaboratorRole } from '../types/project.js';

export const householdRouter = Router();

const addMemberSchema = z.object({
  userId: z.string().min(1, 'userId is required'),
  role: z.enum(COLLABORATOR_ROLES).optional(),
});

const updateMemberSchema = z.object({
  role: z.enum(COLLABORATOR_ROLES),
});

const inviteSchema = z
  .object({
    email: z.string().email().optional(),
    userId: z.string().min(1).optional(),
    role: z.enum(COLLABORATOR_ROLES).optional(),
  })
  .refine((body) => Boolean(body.email || body.userId), {
    message: 'email or userId is required',
  });

householdRouter.get('/', async (req, res, next) => {
  try {
    const members = await householdService.listMembers(getUserId(req));
    res.json({ members });
  } catch (error) {
    next(error);
  }
});

/** Adds someone who has already accepted an invite from you. */
householdRouter.post('/', validateBody(addMemberSchema), async (req, res, next) => {
  try {
    const { userId: memberUserId, role } = req.body as { userId: string; role?: CollaboratorRole };
    const members = await householdService.addMember(getUserId(req), memberUserId, role);
    res.status(201).json({ members });
  } catch (error) {
    next(error);
  }
});

/** Invites anyone; they join the household when they accept. */
householdRouter.post('/invites', validateBody(inviteSchema), async (req, res, next) => {
  try {
    const invite = await householdService.invite(getUserId(req), req.body);
    res.status(201).json({ invite });
  } catch (error) {
    next(error);
  }
});

householdRouter.patch('/:userId', validateBody(updateMemberSchema), async (req, res, next) => {
  try {
    const { role } = req.body as { role: CollaboratorRole };
    const members = await householdService.updateMemberRole(
      getUserId(req),
      String(req.params.userId),
      role
    );
    res.json({ members });
  } catch (error) {
    next(error);
  }
});

householdRouter.delete('/:userId', async (req, res, next) => {
  try {
    const members = await householdService.removeMember(getUserId(req), String(req.params.userId));
    res.json({ members });
  } catch (error) {
    next(error);
  }
});
