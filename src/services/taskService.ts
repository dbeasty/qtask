import { Types } from 'mongoose';
import { collection } from '../data/index.js';
import { generateObjectId } from '../data/kdb/ids.js';
import type { CommentDoc, TaskDoc } from '../data/documents.js';

function taskDocs() {
  return collection<TaskDoc>('tasks');
}

function commentDocs() {
  return collection<CommentDoc>('comments');
}
import type {
  AttachTaskAsSubtaskInput,
  CreateTaskInput,
  MaterialLineInput,
  MaterialLinePatch,
  MoveSubtaskInput,
  TaskLink,
  TaskLinkType,
  TaskSearchFilters,
  UpdateSubtaskInput,
  UpdateTaskInput,
} from '../types/task.js';
import type { StagingContext } from '../types/staging.js';
import { canDeleteTask, canEditProject, roleAtLeast, type ProjectRole } from '../types/project.js';
import { HttpError } from '../utils/httpError.js';
import { applyPercentComplete } from '../utils/percentComplete.js';
import {
  applyMaterialPatch,
  assigneeChangeNeedsEditor,
  EXECUTOR_MATERIAL_FIELDS,
  lineStatus,
  newMaterialLine,
  summarizeShoppingTrip,
  type ShoppingTripSummary,
} from '../utils/materialLine.js';
import { buildSubtaskTree, normalizeLaborLinesInput, normalizeMaterialsInput, normalizeStepsInput, serializeTask, sumLaborHours } from '../utils/serialization.js';
import { logActivity } from './activityService.js';
import {
  deleteAttachmentsForTasks,
  keepPhotosOfFinishedLines,
  moveAttachments,
  reconcileTaskAttachmentsSafely,
} from './attachmentCascade.js';
import { enqueueEmbeddingJob } from './embeddingQueue.js';
import { itemMemoryService } from './itemMemoryService.js';
import { notifyShoppingItemsAdded } from './shoppingNotifier.js';
import { categoryFor } from '../utils/shoppingCategory.js';
import { normalizeStaples, serializeStaples, type StapleInput } from '../utils/staples.js';
import { searchService } from './searchService.js';
import { escapeRegex } from './searchUtils.js';

async function projects() {
  const { projectService } = await import('./projectService.js');
  return projectService;
}

function isVersionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'VersionError' || err.message.includes('VersionError');
}

const taskSaveLocks = new Map<string, Promise<void>>();

/** Highest first. Sorting by the raw string ("urgent" > "medium" > "low" >
 *  "high" alphabetically) put high-priority tasks below low-priority ones. */
const PRIORITY_WEIGHT: Record<string, number> = { urgent: 3, high: 2, medium: 1, low: 0 };

async function withTaskSaveLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prior = taskSaveLocks.get(taskId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prior.then(
    () => gate,
    () => gate
  );
  taskSaveLocks.set(taskId, queued);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    void queued.finally(() => {
      if (taskSaveLocks.get(taskId) === queued) {
        taskSaveLocks.delete(taskId);
      }
    });
  }
}

const VERSION_SAVE_MAX_ATTEMPTS = 8;

type AssigneeTree = { materials?: unknown; subtasks?: unknown };

/** lineId → assignee for every shopping line in a task tree (its own lines and its subtasks'). */
function lineAssignees(node: AssigneeTree, out = new Map<string, string>()): Map<string, string> {
  for (const line of Array.isArray(node.materials) ? (node.materials as Array<Record<string, unknown>>) : []) {
    if (typeof line.assigneeId === 'string' && line.assigneeId) out.set(String(line._id), line.assigneeId);
  }
  for (const child of Array.isArray(node.subtasks) ? (node.subtasks as AssigneeTree[]) : []) lineAssignees(child, out);
  return out;
}

/**
 * Assignees a tree gives its lines that they did not have before: who was just asked to pick
 * something up. A line keeping its assignee is not re-checked, so a whole-list save still goes
 * through after that person has left the project.
 */
function newlyAssigned(before: ReadonlyMap<string, string>, doc: AssigneeTree): Set<string> {
  const ids = new Set<string>();
  for (const [lineId, assigneeId] of lineAssignees(doc)) {
    if (before.get(lineId) !== assigneeId) ids.add(assigneeId);
  }
  return ids;
}

/** Whether a user can see a task: its owner, or a member of one of its projects. */
async function canSeeTask(
  userId: string,
  doc: { userId?: unknown; projectId?: unknown; projectIds?: unknown }
): Promise<boolean> {
  if (String(doc.userId ?? '') === userId) return true;
  const ids = Array.isArray(doc.projectIds) ? doc.projectIds.map(String) : [];
  if (ids.length === 0 && doc.projectId) ids.push(String(doc.projectId));
  const service = await projects();
  for (const projectId of new Set(ids)) {
    if (await service.getProjectAccess(userId, projectId)) return true;
  }
  return false;
}

/**
 * Every write of a task's lines (per-item or whole-list, task or subtask) may only assign people
 * who can see the task. Otherwise an editor could save any user id, and the shopping lists would
 * then show that person's name to the project.
 */
async function assertNewAssigneesVisible(
  before: ReadonlyMap<string, string>,
  doc: AssigneeTree & { userId?: unknown; projectId?: unknown; projectIds?: unknown }
): Promise<void> {
  for (const assigneeId of newlyAssigned(before, doc)) {
    if (!(await canSeeTask(assigneeId, doc))) {
      throw new HttpError(400, 'Assignee must be someone who can see this list');
    }
  }
}

/** A copy into another project keeps only the assignees who can see it there. */
async function dropInvisibleAssignees(doc: Record<string, unknown>): Promise<void> {
  const visible = new Map<string, boolean>();
  const visit = async (node: AssigneeTree) => {
    for (const line of Array.isArray(node.materials) ? (node.materials as Array<Record<string, unknown>>) : []) {
      const id = typeof line.assigneeId === 'string' ? line.assigneeId : '';
      if (!id) continue;
      if (!visible.has(id)) visible.set(id, await canSeeTask(id, doc));
      if (!visible.get(id)) delete line.assigneeId;
    }
    for (const child of Array.isArray(node.subtasks) ? (node.subtasks as AssigneeTree[]) : []) await visit(child);
  };
  await visit(doc);
}

async function saveTaskWithVersionRetry<T extends TaskDoc>(
  taskId: string,
  task: T,
  applyUpdate: (doc: T) => Promise<Record<string, unknown>> | Record<string, unknown>
): Promise<{ task: T; changes: Record<string, unknown> }> {
  let current = task;
  let assignedBefore = lineAssignees(current);
  let changes = await applyUpdate(current);

  for (let attempt = 0; attempt < VERSION_SAVE_MAX_ATTEMPTS; attempt++) {
    await assertNewAssigneesVisible(assignedBefore, current);
    try {
      await taskDocs().replaceOne({ _id: current._id }, current);
      // A whole-list save may have dropped a material line or a subtask: their photos go too.
      await reconcileTaskAttachmentsSafely(current);
      return { task: current, changes };
    } catch (err) {
      if (!isVersionError(err) || attempt === VERSION_SAVE_MAX_ATTEMPTS - 1) {
        throw err;
      }
      console.error('VersionError saving task update, retrying', {
        taskId,
        attempt: attempt + 1,
        maxAttempts: VERSION_SAVE_MAX_ATTEMPTS,
      });
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      const reloaded = await taskDocs().findById(taskId);
      if (!reloaded) throw err;
      current = reloaded as T;
      assignedBefore = lineAssignees(current);
      changes = await applyUpdate(current);
    }
  }

  throw new Error('Unreachable');
}

type ProgressNode = Record<string, unknown> & {
  status?: string;
  subtasks?: ProgressNode[];
  percentComplete?: number;
  lastProgressField?: string;
};

function applyProgressInputFields(
  node: ProgressNode,
  input: {
    percentComplete?: number;
    percentCompleteOverride?: number | null;
    progressShare?: number | null;
    hoursSpent?: number | null;
    hoursRemaining?: number | null;
    lastProgressField?: string | null;
    status?: string;
  },
  changes: Record<string, unknown>
) {
  if (input.status !== undefined) {
    const previousStatus = node.status;
    node.status = input.status;
    changes.status = input.status;
    const isLeaf = (node.subtasks ?? []).length === 0;
    if (input.status === 'done' && isLeaf) {
      node.percentComplete = 100;
      node.lastProgressField = 'percent';
      changes.percentComplete = 100;
      changes.lastProgressField = 'percent';
    } else if (previousStatus === 'done' && input.status !== 'done' && isLeaf) {
      // Mirror the transition above: leaving 'done' resets the percent that
      // was force-set to 100 on the way in, so project rollups reflect the
      // un-completion. A percentComplete/hours value provided in the same
      // request (handled below) still overrides this.
      node.percentComplete = 0;
      node.lastProgressField = 'percent';
      changes.percentComplete = 0;
      changes.lastProgressField = 'percent';
    }
  }
  if (input.percentComplete !== undefined) {
    node.percentComplete = input.percentComplete;
    changes.percentComplete = input.percentComplete;
  }
  if (input.percentCompleteOverride !== undefined) {
    node.percentCompleteOverride =
      input.percentCompleteOverride === null ? undefined : input.percentCompleteOverride;
    changes.percentCompleteOverride = input.percentCompleteOverride;
  }
  if (input.progressShare !== undefined) {
    node.progressShare = input.progressShare === null ? undefined : input.progressShare;
    changes.progressShare = input.progressShare;
  }
  if (input.hoursSpent !== undefined) {
    node.hoursSpent = input.hoursSpent === null ? undefined : input.hoursSpent;
    changes.hoursSpent = input.hoursSpent;
  }
  if (input.hoursRemaining !== undefined) {
    node.hoursRemaining = input.hoursRemaining === null ? undefined : input.hoursRemaining;
    changes.hoursRemaining = input.hoursRemaining;
  }
  if (input.lastProgressField !== undefined) {
    node.lastProgressField =
      input.lastProgressField === null ? undefined : input.lastProgressField;
    changes.lastProgressField = input.lastProgressField;
  }
}

function applyTrackingInputFields(
  node: ProgressNode,
  input: {
    materials?: import('../types/task.js').MaterialLineInput[];
    laborLines?: import('../types/task.js').LaborLineInput[];
    hourlyRate?: number | null;
  },
  changes: Record<string, unknown>
) {
  if (input.materials !== undefined) {
    node.materials = normalizeMaterialsInput(
      input.materials,
      Array.isArray(node.materials) ? (node.materials as Record<string, unknown>[]) : []
    );
    changes.materials = input.materials;
  }
  if (input.laborLines !== undefined) {
    const normalized = normalizeLaborLinesInput(input.laborLines);
    node.laborLines = normalized;
    node.hoursSpent = sumLaborHours(normalized);
    changes.laborLines = input.laborLines;
    changes.hoursSpent = node.hoursSpent;
  }
  if (input.hourlyRate !== undefined) {
    node.hourlyRate = input.hourlyRate === null ? undefined : input.hourlyRate;
    changes.hourlyRate = input.hourlyRate;
  }
}

function finalizeTaskProgress(task: {
  status?: string;
  percentComplete: number;
  subtasks: unknown[];
}) {
  const withPercent = applyPercentComplete(
    task as unknown as Parameters<typeof applyPercentComplete>[0]
  );
  task.status = withPercent.status as typeof task.status;
  task.percentComplete = withPercent.percentComplete;
  task.subtasks = withPercent.subtasks as typeof task.subtasks;
}

export class TaskService {
  private getDocProjectIds(task: {
    projectId?: unknown;
    projectIds?: unknown;
  }): string[] {
    const ids: string[] = [];
    if (Array.isArray(task.projectIds)) {
      for (const id of task.projectIds) {
        if (id) ids.push(String(id));
      }
    }
    if (ids.length === 0 && task.projectId) {
      ids.push(String(task.projectId));
    }
    return [...new Set(ids)];
  }

  private async accessibleTaskQuery(userId: string): Promise<Record<string, unknown>> {
    const projectIds = await (await projects()).listAccessibleProjectIds(userId);
    if (projectIds.length === 0) {
      return { userId };
    }
    return {
      $or: [
        { userId },
        { projectIds: { $in: projectIds } },
        { projectId: { $in: projectIds } },
      ],
    };
  }

  /**
   * Load a task the user can access. Non-members get null (404);
   * members below minRole get 403.
   */
  async assertTaskAccess(
    userId: string,
    taskId: string,
    minRole: ProjectRole = 'viewer',
    stagingConversationId?: string
  ): Promise<{ task: TaskDoc; role: ProjectRole }> {
    const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, minRole, stagingConversationId);
    if (!loaded) {
      throw new HttpError(404, 'Task not found');
    }
    return loaded;
  }

  assertSubtaskPathExists(
    task: { subtasks?: Array<{ _id: { toString(): string }; subtasks?: unknown[] }> },
    subtaskPath: string[]
  ): void {
    if (subtaskPath.length === 0) return;
    const found = this.findSubtaskByPath(
      (task.subtasks ?? []) as Array<Record<string, unknown>>,
      subtaskPath
    );
    if (!found) {
      throw new HttpError(400, 'Invalid subtask path');
    }
  }

  private async loadAccessibleTask(
    userId: string,
    taskId: string,
    minRole: ProjectRole = 'viewer',
    stagingConversationId?: string
  ) {
    const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, minRole, stagingConversationId);
    return loaded?.task ?? null;
  }

  private async loadAccessibleTaskWithRole(
    userId: string,
    taskId: string,
    minRole: ProjectRole = 'viewer',
    stagingConversationId?: string
  ) {
    const task = await taskDocs().findById(taskId);
    if (!task) return null;
    if (task.staging) {
      // A staged task is hidden from every normal access path until
      // approved — except back to the same conversation that staged it,
      // which the agent's own tool instructions promise can reference it
      // in later calls within the same turn (see stagedToolContent()).
      if (
        stagingConversationId &&
        task.staging.conversationId === stagingConversationId &&
        task.userId === userId
      ) {
        return { task, role: 'owner' as ProjectRole };
      }
      return null;
    }

    const projectIds = this.getDocProjectIds(task).filter((id) => Types.ObjectId.isValid(id));
    if (projectIds.length > 0) {
      let bestRole: ProjectRole | null = null;
      for (const projectId of projectIds) {
        const access = await (await projects()).getProjectAccess(userId, projectId);
        if (!access) continue;
        if (!bestRole || roleAtLeast(access.role, bestRole)) {
          bestRole = access.role;
        }
      }
      if (bestRole) {
        if (!roleAtLeast(bestRole, minRole)) {
          throw new HttpError(403, 'Insufficient project permissions');
        }
        return { task, role: bestRole };
      }
    }

    if (task.userId !== userId) return null;
    return { task, role: 'owner' as ProjectRole };
  }

  private assertStatusOnlyUpdate(input: Record<string, unknown>) {
    const provided = Object.entries(input).filter(([, value]) => value !== undefined);
    const disallowed = provided.filter(([key]) => key !== 'status').map(([key]) => key);
    if (disallowed.length > 0) {
      throw new HttpError(403, 'Executors may only update task status');
    }
    if (!provided.some(([key]) => key === 'status')) {
      throw new HttpError(400, 'status is required');
    }
  }

  private async requireProjectEdit(userId: string, projectId: string) {
    await (await projects()).assertProjectAccess(userId, projectId, 'editor');
  }

  private async notifyProjectProgress(projectIds: string[]): Promise<void> {
    const ids = [
      ...new Set(projectIds.filter((id) => Boolean(id) && Types.ObjectId.isValid(id))),
    ];
    if (ids.length === 0) return;
    await (await projects()).recalculateProjects(ids);
  }

  async createTask(
    userId: string,
    input: CreateTaskInput,
    source: 'user' | 'ai' = 'user',
    staging?: StagingContext
  ) {
    const subtasks = (input.subtasks ?? []).map(buildSubtaskTree);

    let projectIds =
      input.projectIds && input.projectIds.length > 0
        ? [...new Set(input.projectIds.map(String))]
        : input.projectId
          ? [input.projectId]
          : [];

    if (projectIds.length > 0) {
      for (const projectId of projectIds) {
        if (staging) {
          await (await projects()).assertProjectAccessForStaging(userId, projectId, staging);
        } else {
          await this.requireProjectEdit(userId, projectId);
        }
      }
    } else {
      projectIds = [await (await projects()).ensureDefaultProject(userId)];
    }

    const primaryProjectId = projectIds[0]!;

    const draft: Record<string, unknown> = {
      userId,
      projectId: primaryProjectId,
      projectIds,
      title: input.title,
      description: input.description,
      kind: input.kind === 'shopping' ? 'shopping' : undefined,
      steps: normalizeStepsInput(input.steps),
      status: input.status ?? 'todo',
      priority: input.priority ?? 'medium',
      dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
      tags: input.tags ?? [],
      percentComplete: input.percentComplete ?? 0,
      percentCompleteOverride: input.percentCompleteOverride,
      hoursSpent:
        input.laborLines !== undefined
          ? sumLaborHours(normalizeLaborLinesInput(input.laborLines))
          : input.hoursSpent,
      hoursRemaining: input.hoursRemaining,
      lastProgressField: input.lastProgressField,
      materials: normalizeMaterialsInput(input.materials),
      laborLines: normalizeLaborLinesInput(input.laborLines),
      hourlyRate: input.hourlyRate,
      subtasks,
      links: [],
      staging: staging ? { ...staging, stagedAt: new Date() } : undefined,
    };

    const minTask = await taskDocs().findOne({
      $or: [{ projectIds: primaryProjectId }, { projectId: primaryProjectId }],
      staging: { $exists: false },
    }, { sort: { sortOrder: 1 }, select: 'sortOrder' });
    draft.sortOrder = minTask ? ((minTask.sortOrder as number | undefined) ?? 0) - 1 : 0;

    const withPercent = applyPercentComplete(draft as unknown as Parameters<typeof applyPercentComplete>[0]);
    draft.status = withPercent.status;
    draft.percentComplete = withPercent.percentComplete;
    draft.subtasks = withPercent.subtasks;

    // The store mints the id and the subdocument ids, so the document only exists
    // once it is created — there is no unsaved-document phase to reason about.
    await assertNewAssigneesVisible(new Map(), draft);
    const taskDoc = await taskDocs().create(draft);
    if (!staging) {
      await enqueueEmbeddingJob(String(taskDoc._id));

      await logActivity({
        taskId: String(taskDoc._id),
        userId,
        action: 'task.created',
        details: { title: taskDoc.title },
        source,
      });

      await this.notifyProjectProgress(projectIds);
    }

    return serializeTask(taskDoc);
  }

  async getTask(userId: string, taskId: string, stagingConversationId?: string) {
    const task = await this.loadAccessibleTask(userId, taskId, 'viewer', stagingConversationId);
    if (!task) return null;

    const withPercent = applyPercentComplete(task as unknown as Parameters<typeof applyPercentComplete>[0]);
    return serializeTask(withPercent as unknown as Record<string, unknown>);
  }

  /**
   * sortOrder defaults to 0 for every task and createdAt collides at
   * millisecond granularity for tasks created in the same batch, so
   * { sortOrder, createdAt } alone is not a total order. Paginated reads use
   * skip/limit across separate queries, where MongoDB gives no stable
   * ordering for tied documents — pages then overlap, and rows that get
   * shuffled past an offset are never returned at all. Appending the unique
   * _id makes the ordering total, so paging is complete and repeatable.
   */
  private static readonly LIST_SORT = { sortOrder: 1, createdAt: -1, _id: 1 } as const;

  async listTasks(
    userId: string,
    filters?: TaskSearchFilters
  ): Promise<Array<Record<string, unknown>>>;
  async listTasks(
    userId: string,
    filters: TaskSearchFilters,
    pagination: { limit: number; offset: number }
  ): Promise<{ tasks: Array<Record<string, unknown>>; total: number }>;
  async listTasks(
    userId: string,
    filters: TaskSearchFilters = {},
    pagination?: { limit: number; offset: number }
  ): Promise<Array<Record<string, unknown>> | { tasks: Array<Record<string, unknown>>; total: number }> {
    if (filters.projectId) {
      await (await projects()).assertProjectAccess(userId, filters.projectId, 'viewer');
    }

    const accessQuery = await this.accessibleTaskQuery(userId);
    const query: Record<string, unknown> = {
      ...accessQuery,
      staging: { $exists: false },
    };

    if (filters.status) {
      query.status = Array.isArray(filters.status) ? { $in: filters.status } : filters.status;
    }
    if (filters.priority) {
      query.priority = Array.isArray(filters.priority) ? { $in: filters.priority } : filters.priority;
    }
    if (filters.projectId) {
      query.$and = [
        ...(Array.isArray(query.$and) ? (query.$and as unknown[]) : []),
        {
          $or: [{ projectIds: filters.projectId }, { projectId: filters.projectId }],
        },
      ];
    }
    if (filters.assigneeId) query.assigneeId = filters.assigneeId;
    if (filters.tags?.length) query.tags = { $all: filters.tags };
    if (filters.dueBefore || filters.dueAfter) {
      query.dueDate = {};
      if (filters.dueBefore) (query.dueDate as Record<string, Date>).$lte = new Date(filters.dueBefore);
      if (filters.dueAfter) (query.dueDate as Record<string, Date>).$gte = new Date(filters.dueAfter);
    }

    if (filters.query) {
      const searched = await searchService.searchTasksWithFilters(userId, filters);
      if (searched.length > 0) {
        if (pagination) {
          return {
            tasks: searched.slice(pagination.offset, pagination.offset + pagination.limit),
            total: searched.length,
          };
        }
        return searched;
      }

      // Hybrid/text search found nothing — fall back to a plain substring
      // match, pushed down to Mongo instead of loading every accessible
      // task into memory to filter with a JS regex. `query` may already
      // carry its own top-level $or (project-access boundary) or $and
      // (projectId filter), so the regex clause is AND-ed in via a
      // wrapping $and rather than spread in, which would silently
      // overwrite either one.
      const regex = new RegExp(escapeRegex(filters.query), 'i');
      const fallbackTasks = await taskDocs().find({
        $and: [
          query,
          { $or: [{ title: regex }, { description: regex }, { tags: regex }, { 'steps.text': regex }] },
        ],
      }, { sort: TaskService.LIST_SORT });

      const mapped = fallbackTasks.map((task) =>
        serializeTask(
          applyPercentComplete(task as unknown as Parameters<typeof applyPercentComplete>[0]) as unknown as Record<
            string,
            unknown
          >
        )
      );
      if (pagination) {
        return {
          tasks: mapped.slice(pagination.offset, pagination.offset + pagination.limit),
          total: mapped.length,
        };
      }
      return mapped;
    }

    if (pagination) {
      const [tasks, total] = await Promise.all([
        taskDocs().find(query, { sort: TaskService.LIST_SORT, limit: pagination.limit, skip: pagination.offset }),
        taskDocs().countDocuments(query),
      ]);
      return {
        tasks: tasks.map((task) =>
          serializeTask(
            applyPercentComplete(task as unknown as Parameters<typeof applyPercentComplete>[0]) as unknown as Record<
              string,
              unknown
            >
          )
        ),
        total,
      };
    }

    const tasks = await taskDocs().find(query, { sort: TaskService.LIST_SORT });

    return tasks.map((task) =>
      serializeTask(applyPercentComplete(task as unknown as Parameters<typeof applyPercentComplete>[0]) as unknown as Record<string, unknown>)
    );
  }

  async findTasks(
    userId: string,
    filters: TaskSearchFilters,
    limit = 20,
    options?: { hybridSearch?: boolean }
  ) {
    if (filters.query) {
      const results = await searchService.searchTasksWithFilters(userId, filters, limit, options);
      return results;
    }
    // One page, not the whole list cut down here: for an account with thousands of tasks that read
    // every one of them whole to return `limit` (3 s on KDB, 0.7 s on MongoDB, at 8,394 tasks).
    const { tasks } = await this.listTasks(userId, filters, { limit, offset: 0 });
    return tasks;
  }

  async updateTask(
    userId: string,
    taskId: string,
    input: UpdateTaskInput,
    source: 'user' | 'ai' = 'user',
    stagingConversationId?: string
  ) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'executor', stagingConversationId);
      if (!loaded) return null;
      const { role } = loaded;

      const previousProjectIds = this.getDocProjectIds(loaded.task);

      const applyUpdate = async (task: typeof loaded.task): Promise<Record<string, unknown>> => {
        const changes: Record<string, unknown> = {};

        if (!canEditProject(role)) {
          this.assertStatusOnlyUpdate(input as Record<string, unknown>);
          applyProgressInputFields(task as unknown as ProgressNode, { status: input.status }, changes);
        } else {
          if (input.title !== undefined) {
            task.title = input.title;
            changes.title = input.title;
          }
          if (input.description !== undefined) {
            task.description = input.description;
            changes.description = input.description;
          }
          if (input.kind !== undefined) {
            (task as { kind?: string }).kind = input.kind === 'shopping' ? 'shopping' : undefined;
            changes.kind = input.kind;
          }
          if (input.steps !== undefined) {
            task.steps = normalizeStepsInput(input.steps) as typeof task.steps;
            changes.steps = input.steps;
          }
          if (input.priority !== undefined) {
            task.priority = input.priority;
            changes.priority = input.priority;
          }
          if (input.dueDate !== undefined) {
            task.dueDate = input.dueDate ? new Date(input.dueDate) : undefined;
            changes.dueDate = input.dueDate;
          }
          if (input.tags !== undefined) {
            task.tags = input.tags;
            changes.tags = input.tags;
          }
          applyProgressInputFields(task as unknown as ProgressNode, input, changes);
          applyTrackingInputFields(task as unknown as ProgressNode, input, changes);
          if (input.projectIds !== undefined) {
            if (input.projectIds === null || input.projectIds.length === 0) {
              throw new HttpError(400, 'projectIds must contain at least one project');
            }
            const nextIds = [...new Set(input.projectIds.map(String))];
            for (const projectId of nextIds) {
              await this.requireProjectEdit(userId, projectId);
            }
            for (const existingId of this.getDocProjectIds(task)) {
              if (!nextIds.includes(existingId)) {
                await this.requireProjectEdit(userId, existingId);
              }
            }
            (task as { projectIds: string[] }).projectIds = nextIds;
            task.projectId = nextIds[0];
            changes.projectIds = nextIds;
            changes.projectId = nextIds[0];
          } else if (input.projectId !== undefined) {
            if (input.projectId !== null) {
              await this.requireProjectEdit(userId, input.projectId);
              (task as { projectIds: string[] }).projectIds = [input.projectId];
              task.projectId = input.projectId;
              changes.projectIds = [input.projectId];
              changes.projectId = input.projectId;
            } else {
              throw new HttpError(400, 'projectId cannot be null; use unlink instead');
            }
          }
          if (input.assigneeId !== undefined) {
            task.assigneeId = input.assigneeId === null ? undefined : input.assigneeId;
            changes.assigneeId = input.assigneeId;
          }
        }

        finalizeTaskProgress(task);
        return changes;
      };

      const { task, changes } = await saveTaskWithVersionRetry(taskId, loaded.task, applyUpdate);

      await enqueueEmbeddingJob(String(task._id));

      await logActivity({
        taskId: String(task._id),
        userId,
        action: 'task.updated',
        details: changes,
        source,
      });

      await this.notifyProjectProgress([...previousProjectIds, ...this.getDocProjectIds(task)]);

      return serializeTask(task);
    });
  }

  async deleteTask(userId: string, taskId: string, options: { keepChildren?: boolean } = {}) {
    const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'editor');
    if (!loaded) return null;

    const { task, role } = loaded;
    if (!canDeleteTask(role, task.userId, userId)) {
      throw new HttpError(403, 'Insufficient project permissions');
    }

    const title = task.title;
    const affectedProjectIds = this.getDocProjectIds(task);
    const keepChildren = Boolean(options.keepChildren) && (task.subtasks?.length ?? 0) > 0;

    if (!keepChildren) {
      await taskDocs().deleteOne({ _id: task._id });
      await commentDocs().deleteMany({ taskId });
      await deleteAttachmentsForTasks([taskId]);
      await logActivity({
        taskId,
        userId,
        action: 'task.deleted',
        details: { title },
      });
      await this.notifyProjectProgress(affectedProjectIds);
      return { deleted: true as const, promotedTasks: [] as ReturnType<typeof serializeTask>[] };
    }

    let projectIds = this.getDocProjectIds(task).filter((id) => Types.ObjectId.isValid(id));
    if (projectIds.length === 0) {
      projectIds = [await (await projects()).ensureDefaultProject(userId)];
    }
    const projectId = projectIds[0]!;

    const parentSortOrder = task.sortOrder ?? 0;
    const children = (task.subtasks ?? []) as Array<Record<string, unknown>>;

    const promotedDrafts = children.map((child, index) => {
      const doc: Record<string, unknown> = {
        userId: task.userId,
        projectId,
        projectIds: [...projectIds],
        ...this.sharedTaskFields(child),
        subtasks: child.subtasks ?? [],
        sortOrder: parentSortOrder + index,
      };

      const withPercent = applyPercentComplete(
        doc as unknown as Parameters<typeof applyPercentComplete>[0]
      );
      doc.status = withPercent.status;
      doc.percentComplete = withPercent.percentComplete;
      doc.subtasks = withPercent.subtasks;
      return doc;
    });

    // Shift later siblings so promoted children keep relative order after the parent slot.
    if (promotedDrafts.length > 1) {
      await taskDocs().updateMany(
        {
          $or: [{ projectIds: projectId }, { projectId }],
          _id: { $ne: task._id },
          sortOrder: { $gt: parentSortOrder },
        },
        { $inc: { sortOrder: promotedDrafts.length - 1 } }
      );
    }

    const promotedDocs = await Promise.all(promotedDrafts.map((doc) => taskDocs().create(doc)));
    await taskDocs().deleteOne({ _id: task._id });
    await commentDocs().deleteMany({ taskId });
    // Each promoted child takes its subtree's photos; the deleted task's own go with it.
    for (const [index, child] of children.entries()) {
      const promotedId = promotedDocs[index]?._id;
      if (child._id && promotedId) await moveAttachments(taskId, String(child._id), String(promotedId), []);
    }
    await deleteAttachmentsForTasks([taskId]);

    const promotedTasks = promotedDocs.map((doc) => serializeTask(doc));
    await Promise.all(promotedTasks.map((promoted) => enqueueEmbeddingJob(promoted._id)));

    await logActivity({
      taskId,
      userId,
      action: 'task.deleted_keep_children',
      details: {
        title,
        promotedTaskIds: promotedTasks.map((promoted) => promoted._id),
        promotedTitles: promotedTasks.map((promoted) => promoted.title),
      },
    });

    await this.notifyProjectProgress(affectedProjectIds);

    return { deleted: true as const, promotedTasks };
  }

  async addLink(userId: string, taskId: string, linkedTaskId: string, type: TaskLinkType) {
    if (taskId === linkedTaskId) {
      throw new Error('A task cannot link to itself');
    }

    const [task, linkedTask] = await Promise.all([
      this.loadAccessibleTask(userId, taskId, 'editor'),
      this.loadAccessibleTask(userId, linkedTaskId, 'editor'),
    ]);

    if (!task || !linkedTask) return null;

    const link: TaskLink = { taskId: linkedTaskId, type };
    if (!task.links.some((l) => l.taskId === linkedTaskId && l.type === type)) {
      task.links.push(link);
      await taskDocs().replaceOne({ _id: task._id }, task);
    }

    await logActivity({
      taskId,
      userId,
      action: 'task.link_added',
      details: { linkedTaskId, type },
    });

    return serializeTask(task);
  }

  async removeLink(userId: string, taskId: string, linkedTaskId: string, type: TaskLinkType) {
    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    task.links = task.links.filter((l) => !(l.taskId === linkedTaskId && l.type === type)) as typeof task.links;
    await taskDocs().replaceOne({ _id: task._id }, task);

    await logActivity({
      taskId,
      userId,
      action: 'task.link_removed',
      details: { linkedTaskId, type },
    });

    return serializeTask(task);
  }

  async getWorkload(userId: string, assigneeId?: string) {
    const accessQuery = await this.accessibleTaskQuery(userId);
    const query: Record<string, unknown> = {
      ...accessQuery,
      staging: { $exists: false },
      status: { $in: ['todo', 'in_progress'] },
    };

    if (assigneeId) {
      query.assigneeId = assigneeId;
    }

    // Sorted in memory rather than via Mongo's { priority: -1 } — that
    // sorts the priority string alphabetically descending (urgent, medium,
    // low, high), putting high-priority tasks below low-priority ones.
    const tasks = await taskDocs().find(query);
    return tasks
      .map((task) => {
        const withPercent = applyPercentComplete(task as unknown as Parameters<typeof applyPercentComplete>[0]);
        return {
          _id: String(task._id),
          title: task.title,
          status: task.status,
          priority: task.priority,
          percentComplete: withPercent.percentComplete,
          dueDate: task.dueDate,
          projectId: this.getDocProjectIds(task)[0],
          projectIds: this.getDocProjectIds(task),
          assigneeId: task.assigneeId,
        };
      })
      .sort((a, b) => {
        const weightDiff = (PRIORITY_WEIGHT[b.priority] ?? -1) - (PRIORITY_WEIGHT[a.priority] ?? -1);
        if (weightDiff !== 0) return weightDiff;
        const aTime = a.dueDate ? a.dueDate.getTime() : Infinity;
        const bTime = b.dueDate ? b.dueDate.getTime() : Infinity;
        return aTime - bTime;
      })
      .map((task) => ({ ...task, dueDate: task.dueDate?.toISOString() }));
  }

  async addSubtask(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    input: CreateTaskInput['subtasks'] extends (infer U)[] | undefined ? U : never
  ) {
    return withTaskSaveLock(taskId, async () => {
      const task = await this.loadAccessibleTask(userId, taskId, 'editor');
      if (!task) return null;

      const newSubtask = buildSubtaskTree(input);
      (newSubtask as { _id: string })._id = generateObjectId();
      // Everything on a new subtree is a new assignment.
      await assertNewAssigneesVisible(new Map(), { ...task, materials: [], subtasks: [newSubtask] } as AssigneeTree & TaskDoc);

      if (subtaskPath.length === 0) {
        task.subtasks.push(newSubtask as unknown as (typeof task.subtasks)[0]);
      } else {
        const parent = this.findSubtaskByPath(task.subtasks, subtaskPath);
        if (!parent) return null;
        parent.subtasks = parent.subtasks ?? [];
        parent.subtasks.push(newSubtask as unknown as (typeof parent.subtasks)[0]);
      }

      finalizeTaskProgress(task);
      await taskDocs().replaceOne({ _id: task._id }, task);

      await logActivity({
        taskId,
        userId,
        action: 'subtask.added',
        details: { title: input.title, path: subtaskPath },
      });

      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return serializeTask(task);
    });
  }

  async updateSubtask(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    input: UpdateSubtaskInput,
    source: 'user' | 'ai' = 'user'
  ) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'executor');
      if (!loaded || subtaskPath.length === 0) return null;
      const { role } = loaded;

      const applyUpdate = async (task: typeof loaded.task): Promise<Record<string, unknown>> => {
        const subtask = this.findSubtaskByPath(task.subtasks, subtaskPath);
        if (!subtask) {
          throw new HttpError(404, 'Subtask not found');
        }

        const changes: Record<string, unknown> = {};
        const node = subtask as Record<string, unknown>;

        if (!canEditProject(role)) {
          this.assertStatusOnlyUpdate(input as Record<string, unknown>);
          applyProgressInputFields(node as ProgressNode, { status: input.status }, changes);
        } else {
          if (input.title !== undefined) {
            node.title = input.title;
            changes.title = input.title;
          }
          if (input.description !== undefined) {
            node.description = input.description;
            changes.description = input.description;
          }
          if (input.steps !== undefined) {
            node.steps = normalizeStepsInput(input.steps);
            changes.steps = input.steps;
          }
          if (input.priority !== undefined) {
            node.priority = input.priority;
            changes.priority = input.priority;
          }
          if (input.dueDate !== undefined) {
            node.dueDate = input.dueDate ? new Date(input.dueDate) : undefined;
            changes.dueDate = input.dueDate;
          }
          if (input.tags !== undefined) {
            node.tags = input.tags;
            changes.tags = input.tags;
          }
          applyProgressInputFields(node as ProgressNode, input, changes);
          applyTrackingInputFields(node as ProgressNode, input, changes);
        }

        finalizeTaskProgress(task);
        return changes;
      };

      let saved: { task: typeof loaded.task; changes: Record<string, unknown> };
      try {
        saved = await saveTaskWithVersionRetry(taskId, loaded.task, applyUpdate);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 404) return null;
        throw err;
      }

      const { task, changes } = saved;

      await enqueueEmbeddingJob(String(task._id));

      await logActivity({
        taskId,
        userId,
        action: 'subtask.updated',
        details: { path: subtaskPath, ...changes },
        source,
      });

      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return serializeTask(task);
    });
  }

  /**
   * Per-item shopping changes (docs/Shopping_Plan.md §4). Each call changes one line under the
   * task's save lock, so two people checking items off the same list never overwrite each
   * other the way whole-list saves do. `subtaskPath` empty = the task's own lines.
   *
   * Editors may add, change and remove lines; executors may only work the list (status,
   * actual price, purchase time).
   */
  async addMaterial(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    input: Omit<MaterialLineInput, 'unitPrice' | 'quantity'> & { unitPrice?: number; quantity?: number },
    source: 'user' | 'ai' = 'user',
    options: { notify?: boolean } = {}
  ) {
    await this.assertAssignable(userId, taskId, input.assigneeId);
    // Phase 7: what the user last gave this item (price, store, category, unit) fills the
    // fields this add left out.
    const { input: remembered, filled } = await itemMemoryService.prefill(userId, {
      ...input,
      quantity: input.quantity ?? 1,
      unitPrice: input.unitPrice ?? 0,
    } as MaterialLineInput);
    let added: Record<string, unknown> | undefined;
    const result = await this.changeMaterials(userId, taskId, subtaskPath, 'editor', source, (lines, task) => {
      const lineInput = { ...remembered };
      // Shopping lists (and the agent, everywhere) get the keyword category when none is known.
      if (lineInput.category === undefined && (task.kind === 'shopping' || source === 'ai')) {
        const category = categoryFor(lineInput.description ?? '');
        if (category) lineInput.category = category;
      }
      const line = newMaterialLine(lineInput, userId);
      lines.push(line as unknown as Record<string, unknown>);
      added = line as unknown as Record<string, unknown>;
      return { action: 'material.added', lineId: String(line._id), details: { description: line.description } };
    });
    if (!result) return null;
    if (added) {
      // Only what the user said counts as a memory; prefilled values are already remembered.
      await itemMemoryService.remember(userId, {
        description: String(added.description ?? ''),
        unit: input.unit === undefined ? undefined : input.unit,
        unitPrice: input.unitPrice,
        store: input.store === undefined ? undefined : input.store,
        category: input.category === undefined ? undefined : input.category,
      });
    }
    if (options.notify !== false) {
      await notifyShoppingItemsAdded(result.doc, userId, [String(added?.description ?? '')]);
    }
    return { task: result.task, lineId: result.lineId, prefilled: filled };
  }

  /**
   * Adds several items in one go (staples, suggestions). Each is its own per-item add; the other
   * members hear about it once.
   */
  async addMaterials(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    inputs: Array<Omit<MaterialLineInput, 'unitPrice' | 'quantity'> & { unitPrice?: number; quantity?: number }>,
    source: 'user' | 'ai' = 'user'
  ) {
    let last: Awaited<ReturnType<TaskService['addMaterial']>> = null;
    const lineIds: string[] = [];
    for (const input of inputs) {
      last = await this.addMaterial(userId, taskId, subtaskPath, input, source, { notify: false });
      if (!last) return null;
      lineIds.push(last.lineId);
    }
    if (inputs.length > 0) {
      const task = await taskDocs().findById(taskId);
      if (task) await notifyShoppingItemsAdded(task, userId, inputs.map((input) => input.description));
    }
    return { task: last?.task ?? null, lineIds };
  }

  async updateMaterial(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    lineId: string,
    patch: MaterialLinePatch,
    source: 'user' | 'ai' = 'user'
  ) {
    const provided = Object.entries(patch).filter(([, value]) => value !== undefined).map(([key]) => key);
    if (provided.length === 0) throw new HttpError(400, 'Nothing to update');
    const executorOnly = provided.every((key) => EXECUTOR_MATERIAL_FIELDS.has(key));
    await this.assertAssignable(userId, taskId, patch.assigneeId);
    let description = '';
    const result = await this.changeMaterials(
      userId,
      taskId,
      subtaskPath,
      executorOnly ? 'executor' : 'editor',
      source,
      (lines, _task, role) => {
        const line = lines.find((candidate) => String(candidate._id) === lineId);
        if (!line) throw new HttpError(404, 'Material line not found');
        if (
          !roleAtLeast(role, 'editor') &&
          assigneeChangeNeedsEditor(line.assigneeId, patch.assigneeId, userId)
        ) {
          throw new HttpError(403, 'Only editors can assign items to someone else');
        }
        applyMaterialPatch(line, patch, userId);
        description = String(line.description ?? '');
        return { action: 'material.updated', lineId, details: { description: line.description, ...patch } };
      }
    );
    if (result && description) {
      const paid = patch.actualUnitPrice ?? undefined;
      await itemMemoryService.remember(userId, {
        description,
        unit: patch.unit,
        unitPrice: paid !== undefined && paid > 0 ? paid : patch.unitPrice ?? undefined,
        store: patch.store,
        category: patch.category,
      });
    }
    if (!result) return null;
    return { task: result.task, lineId: result.lineId };
  }

  async deleteMaterial(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    lineId: string,
    source: 'user' | 'ai' = 'user'
  ) {
    const result = await this.changeMaterials(userId, taskId, subtaskPath, 'editor', source, (lines) => {
      const index = lines.findIndex((candidate) => String(candidate._id) === lineId);
      if (index < 0) throw new HttpError(404, 'Material line not found');
      const [removed] = lines.splice(index, 1);
      return { action: 'material.removed', lineId, details: { description: removed?.description } };
    });
    return result ? { task: result.task, lineId: result.lineId } : null;
  }

  /**
   * The user's default shopping list (docs/Shopping_Plan.md §6): their most recently updated
   * open `kind: 'shopping'` task that they may add items to (editor or better). Null when
   * there is none; the caller decides whether to create one.
   */
  async findDefaultShoppingList(userId: string): Promise<{ _id: string; title: string } | null> {
    const accessQuery = await this.accessibleTaskQuery(userId);
    const candidates = await taskDocs().find(
      {
        $and: [
          accessQuery,
          { kind: 'shopping', status: { $nin: ['done', 'cancelled'] }, staging: { $exists: false } },
        ],
      },
      { sort: { updatedAt: -1, _id: -1 }, limit: 25, select: '_id title' }
    );
    for (const candidate of candidates) {
      try {
        const loaded = await this.loadAccessibleTaskWithRole(userId, String(candidate._id), 'editor');
        if (loaded) return { _id: String(candidate._id), title: String(candidate.title) };
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 403) continue;
        throw err;
      }
    }
    return null;
  }

  /**
   * "Finish trip" (docs/Shopping_Plan.md §3.4): records the bought and skipped lines in a
   * `shopping_trip` activity (with the order they were checked off, for walking-order learning
   * later) and removes them from the list; needed and on-hand lines stay for next time.
   * Executors may finish a trip they shopped.
   */
  async finishShoppingTrip(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    input: { store?: string | null } = {},
    source: 'user' | 'ai' = 'user'
  ) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'executor');
      if (!loaded) return null;

      let trip: ShoppingTripSummary | undefined;
      const applyUpdate = async (task: typeof loaded.task): Promise<Record<string, unknown>> => {
        const owner = this.materialOwner(task, subtaskPath);
        const lines = Array.isArray(owner.materials)
          ? [...(owner.materials as Array<Record<string, unknown>>)]
          : [];
        trip = summarizeShoppingTrip(lines, userId, input.store);
        if (trip.items.length === 0 && trip.skipped.length === 0) {
          throw new HttpError(400, 'Nothing bought or skipped yet');
        }
        const finished = lines.filter((line) => {
          const status = lineStatus(line);
          return status === 'purchased' || status === 'skipped';
        });
        owner.materials = lines.filter((line) => !finished.includes(line));
        // Their photos (a "purchased" shot taken on check-off, a reference photo) stay on the task.
        await keepPhotosOfFinishedLines(taskId, finished);
        finalizeTaskProgress(task);
        return {};
      };

      const { task } = await saveTaskWithVersionRetry(taskId, loaded.task, applyUpdate);
      const summary = trip!;
      await logActivity({
        taskId,
        userId,
        action: 'shopping_trip',
        details: { ...(subtaskPath.length > 0 ? { path: subtaskPath } : {}), ...summary },
        source,
      });
      await this.notifyProjectProgress(this.getDocProjectIds(task));

      // Phase 7: remember what each item really cost and where it was bought.
      for (const item of summary.items) {
        await itemMemoryService.remember(item.purchasedBy ?? userId, {
          description: item.description,
          unit: item.unit,
          unitPrice: item.actualUnitPrice ?? item.unitPrice,
          store: item.store ?? summary.store ?? undefined,
          category: item.category,
          boughtAt: item.purchasedAt ? new Date(item.purchasedAt) : new Date(summary.finishedAt),
        });
      }
      // Phase 4: a trip at a named store creates the store on first use and teaches it the
      // order the aisles were walked in.
      let store = null;
      if (summary.store) {
        // Lazy, like projects() above: a static import closes a cycle, which hangs the Mac
        // app's bundled backend (tests/import-cycles.test.ts).
        const { storeService } = await import('./storeService.js');
        const scope = await storeService.taskScope(userId, task, loaded.role);
        store = await storeService.learnFromTrip(userId, scope, summary.store, summary.items, summary.checkOffOrder);
      }
      return { task: serializeTask(task), trip: summary, store };
    });
  }

  /**
   * Turns a task's checklist steps into shopping items (§5.1 "promote"). The client parses each
   * step's text with the shared quick-add parser and sends the result keyed by step id; done
   * steps become purchased items. Converted steps are removed in the same save.
   */
  async convertStepsToMaterials(
    userId: string,
    taskId: string,
    input: {
      items: Array<{ stepId: string; description: string; quantity?: number; unit?: string }>;
      kind?: 'shopping';
    },
    source: 'user' | 'ai' = 'user'
  ) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'editor');
      if (!loaded) return null;

      let converted = 0;
      const applyUpdate = async (task: typeof loaded.task): Promise<Record<string, unknown>> => {
        const steps = Array.isArray(task.steps) ? [...(task.steps as Array<Record<string, unknown>>)] : [];
        const stepsById = new Map(steps.map((step) => [String(step._id), step]));
        const lines = Array.isArray(task.materials)
          ? [...(task.materials as unknown as Array<Record<string, unknown>>)]
          : [];
        const removed = new Set<string>();
        for (const item of input.items) {
          const step = stepsById.get(item.stepId);
          if (!step || removed.has(item.stepId)) continue;
          const line = newMaterialLine(
            {
              description: item.description || String(step.text ?? ''),
              quantity: item.quantity ?? 1,
              unitPrice: 0,
              unit: item.unit,
              status: step.done ? 'purchased' : undefined,
            },
            userId
          );
          lines.push(line as unknown as Record<string, unknown>);
          removed.add(item.stepId);
        }
        converted = removed.size;
        task.steps = steps.filter((step) => !removed.has(String(step._id))) as typeof task.steps;
        (task as unknown as Record<string, unknown>).materials = lines;
        if (input.kind === 'shopping') (task as { kind?: string }).kind = 'shopping';
        finalizeTaskProgress(task);
        return {};
      };

      const { task } = await saveTaskWithVersionRetry(taskId, loaded.task, applyUpdate);
      if (converted > 0) {
        await logActivity({
          taskId,
          userId,
          action: 'material.converted_steps',
          details: { count: converted },
          source,
        });
      }
      await this.notifyProjectProgress(this.getDocProjectIds(task));
      return { task: serializeTask(task), converted };
    });
  }

  /**
   * A shopping line can be assigned to anyone who can see its task: the task's owner or a
   * member of one of its projects. Yourself always qualifies (you are making the request).
   */
  private async assertAssignable(userId: string, taskId: string, assigneeId: string | null | undefined) {
    if (typeof assigneeId !== 'string' || !assigneeId.trim()) return;
    const target = assigneeId.trim();
    if (target === userId) return;
    // Say nothing about the assignee until we know the caller may see the task at all.
    const mine = await this.loadAccessibleTaskWithRole(userId, taskId, 'viewer').catch(() => null);
    if (!mine) return;
    const visible = await this.loadAccessibleTaskWithRole(target, taskId, 'viewer').catch(() => null);
    if (!visible) throw new HttpError(400, 'Assignee must be someone who can see this list');
  }

  private materialOwner(task: TaskDoc, subtaskPath: string[]): Record<string, unknown> {
    const owner =
      subtaskPath.length === 0
        ? (task as unknown as Record<string, unknown>)
        : (this.findSubtaskByPath(task.subtasks, subtaskPath) as unknown as Record<string, unknown> | null);
    if (!owner) throw new HttpError(404, 'Subtask not found');
    return owner;
  }

  /** A shopping list's "usual items" (Phase 7). Anyone who can see the list can read them. */
  async getShoppingStaples(userId: string, taskId: string) {
    const { task, role } = await this.assertTaskAccess(userId, taskId, 'viewer');
    return { staples: serializeStaples(task.staples), canEdit: roleAtLeast(role, 'editor') };
  }

  /** Replaces a list's usual items (editor or better). */
  async setShoppingStaples(userId: string, taskId: string, staples: StapleInput[]) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, 'editor');
      if (!loaded) throw new HttpError(404, 'Task not found');
      const next = normalizeStaples(staples);
      const { task } = await saveTaskWithVersionRetry(taskId, loaded.task, (doc) => {
        (doc as Record<string, unknown>).staples = next;
        return {};
      });
      await logActivity({ taskId, userId, action: 'shopping.staples', details: { count: next.length } });
      return { staples: serializeStaples(task.staples) };
    });
  }

  private async changeMaterials(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    minRole: ProjectRole,
    source: 'user' | 'ai',
    mutate: (
      lines: Array<Record<string, unknown>>,
      task: TaskDoc,
      role: ProjectRole
    ) => {
      action: string;
      lineId: string;
      details: Record<string, unknown>;
    }
  ) {
    return withTaskSaveLock(taskId, async () => {
      const loaded = await this.loadAccessibleTaskWithRole(userId, taskId, minRole);
      if (!loaded) return null;

      let outcome: ReturnType<typeof mutate> | undefined;
      const applyUpdate = async (task: typeof loaded.task): Promise<Record<string, unknown>> => {
        const owner =
          subtaskPath.length === 0
            ? (task as unknown as Record<string, unknown>)
            : (this.findSubtaskByPath(task.subtasks, subtaskPath) as unknown as Record<string, unknown> | null);
        if (!owner) throw new HttpError(404, 'Subtask not found');
        const lines = Array.isArray(owner.materials)
          ? [...(owner.materials as Array<Record<string, unknown>>)]
          : [];
        outcome = mutate(lines, task, loaded.role);
        owner.materials = lines;
        // replaceOne does not stamp updatedAt; the default shopping list is "the list used last"
        // (findDefaultShoppingList), so an item change has to count as a use.
        (task as { updatedAt?: Date }).updatedAt = new Date();
        finalizeTaskProgress(task);
        return outcome.details;
      };

      const { task } = await saveTaskWithVersionRetry(taskId, loaded.task, applyUpdate);
      const result = outcome!;

      await logActivity({
        taskId,
        userId,
        action: result.action,
        details: { ...(subtaskPath.length > 0 ? { path: subtaskPath } : {}), lineId: result.lineId, ...result.details },
        source,
      });
      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return { task: serializeTask(task), lineId: result.lineId, doc: task };
    });
  }

  async moveSubtask(userId: string, taskId: string, input: MoveSubtaskInput) {
    const { fromPath, toParentPath, index } = input;
    if (fromPath.length === 0) {
      throw new Error('fromPath is required');
    }

    return withTaskSaveLock(taskId, async () => {
      const task = await this.loadAccessibleTask(userId, taskId, 'editor');
      if (!task) return null;

      const nodeId = fromPath[fromPath.length - 1]!;
      const currentParentPath = fromPath.slice(0, -1);

      if (this.isDescendantOrSelfPath(fromPath, toParentPath)) {
        throw new HttpError(400, 'Cannot move a subtask into itself or its descendants');
      }

      const currentParentArray = this.getParentArray(task, currentParentPath);
      if (!currentParentArray) return null;

      const fromIndex = currentParentArray.findIndex((s) => String(s._id) === nodeId);
      if (fromIndex === -1) return null;

      const targetParentArray = this.getParentArray(task, toParentPath);
      if (!targetParentArray) return null;

      const isSameParent =
        currentParentPath.length === toParentPath.length &&
        currentParentPath.every((id, i) => id === toParentPath[i]);

      const [node] = currentParentArray.splice(fromIndex, 1);

      let insertIndex = index ?? targetParentArray.length;
      if (isSameParent && insertIndex > fromIndex) {
        insertIndex -= 1;
      }
      insertIndex = Math.max(0, Math.min(insertIndex, targetParentArray.length));

      targetParentArray.splice(insertIndex, 0, node!);

      finalizeTaskProgress(task);
      await taskDocs().replaceOne({ _id: task._id }, task);
      await reconcileTaskAttachmentsSafely(task);

      await logActivity({
        taskId,
        userId,
        action: 'subtask.moved',
        details: { fromPath, toParentPath, index: insertIndex },
      });

      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return serializeTask(task);
    });
  }

  async promoteSubtaskToTask(userId: string, taskId: string, subtaskPath: string[]) {
    if (subtaskPath.length === 0) return null;

    return withTaskSaveLock(taskId, async () => {
      const task = await this.loadAccessibleTask(userId, taskId, 'editor');
      if (!task) return null;

      const subtaskId = subtaskPath[subtaskPath.length - 1]!;
      const currentParentPath = subtaskPath.slice(0, -1);
      const currentParentArray = this.getParentArray(task, currentParentPath);
      if (!currentParentArray) return null;

      const fromIndex = currentParentArray.findIndex((s) => String(s._id) === subtaskId);
      if (fromIndex === -1) return null;

      const [node] = currentParentArray.splice(fromIndex, 1);
      const nodeObj = node as Record<string, unknown>;

      let projectIds = this.getDocProjectIds(task).filter((id) => Types.ObjectId.isValid(id));
      if (projectIds.length === 0) {
        projectIds = [await (await projects()).ensureDefaultProject(userId)];
      }
      const projectId = projectIds[0]!;

      const promotedDraft: Record<string, unknown> = {
        userId,
        projectId,
        projectIds: [...projectIds],
        ...this.sharedTaskFields(nodeObj),
        subtasks: nodeObj.subtasks ?? [],
      };

      const minTask = await taskDocs().findOne({
        $or: [{ projectIds: projectId }, { projectId }],
      }, { sort: { sortOrder: 1 }, select: 'sortOrder' });
      promotedDraft.sortOrder = minTask ? ((minTask.sortOrder as number | undefined) ?? 0) - 1 : 0;

      const withPercent = applyPercentComplete(
        promotedDraft as unknown as Parameters<typeof applyPercentComplete>[0]
      );
      promotedDraft.status = withPercent.status;
      promotedDraft.percentComplete = withPercent.percentComplete;
      promotedDraft.subtasks = withPercent.subtasks;

      const promotedDoc = await taskDocs().create(promotedDraft);
      const promotedId = String(promotedDoc._id);
      await moveAttachments(taskId, subtaskId, promotedId, []);
      await enqueueEmbeddingJob(promotedId);

      if (!task.links.some((l) => l.taskId === promotedId && l.type === 'related')) {
        task.links.push({ taskId: promotedId, type: 'related' });
      }

      finalizeTaskProgress(task);
      await taskDocs().replaceOne({ _id: task._id }, task);

      await logActivity({
        taskId,
        userId,
        action: 'subtask.promoted',
        details: { path: subtaskPath, promotedTaskId: promotedId, title: nodeObj.title },
      });

      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return {
        task: serializeTask(task),
        promotedTask: serializeTask(promotedDoc),
      };
    });
  }

  async attachTaskAsSubtask(
    userId: string,
    targetTaskId: string,
    input: AttachTaskAsSubtaskInput
  ) {
    const { sourceTaskId, parentPath, index } = input;

    if (sourceTaskId === targetTaskId) {
      throw new HttpError(400, 'Cannot attach a task to itself');
    }

    return withTaskSaveLock(targetTaskId, async () => {
      const [sourceTask, targetTask] = await Promise.all([
        this.loadAccessibleTask(userId, sourceTaskId, 'editor'),
        this.loadAccessibleTask(userId, targetTaskId, 'editor'),
      ]);

      if (!sourceTask || !targetTask) return null;

      const [sourceProjectIds, targetProjectIds] = await Promise.all([
        this.resolveTaskProjectIds(userId, sourceTask),
        this.resolveTaskProjectIds(userId, targetTask),
      ]);
      const shareAny = sourceProjectIds.some((id) => targetProjectIds.includes(id));
      if (!shareAny) {
        throw new HttpError(400, 'Tasks must share at least one project');
      }

      if (this.getDocProjectIds(targetTask).length === 0) {
        (targetTask as { projectIds: string[] }).projectIds = targetProjectIds;
        targetTask.projectId = targetProjectIds[0];
      }

      const targetParentArray = this.getParentArray(targetTask, parentPath);
      if (!targetParentArray) return null;

      const sourceObj = sourceTask as Record<string, unknown>;
      const newSubtask = this.taskDocToSubtaskNode(sourceObj);
      const subtaskId = String((newSubtask as { _id: string })._id);

      let insertIndex = index ?? targetParentArray.length;
      insertIndex = Math.max(0, Math.min(insertIndex, targetParentArray.length));
      targetParentArray.splice(insertIndex, 0, newSubtask as (typeof targetParentArray)[0]);

      if (!targetTask.links.some((l) => l.taskId === sourceTaskId && l.type === 'related')) {
        targetTask.links.push({ taskId: sourceTaskId, type: 'related' });
      }

      finalizeTaskProgress(targetTask);
      // The attached task's assignees keep their claims only where they can see the new home.
      await dropInvisibleAssignees(targetTask as unknown as Record<string, unknown>);
      await taskDocs().replaceOne({ _id: targetTask._id }, targetTask);
      await taskDocs().deleteOne({ _id: sourceTaskId });
      await commentDocs().deleteMany({ taskId: sourceTaskId });
      await moveAttachments(sourceTaskId, null, targetTaskId, [...parentPath, subtaskId]);
      await reconcileTaskAttachmentsSafely(targetTask);
      await enqueueEmbeddingJob(targetTaskId);

      await logActivity({
        taskId: targetTaskId,
        userId,
        action: 'task.attached_as_subtask',
        details: {
          sourceTaskId,
          parentPath,
          index: insertIndex,
          subtaskId,
          title: sourceObj.title,
        },
      });

      await this.notifyProjectProgress([...sourceProjectIds, ...targetProjectIds]);

      return {
        targetTask: serializeTask(targetTask),
        removedTaskId: sourceTaskId,
        subtaskId,
      };
    });
  }

  async reorderProjectTask(userId: string, projectId: string, taskId: string, index: number) {
    await this.requireProjectEdit(userId, projectId);

    const tasks = await taskDocs().find({
      $or: [{ projectIds: projectId }, { projectId }],
      staging: { $exists: false },
    }, { sort: {
      sortOrder: 1,
      createdAt: -1,
    } });
    const orderedIds = tasks.map((task) => String(task._id));
    const fromIndex = orderedIds.indexOf(taskId);
    if (fromIndex === -1) return null;

    const clampedIndex = Math.max(0, Math.min(index, orderedIds.length - 1));
    const [movedId] = orderedIds.splice(fromIndex, 1);
    orderedIds.splice(clampedIndex, 0, movedId!);

    await Promise.all(
      orderedIds.map((id, sortOrder) => taskDocs().updateOne({ _id: id }, { $set: { sortOrder } }))
    );

    await logActivity({
      taskId,
      userId,
      action: 'task.reordered',
      details: { projectId, index: clampedIndex },
    });

    return this.listTasks(userId, { projectId });
  }

  async moveTaskToProject(userId: string, taskId: string, projectId: string) {
    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    const previousProjectIds = this.getDocProjectIds(task);
    for (const existingId of previousProjectIds) {
      await this.requireProjectEdit(userId, existingId);
    }
    await this.requireProjectEdit(userId, projectId);

    (task as { projectIds: string[] }).projectIds = [projectId];
    task.projectId = projectId;
    // Moved lists keep only the assignees who can see them in their new project.
    await dropInvisibleAssignees(task as unknown as Record<string, unknown>);
    await taskDocs().replaceOne({ _id: task._id }, task);

    await logActivity({
      taskId,
      userId,
      action: 'task.moved_project',
      details: { projectId },
    });

    await this.notifyProjectProgress([...previousProjectIds, projectId]);

    return serializeTask(task);
  }

  async shareTaskToProject(userId: string, taskId: string, projectId: string) {
    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    await this.requireProjectEdit(userId, projectId);

    const next = new Set(this.getDocProjectIds(task));
    next.add(projectId);
    const projectIds = [...next];
    (task as { projectIds: string[] }).projectIds = projectIds;
    task.projectId = projectIds[0];
    await taskDocs().replaceOne({ _id: task._id }, task);

    await logActivity({
      taskId,
      userId,
      action: 'task.shared_project',
      details: { projectId, projectIds },
    });

    await this.notifyProjectProgress(projectIds);

    return serializeTask(task);
  }

  async unlinkTaskFromProject(userId: string, taskId: string, projectId: string) {
    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    await this.requireProjectEdit(userId, projectId);

    const remaining = this.getDocProjectIds(task).filter((id) => id !== projectId);
    if (remaining.length === 0) {
      throw new HttpError(400, 'Cannot unlink the last project from a task');
    }

    (task as { projectIds: string[] }).projectIds = remaining;
    task.projectId = remaining[0];
    await dropInvisibleAssignees(task as unknown as Record<string, unknown>);
    await taskDocs().replaceOne({ _id: task._id }, task);

    await logActivity({
      taskId,
      userId,
      action: 'task.unlinked_project',
      details: { projectId, projectIds: remaining },
    });

    await this.notifyProjectProgress([projectId, ...remaining]);

    return serializeTask(task);
  }

  async duplicateTask(userId: string, taskId: string, projectId: string) {
    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    await this.requireProjectEdit(userId, projectId);

    const source = task as Record<string, unknown>;
    const duplicatedSubtasks = this.cloneSubtreeWithNewIds(
      (source.subtasks as Record<string, unknown>[]) ?? []
    );

    const draftDoc: Record<string, unknown> = {
      userId,
      projectId,
      projectIds: [projectId],
      ...this.sharedTaskFields(source),
      subtasks: duplicatedSubtasks,
      // A duplicate doesn't inherit the original's links — they reference
      // specific other tasks and wouldn't be meaningful on the copy.
      links: [],
    };

    const minTask = await taskDocs().findOne({
      $or: [{ projectIds: projectId }, { projectId }],
      staging: { $exists: false },
    }, { sort: { sortOrder: 1 }, select: 'sortOrder' });
    draftDoc.sortOrder = minTask ? ((minTask.sortOrder as number | undefined) ?? 0) - 1 : 0;

    const withPercent = applyPercentComplete(
      draftDoc as unknown as Parameters<typeof applyPercentComplete>[0]
    );
    draftDoc.status = withPercent.status;
    draftDoc.percentComplete = withPercent.percentComplete;
    draftDoc.subtasks = withPercent.subtasks;
    await dropInvisibleAssignees(draftDoc);

    const doc = await taskDocs().create(draftDoc);
    await enqueueEmbeddingJob(String(doc._id));

    await logActivity({
      taskId: String(doc._id),
      userId,
      action: 'task.duplicated',
      details: { sourceTaskId: taskId, projectId },
    });

    return serializeTask(doc);
  }

  async duplicateSubtaskToProject(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    projectId: string
  ) {
    if (subtaskPath.length === 0) return null;

    const task = await this.loadAccessibleTask(userId, taskId, 'editor');
    if (!task) return null;

    await this.requireProjectEdit(userId, projectId);

    const subtask = this.findSubtaskByPath(task.subtasks, subtaskPath);
    if (!subtask) return null;

    const nodeObj =
      typeof (subtask as { toObject?: () => Record<string, unknown> }).toObject === 'function'
        ? (subtask as unknown as { toObject: () => Record<string, unknown> }).toObject()
        : (subtask as unknown as Record<string, unknown>);

    const duplicatedSubtasks = this.cloneSubtreeWithNewIds(
      (nodeObj.subtasks as Record<string, unknown>[]) ?? []
    );

    const draftDoc: Record<string, unknown> = {
      userId,
      projectId,
      projectIds: [projectId],
      title: nodeObj.title,
      description: nodeObj.description,
      status: nodeObj.status ?? 'todo',
      priority: nodeObj.priority ?? 'medium',
      dueDate: nodeObj.dueDate,
      tags: nodeObj.tags ?? [],
      percentComplete: nodeObj.percentComplete ?? 0,
      percentCompleteOverride: nodeObj.percentCompleteOverride,
      progressShare: nodeObj.progressShare,
      hoursSpent: nodeObj.hoursSpent,
      hoursRemaining: nodeObj.hoursRemaining,
      lastProgressField: nodeObj.lastProgressField,
      materials: nodeObj.materials ?? [],
      laborLines: nodeObj.laborLines ?? [],
      hourlyRate: nodeObj.hourlyRate,
      subtasks: duplicatedSubtasks,
      links: [],
    };

    const minTask = await taskDocs().findOne({
      $or: [{ projectIds: projectId }, { projectId }],
      staging: { $exists: false },
    }, { sort: { sortOrder: 1 }, select: 'sortOrder' });
    draftDoc.sortOrder = minTask ? ((minTask.sortOrder as number | undefined) ?? 0) - 1 : 0;

    const withPercent = applyPercentComplete(
      draftDoc as unknown as Parameters<typeof applyPercentComplete>[0]
    );
    draftDoc.status = withPercent.status;
    draftDoc.percentComplete = withPercent.percentComplete;
    draftDoc.subtasks = withPercent.subtasks;
    await dropInvisibleAssignees(draftDoc);

    const doc = await taskDocs().create(draftDoc);
    await enqueueEmbeddingJob(String(doc._id));

    return serializeTask(doc);
  }

  async promoteSubtaskToProject(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    projectId: string
  ) {
    await this.requireProjectEdit(userId, projectId);
    const result = await this.promoteSubtaskToTask(userId, taskId, subtaskPath);
    if (!result) return null;

    const moved = await this.moveTaskToProject(userId, result.promotedTask._id, projectId);
    return {
      task: result.task,
      promotedTask: moved ?? result.promotedTask,
    };
  }

  async deleteSubtask(
    userId: string,
    taskId: string,
    subtaskPath: string[],
    options: { keepChildren?: boolean } = {}
  ) {
    return withTaskSaveLock(taskId, async () => {
      const task = await this.loadAccessibleTask(userId, taskId, 'editor');
      if (!task || subtaskPath.length === 0) return null;

      const subtaskId = subtaskPath[subtaskPath.length - 1]!;
      const parentPath = subtaskPath.slice(0, -1);
      const parentArray = this.getParentArray(task, parentPath);
      if (!parentArray) return null;

      const index = parentArray.findIndex((s) => String(s._id) === subtaskId);
      if (index === -1) return null;

      const node = parentArray[index] as {
        title?: string;
        subtasks?: Array<Record<string, unknown>>;
      };
      const deletedTitle = node.title;
      const children = [...(node.subtasks ?? [])];
      const keepChildren = Boolean(options.keepChildren) && children.length > 0;

      parentArray.splice(index, 1);
      if (keepChildren) {
        parentArray.splice(index, 0, ...children);
      }

      finalizeTaskProgress(task);
      await taskDocs().replaceOne({ _id: task._id }, task);
      await reconcileTaskAttachmentsSafely(task);
      await enqueueEmbeddingJob(taskId);

      await logActivity({
        taskId,
        userId,
        action: keepChildren ? 'subtask.deleted_keep_children' : 'subtask.deleted',
        details: {
          title: deletedTitle,
          path: subtaskPath,
          promotedChildIds: keepChildren ? children.map((child) => String(child._id)) : undefined,
        },
      });

      await this.notifyProjectProgress(this.getDocProjectIds(task));

      return serializeTask(task);
    });
  }

  /**
   * Fields shared between the Task and subtask schemas (everything except
   * the container-specific fields like userId/projectIds/sortOrder on Task,
   * or _id/nested subtasks on a subtask node). Centralized so promote/
   * attach/delete/duplicate stop hand-copying — and silently dropping —
   * fields as the schema grows; see taskFieldsFromNode's callers.
   */
  private sharedTaskFields(source: Record<string, unknown>): Record<string, unknown> {
    return {
      title: source.title,
      description: source.description,
      steps: source.steps ?? [],
      status: source.status ?? 'todo',
      priority: source.priority ?? 'medium',
      dueDate: source.dueDate,
      tags: source.tags ?? [],
      percentComplete: source.percentComplete ?? 0,
      percentCompleteOverride: source.percentCompleteOverride,
      progressShare: source.progressShare,
      hoursSpent: source.hoursSpent,
      hoursRemaining: source.hoursRemaining,
      lastProgressField: source.lastProgressField,
      materials: source.materials ?? [],
      laborLines: source.laborLines ?? [],
      hourlyRate: source.hourlyRate,
      trainingHourlyRate: source.trainingHourlyRate,
      trainingHoursSpent: source.trainingHoursSpent,
      trainingHoursRemaining: source.trainingHoursRemaining,
      links: source.links ?? [],
    };
  }

  private taskDocToSubtaskNode(source: Record<string, unknown>): Record<string, unknown> {
    const nested = ((source.subtasks as Record<string, unknown>[]) ?? []).map((subtask) =>
      this.preserveSubtaskNode(subtask)
    );

    return {
      _id: generateObjectId(),
      ...this.sharedTaskFields(source),
      subtasks: nested,
    };
  }

  private preserveSubtaskNode(subtask: Record<string, unknown>): Record<string, unknown> {
    const nested = ((subtask.subtasks as Record<string, unknown>[]) ?? []).map((child) =>
      this.preserveSubtaskNode(child)
    );

    return {
      ...subtask,
      subtasks: nested,
    };
  }

  private cloneSubtreeWithNewIds(subtasks: Record<string, unknown>[]): Record<string, unknown>[] {
    return subtasks.map((subtask) => {
      const maybeDoc = subtask as { toObject?: () => Record<string, unknown> };
      const node = { ...(subtask as Record<string, unknown>) };
      return {
        ...node,
        _id: generateObjectId(),
        subtasks: this.cloneSubtreeWithNewIds(
          ((node.subtasks as Record<string, unknown>[]) ?? [])
        ),
      };
    });
  }

  private async resolveTaskProjectIds(
    userId: string,
    task: { projectId?: unknown; projectIds?: unknown }
  ): Promise<string[]> {
    const ids = this.getDocProjectIds(task).filter((id) => Types.ObjectId.isValid(id));
    if (ids.length > 0) return ids;
    return [await (await projects()).ensureDefaultProject(userId)];
  }

  private async resolveTaskProjectId(
    userId: string,
    task: { projectId?: unknown; projectIds?: unknown }
  ): Promise<string> {
    const ids = await this.resolveTaskProjectIds(userId, task);
    return ids[0]!;
  }

  private getParentArray(
    task: { subtasks: Array<Record<string, unknown>> },
    parentPath: string[]
  ): Array<Record<string, unknown>> | null {
    if (parentPath.length === 0) {
      return task.subtasks;
    }
    const parent = this.findSubtaskByPath(
      task.subtasks,
      parentPath
    );
    if (!parent) return null;
    parent.subtasks = parent.subtasks ?? [];
    return parent.subtasks as Array<{ _id: Types.ObjectId; subtasks?: unknown[] }>;
  }

  private isDescendantOrSelfPath(fromPath: string[], toParentPath: string[]): boolean {
    if (toParentPath.length < fromPath.length) return false;
    return fromPath.every((id, i) => toParentPath[i] === id);
  }

  private findSubtaskByPath(
    subtasks: Array<Record<string, unknown>>,
    path: string[]
  ): { subtasks: Array<Record<string, unknown>> } | null {
    let current = subtasks;
    let node: (typeof subtasks)[0] | null = null;

    for (const id of path) {
      node = current.find((s) => String(s._id) === id) ?? null;
      if (!node) return null;
      current = (node.subtasks ?? []) as typeof subtasks;
    }

    return node as unknown as { subtasks: Array<Record<string, unknown>> } | null;
  }
}

export const taskService = new TaskService();
