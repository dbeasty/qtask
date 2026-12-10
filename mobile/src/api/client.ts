import type {
  AppNotification,
  AuthUser,
  Comment,
  CreateTaskInput,
  LoginResult,
  MaterialChangeResult,
  MaterialLineCreate,
  MaterialLinePatch,
  Project,
  ProjectInvite,
  SearchResults,
  Task,
  UpdateTaskInput,
} from '@qtask/shared';
import { clearStoredToken, getServerUrl, getStoredToken, setStoredToken } from '../config/storage';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let cachedBaseUrl: string | null = null;

// QTask is self-hosted, so — unlike the web client, which is always
// same-origin with the API — the mobile app needs a configured server URL.
// Set once via ServerSetupScreen and cached in memory for the session.
export function setCachedBaseUrl(url: string | null): void {
  cachedBaseUrl = url;
}

export async function resolveBaseUrl(): Promise<string> {
  if (cachedBaseUrl) return cachedBaseUrl;
  const stored = await getServerUrl();
  if (!stored) {
    throw new ApiError('No QTask server configured', 0);
  }
  cachedBaseUrl = stored;
  return stored;
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean; timeoutMs?: number } = {}
): Promise<T> {
  const baseUrl = await resolveBaseUrl();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (options.auth !== false) {
    const token = await getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  // A hung connection (one bar of signal in a store) must fail, not block forever.
  const controller = options.timeoutMs ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs) : undefined;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (error) {
    if (controller?.signal.aborted) throw new ApiError('Request timed out', 0);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;

  if (!response.ok) {
    const message = (data as { error?: string } | undefined)?.error ?? response.statusText;
    throw new ApiError(message, response.status);
  }
  return data as T;
}

export async function pingServer(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

export interface OAuthProviderPublicInfo {
  id: string;
  label: string;
}

export async function getAuthConfig(): Promise<{
  registrationEnabled: boolean;
  oauthProviders?: OAuthProviderPublicInfo[];
}> {
  return request('/api/auth/config', { auth: false });
}

export async function exchangeOAuthCode(code: string): Promise<LoginResult> {
  const result = await request<LoginResult>('/api/auth/oauth/exchange', {
    method: 'POST',
    body: { code },
    auth: false,
  });
  await setStoredToken(result.token);
  return result;
}

export async function login(email: string, password: string): Promise<LoginResult> {
  const result = await request<LoginResult>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
    auth: false,
  });
  await setStoredToken(result.token);
  return result;
}

export async function fetchMe(): Promise<AuthUser> {
  const body = await request<{ user: AuthUser }>('/api/auth/me');
  return body.user;
}

export async function refreshSession(): Promise<LoginResult> {
  const result = await request<LoginResult>('/api/auth/refresh', { method: 'POST' });
  await setStoredToken(result.token);
  return result;
}

export async function logout(): Promise<void> {
  await clearStoredToken();
}

export async function listProjects(): Promise<Project[]> {
  const body = await request<{ projects: Project[] }>('/api/projects');
  return body.projects;
}

export async function listTasks(projectId?: string): Promise<Task[]> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const body = await request<{ tasks: Task[] }>(`/api/tasks${query}`);
  return body.tasks;
}

export async function getTask(id: string): Promise<Task> {
  const body = await request<{ task: Task }>(`/api/tasks/${id}`);
  return body.task;
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  const body = await request<{ task: Task }>('/api/tasks', { method: 'POST', body: input });
  return body.task;
}

export async function updateTask(id: string, input: UpdateTaskInput): Promise<Task> {
  const body = await request<{ task: Task }>(`/api/tasks/${id}`, { method: 'PATCH', body: input });
  return body.task;
}

export async function deleteTask(id: string): Promise<void> {
  await request(`/api/tasks/${id}`, { method: 'DELETE' });
}

export async function createProject(input: { name: string; description?: string }): Promise<Project> {
  const body = await request<{ project: Project }>('/api/projects', { method: 'POST', body: input });
  return body.project;
}

export async function updateProject(
  id: string,
  input: { name?: string; description?: string | null }
): Promise<Project> {
  const body = await request<{ project: Project }>(`/api/projects/${id}`, {
    method: 'PATCH',
    body: input,
  });
  return body.project;
}

export async function deleteProject(id: string): Promise<void> {
  await request(`/api/projects/${id}`, { method: 'DELETE' });
}

export async function search(query: string): Promise<SearchResults> {
  return request(`/api/search?q=${encodeURIComponent(query)}`);
}

export async function listInvites(): Promise<ProjectInvite[]> {
  const body = await request<{ invites: ProjectInvite[] }>('/api/invites');
  return body.invites;
}

export async function acceptInvite(id: string): Promise<void> {
  await request(`/api/invites/${id}/accept`, { method: 'POST' });
}

export async function declineInvite(id: string): Promise<void> {
  await request(`/api/invites/${id}/decline`, { method: 'POST' });
}

export async function listNotifications(): Promise<AppNotification[]> {
  const body = await request<{ notifications: AppNotification[] }>('/api/notifications');
  return body.notifications;
}

export async function unreadNotificationCount(): Promise<number> {
  const body = await request<{ count: number }>('/api/notifications/unread-count');
  return body.count;
}

export async function markNotificationRead(id: string): Promise<void> {
  await request(`/api/notifications/${id}/read`, { method: 'PATCH' });
}

export async function markAllNotificationsRead(): Promise<void> {
  await request('/api/notifications/read-all', { method: 'POST' });
}

// ---- Shopping: per-item material endpoints (docs/Shopping_Plan.md §4) ----

/** Shopping-mode writes go through a retrying outbox, so they give up early and try again. */
const SHOPPING_TIMEOUT_MS = 15_000;

function materialPathQuery(path?: readonly string[]): string {
  return path && path.length > 0 ? `?path=${path.map(encodeURIComponent).join(',')}` : '';
}

export async function addMaterial(
  taskId: string,
  input: MaterialLineCreate,
  path?: readonly string[]
): Promise<MaterialChangeResult> {
  return request(`/api/tasks/${taskId}/materials${materialPathQuery(path)}`, {
    method: 'POST',
    body: input,
    timeoutMs: SHOPPING_TIMEOUT_MS,
  });
}

export async function patchMaterial(
  taskId: string,
  lineId: string,
  patch: MaterialLinePatch,
  path?: readonly string[]
): Promise<MaterialChangeResult> {
  return request(`/api/tasks/${taskId}/materials/${lineId}${materialPathQuery(path)}`, {
    method: 'PATCH',
    body: patch,
    timeoutMs: SHOPPING_TIMEOUT_MS,
  });
}

export async function deleteMaterial(
  taskId: string,
  lineId: string,
  path?: readonly string[]
): Promise<MaterialChangeResult> {
  return request(`/api/tasks/${taskId}/materials/${lineId}${materialPathQuery(path)}`, {
    method: 'DELETE',
    timeoutMs: SHOPPING_TIMEOUT_MS,
  });
}

// ---- Shopping: comments on one item (docs/Shopping_Plan.md §9) ----

/** Every item comment of a task, oldest first (one request gives the badges and the threads). */
export async function listItemComments(taskId: string): Promise<Comment[]> {
  const res = await request<{ comments: Comment[] }>(`/api/tasks/${taskId}/comments?lines=all`);
  return res.comments;
}

export async function createItemComment(
  taskId: string,
  input: { materialLineId: string; subtaskPath?: readonly string[]; body: string; parentId?: string }
): Promise<Comment> {
  const res = await request<{ comment: Comment }>(`/api/tasks/${taskId}/comments`, {
    method: 'POST',
    body: {
      body: input.body,
      materialLineId: input.materialLineId,
      ...(input.subtaskPath && input.subtaskPath.length > 0 ? { subtaskPath: [...input.subtaskPath] } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
    },
  });
  return res.comment;
}

export async function deleteComment(taskId: string, commentId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
}

/**
 * Finishes a shopping trip (records it in history, clears bought/skipped lines). Added by
 * the web shopping work; older servers answer 404, which callers treat as "not supported".
 */
export async function finishShoppingTrip(taskId: string, body: { store?: string } = {}): Promise<{ task: Task }> {
  return request(`/api/tasks/${taskId}/shopping/finish-trip`, { method: 'POST', body });
}
