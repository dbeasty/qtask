import { Router } from 'express';
import { getUserId } from '../middleware/index.js';
import { shoppingService } from '../services/shoppingService.js';

export const shoppingRouter = Router();

/** Every needed line the user can reach, by store then category (docs/Shopping_Plan.md §5.4). */
shoppingRouter.get('/', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const store = typeof req.query.store === 'string' ? req.query.store : undefined;
    res.json(await shoppingService.getAllShopping(userId, { store }));
  } catch (error) {
    next(error);
  }
});
