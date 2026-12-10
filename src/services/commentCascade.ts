/**
 * Keeps comments on shopping items (docs/Shopping_Plan.md §9) in step with the task tree: a
 * comment with `materialLineId` lives and dies with its line. Deleting the line deletes its
 * comments; "Finish trip" copies them into the `shopping_trip` activity first (archiveLineComments)
 * and then they go. Kept apart from commentService so taskService can call it without an import
 * cycle, like attachmentCascade.
 */

import { collection } from '../data/index.js';
import type { CommentDoc, UserDoc } from '../data/documents.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('comments');

/** At most this many comments per line are kept in the trip history, the newest ones. */
export const TRIP_COMMENTS_PER_LINE = 20;
/** Comment bodies are cut to this length in the trip history. */
export const TRIP_COMMENT_BODY_LENGTH = 500;

function commentDocs() {
  return collection<CommentDoc>('comments');
}

/** A comment as the `shopping_trip` activity keeps it, after the comment itself is gone. */
export interface TripComment {
  userId: string;
  author: string;
  body: string;
  createdAt: string;
}

/**
 * The comments on these lines, oldest first, in the form the trip history keeps them. Read only:
 * the caller deletes them once the trip is saved (or the save's reconcile does).
 */
export async function archiveLineComments(
  taskId: string,
  lineIds: string[]
): Promise<Map<string, TripComment[]>> {
  const byLine = new Map<string, TripComment[]>();
  if (lineIds.length === 0) return byLine;
  const docs = await commentDocs().find(
    { taskId, materialLineId: { $in: lineIds } },
    { sort: { createdAt: 1 } }
  );
  if (docs.length === 0) return byLine;

  const userIds = [...new Set(docs.map((doc) => doc.userId))];
  const users = await collection<UserDoc>('users').find({ _id: { $in: userIds } }, { select: 'email displayName' });
  const names = new Map(users.map((user) => [String(user._id), user.displayName || user.email]));

  for (const doc of docs) {
    const lineId = doc.materialLineId!;
    const list = byLine.get(lineId) ?? [];
    const body = doc.body.trim();
    list.push({
      userId: doc.userId,
      author: names.get(doc.userId) ?? 'unknown',
      body: body.length > TRIP_COMMENT_BODY_LENGTH ? `${body.slice(0, TRIP_COMMENT_BODY_LENGTH)}…` : body,
      createdAt: new Date(doc.createdAt).toISOString(),
    });
    byLine.set(lineId, list);
  }
  for (const [lineId, list] of byLine) {
    if (list.length > TRIP_COMMENTS_PER_LINE) byLine.set(lineId, list.slice(-TRIP_COMMENTS_PER_LINE));
  }
  return byLine;
}

/** Deletes every comment on these lines of the task. */
export async function deleteLineComments(taskId: string, lineIds: string[]): Promise<void> {
  if (lineIds.length === 0) return;
  await commentDocs().deleteMany({ taskId, materialLineId: { $in: lineIds } });
}

type TreeNode = { _id?: unknown; materials?: unknown; subtasks?: unknown };

/** Where each line of the tree is: line id → path of the node that owns it (`[]` = the task). */
function linePaths(task: TreeNode): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  const visit = (node: TreeNode, path: string[]) => {
    if (Array.isArray(node.materials)) {
      for (const line of node.materials as Array<{ _id?: unknown }>) {
        if (line?._id) paths.set(String(line._id), path);
      }
    }
    if (Array.isArray(node.subtasks)) {
      for (const child of node.subtasks as TreeNode[]) {
        if (child?._id) visit(child, [...path, String(child._id)]);
      }
    }
  };
  visit(task, []);
  return paths;
}

/**
 * Brings a task's line comments in line with its tree after it changed: a comment whose line is
 * gone is deleted, and one whose line now sits under another subtask (the subtask moved within
 * the task) takes that path. Line ids are unique within a task, so the line is found by id alone.
 */
export async function reconcileLineComments(task: TreeNode & { _id: unknown }): Promise<void> {
  const taskId = String(task._id);
  const comments = await commentDocs().find({ taskId, materialLineId: { $exists: true } });
  if (comments.length === 0) return;

  const paths = linePaths(task);
  const gone: unknown[] = [];
  for (const comment of comments) {
    const path = paths.get(String(comment.materialLineId));
    if (!path) {
      gone.push(comment._id);
      continue;
    }
    const current = comment.subtaskPath ?? [];
    if (current.length !== path.length || current.some((id, i) => id !== path[i])) {
      await commentDocs().updateOne({ _id: comment._id }, { $set: { subtaskPath: path } });
    }
  }
  if (gone.length > 0) await commentDocs().deleteMany({ _id: { $in: gone } });
}

/** reconcileLineComments that never fails the task change it follows. */
export async function reconcileLineCommentsSafely(task: TreeNode & { _id: unknown }): Promise<void> {
  try {
    await reconcileLineComments(task);
  } catch (error) {
    logger.warn('Could not reconcile item comments', { taskId: String(task._id), error: (error as Error).message });
  }
}
