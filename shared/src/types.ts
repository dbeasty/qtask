export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type ProgressField = 'percent' | 'hoursSpent' | 'hoursRemaining';

export interface TaskStep {
  _id?: string;
  /** Stable client-side key for React list identity; survives server _id assignment. */
  clientKey?: string;
  text: string;
  done: boolean;
}

export interface TaskStepInput {
  _id?: string;
  text: string;
  done?: boolean;
}

export type TaskKind = 'standard' | 'shopping';

/** Shopping state of a material line. A line without one is `needed`. */
export type ItemStatus = 'needed' | 'purchased' | 'on_hand' | 'skipped';

export interface MaterialLine {
  _id?: string;
  clientKey?: string;
  description: string;
  quantity: number;
  /** Estimated unit price. */
  unitPrice: number;
  unit?: string;
  /** What it really cost per unit, once bought. */
  actualUnitPrice?: number;
  category?: string;
  store?: string;
  status?: ItemStatus;
  purchasedAt?: string;
  purchasedBy?: string;
  /** Who added the line (per-item adds only). */
  addedBy?: string;
  /** Who is picking it up (intent, set up front); `purchasedBy` is who actually did. */
  assigneeId?: string;
  note?: string;
  url?: string;
}

/**
 * For a line whose `_id` already exists, an omitted optional field keeps its stored value;
 * `null` clears it.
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
  purchasedAt?: string | null;
  assigneeId?: string | null;
  note?: string | null;
  url?: string | null;
}

/** Body of POST /api/tasks/:id/materials. */
export type MaterialLineCreate = Omit<MaterialLineInput, '_id' | 'quantity' | 'unitPrice'> & {
  quantity?: number;
  unitPrice?: number;
};

/** Body of PATCH /api/tasks/:id/materials/:lineId. */
export type MaterialLinePatch = Partial<Omit<MaterialLineInput, '_id'>>;

/** Response of the per-item material endpoints. */
export interface MaterialChangeResult {
  task: Task;
  lineId: string;
}

export interface LaborLine {
  _id?: string;
  clientKey?: string;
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
  materialsTotal: number;
  /** Purchased lines at actual price (estimate if none). Missing on data from older servers. */
  materialsSpent?: number;
  /** Lines still needed, at the estimate. */
  materialsRemaining?: number;
  /** Needed and purchased lines at the estimate (on hand / skipped excluded). Per tree, not stored. */
  materialsEstimate?: number;
  laborCost: number;
  totalCost: number;
}

export interface ProjectRates {
  hourlyRate?: number;
  userHourlyRate?: number;
}

export interface Task {
  _id: string;
  userId: string;
  /** @deprecated Prefer projectIds. */
  projectId?: string;
  projectIds: string[];
  title: string;
  description?: string;
  /** 'shopping' = a shopping list. Missing = 'standard'. */
  kind?: TaskKind;
  steps?: TaskStep[];
  status: TaskStatus;
  priority: TaskPriority;
  dueDate?: string;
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
  subtasks: Subtask[];
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Subtask {
  _id: string;
  title: string;
  description?: string;
  steps?: TaskStep[];
  status: TaskStatus;
  priority: TaskPriority;
  percentComplete: number;
  percentCompleteOverride?: number;
  progressShare?: number;
  hoursSpent?: number;
  hoursRemaining?: number;
  lastProgressField?: ProgressField;
  materials?: MaterialLine[];
  laborLines?: LaborLine[];
  hourlyRate?: number;
  subtasks: Subtask[];
}

export type CollaboratorRole = 'editor' | 'executor' | 'viewer' | 'manager';
export type ProjectRole = 'owner' | CollaboratorRole;

/**
 * Who a project is shared with, as an intent: 'household' follows your household as
 * it changes, 'private' is just you, 'custom' is whoever it was shared with by hand
 * (or, for a sub-project, whoever its parent is shared with).
 */
export type ShareMode = 'household' | 'custom' | 'private';

/** Someone in your household: new projects are shared with them by default. */
export interface HouseholdMember {
  userId: string;
  email: string;
  displayName?: string;
  role: CollaboratorRole;
}

export interface UserSummary {
  userId: string;
  displayName?: string;
  email: string;
}

export interface ShareContact extends UserSummary {
  lastSharedAt: string;
}

export interface ProjectCollaborator {
  userId: string;
  email: string;
  displayName?: string;
  role: CollaboratorRole;
}

export interface ExpenseTreeNode {
  taskId: string;
  title: string;
  path: string[];
  isLeaf: boolean;
  rollup: CostRollupTotals;
  ownRollup: CostRollupTotals;
  children: ExpenseTreeNode[];
}

export interface ProjectTrackingRollup {
  hoursSpent: number;
  hoursRemaining: number;
  materialsTotal: number;
  materialsSpent?: number;
  materialsRemaining?: number;
  laborCost: number;
  totalCost: number;
  updatedAt: string;
}

export interface ProjectTrackingLine {
  taskId: string;
  title: string;
  path?: string;
  hoursSpent: number;
  hoursRemaining: number;
  materials: MaterialLine[];
  materialsTotal: number;
  laborCost: number;
  totalCost: number;
}

export interface ProjectTrackingResult {
  hourlyRate?: number;
  trackingRollup: ProjectTrackingRollup;
  totals: Omit<ProjectTrackingRollup, 'updatedAt'>;
  lines: ProjectTrackingLine[];
  tree: ExpenseTreeNode[];
}

export interface Project {
  _id: string;
  userId: string;
  ownerEmail: string;
  ownerDisplayName?: string;
  name: string;
  description?: string;
  notes?: string;
  parentId?: string | null;
  sortOrder: number;
  status: TaskStatus;
  percentComplete: number;
  progressShare?: number;
  hourlyRate?: number;
  trackingRollup?: ProjectTrackingRollup;
  shareMode: ShareMode;
  role: ProjectRole;
  canEdit: boolean;
  canUpdateStatus: boolean;
  canManageMembers: boolean;
  canManageStructure: boolean;
  canDeleteProjects: boolean;
  canDeleteOwnTasks: boolean;
  collaborators: ProjectCollaborator[];
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  toolName?: string;
}

export interface PendingProposal {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  source: 'native' | 'text_fallback' | 'manual';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  stagedEntity?: {
    kind: 'task' | 'project';
    id: string;
  };
}

export interface ConversationSummary {
  _id: string;
  projectId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation extends ConversationSummary {
  messages: StoredMessage[];
  pendingProposals?: PendingProposal[];
  resolvedProposals?: PendingProposal[];
  messageProposals?: Record<number, PendingProposal[]>;
  messageToolResults?: Record<number, UiToolCallEnrichment[]>;
}

export interface ToolEntityLink {
  kind: 'task' | 'project';
  id: string;
  label: string;
  status?: TaskStatus;
  percentComplete?: number;
  projectId?: string;
}

export interface UiToolCallEnrichment {
  name: string;
  success: boolean;
  errorContent?: string;
  entityLinks?: ToolEntityLink[];
}

export type AgentStreamEvent =
  | { type: 'token'; content: string }
  | { type: 'status'; message: string }
  | { type: 'tool_call'; name: string; arguments: Record<string, unknown> }
  | {
      type: 'tool_result';
      name: string;
      success: boolean;
      content: string;
      entityLinks?: ToolEntityLink[];
    }
  | {
      type: 'tool_proposal';
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      source: 'native' | 'text_fallback' | 'manual';
      staged?: boolean;
      stagedEntity?: {
        kind: 'task' | 'project';
        id: string;
      };
    }
  | { type: 'warning'; message: string }
  | { type: 'paused'; conversationId: string; pendingCount: number }
  | { type: 'error'; message: string }
  | { type: 'aborted'; conversationId: string }
  | { type: 'done'; conversationId: string; content: string; paused?: boolean };

export interface UiToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  success?: boolean;
  errorContent?: string;
  entityLinks?: ToolEntityLink[];
}

export interface UiProposal {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  source: 'native' | 'text_fallback' | 'manual';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  staged?: boolean;
  stagedEntity?: {
    kind: 'task' | 'project';
    id: string;
  };
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: UiToolCall[];
  proposals?: UiProposal[];
  warnings?: string[];
  paused?: boolean;
  streaming?: boolean;
  stopped?: boolean;
  statusMessage?: string;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  kind?: TaskKind;
  materials?: MaterialLineInput[];
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
  projectId?: string;
  projectIds?: string[];
}

export interface CreateSubtaskInput {
  title: string;
  description?: string;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
}

export interface UpdateTaskInput {
  title?: string;
  kind?: TaskKind;
  description?: string;
  steps?: TaskStepInput[];
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
  projectId?: string | null;
  projectIds?: string[] | null;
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

export type SearchEntityType = 'project' | 'task';

export interface SearchHit {
  id: string;
  type: SearchEntityType;
  title: string;
  snippet?: string;
  score: number;
  projectNames?: string[];
  status?: string;
}

export interface SearchResults {
  projects: SearchHit[];
  tasks: SearchHit[];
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

export interface ProjectShareSummary {
  directTaskCount: number;
  descendantProjectCount: number;
  descendantTaskCount: number;
  totalTaskCount: number;
}

export interface ProjectInvite {
  _id: string;
  projectId: string;
  projectName: string;
  inviterUserId: string;
  inviterEmail: string;
  inviterDisplayName?: string;
  inviteeEmail: string;
  inviteeUserId?: string;
  inviteeDisplayName?: string;
  role: CollaboratorRole;
  status: 'pending' | 'accepted' | 'declined' | 'expired';
  token: string;
  expiresAt: string;
  respondedAt?: string;
  createdAt: string;
  /** Accepting also joins the inviter's household. */
  addToHousehold?: boolean;
}

export type PublicProjectInvite = Omit<ProjectInvite, 'token'>;

export type NotificationType =
  | 'project_invite'
  | 'project_share_accepted'
  | 'project_share_declined'
  | 'task_comment'
  | 'task_comment_reply'
  | 'feedback_rejected'
  | 'feedback_reply'
  | 'shopping_items_added';

export interface AppNotification {
  _id: string;
  type: NotificationType;
  payload: {
    projectId?: string;
    projectName?: string;
    inviterEmail?: string;
    inviterDisplayName?: string;
    inviteeEmail?: string;
    inviteeDisplayName?: string;
    role?: string;
    inviteId?: string;
    taskId?: string;
    taskTitle?: string;
    commentId?: string;
    commentPreview?: string;
    authorDisplayName?: string;
    authorEmail?: string;
    subtaskPath?: string[];
    /** A comment on a shopping item: its line id and description. */
    materialLineId?: string;
    itemDescription?: string;
    feedbackId?: string;
    message?: string;
    reason?: string;
    reply?: string;
    /** shopping_items_added: who added, how many (a burst is one notification), first few names. */
    actorUserId?: string;
    itemCount?: number;
    items?: string[];
    lastAddedAt?: string;
  };
  read: boolean;
  createdAt: string;
}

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

export interface ActivityEntry {
  _id: string;
  taskId: string;
  userId: string;
  action: string;
  details: Record<string, unknown>;
  source: 'user' | 'ai' | 'system';
  createdAt: string;
}
