import {
  classifyAuthFailure,
  getExpiredAgoMs,
  getTokenExpiryMs,
  isWithinRefreshGrace,
  sessionMessageForReason,
  type SessionExpiryReason,
} from '../auth/session';
import { getStoredToken, refreshSessionRequest, setStoredToken, type AuthUser } from '../auth/storage';
import { createLogger } from '../utils/logger';

const logger = createLogger('session');

export type { SessionExpiryReason };

export class AuthError extends Error {
  readonly reason: SessionExpiryReason;

  constructor(message: string, reason: SessionExpiryReason) {
    super(message);
    this.name = 'AuthError';
    this.reason = reason;
  }
}

type SessionExpiredHandler = (reason: SessionExpiryReason, source: 'api' | 'refresh_failed') => void;
type TokenRefreshedHandler = (user: AuthUser, token: string) => void;

let sessionExpiredHandler: SessionExpiredHandler | null = null;
let tokenRefreshedHandler: TokenRefreshedHandler | null = null;
let refreshInFlight: Promise<{ token: string; user: AuthUser } | null> | null = null;
let logoutInProgress = false;

export function setSessionExpiredHandler(handler: SessionExpiredHandler | null): void {
  sessionExpiredHandler = handler;
}

export function setTokenRefreshedHandler(handler: TokenRefreshedHandler | null): void {
  tokenRefreshedHandler = handler;
}

function authHeaders(extra?: HeadersInit, body?: BodyInit | null): HeadersInit {
  const token = getStoredToken();
  const headers: Record<string, string> = {};
  if (!(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return { ...headers, ...extra };
}

function log401(path: string, method: string, hadToken: boolean, token: string | null, reason: SessionExpiryReason) {
  logger.warn('Unauthorized response', {
    reason,
    path,
    method,
    hadToken,
    tokenExp: token ? getTokenExpiryMs(token) : undefined,
    expiredAgoMs: getExpiredAgoMs(token),
  });
}

function triggerSessionExpired(reason: SessionExpiryReason, source: 'api' | 'refresh_failed'): never {
  if (!logoutInProgress) {
    logoutInProgress = true;
    sessionExpiredHandler?.(reason, source);
    logoutInProgress = false;
  }
  throw new AuthError(sessionMessageForReason(reason), reason);
}

async function attemptTokenRefresh(): Promise<{ token: string; user: AuthUser } | null> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    try {
      const result = await refreshSessionRequest();
      setStoredToken(result.token);
      tokenRefreshedHandler?.(result.user, result.token);
      return { token: result.token, user: result.user };
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

function canAttemptRefresh(token: string | null, reason: SessionExpiryReason): boolean {
  if (!token) return false;
  return reason === 'expired' || isWithinRefreshGrace(token);
}

async function handleUnauthorized(
  _response: Response,
  path: string,
  method: string,
  hadToken: boolean,
  retry: () => Promise<Response>
): Promise<Response> {
  const token = getStoredToken();
  const reason = classifyAuthFailure({ hadToken, token });
  log401(path, method, hadToken, token, reason);

  if (canAttemptRefresh(token, reason)) {
    logger.info('Attempting refresh and retry', { trigger: 'reactive_401', path });
    const refreshed = await attemptTokenRefresh();
    if (refreshed) {
      logger.info('Refresh succeeded, retrying request', { trigger: 'reactive_401', path });
      const retryResponse = await retry();
      if (retryResponse.status !== 401) {
        return retryResponse;
      }
    }
    logger.warn('Refresh failed, signing out', { reason, path });
    return triggerSessionExpired(reason, 'refresh_failed');
  }

  return triggerSessionExpired(reason, 'api');
}

export async function authorizedFetch(path: string, init?: RequestInit): Promise<Response> {
  const hadToken = Boolean(getStoredToken());
  const method = init?.method ?? 'GET';

  const doFetch = () =>
    fetch(path, {
      ...init,
      headers: authHeaders(init?.headers, init?.body),
    });

  const response = await doFetch();
  if (response.status === 401) {
    return handleUnauthorized(response, path, method, hadToken, doFetch);
  }
  return response;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await authorizedFetch(path, init);

  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

export async function consumeSseStream(
  response: Response,
  onEvent: (event: import('../types').AgentStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }

  if (!response.body) {
    throw new Error('No response body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const abortReader = () => {
    void reader.cancel().catch(() => {
      // ignore cancel errors
    });
  };

  if (signal) {
    if (signal.aborted) {
      abortReader();
      return;
    }
    signal.addEventListener('abort', abortReader, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        const line = part.trim();
        if (!line.startsWith('data: ')) continue;
        // One malformed frame must not kill the rest of the stream —
        // skip it and keep reading instead of throwing out of the loop.
        try {
          const event = JSON.parse(line.slice(6)) as import('../types').AgentStreamEvent;
          onEvent(event);
        } catch (parseError) {
          console.error('Failed to parse SSE event', parseError);
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', abortReader);
    }
  }
}

export async function checkHealth(): Promise<{
  status: string;
  service: string;
  version?: string;
  gitSha?: string;
  aiVersion?: string | null;
  features?: {
    feedback: boolean;
    feedbackImages: boolean;
    photoVision?: boolean;
  };
  deployment?: {
    readOnly: boolean;
    phase: string;
    message: string;
  };
}> {
  const response = await fetch('/health');
  if (!response.ok) {
    throw new Error('Health check failed');
  }
  return response.json() as Promise<{
    status: string;
    service: string;
    version?: string;
    gitSha?: string;
    aiVersion?: string | null;
    features?: {
      feedback: boolean;
      feedbackImages: boolean;
      photoVision?: boolean;
    };
    deployment?: {
      readOnly: boolean;
      phase: string;
      message: string;
    };
  }>;
}

export async function listTasks(
  pagination?: { limit?: number; offset?: number }
): Promise<{ tasks: import('../types').Task[]; total: number; limit: number; offset: number }> {
  const params = new URLSearchParams();
  if (pagination?.limit !== undefined) params.set('limit', String(pagination.limit));
  if (pagination?.offset !== undefined) params.set('offset', String(pagination.offset));
  const qs = params.toString();
  return request(`/api/tasks${qs ? `?${qs}` : ''}`);
}

/** Pages through GET /api/tasks until every accessible task has been
 *  fetched, reassembling the same complete flat array callers previously
 *  got from a single unbounded response. Each individual HTTP
 *  request/response stays bounded (see DEFAULT_TASKS_PAGE_LIMIT server
 *  side) — callers that depend on holding the full task list (drag-and
 *  -drop ordering, cross-project grouping) keep working unmodified. */
export async function listAllTasks(pageSize = 200): Promise<import('../types').Task[]> {
  const tasks: import('../types').Task[] = [];
  let offset = 0;
  for (;;) {
    const page = await listTasks({ limit: pageSize, offset });
    tasks.push(...page.tasks);
    offset += page.tasks.length;
    if (page.tasks.length === 0 || tasks.length >= page.total) break;
  }
  return tasks;
}

export async function listProjects(): Promise<{ projects: import('../types').Project[] }> {
  return request('/api/projects');
}

export async function search(query: string): Promise<import('../types').SearchResults> {
  const params = new URLSearchParams({ q: query });
  return request(`/api/search?${params.toString()}`);
}

export async function createProject(
  body: {
    name: string;
    description?: string;
    notes?: string;
    parentId?: string | null;
    /** Defaults to 'household' on the server; ignored for a sub-project. */
    shareMode?: import('../types').ShareMode;
    /** For 'custom': people who have already accepted an invite from you. */
    collaborators?: Array<{ userId: string; role?: import('../types').CollaboratorRole }>;
  }
): Promise<{ project: import('../types').Project }> {
  return request('/api/projects', { method: 'POST', body: JSON.stringify(body) });
}

export async function updateProject(
  id: string,
  body: {
    name?: string;
    description?: string | null;
    notes?: string | null;
    parentId?: string | null;
    sortOrder?: number;
    progressShare?: number | null;
    hourlyRate?: number | null;
    done?: boolean;
  }
): Promise<{ project: import('../types').Project }> {
  return request(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export async function getProjectTracking(
  id: string
): Promise<{ tracking: import('../types').ProjectTrackingResult }> {
  return request(`/api/projects/${id}/tracking`);
}

export async function moveProject(
  id: string,
  body: { parentId: string | null; index?: number }
): Promise<{ project: import('../types').Project }> {
  return request(`/api/projects/${id}/move`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function deleteProject(
  id: string
): Promise<{ deletedTaskCount: number; nextProjectId: string | null }> {
  return request(`/api/projects/${id}`, { method: 'DELETE' });
}

export async function addProjectCollaborator(
  projectId: string,
  body: { email?: string; userId?: string; role?: import('../types').CollaboratorRole }
): Promise<{ invite: import('../types').ProjectInvite }> {
  return request(`/api/projects/${projectId}/collaborators`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function listHousehold(): Promise<{ members: import('../types').HouseholdMember[] }> {
  return request('/api/household');
}

/** Adds someone who has already accepted an invite from you. */
export async function addHouseholdMember(body: {
  userId: string;
  role?: import('../types').CollaboratorRole;
}): Promise<{ members: import('../types').HouseholdMember[] }> {
  return request('/api/household', { method: 'POST', body: JSON.stringify(body) });
}

/** Invites anyone; they join the household when they accept. */
export async function inviteToHousehold(body: {
  email?: string;
  userId?: string;
  role?: import('../types').CollaboratorRole;
}): Promise<{ invite: import('../types').ProjectInvite }> {
  return request('/api/household/invites', { method: 'POST', body: JSON.stringify(body) });
}

export async function updateHouseholdMember(
  userId: string,
  role: import('../types').CollaboratorRole
): Promise<{ members: import('../types').HouseholdMember[] }> {
  return request(`/api/household/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });
}

export async function removeHouseholdMember(
  userId: string
): Promise<{ members: import('../types').HouseholdMember[] }> {
  return request(`/api/household/${encodeURIComponent(userId)}`, { method: 'DELETE' });
}

export async function listShareContacts(
  excludeProjectId?: string
): Promise<{ contacts: import('../types').ShareContact[] }> {
  const params = excludeProjectId
    ? `?excludeProjectId=${encodeURIComponent(excludeProjectId)}`
    : '';
  return request(`/api/projects/share-contacts${params}`);
}

export async function getProjectShareSummary(
  projectId: string
): Promise<{ summary: import('../types').ProjectShareSummary }> {
  return request(`/api/projects/${projectId}/share-summary`);
}

export async function listProjectInvites(
  projectId: string
): Promise<{ invites: import('../types').ProjectInvite[] }> {
  return request(`/api/projects/${projectId}/invites`);
}

export async function cancelProjectInvite(
  projectId: string,
  inviteId: string
): Promise<{ invite: import('../types').ProjectInvite }> {
  return request(`/api/projects/${projectId}/invites/${inviteId}`, { method: 'DELETE' });
}

export async function listInvites(
  status: 'pending' | 'all' = 'pending'
): Promise<{ invites: import('../types').ProjectInvite[] }> {
  const params = status === 'all' ? '?status=all' : '';
  return request(`/api/invites${params}`);
}

export async function getInvitePreviewPublic(
  token: string
): Promise<{ invite: import('../types').PublicProjectInvite }> {
  const response = await fetch(`/api/invites/preview/${encodeURIComponent(token)}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }
  return response.json() as Promise<{ invite: import('../types').PublicProjectInvite }>;
}

export async function getInvitePreview(
  token: string
): Promise<{ invite: import('../types').PublicProjectInvite }> {
  return getInvitePreviewPublic(token);
}

export async function acceptInvite(
  inviteId: string
): Promise<{ invite: import('../types').ProjectInvite; project: import('../types').Project | null }> {
  return request(`/api/invites/${inviteId}/accept`, { method: 'POST' });
}

export async function acceptInviteByToken(
  token: string
): Promise<{ invite: import('../types').ProjectInvite; project: import('../types').Project | null }> {
  return request('/api/invites/accept-by-token', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

export async function declineInvite(
  inviteId: string
): Promise<{ invite: import('../types').ProjectInvite }> {
  return request(`/api/invites/${inviteId}/decline`, { method: 'POST' });
}

export async function listNotifications(): Promise<{ notifications: import('../types').AppNotification[] }> {
  return request('/api/notifications');
}

export async function getUnreadNotificationCount(): Promise<{ count: number }> {
  return request('/api/notifications/unread-count');
}

export async function markNotificationRead(
  notificationId: string
): Promise<{ notification: import('../types').AppNotification }> {
  return request(`/api/notifications/${notificationId}/read`, { method: 'PATCH' });
}

export async function markAllNotificationsRead(): Promise<{ count: number }> {
  return request('/api/notifications/read-all', { method: 'POST' });
}

export async function updateProjectCollaborator(
  projectId: string,
  collaboratorUserId: string,
  body: { role: import('../types').CollaboratorRole }
): Promise<{ project: import('../types').Project }> {
  return request(`/api/projects/${projectId}/collaborators/${collaboratorUserId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function removeProjectCollaborator(
  projectId: string,
  collaboratorUserId: string
): Promise<{ left: boolean; project: import('../types').Project | null }> {
  return request(`/api/projects/${projectId}/collaborators/${collaboratorUserId}`, {
    method: 'DELETE',
  });
}

export async function createTask(
  body: import('../types').CreateTaskInput
): Promise<{ task: import('../types').Task }> {
  return request('/api/tasks', { method: 'POST', body: JSON.stringify(body) });
}

export async function updateTask(
  id: string,
  body: import('../types').UpdateTaskInput
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export async function getTaskActivity(
  taskId: string
): Promise<{ activity: import('../types').ActivityEntry[] }> {
  return request(`/api/tasks/${taskId}/activity`);
}

function commentsSubtaskPathQuery(path?: string[]): string {
  if (!path || path.length === 0) return '';
  return `?subtaskPath=${path.join(',')}`;
}

export async function getTaskComments(
  taskId: string,
  subtaskPath?: string[],
  /** One shopping item's thread, or every item comment of the task (docs/Shopping_Plan.md §9). */
  item?: { materialLineId: string } | { lines: 'all' }
): Promise<{ comments: import('../types').Comment[] }> {
  if (item) {
    const query = 'lines' in item ? 'lines=all' : `materialLineId=${encodeURIComponent(item.materialLineId)}`;
    return request(`/api/tasks/${taskId}/comments?${query}`);
  }
  return request(`/api/tasks/${taskId}/comments${commentsSubtaskPathQuery(subtaskPath)}`);
}

export async function createTaskComment(
  taskId: string,
  body: {
    body: string;
    subtaskPath?: string[];
    materialLineId?: string;
    parentId?: string;
    notifyByEmail?: boolean;
  }
): Promise<{ comment: import('../types').Comment }> {
  return request(`/api/tasks/${taskId}/comments`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateTaskComment(
  taskId: string,
  commentId: string,
  body: { body: string }
): Promise<{ comment: import('../types').Comment }> {
  return request(`/api/tasks/${taskId}/comments/${commentId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function deleteTaskComment(taskId: string, commentId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
}

export async function deleteTask(
  id: string,
  options: { keepChildren?: boolean } = {}
): Promise<{ promotedTasks?: import('../types').Task[] } | void> {
  const query = options.keepChildren ? '?keepChildren=true' : '';
  if (options.keepChildren) {
    return request(`/api/tasks/${id}${query}`, { method: 'DELETE' });
  }
  await request(`/api/tasks/${id}${query}`, { method: 'DELETE' });
}

function subtaskPathQuery(path: string[]): string {
  return path.length > 0 ? `?path=${path.join(',')}` : '';
}

export async function addSubtask(
  taskId: string,
  body: import('../types').CreateSubtaskInput,
  path: string[] = []
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/subtasks${subtaskPathQuery(path)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateSubtask(
  taskId: string,
  path: string[],
  body: import('../types').UpdateSubtaskInput
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/subtasks${subtaskPathQuery(path)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function deleteSubtask(
  taskId: string,
  path: string[],
  options: { keepChildren?: boolean } = {}
): Promise<{ task?: import('../types').Task } | void> {
  const pathQuery = subtaskPathQuery(path);
  const keepQuery = options.keepChildren
    ? `${pathQuery ? '&' : '?'}keepChildren=true`
    : '';
  if (options.keepChildren) {
    return request(`/api/tasks/${taskId}/subtasks${pathQuery}${keepQuery}`, { method: 'DELETE' });
  }
  await request(`/api/tasks/${taskId}/subtasks${pathQuery}${keepQuery}`, { method: 'DELETE' });
}

/** Shopping: per-item endpoints (docs/Shopping_Plan.md §4). Never whole-list saves. */
export async function addMaterialItem(
  taskId: string,
  body: Omit<import('../types').MaterialLineInput, '_id' | 'quantity' | 'unitPrice'> & {
    quantity?: number;
    unitPrice?: number;
  },
  path: string[] = []
): Promise<{ task: import('../types').Task; lineId: string; prefilled?: string[] }> {
  return request(`/api/tasks/${taskId}/materials${subtaskPathQuery(path)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateMaterialItem(
  taskId: string,
  lineId: string,
  body: Partial<Omit<import('../types').MaterialLineInput, '_id'>>,
  path: string[] = []
): Promise<{ task: import('../types').Task; lineId: string }> {
  return request(`/api/tasks/${taskId}/materials/${lineId}${subtaskPathQuery(path)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function deleteMaterialItem(
  taskId: string,
  lineId: string,
  path: string[] = []
): Promise<{ task: import('../types').Task; lineId: string }> {
  return request(`/api/tasks/${taskId}/materials/${lineId}${subtaskPathQuery(path)}`, {
    method: 'DELETE',
  });
}

export async function finishShoppingTrip(
  taskId: string,
  body: { store?: string | null } = {},
  path: string[] = []
): Promise<{ task: import('../types').Task; trip: import('../types').ShoppingTrip; store?: import('../types').Store | null }> {
  return request(`/api/tasks/${taskId}/shopping/finish-trip${subtaskPathQuery(path)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function convertStepsToShoppingItems(
  taskId: string,
  body: {
    items: Array<{ stepId: string; description: string; quantity?: number; unit?: string }>;
    kind?: 'shopping';
  }
): Promise<{ task: import('../types').Task; converted: number }> {
  return request(`/api/tasks/${taskId}/shopping/convert-steps`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Shopping mode's stores, suggestions and usual items (Phases 4 and 7). */
export async function getShoppingContext(
  taskId: string,
  path: string[] = []
): Promise<import('../types').ShoppingContext> {
  return request(`/api/tasks/${taskId}/shopping/context${subtaskPathQuery(path)}`);
}

/** The list's store by name, created on first use. */
export async function resolveShoppingStore(
  taskId: string,
  name: string
): Promise<{ store: import('../types').Store; created: boolean }> {
  return request(`/api/tasks/${taskId}/shopping/stores`, { method: 'POST', body: JSON.stringify({ name }) });
}

export async function updateStore(
  storeId: string,
  body: { name?: string; address?: string | null; notes?: string | null; categoryOrder?: string[] | null }
): Promise<{ store: import('../types').Store }> {
  return request(`/api/stores/${storeId}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export async function setStoreHere(
  storeId: string,
  position: { lat: number; lng: number; accuracy?: number } | null
): Promise<{ store: import('../types').Store }> {
  return position
    ? request(`/api/stores/${storeId}/here`, { method: 'PUT', body: JSON.stringify(position) })
    : request(`/api/stores/${storeId}/here`, { method: 'DELETE' });
}

export async function getStoreLocations(storeId: string): Promise<{ locations: import('../types').StoreLocation[] }> {
  return request(`/api/stores/${storeId}/locations`);
}

export async function saveStoreLocation(
  storeId: string,
  body: import('../types').StoreLocationInput
): Promise<{ location: import('../types').StoreLocation }> {
  return request(`/api/stores/${storeId}/locations`, { method: 'PUT', body: JSON.stringify(body) });
}

export async function setShoppingStaples(
  taskId: string,
  staples: Array<Omit<import('../types').ShoppingStaple, '_id' | 'quantity'> & { _id?: string; quantity?: number }>
): Promise<{ staples: import('../types').ShoppingStaple[] }> {
  return request(`/api/tasks/${taskId}/shopping/staples`, { method: 'PUT', body: JSON.stringify({ staples }) });
}

export async function addShoppingStaples(
  taskId: string,
  ids?: string[],
  path: string[] = []
): Promise<{ task: import('../types').Task; added: string[]; skipped: string[] }> {
  return request(`/api/tasks/${taskId}/shopping/staples/add${subtaskPathQuery(path)}`, {
    method: 'POST',
    body: JSON.stringify(ids ? { ids } : {}),
  });
}

export async function dismissShoppingSuggestion(taskId: string, item: string): Promise<void> {
  await request(`/api/tasks/${taskId}/shopping/suggestions/dismiss`, { method: 'POST', body: JSON.stringify({ item }) });
}

export async function getProjectShopping(
  projectId: string
): Promise<import('../types').ProjectShoppingList> {
  return request(`/api/projects/${projectId}/shopping`);
}

export async function getShoppingList(
  options: { store?: string | null } = {}
): Promise<import('../types').GlobalShoppingList> {
  const params = new URLSearchParams();
  if (options.store) params.set('store', options.store);
  const qs = params.toString();
  return request(`/api/shopping${qs ? `?${qs}` : ''}`);
}

export async function moveSubtask(
  taskId: string,
  body: import('../types').MoveSubtaskInput
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/subtasks/move`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function promoteSubtask(
  taskId: string,
  path: string[]
): Promise<{ task: import('../types').Task; promotedTask: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/subtasks/promote${subtaskPathQuery(path)}`, {
    method: 'POST',
  });
}

export async function attachTaskAsSubtask(
  targetTaskId: string,
  body: import('../types').AttachTaskAsSubtaskInput
): Promise<{
  targetTask: import('../types').Task;
  removedTaskId: string;
  subtaskId: string;
}> {
  return request(`/api/tasks/${targetTaskId}/subtasks/attach-task`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function moveTaskToProject(
  taskId: string,
  projectId: string
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/move-project`, {
    method: 'POST',
    body: JSON.stringify({ projectId }),
  });
}

export async function shareTaskToProject(
  taskId: string,
  projectId: string
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/share-project`, {
    method: 'POST',
    body: JSON.stringify({ projectId }),
  });
}

export async function unlinkTaskFromProject(
  taskId: string,
  projectId: string
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/unlink-project`, {
    method: 'POST',
    body: JSON.stringify({ projectId }),
  });
}

export async function duplicateTask(
  taskId: string,
  projectId: string
): Promise<{ task: import('../types').Task }> {
  return request(`/api/tasks/${taskId}/duplicate`, {
    method: 'POST',
    body: JSON.stringify({ projectId }),
  });
}

export async function reorderProjectTask(
  projectId: string,
  taskId: string,
  index: number
): Promise<{ tasks: import('../types').Task[] }> {
  return request(`/api/projects/${projectId}/tasks/reorder`, {
    method: 'POST',
    body: JSON.stringify({ taskId, index }),
  });
}

export async function listConversations(
  projectId?: string
): Promise<{ conversations: import('../types').ConversationSummary[] }> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return request(`/api/conversations${query}`);
}

export async function getConversation(id: string): Promise<{ conversation: import('../types').Conversation }> {
  return request(`/api/conversations/${id}`);
}

export async function deleteConversation(
  id: string
): Promise<{ discardedStagedCount: number }> {
  return request(`/api/conversations/${id}`, { method: 'DELETE' });
}

export async function resetConversation(
  id: string
): Promise<{ conversation: import('../types').Conversation; discardedStagedCount: number }> {
  return request(`/api/conversations/${id}/reset`, { method: 'POST' });
}

export async function duplicateConversation(
  id: string
): Promise<{ conversation: import('../types').Conversation }> {
  return request(`/api/conversations/${id}/duplicate`, { method: 'POST' });
}

export async function streamAgent(
  message: string,
  conversationId: string | undefined,
  onEvent: (event: import('../types').AgentStreamEvent) => void,
  projectId?: string,
  signal?: AbortSignal
): Promise<void> {
  const response = await authorizedFetch('/api/agent', {
    method: 'POST',
    body: JSON.stringify({ message, conversationId, projectId }),
    signal,
  });

  await consumeSseStream(response, onEvent, signal);
}

export async function submitProposal(
  conversationId: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ proposal: import('../types').PendingProposal }> {
  return request('/api/agent/proposals', {
    method: 'POST',
    body: JSON.stringify({ conversationId, name, arguments: args }),
  });
}

export async function approveProposal(
  conversationId: string,
  proposalId: string,
  action: 'approve' | 'reject',
  onEvent: (event: import('../types').AgentStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const response = await authorizedFetch('/api/agent/approve', {
    method: 'POST',
    body: JSON.stringify({ conversationId, proposalId, action }),
    signal,
  });

  await consumeSseStream(response, onEvent, signal);
}

export async function submitFeedback(formData: FormData): Promise<{
  id: string;
  message: string;
  category: string;
  status: string;
  validationStatus: string;
  createdAt: string;
  attachmentCount: number;
}> {
  const response = await authorizedFetch('/api/feedback', {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }

  return response.json();
}

export async function getFeedbackStatus(feedbackId: string): Promise<{
  id: string;
  validationStatus: string;
  message: string;
  adminReply?: { message: string; repliedAt: string } | null;
}> {
  return request(`/api/feedback/${encodeURIComponent(feedbackId)}`);
}

export type McpKeyScope = 'read' | 'read_write';

export interface McpApiKey {
  id: string;
  name: string;
  prefix: string;
  scope: McpKeyScope;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export async function listMcpKeys(): Promise<{ keys: McpApiKey[] }> {
  return request('/api/mcp-keys');
}

export async function createMcpKey(
  name: string,
  scope: McpKeyScope
): Promise<{ key: McpApiKey; secret: string }> {
  return request('/api/mcp-keys', {
    method: 'POST',
    body: JSON.stringify({ name, scope }),
  });
}

export async function revokeMcpKey(keyId: string): Promise<{ key: McpApiKey }> {
  return request(`/api/mcp-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
}

export interface McpOAuthClient {
  id: string;
  clientId: string;
  name: string;
  source: 'registered' | 'dcr' | 'cimd';
  createdAt: string;
  revokedAt?: string;
}

export interface McpOAuthConsentDetails {
  state: string;
  clientName: string;
  scopes: string[];
  resource: string;
}

export async function listMcpOAuthClients(): Promise<{ clients: McpOAuthClient[] }> {
  return request('/api/mcp-oauth-clients');
}

export async function createMcpOAuthClient(
  name: string
): Promise<{ client: McpOAuthClient; clientId: string; clientSecret: string }> {
  return request('/api/mcp-oauth-clients', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function revokeMcpOAuthClient(clientId: string): Promise<{ client: McpOAuthClient }> {
  return request(`/api/mcp-oauth-clients/${encodeURIComponent(clientId)}`, { method: 'DELETE' });
}

export async function fetchOAuthConsent(
  state: string
): Promise<{ consent: McpOAuthConsentDetails }> {
  return request(`/api/oauth/consent?state=${encodeURIComponent(state)}`);
}

export async function submitOAuthConsent(
  state: string,
  action: 'approve'
): Promise<{ redirectUrl: string }> {
  return request('/api/oauth/consent', {
    method: 'POST',
    body: JSON.stringify({ state, action }),
  });
}

export async function denyOAuthConsent(state: string): Promise<{ redirectUrl: string }> {
  return request('/api/oauth/consent', {
    method: 'POST',
    body: JSON.stringify({ state, action: 'deny' }),
  });
}

export { isTokenExpired, msUntilRefresh, REFRESH_LEAD_MS } from '../auth/session';
