/**
 * The task and project API, answered from the device's own database.
 *
 * Same functions and response shapes as the REST calls in src/api/client.ts, so screens
 * do not know which one they talk to. The documents written here have the shape the
 * server's services write (src/services/taskService.ts, projectService.ts): what a phone
 * creates offline is an ordinary task once it reaches the server. Permissions are the
 * server's own rules (src/types/project.ts), applied to the device's copy of each project;
 * the server checks them again when the change arrives.
 *
 * Every write goes through the sync engine's tracked store, so it is captured for sync.
 */

import type { CreateTaskInput, Project, SearchResults, Task, UpdateTaskInput } from '@qtask/shared';
import type { Doc } from '@qtask/server/data/types';
import { applyPercentComplete } from '@qtask/server/utils/percentComplete';
import { DEFAULT_PROJECT_CREATED_AT, LOCAL_OWNER_ID, defaultProjectIdFor } from '@qtask/server/local/owner';
import {
  canDeleteProject,
  canDeleteTask,
  canDeleteOwnTasks,
  canEditProject,
  canManageMembers,
  canManageStructure,
  canUpdateStatus,
  type ProjectRole,
} from '@qtask/server/types/project';
import { readJsonFile, writeJsonFile } from './kdbFs';
import { offline } from './runtime';

export class LocalApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const DEFAULT_PROJECT_NAME = 'Project One';
const EXECUTOR_FIELDS = new Set(['status']);

type People = Record<string, { email: string; displayName?: string }>;
let people: People | null = null;

async function loadPeople(): Promise<People> {
  people ??= (await readJsonFile<People>('people.json')) ?? {};
  return people;
}

/** Remembers who people are (names of owners and collaborators), learned while online. */
export async function rememberPeople(projects: Project[]): Promise<void> {
  const p = await loadPeople();
  for (const project of projects) {
    p[project.userId] = { email: project.ownerEmail, displayName: project.ownerDisplayName };
    for (const c of project.collaborators ?? []) p[c.userId] = { email: c.email, displayName: c.displayName };
  }
  await writeJsonFile('people.json', p);
}

async function ready() {
  await offline.start();
  return offline.tracked;
}

const me = () => offline.ownerId;
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : undefined);

function roleIn(project: Doc, userId: string): ProjectRole | null {
  if (project.userId === userId) return 'owner';
  const c = ((project.collaborators ?? []) as Array<{ userId: string; role: ProjectRole }>).find((x) => x.userId === userId);
  return c?.role ?? null;
}

async function serializeProject(project: Doc): Promise<Project> {
  const p = await loadPeople();
  const uid = me();
  const role = roleIn(project, uid) ?? 'viewer';
  const ownerId = String(project.userId);
  const owner = ownerId === uid ? { email: offline.owner.account?.email ?? 'me', displayName: undefined } : p[ownerId];
  return {
    _id: String(project._id),
    userId: ownerId,
    ownerEmail: owner?.email ?? 'unknown',
    ownerDisplayName: owner?.displayName,
    name: String(project.name ?? ''),
    description: (project.description as string | undefined) ?? undefined,
    notes: (project.notes as string | undefined) ?? undefined,
    parentId: (project.parentId as string | null | undefined) ?? null,
    sortOrder: Number(project.sortOrder ?? 0),
    status: (project.status as Project['status']) ?? 'todo',
    percentComplete: Number(project.percentComplete ?? 0),
    progressShare: (project.progressShare as number | undefined) ?? undefined,
    hourlyRate: (project.hourlyRate as number | undefined) ?? undefined,
    role,
    canEdit: canEditProject(role),
    canUpdateStatus: canUpdateStatus(role),
    canManageMembers: canManageMembers(role),
    canManageStructure: canManageStructure(role),
    canDeleteProjects: canDeleteProject(role),
    canDeleteOwnTasks: canDeleteOwnTasks(role),
    collaborators: ((project.collaborators ?? []) as Array<{ userId: string; role: Project['collaborators'][number]['role'] }>).map(
      (c) => ({ userId: c.userId, role: c.role, email: p[c.userId]?.email ?? 'unknown', displayName: p[c.userId]?.displayName }),
    ),
    createdAt: iso(project.createdAt) ?? new Date(0).toISOString(),
    updatedAt: iso(project.updatedAt) ?? new Date(0).toISOString(),
  } as Project;
}

function taskProjectIds(t: Doc): string[] {
  const ids = Array.isArray(t.projectIds) ? (t.projectIds as string[]).map(String) : [];
  if (ids.length) return ids;
  return t.projectId ? [String(t.projectId)] : [];
}

function serializeTask(t: Doc): Task {
  const projectIds = taskProjectIds(t);
  const { embedding: _e, staging: _s, ...rest } = t;
  return {
    ...rest,
    _id: String(t._id),
    userId: String(t.userId),
    title: String(t.title ?? ''),
    status: (t.status as Task['status']) ?? 'todo',
    priority: (t.priority as Task['priority']) ?? 'medium',
    percentComplete: Number(t.percentComplete ?? 0),
    tags: (t.tags as string[] | undefined) ?? [],
    projectIds,
    projectId: projectIds[0],
    subtasks: (t.subtasks as Task['subtasks']) ?? [],
    dueDate: iso(t.dueDate),
    createdAt: iso(t.createdAt) ?? new Date(0).toISOString(),
    updatedAt: iso(t.updatedAt) ?? new Date(0).toISOString(),
  } as Task;
}

const accessible = (uid: string) => ({
  staging: { $exists: false },
  $or: [{ userId: uid }, { 'collaborators.userId': uid }],
});

async function projectRole(projectId: string): Promise<{ project: Doc; role: ProjectRole }> {
  const store = await ready();
  const project = await store.collection('projects').findById(projectId);
  const role = project ? roleIn(project, me()) : null;
  if (!project || !role) throw new LocalApiError('Project not found', 404);
  return { project, role };
}

async function logActivity(taskId: string, action: string, details: Record<string, unknown>) {
  const store = await ready();
  await store.collection('activities').create({ taskId, userId: me(), action, details, source: 'user' });
}

/** The owner's default project; the id is derived from the owner, as on the Mac. */
async function ensureDefaultProject(): Promise<string> {
  const store = await ready();
  const projects = store.collection('projects');
  const uid = me();
  const existing = await projects.findOne({ userId: uid, staging: { $exists: false } }, { sort: { createdAt: 1 } });
  if (existing) return String(existing._id);
  const id = defaultProjectIdFor(uid);
  if (await projects.findById(id)) return id;
  await projects.create({
    _id: id,
    createdAt: DEFAULT_PROJECT_CREATED_AT,
    userId: uid,
    name: DEFAULT_PROJECT_NAME,
    collaborators: [],
    parentId: null,
    sortOrder: 0,
    status: 'todo',
    percentComplete: 0,
  });
  return id;
}

async function done<T>(value: T): Promise<T> {
  await offline.flushWrites();
  return value;
}

// --- projects ----------------------------------------------------------------------------------

export async function listProjects(): Promise<Project[]> {
  const store = await ready();
  // Only the account-less phone makes its own default project here. A signed-in account's
  // default comes from the server, and making one before the first pull lands would leave the
  // account with two (the server's id is random, the phone's derived).
  if (me() === LOCAL_OWNER_ID) await ensureDefaultProject();
  const docs = await store.collection('projects').find(accessible(me()), { sort: { sortOrder: 1, createdAt: 1 } });
  return Promise.all(docs.map(serializeProject));
}

export async function createProject(input: { name: string; description?: string }): Promise<Project> {
  const store = await ready();
  const uid = me();
  const last = await store
    .collection('projects')
    .findOne({ userId: uid, parentId: null, staging: { $exists: false } }, { sort: { sortOrder: -1 } });
  const doc = await store.collection('projects').create({
    userId: uid,
    name: input.name,
    description: input.description,
    parentId: null,
    sortOrder: last ? Number(last.sortOrder ?? 0) + 1 : 0,
    status: 'todo',
    percentComplete: 0,
    collaborators: [],
  });
  return done(await serializeProject(doc));
}

export async function updateProject(id: string, input: { name?: string; description?: string | null }): Promise<Project> {
  const store = await ready();
  const { role } = await projectRole(id);
  if (!canManageStructure(role) && !canEditProject(role)) throw new LocalApiError('Insufficient project permissions', 403);
  const $set: Doc = {};
  const $unset: Doc = {};
  if (input.name !== undefined) $set.name = input.name;
  if (input.description !== undefined) {
    if (input.description === null || input.description === '') $unset.description = '';
    else $set.description = input.description;
  }
  const updated = await store
    .collection('projects')
    .findByIdAndUpdate(id, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) }, { returnDocument: 'after' });
  if (!updated) throw new LocalApiError('Project not found', 404);
  return done(await serializeProject(updated));
}

/** Deletes a project: tasks only in it go, tasks also in another project are unlinked, children move up. */
export async function deleteProject(id: string): Promise<void> {
  const store = await ready();
  const { project, role } = await projectRole(id);
  if (!canDeleteProject(role)) throw new LocalApiError('Only the owner can delete a project', 403);
  const projects = store.collection('projects');
  const tasks = store.collection('tasks');
  await projects.updateMany({ parentId: id }, { $set: { parentId: project.parentId ?? null } });
  for (const t of await tasks.find({ $or: [{ projectIds: id }, { projectId: id }] })) {
    const rest = taskProjectIds(t).filter((p) => p !== id);
    if (rest.length) await tasks.updateOne({ _id: t._id }, { $set: { projectIds: rest, projectId: rest[0] } });
    else {
      await tasks.deleteOne({ _id: t._id });
      await store.collection('comments').deleteMany({ taskId: String(t._id) });
    }
  }
  await projects.deleteOne({ _id: id });
  await done(undefined);
}

// --- tasks -------------------------------------------------------------------------------------

export async function listTasks(projectId?: string): Promise<Task[]> {
  const store = await ready();
  let ids: string[];
  if (projectId) {
    await projectRole(projectId);
    ids = [projectId];
  } else {
    ids = (await store.collection('projects').find(accessible(me()), { select: '_id' })).map((p) => String(p._id));
  }
  const docs = await store.collection('tasks').find(
    { staging: { $exists: false }, $or: [{ projectIds: { $in: ids } }, { projectId: { $in: ids } }] },
    { sort: { sortOrder: 1, createdAt: -1, _id: 1 } },
  );
  return docs.map((t) => serializeTask(applyPercentComplete(t as never) as unknown as Doc));
}

async function loadTask(id: string): Promise<{ task: Doc; role: ProjectRole }> {
  const store = await ready();
  const task = await store.collection('tasks').findById(id);
  if (!task) throw new LocalApiError('Task not found', 404);
  let best: ProjectRole | null = task.userId === me() && taskProjectIds(task).length === 0 ? 'owner' : null;
  const rank: ProjectRole[] = ['viewer', 'executor', 'editor', 'manager', 'owner'];
  for (const pid of taskProjectIds(task)) {
    const project = await store.collection('projects').findById(pid);
    const r = project ? roleIn(project, me()) : null;
    if (r && (!best || rank.indexOf(r) > rank.indexOf(best))) best = r;
  }
  if (!best) throw new LocalApiError('Task not found', 404);
  return { task, role: best };
}

export async function getTask(id: string): Promise<Task> {
  const { task } = await loadTask(id);
  return serializeTask(applyPercentComplete(task as never) as unknown as Doc);
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  const store = await ready();
  let projectIds = input.projectIds?.length ? [...new Set(input.projectIds.map(String))] : input.projectId ? [input.projectId] : [];
  if (projectIds.length) {
    for (const pid of projectIds) {
      const { role } = await projectRole(pid);
      if (!canEditProject(role)) throw new LocalApiError('Insufficient project permissions', 403);
    }
  } else projectIds = [await ensureDefaultProject()];
  const primary = projectIds[0]!;
  const tasks = store.collection('tasks');
  const first = await tasks.findOne(
    { $or: [{ projectIds: primary }, { projectId: primary }], staging: { $exists: false } },
    { sort: { sortOrder: 1 }, select: 'sortOrder' },
  );
  const draft: Doc = {
    userId: me(),
    projectId: primary,
    projectIds,
    title: input.title,
    description: input.description,
    steps: [],
    status: input.status ?? 'todo',
    priority: input.priority ?? 'medium',
    tags: input.tags ?? [],
    percentComplete: 0,
    materials: [],
    laborLines: [],
    subtasks: [],
    links: [],
    sortOrder: first ? Number(first.sortOrder ?? 0) - 1 : 0,
  };
  const withPercent = applyPercentComplete(draft as never) as unknown as Doc;
  draft.status = withPercent.status;
  draft.percentComplete = withPercent.percentComplete;
  for (const k of Object.keys(draft)) if (draft[k] === undefined) delete draft[k];
  const created = await tasks.create(draft);
  await logActivity(String(created._id), 'task.created', { title: created.title });
  return done(serializeTask(created));
}

export async function updateTask(id: string, input: UpdateTaskInput): Promise<Task> {
  const store = await ready();
  const { task, role } = await loadTask(id);
  const changes: Doc = {};
  const allowed = (field: string) => canEditProject(role) || (canUpdateStatus(role) && EXECUTOR_FIELDS.has(field));
  for (const field of ['title', 'description', 'status', 'priority', 'tags'] as const) {
    if (input[field] === undefined) continue;
    if (!allowed(field)) throw new LocalApiError(`Your role cannot change ${field}`, 403);
    changes[field] = input[field];
  }
  if (input.percentComplete !== undefined && canEditProject(role)) changes.percentComplete = input.percentComplete;
  if (input.projectIds !== undefined && input.projectIds !== null) {
    if (!canEditProject(role)) throw new LocalApiError('Insufficient project permissions', 403);
    const next = [...new Set(input.projectIds.map(String))];
    if (!next.length) throw new LocalApiError('projectIds must contain at least one project', 400);
    for (const pid of next) if (!canEditProject((await projectRole(pid)).role)) throw new LocalApiError('Insufficient project permissions', 403);
    changes.projectIds = next;
    changes.projectId = next[0];
  }
  const next = applyPercentComplete({ ...task, ...changes } as never) as unknown as Doc;
  if (changes.status !== undefined && changes.percentComplete === undefined) {
    // Marking done or not done moves progress the way the server does for a leaf task.
    if (next.status === 'done') next.percentComplete = 100;
    else if (task.status === 'done' && Number(next.percentComplete) === 100) next.percentComplete = 0;
  }
  const $set: Doc = { ...changes, status: next.status, percentComplete: next.percentComplete };
  const updated = await store.collection('tasks').findByIdAndUpdate(id, { $set }, { returnDocument: 'after' });
  if (!updated) throw new LocalApiError('Task not found', 404);
  await logActivity(id, 'task.updated', changes);
  return done(serializeTask(updated));
}

export async function deleteTask(id: string): Promise<void> {
  const store = await ready();
  const { task, role } = await loadTask(id);
  if (!canDeleteTask(role, String(task.userId), me())) throw new LocalApiError('Insufficient project permissions', 403);
  await store.collection('tasks').deleteOne({ _id: id });
  await store.collection('comments').deleteMany({ taskId: id });
  await logActivity(id, 'task.deleted', { title: task.title });
  await done(undefined);
}

// --- search ------------------------------------------------------------------------------------

/** Lexical search over the device's projects and tasks (the server adds semantic search online). */
export async function search(query: string): Promise<SearchResults> {
  const q = query.trim().toLowerCase();
  if (!q) return { projects: [], tasks: [] };
  const projects = await listProjects();
  const names = new Map(projects.map((p) => [p._id, p.name]));
  const terms = q.split(/\s+/).filter(Boolean);
  const score = (...texts: Array<string | undefined>) => {
    const hay = texts.filter(Boolean).join(' ').toLowerCase();
    let s = 0;
    for (const t of terms) if (hay.includes(t)) s += texts[0]?.toLowerCase().includes(t) ? 2 : 1;
    return s / (terms.length * 2);
  };
  const projectHits = projects
    .map((p) => ({ id: p._id, type: 'project' as const, title: p.name, snippet: p.description, score: score(p.name, p.description), status: p.status }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  const taskHits = (await listTasks())
    .map((t) => ({
      id: t._id,
      type: 'task' as const,
      title: t.title,
      snippet: t.description,
      score: score(t.title, t.description, t.tags.join(' ')),
      status: t.status,
      projectNames: t.projectIds.map((id) => names.get(id)).filter(Boolean) as string[],
    }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
  return { projects: projectHits, tasks: taskHits };
}
