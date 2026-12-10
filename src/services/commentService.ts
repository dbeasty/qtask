import { Types } from 'mongoose';
import { collection } from '../data/index.js';
import type { CommentDoc, ProjectDoc, TaskDoc, UserDoc } from '../data/documents.js';

function commentDocs() {
  return collection<CommentDoc>('comments');
}

function taskDocs() {
  return collection<TaskDoc>('tasks');
}

function projectDocs() {
  return collection<ProjectDoc>('projects');
}

function userDocs() {
  return collection<UserDoc>('users');
}

import type { Comment, CreateCommentInput, ListCommentsOptions, UpdateCommentInput } from '../types/comment.js';
import { canEditProject } from '../types/project.js';
import { HttpError } from '../utils/httpError.js';
import { serializeComment } from '../utils/serialization.js';
import { logActivity } from './activityService.js';
import { enqueueEmbeddingJob } from './embeddingQueue.js';
import { sendCommentNotificationEmail } from './emailService.js';
import { notificationService, type NotificationType } from './notificationService.js';
import { taskService } from './taskService.js';

const MAX_COMMENT_DEPTH = 5;
const BODY_PREVIEW_LENGTH = 120;

function normalizeSubtaskPath(path?: string[]): string[] {
  return path?.filter(Boolean) ?? [];
}

function bodyPreview(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= BODY_PREVIEW_LENGTH) return trimmed;
  return `${trimmed.slice(0, BODY_PREVIEW_LENGTH)}…`;
}

/** Finds a shopping item (material line) on the node at subtaskPath. */
function findLine(
  task: { materials?: unknown; subtasks?: unknown },
  subtaskPath: string[],
  lineId: string
): { _id?: unknown; description?: string; addedBy?: string; purchasedBy?: string } | null {
  let node: { materials?: unknown; subtasks?: unknown } | undefined = task;
  for (const id of subtaskPath) {
    const children: unknown = node?.subtasks;
    node = Array.isArray(children)
      ? (children as Array<{ _id?: unknown; materials?: unknown; subtasks?: unknown }>).find((child) => String(child._id) === id)
      : undefined;
  }
  if (!node || !Array.isArray(node.materials)) return null;
  return (
    (node.materials as Array<{ _id?: unknown; description?: string; addedBy?: string; purchasedBy?: string }>).find(
      (line) => String(line._id) === lineId
    ) ?? null
  );
}

function subtaskPathQuery(subtaskPath: string[]): Record<string, unknown> {
  if (subtaskPath.length === 0) {
    return { $or: [{ subtaskPath: { $exists: false } }, { subtaskPath: { $size: 0 } }] };
  }
  return { subtaskPath };
}

async function loadAuthors(userIds: string[]): Promise<Map<string, { userId: string; email: string; displayName?: string }>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();

  const users = await userDocs().find({ _id: { $in: unique } }, { select: 'email displayName' });
  const map = new Map<string, { userId: string; email: string; displayName?: string }>();
  for (const user of users) {
    const userId = String(user._id);
    map.set(userId, {
      userId,
      email: user.email,
      displayName: user.displayName ?? undefined,
    });
  }
  return map;
}

async function serializeComments(docs: Array<{
  _id: unknown;
  taskId: string;
  subtaskPath?: string[];
  materialLineId?: string;
  userId: string;
  body: string;
  parentId?: string | null;
  editedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}>): Promise<Comment[]> {
  const authors = await loadAuthors(docs.map((doc) => doc.userId));
  return docs.map((doc) =>
    serializeComment(
      {
        ...doc,
        parentId: doc.parentId ?? undefined,
        editedAt: doc.editedAt ?? undefined,
      },
      authors.get(doc.userId) ?? { userId: doc.userId, email: 'unknown' }
    )
  );
}

async function getCommentDepth(parentId: string): Promise<number> {
  let depth = 1;
  let currentId: string | undefined = parentId;

  while (currentId) {
    const parent: { parentId?: string | null } | null = await commentDocs().findById(currentId, { select: 'parentId' });
    if (!parent) break;
    depth += 1;
    if (depth >= MAX_COMMENT_DEPTH) return depth;
    currentId = parent.parentId ?? undefined;
  }

  return depth;
}

async function resolveProjectContext(task: {
  projectIds?: string[];
  projectId?: string;
}): Promise<{ projectId?: string; projectName?: string }> {
  const projectIds = [
    ...(Array.isArray(task.projectIds) ? task.projectIds.map(String) : []),
    task.projectId ? String(task.projectId) : '',
  ].filter((id) => id && Types.ObjectId.isValid(id));

  const projectId = projectIds[0];
  if (!projectId) return {};

  const project = await projectDocs().findById(projectId, { select: 'name' });
  return { projectId, projectName: project?.name };
}

async function notifyCommentRecipients(input: {
  authorUserId: string;
  authorDisplayName?: string;
  authorEmail: string;
  task: { _id: unknown; userId: string; title: string; assigneeId?: string; projectIds?: string[]; projectId?: string };
  commentId: string;
  commentBody: string;
  subtaskPath: string[];
  parentAuthorUserId?: string;
  notifyByEmail: boolean;
  notificationType: NotificationType;
  /** A comment on a shopping item: named in the notification, and its adder and buyer hear of it. */
  item?: { lineId: string; description: string; addedBy?: string; purchasedBy?: string };
}): Promise<void> {
  const recipientIds = new Set<string>();

  for (const id of [input.item?.addedBy, input.item?.purchasedBy]) {
    if (id && id !== input.authorUserId) recipientIds.add(id);
  }

  if (input.task.assigneeId && input.task.assigneeId !== input.authorUserId) {
    recipientIds.add(input.task.assigneeId);
  }
  if (input.task.userId !== input.authorUserId) {
    recipientIds.add(input.task.userId);
  }
  if (input.parentAuthorUserId && input.parentAuthorUserId !== input.authorUserId) {
    recipientIds.add(input.parentAuthorUserId);
  }

  if (recipientIds.size === 0) return;

  const { projectId, projectName } = await resolveProjectContext(input.task);
  const preview = bodyPreview(input.commentBody);
  const authorLabel = input.authorDisplayName || input.authorEmail;

  const payload = {
    taskId: String(input.task._id),
    taskTitle: input.task.title,
    commentId: input.commentId,
    commentPreview: preview,
    authorDisplayName: input.authorDisplayName,
    authorEmail: input.authorEmail,
    subtaskPath: input.subtaskPath.length > 0 ? input.subtaskPath : undefined,
    ...(input.item ? { materialLineId: input.item.lineId, itemDescription: input.item.description } : {}),
    projectId,
    projectName,
  };

  const users = await userDocs().find({ _id: { $in: [...recipientIds] } }, { select: 'email displayName' });

  for (const user of users) {
    const userId = String(user._id);
    await notificationService.createNotification(userId, input.notificationType, payload);

    if (input.notifyByEmail) {
      await sendCommentNotificationEmail({
        to: user.email,
        authorName: authorLabel,
        taskTitle: input.item ? `${input.item.description} (${input.task.title})` : input.task.title,
        commentPreview: preview,
        taskId: String(input.task._id),
        subtaskPath: input.subtaskPath,
        projectId,
        isReply: input.notificationType === 'task_comment_reply',
      });
    }
  }
}

async function cascadeDeleteComment(commentId: string): Promise<void> {
  const childIds = await commentDocs().find({ parentId: commentId }, { select: '_id' });
  for (const child of childIds) {
    await cascadeDeleteComment(String(child._id));
  }
  await commentDocs().deleteOne({ _id: commentId });
}

export class CommentService {
  async listComments(userId: string, taskId: string, options: ListCommentsOptions = {}): Promise<Comment[]> {
    await taskService.assertTaskAccess(userId, taskId, 'viewer');

    let query: Record<string, unknown>;
    if (options.materialLineId) {
      query = { taskId, materialLineId: options.materialLineId };
    } else if (options.allLines) {
      query = { taskId, materialLineId: { $exists: true } };
    } else {
      // The task's (or subtask's) own thread: item comments have threads of their own.
      query = { taskId, ...subtaskPathQuery(normalizeSubtaskPath(options.subtaskPath)), materialLineId: { $exists: false } };
    }
    const docs = await commentDocs().find(query, { sort: { createdAt: 1 } });

    return serializeComments(docs);
  }

  async listCommentsForTask(userId: string, taskId: string, stagingConversationId?: string): Promise<Comment[]> {
    await taskService.assertTaskAccess(userId, taskId, 'viewer', stagingConversationId);

    const docs = await commentDocs().find({ taskId }, { sort: { createdAt: 1 } });
    return serializeComments(docs);
  }

  async createComment(
    userId: string,
    taskId: string,
    input: CreateCommentInput,
    stagingConversationId?: string
  ): Promise<Comment> {
    const { task: taskDoc } = await taskService.assertTaskAccess(userId, taskId, 'executor', stagingConversationId);
    const task = taskDoc as unknown as {
      _id: unknown;
      userId: string;
      title: string;
      assigneeId?: string | null;
      projectIds?: string[];
      projectId?: string | null;
      materials?: unknown;
      subtasks?: Array<{ _id: { toString(): string }; subtasks?: unknown[] }>;
    };
    const subtaskPath = normalizeSubtaskPath(input.subtaskPath);
    taskService.assertSubtaskPathExists(task, subtaskPath);

    const materialLineId = input.materialLineId?.trim() || undefined;
    let item: { lineId: string; description: string; addedBy?: string; purchasedBy?: string } | undefined;
    if (materialLineId) {
      const line = findLine(task, subtaskPath, materialLineId);
      if (!line) throw new HttpError(404, 'Item not found');
      item = {
        lineId: materialLineId,
        description: String(line.description ?? '').trim() || 'an item',
        addedBy: line.addedBy ?? undefined,
        purchasedBy: line.purchasedBy ?? undefined,
      };
    }

    const body = input.body.trim();
    if (!body) {
      throw new HttpError(400, 'body is required');
    }

    let parentAuthorUserId: string | undefined;
    const notificationType: NotificationType = input.parentId
      ? 'task_comment_reply'
      : 'task_comment';

    if (input.parentId) {
      if (!Types.ObjectId.isValid(input.parentId)) {
        throw new HttpError(400, 'Invalid parent comment id');
      }

      const parent = await commentDocs().findOne({ _id: input.parentId, taskId });
      if (!parent) {
        throw new HttpError(404, 'Parent comment not found');
      }

      const parentPath = parent.subtaskPath ?? [];
      if (parentPath.join(',') !== subtaskPath.join(',') || (parent.materialLineId ?? undefined) !== materialLineId) {
        throw new HttpError(400, 'Parent comment belongs to a different task scope');
      }

      const depth = await getCommentDepth(input.parentId);
      if (depth >= MAX_COMMENT_DEPTH) {
        throw new HttpError(400, `Comment threads cannot exceed ${MAX_COMMENT_DEPTH} levels`);
      }

      parentAuthorUserId = parent.userId;
    }

    const doc = await commentDocs().create({
      taskId,
      subtaskPath,
      ...(materialLineId ? { materialLineId } : {}),
      userId,
      body,
      parentId: input.parentId,
    });

    await logActivity({
      taskId,
      userId,
      action: 'comment.added',
      details: {
        commentId: String(doc._id),
        bodyPreview: bodyPreview(body),
        subtaskPath: subtaskPath.length > 0 ? subtaskPath : undefined,
        ...(item ? { materialLineId: item.lineId, description: item.description } : {}),
        parentId: input.parentId,
      },
    });

    const author = await userDocs().findById(userId, { select: 'email displayName' });
    const authorEmail = author?.email ?? 'unknown';
    const authorDisplayName = author?.displayName ?? undefined;

    await notifyCommentRecipients({
      authorUserId: userId,
      authorDisplayName,
      authorEmail,
      task: {
        _id: task._id,
        userId: task.userId,
        title: task.title,
        assigneeId: task.assigneeId ?? undefined,
        projectIds: task.projectIds,
        projectId: task.projectId ?? undefined,
      },
      commentId: String(doc._id),
      commentBody: body,
      subtaskPath,
      parentAuthorUserId,
      notifyByEmail: Boolean(input.notifyByEmail),
      notificationType,
      item,
    });

    await enqueueEmbeddingJob(taskId);

    return serializeComment(
      {
        _id: doc._id,
        taskId: doc.taskId,
        subtaskPath: doc.subtaskPath,
        materialLineId: doc.materialLineId,
        userId: doc.userId,
        body: doc.body,
        parentId: doc.parentId ?? undefined,
        editedAt: doc.editedAt ?? undefined,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      },
      {
        userId,
        email: authorEmail,
        displayName: authorDisplayName,
      }
    );
  }

  async updateComment(
    userId: string,
    taskId: string,
    commentId: string,
    input: UpdateCommentInput
  ): Promise<Comment> {
    await taskService.assertTaskAccess(userId, taskId, 'executor');

    const body = input.body.trim();
    if (!body) {
      throw new HttpError(400, 'body is required');
    }

    const doc = await commentDocs().findOne({ _id: commentId, taskId });
    if (!doc) {
      throw new HttpError(404, 'Comment not found');
    }
    if (doc.userId !== userId) {
      throw new HttpError(403, 'You can only edit your own comments');
    }

    doc.body = body;
    doc.editedAt = new Date();
    await commentDocs().replaceOne({ _id: doc._id }, doc);

    await logActivity({
      taskId,
      userId,
      action: 'comment.updated',
      details: {
        commentId,
        bodyPreview: bodyPreview(body),
        subtaskPath: (doc.subtaskPath ?? []).length > 0 ? doc.subtaskPath : undefined,
      },
    });

    await enqueueEmbeddingJob(taskId);

    const author = await userDocs().findById(userId, { select: 'email displayName' });
    return serializeComment(
      {
        _id: doc._id,
        taskId: doc.taskId,
        subtaskPath: doc.subtaskPath,
        materialLineId: doc.materialLineId,
        userId: doc.userId,
        body: doc.body,
        parentId: doc.parentId ?? undefined,
        editedAt: doc.editedAt ?? undefined,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      },
      {
        userId,
        email: author?.email ?? 'unknown',
        displayName: author?.displayName ?? undefined,
      }
    );
  }

  async deleteComment(userId: string, taskId: string, commentId: string): Promise<void> {
    const { role } = await taskService.assertTaskAccess(userId, taskId, 'executor');

    const doc = await commentDocs().findOne({ _id: commentId, taskId });
    if (!doc) {
      throw new HttpError(404, 'Comment not found');
    }

    const isAuthor = doc.userId === userId;
    if (!isAuthor && !canEditProject(role)) {
      throw new HttpError(403, 'Insufficient project permissions');
    }

    await cascadeDeleteComment(commentId);

    await logActivity({
      taskId,
      userId,
      action: 'comment.deleted',
      details: {
        commentId,
        bodyPreview: bodyPreview(doc.body),
        subtaskPath: (doc.subtaskPath ?? []).length > 0 ? doc.subtaskPath : undefined,
      },
    });

    await enqueueEmbeddingJob(taskId);
  }
}

export const commentService = new CommentService();
