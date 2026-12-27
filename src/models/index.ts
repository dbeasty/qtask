import { Schema, model } from 'mongoose';
import type { TaskStatus, TaskPriority, TaskLinkType } from '../types/task.js';
import { PHOTO_ROLES } from '../types/attachment.js';

const userPreferencesSchema = new Schema(
  {
    autoApproveProposals: { type: Boolean, default: false },
    skipConfirmations: { type: Boolean, default: false },
    trackExpenses: { type: Boolean, default: true },
    agentEnterToSend: { type: Boolean, default: true },
    completedDemoTour: { type: Boolean, default: false },
    theme: { type: String, enum: ['dark', 'light'], default: 'light' },
    startupView: {
      type: String,
      enum: ['auto', 'agent', 'projects', 'tasks', 'last'],
      default: 'last',
    },
    /** @deprecated Legacy field; migrated to trackExpenses on read */
    enableHourlyTracking: { type: Boolean },
  },
  { _id: false }
);

const identityProviderSchema = new Schema(
  {
    provider: { type: String, enum: ['google', 'microsoft'], required: true },
    providerUserId: { type: String, required: true },
    linkedAt: { type: Date, required: true, default: () => new Date() },
  },
  { _id: false }
);

/**
 * Your household: the people new projects are shared with by default.
 *
 * Members are users who already consented to share with you — they accepted an
 * invite from you at least once — so these are settled user ids. Applying the
 * household to a new project writes them straight into its collaborators (the
 * same write grantCollaboratorAccess makes after an acceptance); only *adding*
 * someone needs that prior consent (src/services/householdService.ts).
 */
const householdMemberSchema = new Schema(
  {
    userId: { type: String, required: true },
    role: {
      type: String,
      enum: ['editor', 'executor', 'viewer', 'manager'],
      default: 'editor',
    },
  },
  { _id: false }
);

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String },
    displayName: { type: String, trim: true },
    emailVerified: { type: Boolean, default: false },
    emailVerificationTokenHash: { type: String },
    emailVerificationExpires: { type: Date },
    passwordResetTokenHash: { type: String },
    passwordResetExpires: { type: Date },
    legalAcceptedAt: { type: Date },
    legalVersion: { type: String },
    lastLoginAt: { type: Date },
    lastActiveAt: { type: Date },
    mustChangePassword: { type: Boolean, default: false },
    hourlyRate: { type: Number, min: 0 },
    preferences: { type: userPreferencesSchema, default: () => ({}) },
    identityProviders: { type: [identityProviderSchema], default: [] },
    household: { type: [householdMemberSchema], default: [] },
  },
  { timestamps: true }
);

userSchema.index(
  { 'identityProviders.provider': 1, 'identityProviders.providerUserId': 1 },
  { unique: true, sparse: true }
);

export const UserModel = model('User', userSchema);

const taskLinkSchema = new Schema(
  {
    taskId: { type: String, required: true },
    type: {
      type: String,
      enum: ['related', 'blocking', 'blocked_by'] satisfies TaskLinkType[],
      required: true,
    },
  },
  { _id: false }
);

const stagingSchema = new Schema(
  {
    conversationId: { type: String, required: true, index: true },
    proposalId: { type: String, required: true },
    stagedAt: { type: Date, required: true, default: Date.now, index: true },
  },
  { _id: false }
);

const taskStepSchema = new Schema(
  {
    text: { type: String, required: true, trim: true },
    done: { type: Boolean, default: false },
  },
  { _id: true }
);

const materialLineSchema = new Schema(
  {
    description: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 0, default: 0 },
    unitPrice: { type: Number, required: true, min: 0, default: 0 },
    // Shopping fields (docs/Shopping_Plan.md §3.1). All optional: a line without
    // a status is still needed.
    unit: { type: String, trim: true },
    actualUnitPrice: { type: Number, min: 0 },
    category: { type: String, trim: true },
    store: { type: String, trim: true },
    status: { type: String, enum: ['needed', 'purchased', 'on_hand', 'skipped'] },
    purchasedAt: { type: Date },
    purchasedBy: { type: String },
    addedBy: { type: String },
    assigneeId: { type: String },
    note: { type: String, trim: true },
    url: { type: String, trim: true },
  },
  { _id: true }
);

const laborLineSchema = new Schema(
  {
    description: { type: String, trim: true },
    hours: { type: Number, required: true, min: 0, default: 0 },
  },
  { _id: true }
);

const trackingRollupSchema = new Schema(
  {
    hoursSpent: { type: Number, default: 0, min: 0 },
    hoursRemaining: { type: Number, default: 0, min: 0 },
    materialsTotal: { type: Number, default: 0, min: 0 },
    materialsSpent: { type: Number, min: 0 },
    materialsRemaining: { type: Number, min: 0 },
    laborCost: { type: Number, default: 0, min: 0 },
    trainingCost: { type: Number, default: 0, min: 0 },
    totalCost: { type: Number, default: 0, min: 0 },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const subtaskSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    steps: { type: [taskStepSchema], default: [] },
    status: {
      type: String,
      enum: ['todo', 'in_progress', 'done', 'cancelled'] satisfies TaskStatus[],
      default: 'todo',
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'] satisfies TaskPriority[],
      default: 'medium',
    },
    dueDate: { type: Date },
    tags: { type: [String], default: [] },
    percentComplete: { type: Number, default: 0, min: 0, max: 100 },
    percentCompleteOverride: { type: Number, min: 0, max: 100 },
    progressShare: { type: Number, min: 0, max: 100 },
    hoursSpent: { type: Number, min: 0 },
    hoursRemaining: { type: Number, min: 0 },
    lastProgressField: {
      type: String,
      enum: ['percent', 'hoursSpent', 'hoursRemaining'],
    },
    materials: { type: [materialLineSchema], default: [] },
    laborLines: { type: [laborLineSchema], default: [] },
    hourlyRate: { type: Number, min: 0 },
    trainingHourlyRate: { type: Number, min: 0 },
    trainingHoursSpent: { type: Number, min: 0 },
    trainingHoursRemaining: { type: Number, min: 0 },
    links: { type: [taskLinkSchema], default: [] },
  },
  { timestamps: true }
);

// Self-reference added after construction — a schema can't reference its
// own variable inside its own definition object. Without this, subtasks
// nested past depth 1 were typed as Schema.Types.Mixed and got no
// validation at all (missing title, invalid status/priority, negative
// percentComplete, arbitrary fields — none of it rejected).
subtaskSchema.add({ subtasks: { type: [subtaskSchema], default: [] } });

/** A per-list "usual item" (docs/Shopping_Plan.md §7, Phase 7), re-added with one tap. */
const shoppingStapleSchema = new Schema(
  {
    description: { type: String, required: true, trim: true },
    quantity: { type: Number, min: 0, default: 1 },
    unit: { type: String, trim: true },
    category: { type: String, trim: true },
    store: { type: String, trim: true },
  },
  { _id: true }
);

const taskSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    /** @deprecated Prefer projectIds. Kept temporarily for migration. */
    projectId: { type: String, index: true },
    projectIds: { type: [String], default: [], index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    // 'shopping' = a shopping list: opens in shopping mode, progress from its items.
    kind: { type: String, enum: ['standard', 'shopping'] },
    steps: { type: [taskStepSchema], default: [] },
    status: {
      type: String,
      enum: ['todo', 'in_progress', 'done', 'cancelled'] satisfies TaskStatus[],
      default: 'todo',
      index: true,
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'] satisfies TaskPriority[],
      default: 'medium',
      index: true,
    },
    dueDate: { type: Date, index: true },
    tags: { type: [String], default: [], index: true },
    percentComplete: { type: Number, default: 0, min: 0, max: 100 },
    percentCompleteOverride: { type: Number, min: 0, max: 100 },
    progressShare: { type: Number, min: 0, max: 100 },
    hoursSpent: { type: Number, min: 0 },
    hoursRemaining: { type: Number, min: 0 },
    lastProgressField: {
      type: String,
      enum: ['percent', 'hoursSpent', 'hoursRemaining'],
    },
    materials: { type: [materialLineSchema], default: [] },
    // Shopping lists only: the "usual items" (Phase 7). Not serialised with the task; read and
    // written through /api/tasks/:id/shopping/staples.
    staples: { type: [shoppingStapleSchema] },
    laborLines: { type: [laborLineSchema], default: [] },
    hourlyRate: { type: Number, min: 0 },
    trainingHourlyRate: { type: Number, min: 0 },
    trainingHoursSpent: { type: Number, min: 0 },
    trainingHoursRemaining: { type: Number, min: 0 },
    subtasks: { type: [subtaskSchema], default: [] },
    links: { type: [taskLinkSchema], default: [] },
    sortOrder: { type: Number, default: 0 },
    assigneeId: { type: String, index: true },
    embedding: { type: [Number] },
    staging: { type: stagingSchema },
  },
  { timestamps: true }
);

taskSchema.index({ title: 'text', description: 'text', tags: 'text', 'steps.text': 'text' });
// Matches accessibleTaskQuery()'s common single-owner case ({userId} plus an
// optional status filter) — without this, that lookup only had single-field
// userId and status indexes to intersect instead of one compound index.
taskSchema.index({ userId: 1, status: 1 });
// Matches project-scoped task listings, which filter by projectIds and sort
// by sortOrder (e.g. the "insert before the current minimum" lookup in
// createTask/promoteSubtaskToTask) — without this, that sort needed an
// in-memory sort stage instead of walking the index in order.
taskSchema.index({ projectIds: 1, sortOrder: 1 });

export const TaskModel = model('Task', taskSchema);

const activitySchema = new Schema(
  {
    taskId: { type: String, required: true, index: true },
    userId: { type: String, required: true },
    action: { type: String, required: true },
    details: { type: Schema.Types.Mixed, default: {} },
    source: { type: String, enum: ['user', 'ai', 'system'], default: 'user' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const ActivityModel = model('Activity', activitySchema);

const commentSchema = new Schema(
  {
    taskId: { type: String, required: true, index: true },
    subtaskPath: { type: [String], default: [] },
    // A comment on one shopping item (docs/Shopping_Plan.md §9); absent for task/subtask comments.
    materialLineId: { type: String },
    userId: { type: String, required: true, index: true },
    body: { type: String, required: true, trim: true, maxlength: 10000 },
    parentId: { type: String, index: true },
    editedAt: { type: Date },
  },
  { timestamps: true }
);

commentSchema.index({ taskId: 1, createdAt: 1 });
commentSchema.index({ taskId: 1, subtaskPath: 1, createdAt: 1 });
commentSchema.index({ taskId: 1, materialLineId: 1, createdAt: 1 });
commentSchema.index({ body: 'text' });

export const CommentModel = model('Comment', commentSchema);

/**
 * A photo on a task, subtask or material line (docs/Shopping_Plan.md §3.5). One document per
 * photo rather than an array on the task: sync merges arrays as one value, so two people adding
 * photos at once would lose one. The bytes live in object storage under `storageKey`/`thumbKey`.
 */
const attachmentSchema = new Schema(
  {
    taskId: { type: String, required: true, index: true },
    subtaskPath: { type: [String], default: [] },
    materialLineId: { type: String },
    storeLocationId: { type: String },
    role: { type: String, enum: PHOTO_ROLES, required: true, default: 'general' },
    storageKey: { type: String, required: true },
    thumbKey: { type: String, required: true },
    contentType: { type: String, enum: ['image/jpeg', 'image/png', 'image/webp'], required: true },
    width: { type: Number, min: 0, default: 0 },
    height: { type: Number, min: 0, default: 0 },
    bytes: { type: Number, min: 0, required: true },
    sha256: { type: String, required: true },
    // The thumbnail's own hash, so a peer can fetch and verify just the thumbnail (Phase 8b).
    thumbSha256: { type: String },
    caption: { type: String, trim: true, maxlength: 500 },
    takenAt: { type: Date },
    createdBy: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

attachmentSchema.index({ taskId: 1, createdAt: 1 });

export const AttachmentModel = model('Attachment', attachmentSchema);

/**
 * A store (docs/Shopping_Plan.md §3.6), shared by a project's members; no `projectId` = the
 * creator's own. Material lines keep naming their store as free text and are matched to these
 * by `nameKey` (case-insensitive name).
 */
const storeTripOrderSchema = new Schema(
  {
    at: { type: Date, required: true },
    categories: { type: [String], default: [] },
  },
  { _id: false }
);

const storeSchema = new Schema(
  {
    projectId: { type: String, index: true },
    userId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true, index: true },
    address: { type: String, trim: true, maxlength: 300 },
    geo: {
      type: new Schema(
        { lat: { type: Number, min: -90, max: 90, required: true }, lng: { type: Number, min: -180, max: 180, required: true } },
        { _id: false }
      ),
    },
    categoryOrder: { type: [String], default: [] },
    categoryOrderManual: { type: Boolean, default: false },
    recentTrips: { type: [storeTripOrderSchema], default: [] },
    notes: { type: String, trim: true, maxlength: 1000 },
  },
  { timestamps: true }
);

export const StoreModel = model('Store', storeSchema);

/** "Where is X in store Y": remembered per store and item, not per trip. */
const storeLocationSchema = new Schema(
  {
    storeId: { type: String, required: true, index: true },
    // The store's project, copied so sync can scope the document without a lookup.
    projectId: { type: String, index: true },
    userId: { type: String, required: true },
    itemKey: { type: String, required: true },
    description: { type: String, required: true, trim: true },
    aisle: { type: String, trim: true, maxlength: 32 },
    section: { type: String, trim: true, maxlength: 64 },
    bay: { type: String, trim: true, maxlength: 32 },
    note: { type: String, trim: true, maxlength: 500 },
    photoId: { type: String },
    updatedBy: { type: String, required: true },
  },
  { timestamps: true }
);

storeLocationSchema.index({ storeId: 1, itemKey: 1 });

export const StoreLocationModel = model('StoreLocation', storeLocationSchema);

/**
 * What a user last did with an item (Phase 7): price, store, category and unit to prefill the
 * next time it is added, and when they last dismissed a "you usually buy this" suggestion.
 * Per user, never replicated: the server derives it again from what they do.
 */
const itemMemorySchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    itemKey: { type: String, required: true },
    description: { type: String, required: true, trim: true },
    unit: { type: String, trim: true },
    unitPrice: { type: Number, min: 0 },
    store: { type: String, trim: true },
    category: { type: String, trim: true },
    lastBoughtAt: { type: Date },
    suggestionDismissedAt: { type: Date },
  },
  { timestamps: true }
);

itemMemorySchema.index({ userId: 1, itemKey: 1 });

export const ItemMemoryModel = model('ItemMemory', itemMemorySchema);

const embeddingJobSchema = new Schema(
  {
    entityType: {
      type: String,
      enum: ['task', 'project'],
      default: 'task',
      required: true,
      index: true,
    },
    entityId: { type: String, required: true, index: true },
    /** @deprecated Prefer entityId when entityType is task. */
    taskId: { type: String, index: true },
    status: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'failed'],
      default: 'pending',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
    /** Set when this entity was edited again while its job was already
     *  'processing' — checked when the job finishes so the edit isn't
     *  silently dropped (see enqueueEntityEmbeddingJob / finishEmbeddingJob). */
    dirty: { type: Boolean, default: false },
  },
  { timestamps: true }
);

embeddingJobSchema.index({ entityType: 1, entityId: 1 }, { unique: true });
// The queue claim: the oldest pending job (embeddingQueue.ts processNextJob).
embeddingJobSchema.index({ status: 1, createdAt: 1 });

export const EmbeddingJobModel = model('EmbeddingJob', embeddingJobSchema);

const projectCollaboratorSchema = new Schema(
  {
    userId: { type: String, required: true },
    role: {
      type: String,
      enum: ['editor', 'executor', 'viewer', 'manager'],
      required: true,
    },
  },
  { _id: false }
);

const projectSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    notes: { type: String, trim: true },
    parentId: { type: String, default: null, index: true },
    sortOrder: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['todo', 'in_progress', 'done', 'cancelled'] satisfies TaskStatus[],
      default: 'todo',
    },
    percentComplete: { type: Number, default: 0, min: 0, max: 100 },
    doneOverride: { type: Boolean, default: false },
    progressShare: { type: Number, min: 0, max: 100 },
    hourlyRate: { type: Number, min: 0 },
    trainingHourlyRate: { type: Number, min: 0 },
    trackingRollup: { type: trackingRollupSchema },
    /**
     * Who this project is shared with, as an intent rather than as the current
     * membership: 'household' follows your household as it changes (members added
     * later are backfilled, members removed lose it), 'private' and 'custom' never
     * do. Deliberately not derived from `collaborators` — a project with no
     * collaborators may be private by choice or household-shared with an empty
     * household, and the next household change has to tell the two apart.
     *
     * Projects stored before this field existed have no value, and are treated as
     * 'custom': sharing was a per-project decision then, and a household change
     * must not reach back into them (serializeProject reports them that way).
     *
     * Hence no schema default: saves go through replaceOne, which applies defaults, so
     * one here would opt an old private project in the next time it was edited. New
     * projects get 'household' from projectService.createProject.
     */
    shareMode: {
      type: String,
      enum: ['household', 'custom', 'private'],
    },
    collaborators: { type: [projectCollaboratorSchema], default: [] },
    embedding: { type: [Number] },
    staging: { type: stagingSchema },
  },
  { timestamps: true }
);

projectSchema.index({ name: 'text', description: 'text', notes: 'text' });
projectSchema.index({ 'collaborators.userId': 1 });
projectSchema.index({ parentId: 1, sortOrder: 1 });

export const ProjectModel = model('Project', projectSchema);

const conversationMessageSchema = new Schema(
  {
    role: { type: String, enum: ['system', 'user', 'assistant', 'tool'], required: true },
    content: { type: String, default: '' },
    toolCalls: { type: [Schema.Types.Mixed] },
    toolName: { type: String },
  },
  { _id: false }
);

const conversationSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    projectId: { type: String, index: true },
    title: { type: String, default: 'New conversation' },
    messages: { type: [conversationMessageSchema], default: [] },
    pendingProposals: { type: [Schema.Types.Mixed], default: [] },
    pausedBatch: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

conversationSchema.index({ userId: 1, projectId: 1, updatedAt: -1 });

export const ConversationModel = model('Conversation', conversationSchema);

const llmCallMetricSchema = new Schema(
  {
    requestId: { type: String, required: true, unique: true },
    userId: { type: String, index: true },
    conversationId: { type: String },
    taskId: { type: String },
    callType: { type: String, enum: ['agent', 'generate', 'embed', 'feedback_vision', 'photo_items', 'photo_receipt', 'photo_shelf_tag'], required: true, index: true },
    source: {
      type: String,
      enum: ['agent_loop', 'project_summary', 'embedding_job', 'semantic_search', 'photo_vision'],
      required: true,
    },
    model: { type: String, required: true, index: true },
    startedAt: { type: Date, required: true, index: true },
    completedAt: { type: Date, required: true },
    durationMs: { type: Number, required: true },
    success: { type: Boolean, required: true, index: true },
    degradedFallback: { type: Boolean, default: false },
    httpStatus: { type: Number },
    errorCategory: { type: String },
    errorMessage: { type: String },
    totalDurationNs: { type: Number },
    loadDurationNs: { type: Number },
    promptEvalCount: { type: Number },
    promptEvalDurationNs: { type: Number },
    evalCount: { type: Number },
    evalDurationNs: { type: Number },
    iteration: { type: Number },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false }
);

llmCallMetricSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
llmCallMetricSchema.index({ startedAt: -1, callType: 1, model: 1 });

export const LlmCallMetricModel = model('LlmCallMetric', llmCallMetricSchema);

const llmDailyMetricSchema = new Schema(
  {
    day: { type: Date, required: true },
    userId: { type: String },
    callType: { type: String, enum: ['agent', 'generate', 'embed', 'feedback_vision', 'photo_items', 'photo_receipt', 'photo_shelf_tag'], required: true },
    model: { type: String, required: true },
    calls: { type: Number, default: 0 },
    successes: { type: Number, default: 0 },
    failures: { type: Number, default: 0 },
    degradedFallbacks: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    promptTokens: { type: Number, default: 0 },
    evalTokens: { type: Number, default: 0 },
  },
  { timestamps: true }
);

llmDailyMetricSchema.index(
  { day: 1, userId: 1, callType: 1, model: 1 },
  { unique: true }
);

export const LlmDailyMetricModel = model('LlmDailyMetric', llmDailyMetricSchema);

const adminAuditSchema = new Schema(
  {
    adminIdentity: { type: String, required: true },
    action: { type: String, required: true },
    targetUserId: { type: String },
    targetEmail: { type: String },
    details: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const AdminAuditModel = model('AdminAudit', adminAuditSchema);

const inviteSchema = new Schema(
  {
    projectId: { type: String, required: true, index: true },
    inviterUserId: { type: String, required: true, index: true },
    inviteeEmail: { type: String, required: true, lowercase: true, trim: true, index: true },
    inviteeUserId: { type: String, index: true },
    role: {
      type: String,
      enum: ['editor', 'executor', 'viewer', 'manager'],
      required: true,
    },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'declined', 'expired'],
      default: 'pending',
      index: true,
    },
    // unique: true already builds an index on this field; a second
    // index: true here declared a redundant duplicate index on the same key.
    token: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, index: true },
    respondedAt: { type: Date },
    /**
     * Sent from household settings. Accepting puts the invitee in the inviter's
     * household, which backfills every project of theirs that follows it.
     */
    addToHousehold: { type: Boolean, default: false },
  },
  { timestamps: true }
);

inviteSchema.index({ projectId: 1, inviteeEmail: 1, status: 1 });
inviteSchema.index({ inviteeUserId: 1, status: 1 });

export const InviteModel = model('Invite', inviteSchema);

const notificationSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: [
        'project_invite',
        'project_share_accepted',
        'project_share_declined',
        'task_comment',
        'task_comment_reply',
        'feedback_rejected',
        'feedback_reply',
        'shopping_items_added',
      ],
      required: true,
    },
    payload: { type: Schema.Types.Mixed, required: true },
    read: { type: Boolean, default: false, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

notificationSchema.index({ userId: 1, read: 1, createdAt: -1 });

export const NotificationModel = model('Notification', notificationSchema);

const feedbackVisionCheckSchema = new Schema(
  {
    isScreenshot: { type: Boolean, required: true },
    confidence: { type: Number, min: 0, max: 1 },
    model: { type: String, required: true },
    rationale: { type: String },
    checkedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false }
);

const feedbackAttachmentSchema = new Schema(
  {
    storageKey: { type: String, required: true },
    contentType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 0 },
    visionCheck: { type: feedbackVisionCheckSchema, required: false },
  },
  { _id: false }
);

const feedbackContextSchema = new Schema(
  {
    url: { type: String },
    userAgent: { type: String },
    appVersion: { type: String },
  },
  { _id: false }
);

const feedbackAdminReplySchema = new Schema(
  {
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    repliedAt: { type: Date, required: true },
  },
  { _id: false }
);

const feedbackSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    message: { type: String, required: true, trim: true, maxlength: 4000 },
    category: {
      type: String,
      enum: ['bug', 'feature', 'other'],
      default: 'other',
    },
    status: {
      type: String,
      enum: ['open', 'read', 'resolved'],
      default: 'open',
      index: true,
    },
    validationStatus: {
      type: String,
      enum: ['pending', 'validated', 'rejected', 'failed'],
      default: 'validated',
      index: true,
    },
    context: { type: feedbackContextSchema, default: () => ({}) },
    attachments: { type: [feedbackAttachmentSchema], default: [] },
    adminReply: { type: feedbackAdminReplySchema, required: false },
  },
  { timestamps: true }
);

feedbackSchema.index({ status: 1, createdAt: -1 });
feedbackSchema.index({ userId: 1, createdAt: -1 });

const feedbackVisionJobSchema = new Schema(
  {
    feedbackId: { type: String, required: true },
    status: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'failed'],
      default: 'pending',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
  },
  { timestamps: true }
);

feedbackVisionJobSchema.index({ feedbackId: 1 }, { unique: true });
// The queue claim: the least recently touched pending job (feedbackVisionQueue.ts).
feedbackVisionJobSchema.index({ status: 1, updatedAt: 1 });

export const FeedbackVisionJobModel = model('FeedbackVisionJob', feedbackVisionJobSchema);

export const FeedbackModel = model('Feedback', feedbackSchema);

const mcpApiKeySchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    prefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true, index: true },
    scope: { type: String, enum: ['read', 'read_write'], required: true },
    lastUsedAt: { type: Date },
    revokedAt: { type: Date },
  },
  { timestamps: true }
);

mcpApiKeySchema.index({ userId: 1, createdAt: -1 });

export const McpApiKeyModel = model('McpApiKey', mcpApiKeySchema);

const mcpSessionSchema = new Schema(
  {
    _id: { type: String },
    userId: { type: String, required: true, index: true },
    keyId: { type: String, required: true, index: true },
    activeProjectId: { type: String },
    pendingProposals: { type: [Schema.Types.Mixed], default: [] },
  },
  { timestamps: true }
);

mcpSessionSchema.index({ userId: 1, updatedAt: -1 });
mcpSessionSchema.index({ userId: 1, keyId: 1, updatedAt: -1 });
mcpSessionSchema.index({ userId: 1, keyId: 1, 'pendingProposals.id': 1 });

export const McpSessionModel = model('McpSession', mcpSessionSchema);

const mcpOAuthClientSchema = new Schema(
  {
    clientId: { type: String, required: true, unique: true, index: true },
    clientSecretHash: { type: String },
    name: { type: String, required: true, trim: true },
    userId: { type: String, index: true },
    redirectUris: { type: [String], default: [] },
    source: { type: String, enum: ['registered', 'dcr', 'cimd'], required: true },
    clientName: { type: String },
    revokedAt: { type: Date },
  },
  { timestamps: true }
);

mcpOAuthClientSchema.index({ userId: 1, createdAt: -1 });

export const McpOAuthClientModel = model('McpOAuthClient', mcpOAuthClientSchema);

const mcpOAuthAuthorizationCodeSchema = new Schema(
  {
    codeHash: { type: String, required: true, unique: true, index: true },
    clientId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    scope: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: { type: String, required: true, default: 'S256' },
    redirectUri: { type: String, required: true },
    resource: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// Authorization codes are single-use and short-lived; without this, an
// abandoned (never-exchanged) code sits in the collection forever.
mcpOAuthAuthorizationCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpOAuthAuthorizationCodeModel = model(
  'McpOAuthAuthorizationCode',
  mcpOAuthAuthorizationCodeSchema
);

const mcpOAuthRefreshTokenSchema = new Schema(
  {
    tokenHash: { type: String, required: true, unique: true, index: true },
    clientId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    scope: { type: String, required: true },
    resource: { type: String, required: true },
    revokedAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// Revoked or expired refresh tokens would otherwise accumulate forever.
mcpOAuthRefreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpOAuthRefreshTokenModel = model('McpOAuthRefreshToken', mcpOAuthRefreshTokenSchema);

const mcpOAuthPendingConsentSchema = new Schema(
  {
    state: { type: String, required: true, unique: true, index: true },
    clientId: { type: String, required: true },
    clientName: { type: String, required: true },
    redirectUri: { type: String, required: true },
    scope: { type: String, required: true },
    stateParam: { type: String },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: { type: String, required: true, default: 'S256' },
    resource: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// A pending consent that's never completed (user abandons the OAuth
// authorize screen) would otherwise sit in the collection forever.
mcpOAuthPendingConsentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpOAuthPendingConsentModel = model(
  'McpOAuthPendingConsent',
  mcpOAuthPendingConsentSchema
);

const userOAuthAuthCodeSchema = new Schema(
  {
    codeHash: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// Exchanged codes are deleted eagerly (exchange.ts), but an abandoned
// (never-exchanged) code would otherwise sit in the collection forever.
userOAuthAuthCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UserOAuthAuthCodeModel = model('UserOAuthAuthCode', userOAuthAuthCodeSchema);

// One-shot migration bookkeeping (src/db/migrations.ts). This collection predates the data layer
// and was written through the raw driver, so the model adopts it as it is: the same `app_meta`
// collection, no timestamps, no _id surprises, and nothing else added to documents that exist.
const appMetaSchema = new Schema(
  {
    key: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { timestamps: false, collection: 'app_meta' }
);

export const AppMetaModel = model('AppMeta', appMetaSchema);
