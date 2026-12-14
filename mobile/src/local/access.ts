/**
 * Who may do what with the device's documents, shared by the local task, shopping and photo
 * APIs. Same rules as the server's (src/types/project.ts), on this device's copy.
 */

import type { Doc } from '@qtask/server/data/types';
import { roleAtLeast, type ProjectRole } from '@qtask/server/types/project';
import { offline } from './runtime';

export class LocalApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function ready() {
  await offline.start();
  return offline.tracked;
}

export const me = (): string => offline.ownerId;

/** Waits until what was written is in the device's database, then passes `value` on. */
export async function done<T>(value: T): Promise<T> {
  await offline.flushWrites();
  return value;
}

export function roleIn(project: Doc, userId: string): ProjectRole | null {
  if (project.userId === userId) return 'owner';
  const c = ((project.collaborators ?? []) as Array<{ userId: string; role: ProjectRole }>).find((x) => x.userId === userId);
  return c?.role ?? null;
}

export function taskProjectIds(t: Doc): string[] {
  const ids = Array.isArray(t.projectIds) ? (t.projectIds as string[]).map(String) : [];
  if (ids.length) return ids;
  return t.projectId ? [String(t.projectId)] : [];
}

/** A task and the user's best role on it; 404 when they cannot see it, 403 below `minRole`. */
export async function loadTask(id: string, minRole: ProjectRole = 'viewer'): Promise<{ task: Doc; role: ProjectRole }> {
  const store = await ready();
  const task = await store.collection('tasks').findById(id);
  if (!task) throw new LocalApiError('Task not found', 404);
  let best: ProjectRole | null = task.userId === me() && taskProjectIds(task).length === 0 ? 'owner' : null;
  for (const pid of taskProjectIds(task)) {
    const project = await store.collection('projects').findById(pid);
    const r = project ? roleIn(project, me()) : null;
    if (r && (!best || roleAtLeast(r, best))) best = r;
  }
  if (!best) throw new LocalApiError('Task not found', 404);
  if (!roleAtLeast(best, minRole)) throw new LocalApiError('Insufficient project permissions', 403);
  return { task, role: best };
}

export async function logActivity(taskId: string, action: string, details: Record<string, unknown>): Promise<void> {
  const store = await ready();
  await store.collection('activities').create({ taskId, userId: me(), action, details, source: 'user' });
}

export type TaskNode = { _id?: unknown; materials?: unknown; subtasks?: unknown };

/** The task itself (empty path) or the subtask a path of ids leads to. */
export function findNode(task: Doc, path: readonly string[]): TaskNode | null {
  let node: TaskNode = task as TaskNode;
  for (const id of path) {
    const next = (Array.isArray(node.subtasks) ? (node.subtasks as TaskNode[]) : []).find((s) => String(s._id) === id);
    if (!next) return null;
    node = next;
  }
  return node;
}
