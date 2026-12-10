/**
 * "Alex added 3 items to Groceries" (docs/Shopping_Plan.md §7, Phase 7): tells the other members
 * of a shared shopping list when someone adds items. A burst of adds (quick add of a pasted list,
 * the agent adding five things, re-adding staples) becomes one notification per recipient: while
 * the recipient has not read it and the actor keeps adding within the window, the same
 * notification is updated rather than a new one created. The actor is never notified.
 */

import { isValidObjectId } from 'mongoose';
import { collection } from '../data/index.js';
import type { NotificationDoc, ProjectDoc, TaskDoc, UserDoc } from '../data/documents.js';
import { notificationService } from './notificationService.js';

/** Adds by the same person within this long of the last one join the same notification. */
export const SHOPPING_NOTIFY_WINDOW_MS = 10 * 60 * 1000;
/** Item names kept on a notification (the count keeps going). */
const MAX_NAMED_ITEMS = 5;

function notifications() {
  return collection<NotificationDoc>('notifications');
}

/** One add (or batch of adds) at a time per list and actor, so a burst never forks in two. */
const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function projectIdsOf(task: Pick<TaskDoc, 'projectId' | 'projectIds'>): string[] {
  const ids = Array.isArray(task.projectIds) ? task.projectIds.map(String).filter(Boolean) : [];
  if (ids.length === 0 && task.projectId) ids.push(String(task.projectId));
  return [...new Set(ids)].filter((id) => isValidObjectId(id));
}

/** Everyone who can see the list (its projects' owners and members, the task's owner). */
async function listMembers(task: TaskDoc): Promise<{ members: Set<string>; projectId?: string; projectName?: string }> {
  const members = new Set<string>([String(task.userId)]);
  const ids = projectIdsOf(task);
  if (ids.length === 0) return { members };
  const projects = await collection<ProjectDoc>('projects').find(
    { _id: { $in: ids } },
    { select: '_id name userId collaborators' }
  );
  for (const project of projects) {
    members.add(String(project.userId));
    for (const collaborator of project.collaborators ?? []) {
      if (collaborator?.userId) members.add(String(collaborator.userId));
    }
  }
  const first = projects.find((project) => String(project._id) === ids[0]) ?? projects[0];
  return { members, projectId: first ? String(first._id) : undefined, projectName: first?.name };
}

export function describeAddedItems(actor: string, count: number, taskTitle: string): string {
  return `${actor} added ${count === 1 ? 'an item' : `${count} items`} to ${taskTitle}`;
}

/**
 * Records that `actorId` added `items` to `task`. Only shopping lists shared with someone else
 * notify. Never throws: a notification must not fail the add.
 */
export async function notifyShoppingItemsAdded(
  task: TaskDoc,
  actorId: string,
  items: readonly string[],
  now: Date = new Date()
): Promise<void> {
  if (task.kind !== 'shopping' || items.length === 0) return;
  const taskId = String(task._id);
  try {
    await withLock(`${taskId}:${actorId}`, async () => {
      const { members, projectId, projectName } = await listMembers(task);
      members.delete(actorId);
      if (members.size === 0) return;
      const actor = await collection<UserDoc>('users').findById(actorId, { select: 'email displayName' });
      const authorDisplayName = actor?.displayName ? String(actor.displayName) : undefined;
      const authorEmail = actor?.email ? String(actor.email) : undefined;
      const since = now.getTime() - SHOPPING_NOTIFY_WINDOW_MS;

      for (const recipient of members) {
        const recent = await notifications().find(
          { userId: recipient, type: 'shopping_items_added', read: false },
          { sort: { createdAt: -1 }, limit: 20 }
        );
        const open = recent.find((doc) => {
          const payload = (doc.payload ?? {}) as Record<string, unknown>;
          const lastAt = Date.parse(String(payload.lastAddedAt ?? ''));
          return payload.taskId === taskId && payload.actorUserId === actorId && Number.isFinite(lastAt) && lastAt >= since;
        });
        if (open) {
          const payload = (open.payload ?? {}) as Record<string, unknown>;
          const named = Array.isArray(payload.items) ? (payload.items as string[]) : [];
          const count = (Number(payload.itemCount) || named.length) + items.length;
          const nextItems = [...named, ...items].slice(0, MAX_NAMED_ITEMS);
          await notifications().updateOne(
            { _id: String(open._id) },
            {
              $set: {
                payload: {
                  ...payload,
                  itemCount: count,
                  items: nextItems,
                  taskTitle: task.title,
                  lastAddedAt: now.toISOString(),
                  message: describeAddedItems(authorDisplayName || authorEmail || 'Someone', count, task.title),
                },
              },
            }
          );
          continue;
        }
        await notificationService.createNotification(recipient, 'shopping_items_added', {
          taskId,
          taskTitle: task.title,
          projectId,
          projectName,
          authorDisplayName,
          authorEmail,
          actorUserId: actorId,
          itemCount: items.length,
          items: items.slice(0, MAX_NAMED_ITEMS),
          lastAddedAt: now.toISOString(),
          message: describeAddedItems(authorDisplayName || authorEmail || 'Someone', items.length, task.title),
        });
      }
    });
  } catch (err) {
    console.error('Could not notify about added shopping items:', err);
  }
}
