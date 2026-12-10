import type { UserSummary } from './user.js';

export interface Comment {
  _id: string;
  taskId: string;
  subtaskPath: string[];
  /** Set on a comment about one shopping item (docs/Shopping_Plan.md §9). */
  materialLineId?: string;
  userId: string;
  author: UserSummary;
  body: string;
  parentId?: string;
  createdAt: string;
  updatedAt: string;
  editedAt?: string;
}

export interface CreateCommentInput {
  body: string;
  subtaskPath?: string[];
  /** Comment on this shopping item of the node at subtaskPath. */
  materialLineId?: string;
  parentId?: string;
  notifyByEmail?: boolean;
}

export interface UpdateCommentInput {
  body: string;
}

export interface ListCommentsOptions {
  subtaskPath?: string[];
  /** One item's thread (subtaskPath is then ignored: line ids are unique within a task). */
  materialLineId?: string;
  /** Every item comment of the task, for per-item counts. */
  allLines?: boolean;
}
