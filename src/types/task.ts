import type { StagingContext } from './staging.js';

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskLinkType = 'related' | 'blocking' | 'blocked_by';
export type ProgressField = 'percent' | 'hoursSpent' | 'hoursRemaining';

export interface TaskLink {
  taskId: string;
  type: TaskLinkType;
}

export interface TaskStep {
  _id: string;
  text: string;
  done: boolean;
}

export interface TaskStepInput {
  _id?: string;
  text: string;
  done?: boolean;
}

export type TaskKind = 'standard' | 'shopping';
export const TASK_KINDS: readonly TaskKind[] = ['standard', 'shopping'];

/** Shopping state of a material line. A line without one is `needed`. */
export type ItemStatus = 'needed' | 'purchased' | 'on_hand' | 'skipped';
export const ITEM_STATUSES: readonly ItemStatus[] = ['needed', 'purchased', 'on_hand', 'skipped'];

/** Optional shopping fields shared by stored lines and inputs. */
export interface MaterialLineShoppingFields {
  unit?: string;
  /** What it really cost per unit; `unitPrice` stays the estimate. */
  actualUnitPrice?: number;
  category?: string;
  store?: string;
  status?: ItemStatus;
  purchasedAt?: Date;
  purchasedBy?: string;
  /** Who added the line through the per-item endpoint (shared lists show it). */
  addedBy?: string;
  /** Who is picking it up (intent, set up front); `purchasedBy` is who actually did. */
  assigneeId?: string;
  note?: string;
  url?: string;
}

export interface MaterialLine extends MaterialLineShoppingFields {
  _id: string;
  description: string;
  quantity: number;
  /** Estimated unit price. */
  unitPrice: number;
}

/**
 * A line as clients send it. For a line whose `_id` already exists, an omitted optional
 * field keeps its stored value (so an older client saving the whole list cannot wipe
 * shopping state it does not know about); `null` clears it.
 */
export interface MaterialLineInput {
  _id?: string;
  description: string;
  quantity: number;
  unitPrice: number;
  unit?: string | null;
  actualUnitPrice?: number | null;
  category?: string | null;
  store?: string | null;
  status?: ItemStatus | null;
  purchasedAt?: Date | string | null;
  purchasedBy?: string | null;
  addedBy?: string | null;
  assigneeId?: string | null;
  note?: string | null;
  url?: string | null;
}

/** A partial change to one line, for the per-item endpoints. */
export type MaterialLinePatch = Partial<Omit<MaterialLineInput, '_id' | 'purchasedBy' | 'addedBy'>>;

export interface LaborLine {
  _id: string;
  description?: string;
  hours: number;
}

export interface LaborLineInput {
  _id?: string;
  description?: string;
  hours: number;
}

export interface CostRollupTotals {
  hoursSpent: number;
  hoursRemaining: number;
  /** materialsSpent + materialsRemaining. */
  materialsTotal: number;
  /** Purchased lines, at actual price where known, else the estimate. */
  materialsSpent: number;
  /** Lines still needed, at the estimate. */
  materialsRemaining: number;
  /**
   * Lines to buy or bought, all at the estimate (on-hand and skipped lines excluded), to set
   * against spent + remaining. Computed per tree, not stored on project rollups.
   */
  materialsEstimate?: number;
  laborCost: number;
  totalCost: number;
}

export interface ProjectRates {
  hourlyRate?: number;
  userHourlyRate?: number;
}

export interface Subtask {
  _id: string;
  title: string;
  description?: string;
  steps: TaskStep[];
  status: TaskStatus;
  priority: TaskPriority;
  dueDate?: Date;
  tags: string[];
  percentComplete: number;
  percentCompleteOverride?: number;
  progressShare?: number;
  hoursSpent?: number;
  hoursRemaining?: number;
  lastProgressField?: ProgressField;
  materials?: MaterialLine[];
  laborLines?: LaborLine[];
  hourlyRate?: number;
  trainingHourlyRate?: number;
  trainingHoursSpent?: number;
  trainingHoursRemaining?: number;
  subtasks: Subtask[];
  links: TaskLink[];
  createdAt: Date;
  updatedAt: Date;
}

export interface Task {
  _id: string;
  userId: string;
  /** @deprecated Prefer projectIds. */
  projectId?: string;
  projectIds: string[];
  title: string;
  description?: string;
  /** 'shopping' opens in shopping mode and takes progress from its items. Missing = 'standard'. */
  kind?: TaskKind;
  steps: TaskStep[];
  status: TaskStatus;
  priority: TaskPriority;
  dueDate?: Date;
  tags: string[];
  percentComplete: number;
  percentCompleteOverride?: number;
  progressShare?: number;
  hoursSpent?: number;
  hoursRemaining?: number;
  lastProgressField?: ProgressField;
  materials?: MaterialLine[];
  laborLines?: LaborLine[];
  hourlyRate?: number;
  trainingHourlyRate?: number;
  trainingHoursSpent?: number;
  trainingHoursRemaining?: number;
  subtasks: Subtask[];
  links: TaskLink[];
  sortOrder: number;
  assigneeId?: string;
  embedding?: number[];
  staging?: StagingContext & { stagedAt: Date };
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  kind?: TaskKind;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: Date | string;
  tags?: string[];
  percentComplete?: number;
  percentCompleteOverride?: number;
  progressShare?: number;
  hoursSpent?: number;
  hoursRemaining?: number;
  lastProgressField?: ProgressField;
  materials?: MaterialLineInput[];
  laborLines?: LaborLineInput[];
  hourlyRate?: number;
  projectId?: string;
  projectIds?: string[];
  subtasks?: CreateSubtaskInput[];
}

export interface CreateSubtaskInput {
  title: string;
  description?: string;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: Date | string;
  tags?: string[];
  percentComplete?: number;
  percentCompleteOverride?: number;
  progressShare?: number;
  hoursSpent?: number;
  hoursRemaining?: number;
  lastProgressField?: ProgressField;
  materials?: MaterialLineInput[];
  laborLines?: LaborLineInput[];
  hourlyRate?: number;
  subtasks?: CreateSubtaskInput[];
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  kind?: TaskKind;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: Date | string | null;
  tags?: string[];
  percentComplete?: number;
  percentCompleteOverride?: number | null;
  progressShare?: number | null;
  hoursSpent?: number | null;
  hoursRemaining?: number | null;
  lastProgressField?: ProgressField | null;
  materials?: MaterialLineInput[];
  laborLines?: LaborLineInput[];
  hourlyRate?: number | null;
  projectId?: string | null;
  projectIds?: string[] | null;
  assigneeId?: string | null;
}

export interface MoveSubtaskInput {
  fromPath: string[];
  toParentPath: string[];
  index?: number;
}

export interface AttachTaskAsSubtaskInput {
  sourceTaskId: string;
  parentPath: string[];
  index?: number;
}

export interface UpdateSubtaskInput {
  title?: string;
  description?: string;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: Date | string | null;
  tags?: string[];
  percentComplete?: number;
  percentCompleteOverride?: number | null;
  progressShare?: number | null;
  hoursSpent?: number | null;
  hoursRemaining?: number | null;
  lastProgressField?: ProgressField | null;
  materials?: MaterialLineInput[];
  laborLines?: LaborLineInput[];
  hourlyRate?: number | null;
}

export interface TaskSearchFilters {
  status?: TaskStatus | TaskStatus[];
  priority?: TaskPriority | TaskPriority[];
  projectId?: string;
  assigneeId?: string;
  tags?: string[];
  dueBefore?: Date | string;
  dueAfter?: Date | string;
  query?: string;
}

export interface ActivityEntry {
  _id: string;
  taskId: string;
  userId: string;
  action: string;
  details: Record<string, unknown>;
  source: 'user' | 'ai' | 'system';
  createdAt: Date;
}

export interface EmbeddingJob {
  _id: string;
  entityType: 'task' | 'project';
  entityId: string;
  /** @deprecated Prefer entityId when entityType is task. */
  taskId?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempts: number;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Whether changing a line's assignee is an editor action. Claiming an unclaimed line for
 * yourself ("I'll get it") and letting go of your own claim are working the list, like checking
 * it off, so an executor may do them. Handing a line to someone else, or taking it from them,
 * divides the work and is an editor's call.
 */
export function assigneeChangeNeedsEditor(
  current: unknown,
  next: string | null | undefined,
  userId: string
): boolean {
  if (next === undefined) return false;
  const holder = typeof current === 'string' && current ? current : undefined;
  const target = typeof next === 'string' && next.trim() ? next.trim() : undefined;
  if (target === holder) return false;
  if (holder !== undefined && holder !== userId) return true;
  return target !== undefined && target !== userId;
}

type AssigneeTree = { materials?: unknown; subtasks?: unknown };

/**
 * lineId → assignee for every shopping line in a task tree (its own lines and its subtasks').
 * Works on stored documents and on the sync wire's encoded values alike (ids are strings there).
 */
export function lineAssignees(node: AssigneeTree, out = new Map<string, string>()): Map<string, string> {
  for (const line of Array.isArray(node.materials) ? (node.materials as Array<Record<string, unknown>>) : []) {
    if (line && typeof line.assigneeId === 'string' && line.assigneeId) out.set(String(line._id), line.assigneeId);
  }
  for (const child of Array.isArray(node.subtasks) ? (node.subtasks as AssigneeTree[]) : []) {
    if (child && typeof child === 'object') lineAssignees(child, out);
  }
  return out;
}

/**
 * Assignees a tree gives its lines that they did not have before: who was just asked to pick
 * something up. A line keeping its assignee is not re-checked, so a list still saves after
 * that person has left the project.
 */
export function newlyAssigned(before: ReadonlyMap<string, string>, after: AssigneeTree): Set<string> {
  const ids = new Set<string>();
  for (const [lineId, assigneeId] of lineAssignees(after)) {
    if (before.get(lineId) !== assigneeId) ids.add(assigneeId);
  }
  return ids;
}
