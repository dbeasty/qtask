import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addProjectCollaborator,
  createProject,
  deleteProject,
  getProjectTracking,
  listAllTasks,
  listProjects,
  moveProject,
  removeProjectCollaborator,
  updateProject,
  updateProjectCollaborator,
} from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { getUserPreferences } from '../auth/storage';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DescriptionSection } from '../components/DescriptionSection';
import { NotesSection } from '../components/NotesSection';
import { ProjectTasksList } from '../components/ProjectTasksList';
import { CurrentProjectLabel } from '../components/CurrentProjectBar';
import { HourlyRateDialog } from '../components/HourlyRateDialog';
import { ProjectMembersDialog } from '../components/ProjectMembersDialog';
import { DEFAULT_SHARE_CHOICE, ShareModeControl, type ShareChoice } from '../components/ShareModeControl';
import { isLocalMode } from '../runtime';
import { ProjectHierarchyTree } from '../components/ProjectHierarchyTree';
import { ProjectRoleIndicator } from '../components/ProjectRoleIndicator';
import { TaskSplitInput } from '../components/TaskSplitInput';
import { ExpenseTree } from '../components/ExpenseTree';
import { ProjectShoppingPanel } from '../components/ProjectShoppingPanel';
import type { CollaboratorRole, ExpenseTreeNode, Project, Task, TaskStatus } from '../types';
import { filterNonZeroExpenseNodes, formatMoney, materialsBreakdown } from '../utils/costRollup';
import { getDefaultProject } from '../utils/project';
import { buildProjectTree } from '../utils/projectTree';
import { shouldExpandProjectTrackingOnLoad } from '../utils/trackingExpand';
import { mergeAppSessionStateDebounced } from '../utils/appSessionState';
import { toggleTaskDone } from '../utils/taskDoneToggle';
import { toggleProjectDone } from '../utils/projectDoneToggle';

interface ProjectsPageProps {
  activeProjectId: string | null;
  onActiveProjectChange: (projectId: string | null) => void;
  onOpenTask?: (taskId: string, path: string[], projectId: string) => void;
  onAddTask?: (projectId: string) => void;
  onTasksChanged?: () => void;
  onProjectsChanged?: () => void;
  externalRefreshKey?: number;
  restoredListExpanded?: boolean;
  onSessionRestoreConsumed?: () => void;
  editsDisabled?: boolean;
  /** Incremented by the shell (the Mac app's File > New Project) to open the new-project form. */
  newProjectRequest?: number;
  /** Opens household settings (from the new-project form's sharing hint). */
  onOpenHousehold?: () => void;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const STATUS_LABELS: Record<TaskStatus, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
  cancelled: 'Cancelled',
};

function progressShareToFormValue(share: number | undefined): string {
  return share === undefined || share === null ? '' : String(share);
}

export function ProjectsPage({
  activeProjectId,
  onActiveProjectChange,
  onOpenTask,
  onAddTask,
  onTasksChanged,
  onProjectsChanged,
  externalRefreshKey = 0,
  restoredListExpanded,
  onSessionRestoreConsumed,
  editsDisabled = false,
  newProjectRequest = 0,
  onOpenHousehold,
}: ProjectsPageProps) {
  const { user, updateProfile } = useAuth();
  const preferences = getUserPreferences(user);
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [listExpanded, setListExpanded] = useState(restoredListExpanded ?? true);
  const sessionRestoreAppliedRef = useRef(false);
  const [creatingRoot, setCreatingRoot] = useState(false);
  const [creatingChildOf, setCreatingChildOf] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newShare, setNewShare] = useState<ShareChoice>(DEFAULT_SHARE_CHOICE);
  const handledNewProjectRequestRef = useRef(newProjectRequest);
  useEffect(() => {
    if (newProjectRequest === handledNewProjectRequestRef.current) return;
    handledNewProjectRequestRef.current = newProjectRequest;
    setCreatingRoot(true);
    setCreatingChildOf(null);
    setNewName('');
    setNewDescription('');
    setNewShare(DEFAULT_SHARE_CHOICE);
  }, [newProjectRequest]);
  const [membersOpen, setMembersOpen] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [detailName, setDetailName] = useState('');
  const [detailDescription, setDetailDescription] = useState('');
  const [detailNotes, setDetailNotes] = useState('');
  const [detailProgressShare, setDetailProgressShare] = useState('');
  const [trackingTree, setTrackingTree] = useState<ExpenseTreeNode[]>([]);
  const [trackingOpen, setTrackingOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<'details' | 'shopping'>('details');
  const [rateDialogOpen, setRateDialogOpen] = useState(false);
  const [rateSaving, setRateSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const lastSavedRef = useRef({ name: '', description: '', notes: '' });
  const saveGenerationRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDirtyRef = useRef(false);
  const saveChainRef = useRef(Promise.resolve());
  /** The project id + values a pending/in-flight autosave applies to — read
   * at execution time so a flush always targets the project it was typed
   * into, even after the user has since switched to a different one. */
  const pendingEditRef = useRef({
    projectId: '',
    name: '',
    description: '',
    notes: '',
    canManageStructure: false,
  });

  useEffect(() => {
    mergeAppSessionStateDebounced({
      projects: { listExpanded },
    });
  }, [listExpanded]);

  useEffect(() => {
    if (restoredListExpanded === undefined || sessionRestoreAppliedRef.current) return;
    sessionRestoreAppliedRef.current = true;
    setListExpanded(restoredListExpanded);
    onSessionRestoreConsumed?.();
  }, [restoredListExpanded, onSessionRestoreConsumed]);

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearSavedFade = useCallback(() => {
    if (savedFadeTimerRef.current) {
      clearTimeout(savedFadeTimerRef.current);
      savedFadeTimerRef.current = null;
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [{ projects: items }, allTasks] = await Promise.all([listProjects(), listAllTasks()]);
      setProjects(items);
      setTasks(allTasks);
      if (items.length > 0) {
        const stillValid = activeProjectId && items.some((p) => p._id === activeProjectId);
        if (!stillValid) {
          const fallback = getDefaultProject(items)?._id ?? items[0]!._id;
          onActiveProjectChange(fallback);
        }
      } else {
        onActiveProjectChange(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load projects');
    } finally {
      setLoading(false);
    }
  }, [activeProjectId, onActiveProjectChange]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    // Keyed only on externalRefreshKey (mount + explicit external refresh
    // signals), not on refresh's identity — refresh is rebuilt whenever
    // activeProjectId changes, and re-running the effect on every project
    // selection triggered a full projects+tasks refetch (and the loading
    // gate below unmounting the whole view) on every tree click.
    void refreshRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalRefreshKey]);

  const enqueueAutoSaveRef = useRef<() => void>(() => {});

  useEffect(() => {
    return () => {
      clearDebounce();
      clearSavedFade();
      if (isDirtyRef.current) {
        enqueueAutoSaveRef.current();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- flush only on true unmount
  }, []);

  const activeProject = useMemo(
    () => projects.find((project) => project._id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  const projectCanEdit = Boolean(activeProject?.canEdit) && !editsDisabled;
  const projectCanUpdateStatus = Boolean(activeProject?.canUpdateStatus) && !editsDisabled;
  const projectCanManageStructure = Boolean(activeProject?.canManageStructure) && !editsDisabled;

  const pendingDeleteProject = useMemo(
    () => projects.find((project) => project._id === pendingDeleteId) ?? null,
    [projects, pendingDeleteId]
  );

  useEffect(() => {
    clearDebounce();
    saveGenerationRef.current += 1;
    isDirtyRef.current = false;
    setDetailName(activeProject?.name ?? '');
    setDetailDescription(activeProject?.description ?? '');
    setDetailNotes(activeProject?.notes ?? '');
    setDetailProgressShare(progressShareToFormValue(activeProject?.progressShare));
    lastSavedRef.current = {
      name: activeProject?.name ?? '',
      description: activeProject?.description ?? '',
      notes: activeProject?.notes ?? '',
    };
    pendingEditRef.current = {
      projectId: activeProject?._id ?? '',
      name: activeProject?.name ?? '',
      description: activeProject?.description ?? '',
      notes: activeProject?.notes ?? '',
      canManageStructure: Boolean(activeProject?.canManageStructure),
    };
    setSaveStatus('idle');
    setSaveError(null);

    // Flush a pending edit for the project we're navigating away from
    // before its values get reset above — otherwise a switch within the
    // debounce window silently discarded the unsaved edit.
    return () => {
      if (isDirtyRef.current) {
        clearDebounce();
        enqueueAutoSaveRef.current();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProject?._id, activeProject?.progressShare, clearDebounce]);

  useEffect(() => {
    if (!activeProject) {
      setTrackingOpen(false);
      return;
    }
    setTrackingOpen(
      shouldExpandProjectTrackingOnLoad(activeProject, preferences.trackExpenses, trackingTree)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- expand default only when switching projects
  }, [activeProject?._id]);

  useEffect(() => {
    if (!activeProject) {
      setTrackingTree([]);
      return;
    }
    void getProjectTracking(activeProject._id)
      .then(({ tracking }) => {
        setTrackingTree(filterNonZeroExpenseNodes(tracking.tree ?? []));
      })
      .catch(() => setTrackingTree([]));
  }, [activeProject?._id, externalRefreshKey, activeProject?.trackingRollup?.updatedAt]);

  const tree = useMemo(() => buildProjectTree(projects), [projects]);

  const replaceProject = (project: Project) => {
    setProjects((current) => current.map((item) => (item._id === project._id ? project : item)));
  };

  const applyTaskUpdate = useCallback((updatedTask: Task) => {
    setTasks((current) => current.map((task) => (task._id === updatedTask._id ? updatedTask : task)));
  }, []);

  const handleToggleDone = async (taskId: string, path: string[], done: boolean) => {
    setSaving(true);
    setActionError(null);
    try {
      const task = await toggleTaskDone(taskId, path, done, projectCanEdit);
      applyTaskUpdate(task);
      onTasksChanged?.();
      onProjectsChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update status');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleProjectDone = async (projectId: string, done: boolean) => {
    setSaving(true);
    setActionError(null);
    try {
      const project = await toggleProjectDone(projectId, done);
      replaceProject(project);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update status');
    } finally {
      setSaving(false);
    }
  };

  const handleSelect = (projectId: string) => {
    isDirtyRef.current = false;
    onActiveProjectChange(projectId);
    setCreatingRoot(false);
    setCreatingChildOf(null);
    setActionError(null);
  };

  const handleCreate = async (parentId: string | null) => {
    const trimmed = newName.trim();
    if (!trimmed) {
      setActionError('Project name is required');
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      // A sub-project is shared as its parent is; the choice only applies at the top.
      // Households need the server's accounts, so a local (Mac app) store sends none.
      const sharing =
        parentId || isLocalMode()
          ? {}
          : {
              shareMode: newShare.shareMode,
              ...(newShare.shareMode === 'custom'
                ? { collaborators: newShare.collaboratorIds.map((userId) => ({ userId })) }
                : {}),
            };
      const { project } = await createProject({
        name: trimmed,
        description: newDescription.trim() || undefined,
        parentId,
        ...sharing,
      });
      setProjects((current) => [...current, project]);
      onActiveProjectChange(project._id);
      setNewName('');
      setNewDescription('');
      setNewShare(DEFAULT_SHARE_CHOICE);
      setCreatingRoot(false);
      setCreatingChildOf(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setSaving(false);
    }
  };

  const performAutoSave = useCallback(async () => {
    // Reads the target project id and values at execution time (via the
    // ref), not from the component's current activeProject — a queued or
    // flushed save must apply to whichever project it was typed into, even
    // if the user has since switched to viewing a different one.
    const pending = pendingEditRef.current;
    if (!pending.projectId || !pending.canManageStructure) return;

    const trimmed = pending.name.trim();
    if (!trimmed) {
      setSaveStatus('error');
      setSaveError('Project name cannot be empty');
      return;
    }

    const next = { name: trimmed, description: pending.description.trim(), notes: pending.notes.trim() };
    const last = lastSavedRef.current;
    if (
      next.name === last.name &&
      next.description === last.description &&
      next.notes === last.notes
    ) {
      return;
    }

    const generation = saveGenerationRef.current;
    setSaveError(null);
    setSaveStatus('saving');

    try {
      const { project } = await updateProject(pending.projectId, {
        name: next.name,
        description: next.description || null,
        notes: next.notes || null,
      });

      replaceProject(project);

      // Only touch the visible detail-pane state if we're still looking at
      // the project this save was for — a stale generation means the user
      // has already switched away, and this response belongs to that.
      if (generation !== saveGenerationRef.current) return;

      lastSavedRef.current = {
        name: project.name,
        description: project.description ?? '',
        notes: project.notes ?? '',
      };
      isDirtyRef.current = false;
      setSaveStatus('saved');
      clearSavedFade();
      savedFadeTimerRef.current = setTimeout(() => {
        setSaveStatus('idle');
      }, 3500);
    } catch (err) {
      if (generation !== saveGenerationRef.current) return;
      setSaveStatus('error');
      setSaveError(err instanceof Error ? err.message : 'Save failed');
    }
  }, [clearSavedFade]);

  const enqueueAutoSave = useCallback(() => {
    // Serializes saves through a promise chain so a save started while the
    // previous one is still in flight waits its turn instead of racing it
    // (an out-of-order response could otherwise overwrite newer values).
    saveChainRef.current = saveChainRef.current.then(() => performAutoSave()).catch(() => {
      // performAutoSave already updates error UI; keep the chain alive.
    });
  }, [performAutoSave]);

  enqueueAutoSaveRef.current = enqueueAutoSave;

  const scheduleAutoSave = useCallback(() => {
    if (!pendingEditRef.current.canManageStructure) return;
    clearDebounce();
    debounceTimerRef.current = setTimeout(() => {
      enqueueAutoSave();
    }, 500);
  }, [clearDebounce, enqueueAutoSave]);

  const updateDetailName = (value: string) => {
    setDetailName(value);
    pendingEditRef.current = { ...pendingEditRef.current, name: value };
    isDirtyRef.current =
      value.trim() !== lastSavedRef.current.name ||
      detailDescription.trim() !== lastSavedRef.current.description ||
      detailNotes.trim() !== lastSavedRef.current.notes;
    scheduleAutoSave();
  };

  const updateDetailDescription = (value: string) => {
    setDetailDescription(value);
    pendingEditRef.current = { ...pendingEditRef.current, description: value };
    isDirtyRef.current =
      detailName.trim() !== lastSavedRef.current.name ||
      value.trim() !== lastSavedRef.current.description ||
      detailNotes.trim() !== lastSavedRef.current.notes;
    scheduleAutoSave();
  };

  const updateDetailNotes = (value: string) => {
    setDetailNotes(value);
    pendingEditRef.current = { ...pendingEditRef.current, notes: value };
    isDirtyRef.current =
      detailName.trim() !== lastSavedRef.current.name ||
      detailDescription.trim() !== lastSavedRef.current.description ||
      value.trim() !== lastSavedRef.current.notes;
    scheduleAutoSave();
  };

  const projectEffectiveHourlyRate =
    activeProject?.hourlyRate ?? user?.hourlyRate ?? 0;

  const projectMaterials = activeProject?.trackingRollup
    ? materialsBreakdown(activeProject.trackingRollup)
    : null;

  const handleProgressShareChange = async (value: string) => {
    setDetailProgressShare(value);
    if (!activeProject || !projectCanEdit) return;

    const trimmed = value.trim();
    const nextShare =
      trimmed === '' ? null : Math.max(0, Math.min(100, Math.round(Number(trimmed))));
    if (trimmed !== '' && !Number.isFinite(nextShare)) return;

    const current = activeProject.progressShare;
    const currentNormalized = current === undefined || current === null ? null : current;
    if (nextShare === currentNormalized) return;

    setSaving(true);
    setActionError(null);
    try {
      await updateProject(activeProject._id, { progressShare: nextShare });
      // Parent rollups change; refresh the full tree.
      const { projects: items } = await listProjects();
      setProjects(items);
      setSaveStatus('saved');
      clearSavedFade();
      savedFadeTimerRef.current = setTimeout(() => {
        setSaveStatus('idle');
      }, 3500);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update project split');
    } finally {
      setSaving(false);
    }
  };

  const handleMove = async (projectId: string, parentId: string | null, index?: number) => {
    setSaving(true);
    setActionError(null);
    try {
      await moveProject(projectId, { parentId, index });
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to move project');
    } finally {
      setSaving(false);
    }
  };

  const handleRequestDelete = (projectId: string): void => {
    setPendingDeleteId(projectId);
  };

  const handleDelete = async () => {
    if (!pendingDeleteId) return;
    setSaving(true);
    setActionError(null);
    try {
      const result = await deleteProject(pendingDeleteId);
      setPendingDeleteId(null);
      setMembersOpen(false);
      await refresh();
      if (result.nextProjectId) {
        onActiveProjectChange(result.nextProjectId);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete project');
    } finally {
      setSaving(false);
    }
  };

  const handleAddCollaborator = async (
    input: { email?: string; userId?: string },
    role: CollaboratorRole
  ) => {
    if (!activeProject) return;
    setSaving(true);
    try {
      await addProjectCollaborator(activeProject._id, { ...input, role });
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateCollaboratorRole = async (
    collaboratorUserId: string,
    role: CollaboratorRole
  ) => {
    if (!activeProject) return;
    setSaving(true);
    try {
      const { project } = await updateProjectCollaborator(activeProject._id, collaboratorUserId, {
        role,
      });
      replaceProject(project);
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveCollaborator = async (collaboratorUserId: string) => {
    if (!activeProject) return;
    setSaving(true);
    try {
      const result = await removeProjectCollaborator(activeProject._id, collaboratorUserId);
      if (result.project) replaceProject(result.project);
    } finally {
      setSaving(false);
    }
  };

  const isCreating = creatingRoot || Boolean(creatingChildOf);
  const addProjectLabel = creatingRoot ? 'Cancel' : '+ Add project';
  const addSubProjectLabel = creatingChildOf ? 'Cancel' : '+ Add sub project';
  const projectCountLabel = `${projects.length} ${projects.length === 1 ? 'project' : 'projects'}`;

  return (
    <section className="tasks-page">
      {error && <p className="error-banner">{error}</p>}
      {actionError && <p className="error-banner">{actionError}</p>}
      {loading && <p className="muted">Loading…</p>}

      {!loading && (
        <>
          <div className="project-toolbar-wrap floating-bar">
            <div className="context-bar-row context-bar-row-stacked">
              <CurrentProjectLabel
                activeProject={activeProject}
                projects={projects}
                onSelectProject={onActiveProjectChange}
              />
              <div className="context-bar-list-row">
                <button
                  type="button"
                  className={`project-toolbar-collapsed context-bar-tasks-toggle${listExpanded ? ' expanded' : ''}`}
                  aria-expanded={listExpanded}
                  onClick={() => setListExpanded((value) => !value)}
                >
                  <span
                    className={`project-toolbar-chevron${listExpanded ? ' expanded' : ''}`}
                    aria-hidden="true"
                  >
                    ›
                  </span>
                  <span className="project-toolbar-collapsed-label">Projects</span>
                  <span className="project-toolbar-collapsed-meta">({projectCountLabel})</span>
                </button>
                <div className="context-bar-actions">
                  <button
                    type="button"
                    className="primary-button"
                    data-demo-step="add-project"
                    disabled={saving}
                    onClick={() => {
                      if (creatingRoot) {
                        setCreatingRoot(false);
                        return;
                      }
                      setCreatingRoot(true);
                      setCreatingChildOf(null);
                      setNewName('');
                      setNewDescription('');
                      setNewShare(DEFAULT_SHARE_CHOICE);
                    }}
                  >
                    {addProjectLabel}
                  </button>
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!activeProject || saving || !projectCanManageStructure}
                    onClick={() => {
                      if (creatingChildOf) {
                        setCreatingChildOf(null);
                        return;
                      }
                      if (!activeProject) return;
                      setCreatingChildOf(activeProject._id);
                      setCreatingRoot(false);
                      setNewName('');
                      setNewDescription('');
                      setNewShare(DEFAULT_SHARE_CHOICE);
                    }}
                  >
                    {addSubProjectLabel}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className={`tasks-layout${listExpanded ? '' : ' tasks-layout-task-list-collapsed'}`}>
            {listExpanded && (
              <aside className="task-list-panel">
                <div className="project-sections">
                  <ProjectHierarchyTree
                    projects={projects}
                    tree={tree}
                    selectionId={activeProjectId}
                    saving={saving}
                    onSelect={handleSelect}
                    onMove={handleMove}
                    onDelete={handleRequestDelete}
                    onToggleDone={handleToggleProjectDone}
                  />
                </div>
              </aside>
            )}

            {isCreating && (
              <article className="task-detail-panel">
                <h3 className="panel-title">
                  {creatingChildOf ? 'New sub project' : 'New project'}
                </h3>
                <form
                  className="task-form task-detail-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleCreate(creatingChildOf);
                  }}
                >
                  <label className="task-form-field task-form-field-title">
                    <span>Name</span>
                    <input
                      value={newName}
                      onChange={(event) => setNewName(event.target.value)}
                      disabled={saving}
                      autoFocus
                    />
                  </label>
                  <DescriptionSection
                    value={newDescription}
                    onChange={setNewDescription}
                    disabled={saving}
                  />
                  {isLocalMode() ? null : creatingChildOf ? (
                    <p className="muted share-mode-hint">
                      Shared with the same people as the project it sits in.
                    </p>
                  ) : (
                    <ShareModeControl
                      value={newShare}
                      onChange={setNewShare}
                      disabled={saving}
                      onOpenHousehold={onOpenHousehold}
                    />
                  )}
                  <div className="task-form-actions">
                    <button type="submit" className="primary-button" disabled={saving}>
                      Create project
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={saving}
                      onClick={() => {
                        setCreatingRoot(false);
                        setCreatingChildOf(null);
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </article>
            )}

            {!isCreating && activeProject && (
              <article className="task-detail-panel">
                <div className="project-detail-tabs" role="tablist" aria-label="Project views">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'details'}
                    className={`project-detail-tab${detailTab === 'details' ? ' project-detail-tab-active' : ''}`}
                    onClick={() => setDetailTab('details')}
                  >
                    Project details
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'shopping'}
                    className={`project-detail-tab${detailTab === 'shopping' ? ' project-detail-tab-active' : ''}`}
                    onClick={() => setDetailTab('shopping')}
                  >
                    🛒 Shopping
                  </button>
                </div>
                {detailTab === 'shopping' ? (
                  <ProjectShoppingPanel
                    key={activeProject._id}
                    projectId={activeProject._id}
                    refreshKey={externalRefreshKey}
                    onOpenTask={onOpenTask}
                    // Not onProjectsChanged: that refetches the whole page; the panel reloads itself.
                    onChanged={onTasksChanged}
                  />
                ) : (
                <form className="task-form task-detail-form" onSubmit={(event) => event.preventDefault()}>
                  {saveStatus !== 'idle' && (
                    <p
                      className={`task-save-status task-save-status-${saveStatus}`}
                      role="status"
                      aria-live="polite"
                    >
                      {saveStatus === 'saving' && 'Saving…'}
                      {saveStatus === 'saved' && 'Saved'}
                      {saveStatus === 'error' && (saveError ?? 'Save failed')}
                    </p>
                  )}
                  <label className="task-form-field task-form-field-title">
                    <span>Name</span>
                    <input
                      value={detailName}
                      onChange={(event) => updateDetailName(event.target.value)}
                      disabled={saving || !projectCanManageStructure}
                    />
                  </label>
                  <DescriptionSection
                    key={activeProject._id}
                    value={detailDescription}
                    onChange={updateDetailDescription}
                    disabled={saving || !projectCanManageStructure}
                  />

                  {onOpenTask && onAddTask && (
                    <ProjectTasksList
                      projectId={activeProject._id}
                      projects={projects}
                      tasks={tasks}
                      canEdit={projectCanEdit}
                      canToggleDone={Boolean(projectCanEdit || projectCanUpdateStatus)}
                      saving={saving}
                      onOpenTask={onOpenTask}
                      onAddTask={onAddTask}
                      onToggleDone={handleToggleDone}
                    />
                  )}

                  <NotesSection
                    key={`${activeProject._id}-notes`}
                    value={detailNotes}
                    onChange={updateDetailNotes}
                    disabled={saving || !projectCanManageStructure}
                  />

                  <div className="task-form-readonly-field">
                    <span className="task-form-readonly-label">Status</span>
                    <span className="task-form-readonly-value">
                      {STATUS_LABELS[activeProject.status ?? 'todo']}
                    </span>
                  </div>
                  <div className="task-form-readonly-field">
                    <span className="task-form-readonly-label">Progress</span>
                    <span className="task-form-readonly-value">
                      {activeProject.percentComplete ?? 0}%
                    </span>
                  </div>
                  {activeProject.parentId && (
                    <div className="task-form-field">
                      <span>Project split</span>
                      <TaskSplitInput
                        value={detailProgressShare}
                        onChange={(value) => {
                          void handleProgressShareChange(value);
                        }}
                        disabled={saving || !projectCanEdit}
                      />
                    </div>
                  )}

                  <details
                    className="task-form-tracking-section"
                    open={trackingOpen}
                    onToggle={(event) => setTrackingOpen(event.currentTarget.open)}
                  >
                    <summary className="task-form-tracking-summary">
                      <span
                        className={`project-toolbar-chevron${trackingOpen ? ' expanded' : ''}`}
                        aria-hidden="true"
                      >
                        ›
                      </span>
                      Tracking
                    </summary>
                    <div className="task-form-tracking-body">
                      <div className="task-tracking-add-row">
                        <button
                          type="button"
                          className="task-tracking-rate"
                          onClick={() => setRateDialogOpen(true)}
                          disabled={saving}
                        >
                          {projectEffectiveHourlyRate > 0
                            ? `$${formatMoney(projectEffectiveHourlyRate)}/hr`
                            : 'Set rate'}
                        </button>
                      </div>

                      {activeProject.trackingRollup &&
                      activeProject.trackingRollup.totalCost > 0 ? (
                        <div className="task-cost-summary">
                          {preferences.trackExpenses && (
                            <>
                              <div className="task-cost-summary-row">
                                <span>Hours spent</span>
                                <span>{activeProject.trackingRollup.hoursSpent.toFixed(2)}</span>
                              </div>
                              <div className="task-cost-summary-row">
                                <span>Hours remaining</span>
                                <span>{activeProject.trackingRollup.hoursRemaining.toFixed(2)}</span>
                              </div>
                            </>
                          )}
                          <div className="task-cost-summary-row">
                            <span>Materials</span>
                            <span>{formatMoney(activeProject.trackingRollup.materialsTotal)}</span>
                          </div>
                          {projectMaterials && (
                            <>
                              <div className="task-cost-summary-row task-cost-summary-sub">
                                <span>Materials spent</span>
                                <span>{formatMoney(projectMaterials.spent)}</span>
                              </div>
                              <div className="task-cost-summary-row task-cost-summary-sub">
                                <span>Materials to buy</span>
                                <span>{formatMoney(projectMaterials.remaining)}</span>
                              </div>
                            </>
                          )}
                          <div className="task-cost-summary-row">
                            <span>Labor</span>
                            <span>{formatMoney(activeProject.trackingRollup.laborCost)}</span>
                          </div>
                          <div className="task-cost-summary-row task-cost-summary-total">
                            <span>Total</span>
                            <span>{formatMoney(activeProject.trackingRollup.totalCost)}</span>
                          </div>
                        </div>
                      ) : (
                        <p className="muted">No tracking data yet.</p>
                      )}

                      {trackingTree.length > 0 && (
                        <div className="project-tracking-lines">
                          <div className="project-tracking-lines-title">Task breakdown</div>
                          <ExpenseTree
                            nodes={trackingTree}
                            showHours={preferences.trackExpenses}
                            onNavigate={
                              onOpenTask
                                ? (taskId, path) => onOpenTask(taskId, path, activeProject._id)
                                : undefined
                            }
                          />
                        </div>
                      )}
                    </div>
                  </details>

                  <p className="muted project-detail-role">
                    <ProjectRoleIndicator role={activeProject.role} />
                    <span>
                      Role: {activeProject.role}
                      {activeProject.parentId
                        ? ` · Nested under ${projects.find((p) => p._id === activeProject.parentId)?.name ?? 'parent'}`
                        : ' · Root project'}
                    </span>
                  </p>
                  <div className="task-form-actions">
                    {isLocalMode() ? null : <button
                      type="button"
                      className="secondary-button"
                      data-demo-step="project-members"
                      disabled={saving}
                      onClick={() => setMembersOpen(true)}
                    >
                      Members
                    </button>}
                  </div>
                </form>
                )}
              </article>
            )}

            {!isCreating && !activeProject && (
              <article className="task-detail-panel task-detail-panel-empty">
                <p className="muted">Select or create a project to get started.</p>
              </article>
            )}
          </div>
        </>
      )}

      {membersOpen && activeProject && user && (
        <ProjectMembersDialog
          project={activeProject}
          currentUserId={user.id}
          saving={saving}
          onClose={() => setMembersOpen(false)}
          onAdd={handleAddCollaborator}
          onUpdateRole={handleUpdateCollaboratorRole}
          onRemove={handleRemoveCollaborator}
        />
      )}

      {pendingDeleteProject && (
        <ConfirmDialog
          title="Delete project?"
          message={`Delete "${pendingDeleteProject.name}"? Sub-projects move up. Shared tasks are unlinked; tasks only in this project (and its sessions) are deleted.`}
          confirmLabel="Delete project"
          busy={saving}
          onCancel={() => setPendingDeleteId(null)}
          onConfirm={() => void handleDelete()}
        />
      )}

      {rateDialogOpen && activeProject && (
        <HourlyRateDialog
          effectiveRate={projectEffectiveHourlyRate}
          userRate={user?.hourlyRate}
          projectRate={activeProject.hourlyRate}
          canEditProject={projectCanEdit}
          showTaskOverride={false}
          saving={rateSaving}
          onClose={() => setRateDialogOpen(false)}
          onSaveUserRate={async (rate) => {
            setRateSaving(true);
            try {
              await updateProfile({ hourlyRate: rate });
            } finally {
              setRateSaving(false);
            }
          }}
          onSaveProjectRate={async (rate) => {
            setRateSaving(true);
            setActionError(null);
            try {
              const { project } = await updateProject(activeProject._id, { hourlyRate: rate });
              replaceProject(project);
            } catch (err) {
              setActionError(err instanceof Error ? err.message : 'Failed to update project rate');
              throw err;
            } finally {
              setRateSaving(false);
            }
          }}
          onSaveTaskRate={async () => {}}
        />
      )}
    </section>
  );
}
