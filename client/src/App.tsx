import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from './auth/AuthContext';
import { getAuthPathname, isAuthPath } from './auth/session';
import { getUserPreferences } from './auth/storage';
import { ChangePasswordDialog } from './components/ChangePasswordDialog';
import { McpSettingsDialog } from './components/McpSettingsDialog';
import { HouseholdDialog } from './components/HouseholdDialog';
import { FeedbackDialog } from './components/FeedbackDialog';
import { DemoTourPrompt, useDemoTour } from './components/DemoTour';
import { UserMenu } from './components/UserMenu';
import { AboutPage } from './pages/AboutPage';
import { AgentPage } from './pages/AgentPage';
import { HelpPage } from './pages/HelpPage';
import { LoginPage } from './pages/LoginPage';
import { OAuthConsentPage } from './pages/OAuthConsentPage';
import { OAuthCallbackPage } from './pages/OAuthCallbackPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RegisterPage } from './pages/RegisterPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';
import { TasksPage } from './pages/TasksPage';
import { SearchPage } from './pages/SearchPage';
import { ShoppingPage } from './pages/ShoppingPage';
import { DevicesPage } from './pages/DevicesPage';
import { localSync } from './api/localSync';
import type { Selection } from './components/TaskHierarchyTree';
import { TermsPage } from './pages/TermsPage';
import { VerifyEmailPage } from './pages/VerifyEmailPage';
import { WelcomePage } from './pages/WelcomePage';
import { NotificationBell } from './components/NotificationBell';
import { InviteAcceptPage } from './pages/InviteAcceptPage';
import { checkHealth, listInvites, listProjects } from './api/client';
import { ensureLocalSession, isLocalMode } from './runtime';
import {
  captureInviteTokenFromUrl,
  clearPendingInviteToken,
  getPendingInviteToken,
} from './utils/inviteToken';
import {
  getStoredActiveProjectId,
  setStoredActiveProjectId,
} from './utils/projectTree';
import { getDefaultProject } from './utils/project';
import {
  getAppSessionState,
  mergeAppSessionState,
  resolveStartupView,
  setSessionPersistEnabled,
  type MainView,
} from './utils/appSessionState';
import '../../shared/theme-tokens.css';
import './styles.css';

type View = 'projects' | 'agent' | 'tasks' | 'shopping' | 'search' | 'help' | 'about' | 'devices';

interface SessionRestore {
  tasks?: {
    selection: Selection | null;
    taskListExpanded?: boolean;
  };
  projects?: {
    listExpanded?: boolean;
  };
  agent?: {
    conversationId?: string;
  };
}

function isMainView(value: View): value is MainView {
  return value === 'agent' || value === 'projects' || value === 'tasks';
}

function captureTaskLinkFromUrl(): {
  taskId: string;
  projectId?: string;
  subtaskPath?: string[];
} | null {
  const params = new URLSearchParams(window.location.search);
  const taskId = params.get('taskId');
  if (!taskId) return null;

  const projectId = params.get('projectId') ?? undefined;
  const subtaskPathRaw = params.get('subtaskPath');
  const subtaskPath = subtaskPathRaw ? subtaskPathRaw.split(',').filter(Boolean) : undefined;

  params.delete('taskId');
  params.delete('projectId');
  params.delete('subtaskPath');
  if (params.get('view') === 'tasks') params.delete('view');
  const remaining = params.toString();
  window.history.replaceState(null, '', remaining ? `?${remaining}` : window.location.pathname);

  return { taskId, projectId, subtaskPath };
}

export function App() {
  const { user, loading, mustChangePassword, logout, updateProfile, updatePreferences } = useAuth();
  const [view, setView] = useState<View>('projects');
  const [healthy, setHealthy] = useState<boolean | null>(null);
  const [deploymentReadOnly, setDeploymentReadOnly] = useState(false);
  const [deploymentMessage, setDeploymentMessage] = useState<string | null>(null);
  const [feedbackEnabled, setFeedbackEnabled] = useState(true);
  const [feedbackImagesEnabled, setFeedbackImagesEnabled] = useState(true);
  const [apiVersion, setApiVersion] = useState<string | null>(null);
  const [apiGitSha, setApiGitSha] = useState<string | null>(null);
  const [aiVersion, setAiVersion] = useState<string | null>(null);
  const [tasksVersion, setTasksVersion] = useState(0);
  const [projectsVersion, setProjectsVersion] = useState(0);
  const [shellRefreshKey, setShellRefreshKey] = useState(0);
  const [suggestedProjectName, setSuggestedProjectName] = useState('');
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(() =>
    getStoredActiveProjectId()
  );
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const [pendingTaskSelection, setPendingTaskSelection] = useState<Selection | null>(null);
  const [pendingCreateForProjectId, setPendingCreateForProjectId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [mcpSettingsOpen, setMcpSettingsOpen] = useState(false);
  const [householdOpen, setHouseholdOpen] = useState(false);
  const [feedbackDialogOpen, setFeedbackDialogOpen] = useState(false);
  const [demoPrompt, setDemoPrompt] = useState<string | null>(null);
  const [demoPromptGeneration, setDemoPromptGeneration] = useState(0);
  const [showTourPrompt, setShowTourPrompt] = useState(false);
  const tourPromptCheckedRef = useRef(false);
  const userMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const previousViewRef = useRef<View>('projects');
  const viewRef = useRef(view);
  viewRef.current = view;
  const [pendingInviteCount, setPendingInviteCount] = useState(0);
  const [inviteAcceptToken, setInviteAcceptToken] = useState<string | null>(() =>
    captureInviteTokenFromUrl()
  );
  const defaultViewSetRef = useRef(false);
  const taskLinkCapturedRef = useRef(false);
  const [sessionRestore, setSessionRestore] = useState<SessionRestore | null>(null);
  const [agentWorking, setAgentWorking] = useState(false);
  const [newProjectRequest, setNewProjectRequest] = useState(0);
  const [pairRequest, setPairRequest] = useState(0);

  const preferences = getUserPreferences(user);
  // The Mac app runs offline with no account: hide what needs a server, a network or
  // other people (agent, invites and notifications, feedback, MCP, passwords, sign-out).
  const local = isLocalMode();

  const setAppView = useCallback((next: View) => {
    setView(next);
    if (isMainView(next)) {
      mergeAppSessionState({ view: next });
    }
  }, []);

  const handleSessionRestoreConsumed = useCallback(() => {
    setSessionRestore(null);
  }, []);

  const refreshPendingInvites = useCallback(() => {
    if (local) return;
    listInvites('pending')
      .then(({ invites }) => setPendingInviteCount(invites.length))
      .catch(() => {
        // optional shell chrome
      });
  }, [local]);

  const handleTourComplete = useCallback(async () => {
    setShowTourPrompt(false);
    setDemoPrompt(null);
    await updatePreferences({ completedDemoTour: true });
  }, [updatePreferences]);

  const { startTour } = useDemoTour({
    setView: setAppView,
    onSetDemoPrompt: (prompt) => {
      setDemoPrompt(prompt);
      if (prompt) {
        setDemoPromptGeneration((value) => value + 1);
      }
    },
    onComplete: () => {
      void handleTourComplete();
    },
    autoApproveProposals: preferences.autoApproveProposals,
    onPrepareStep: async (stepId) => {
      if (stepId === 'share-members') {
        setAppView('projects');
        const { projects } = await listProjects();
        if (projects.length > 0) {
          const next = projects[0]!;
          setActiveProjectId(next._id);
        }
      }
    },
  });

  const handleStartTour = useCallback(() => {
    setShowTourPrompt(false);
    void startTour();
  }, [startTour]);

  const handleDismissTourPrompt = useCallback(() => {
    setShowTourPrompt(false);
    void updatePreferences({ completedDemoTour: true });
  }, [updatePreferences]);

  const setActiveProjectId = useCallback((projectId: string | null) => {
    setActiveProjectIdState(projectId);
    setStoredActiveProjectId(projectId);
  }, []);

  const openTaskFromShell = useCallback(
    (taskId: string, projectId?: string, subtaskPath?: string[]) => {
      if (projectId) {
        setActiveProjectId(projectId);
      }
      setPendingTaskSelection(
        subtaskPath && subtaskPath.length > 0
          ? { kind: 'subtask', taskId, path: subtaskPath }
          : { kind: 'task', taskId }
      );
      setAppView('tasks');
    },
    [setActiveProjectId, setAppView]
  );

  const refreshHealth = useCallback(() => {
    setHealthy(null);
    checkHealth()
      .then((result) => {
        setHealthy(true);
        if (result.version) setApiVersion(result.version);
        setApiGitSha(result.gitSha ?? null);
        setAiVersion(result.aiVersion ?? null);
        setDeploymentReadOnly(result.deployment?.readOnly === true);
        setDeploymentMessage(result.deployment?.readOnly ? result.deployment.message : null);
        setFeedbackEnabled(result.features?.feedback !== false);
        setFeedbackImagesEnabled(result.features?.feedbackImages !== false);
      })
      .catch(() => {
        setHealthy(false);
        setDeploymentReadOnly(false);
        setDeploymentMessage(null);
        setFeedbackEnabled(true);
        setFeedbackImagesEnabled(true);
      });
  }, []);

  useEffect(() => {
    refreshHealth();
  }, [refreshHealth]);

  useEffect(() => {
    const token = captureInviteTokenFromUrl();
    if (token) {
      setInviteAcceptToken(token);
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    const pending = getPendingInviteToken();
    if (pending) {
      setInviteAcceptToken(pending);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    refreshPendingInvites();
  }, [user, projectsVersion, refreshPendingInvites]);

  useEffect(() => {
    if (!user || taskLinkCapturedRef.current) return;
    const link = captureTaskLinkFromUrl();
    if (!link) return;
    taskLinkCapturedRef.current = true;
    openTaskFromShell(link.taskId, link.projectId, link.subtaskPath);
  }, [user, openTaskFromShell]);

  useEffect(() => {
    if (!user) return;
    const pathname = getAuthPathname();
    // OAuth consent must stay on this page so the user can approve and return to the MCP client.
    if (pathname === '/oauth/consent') return;
    if (isAuthPath(pathname)) {
      window.history.replaceState(null, '', '/');
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      defaultViewSetRef.current = false;
      setSessionPersistEnabled(false);
      setSessionRestore(null);
      return;
    }
    if (defaultViewSetRef.current) return;

    const prefs = getUserPreferences(user);
    const session = getAppSessionState();
    const resolvedView = resolveStartupView(prefs.startupView, session);
    const startupView = local && resolvedView === 'agent' ? 'projects' : resolvedView;

    defaultViewSetRef.current = true;
    setView(startupView);

    if (prefs.startupView === 'last' && session) {
      setSessionRestore({
        tasks: session.tasks,
        projects: session.projects,
        agent: session.agent,
      });
    } else {
      setSessionRestore(null);
    }

    setSessionPersistEnabled(true);
  }, [user]);

  useEffect(() => {
    if (!user) {
      tourPromptCheckedRef.current = false;
      setShowTourPrompt(false);
      return;
    }
    if (!defaultViewSetRef.current || tourPromptCheckedRef.current) return;
    tourPromptCheckedRef.current = true;
    // The tour is driven through the AI agent, which a local device does not have.
    if (!local && !getUserPreferences(user).completedDemoTour) {
      setShowTourPrompt(true);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    // Reads activeProjectId via the ref, not as a dep — this effect's job is
    // "does the active project still exist in the list", which only needs
    // re-checking when the list itself changes (mount, projectsVersion,
    // tasksVersion), not on every project selection click.
    listProjects()
      .then(({ projects }) => {
        if (projects.length === 0) {
          setActiveProjectId(null);
          return;
        }
        const current = activeProjectIdRef.current;
        const matched = current ? projects.find((project) => project._id === current) : undefined;
        const next = matched ?? getDefaultProject(projects) ?? projects[0]!;
        if (next._id !== current) {
          setActiveProjectId(next._id);
        }
      })
      .catch(() => {
        // project list is optional for shell chrome
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, setActiveProjectId, projectsVersion, tasksVersion]);

  const apiStatusLabel =
    healthy == null ? 'Checking API…' : healthy ? 'API connected' : 'API offline';

  const handleTasksChanged = useCallback(() => {
    setTasksVersion((version) => version + 1);
  }, []);

  const handleProjectsChanged = useCallback(() => {
    setProjectsVersion((version) => version + 1);
  }, []);

  const handleShellRefresh = useCallback(() => {
    refreshHealth();
    setTasksVersion((version) => version + 1);
    setProjectsVersion((version) => version + 1);
    setShellRefreshKey((version) => version + 1);
  }, [refreshHealth]);

  useEffect(() => {
    if (!user) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        if (searchQuery.trim()) {
          setView('search');
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user, searchQuery]);

  // Device sync (Mac app): when another device's changes are applied here, reload the
  // task and project views. A long poll on the backend's revision counter: it answers as
  // soon as a sync applied something (or after 25 s with nothing). When the device's owner
  // changed (it signed in, or adopted a paired device's account) the session is renewed.
  useEffect(() => {
    if (!user || !local) return;
    const controller = new AbortController();
    let stopped = false;
    void (async () => {
      let revision: number | undefined;
      let ownerRevision: number | undefined;
      while (!stopped) {
        try {
          const next = await localSync.revision(revision, revision === undefined ? 0 : 25_000, controller.signal);
          if (ownerRevision !== undefined && next.ownerRevision !== ownerRevision) {
            await ensureLocalSession();
            window.location.reload();
            return;
          }
          if (revision !== undefined && next.revision !== revision) {
            setTasksVersion((v) => v + 1);
            setProjectsVersion((v) => v + 1);
          }
          revision = next.revision;
          ownerRevision = next.ownerRevision;
        } catch {
          if (stopped) return;
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    })();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [user, local]);

  // Menu commands from the Mac app (File > New Task, Find, ...). The bridge turns the
  // native message into a `qtask:command` event; on the web nothing ever dispatches it.
  useEffect(() => {
    if (!user) return;
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === 'new-task') {
        const projectId = activeProjectIdRef.current;
        if (projectId) {
          setPendingCreateForProjectId(projectId);
          setAppView('tasks');
        } else {
          setAppView('projects');
        }
      } else if (command === 'new-project') {
        setAppView('projects');
        setNewProjectRequest((n) => n + 1);
      } else if (command === 'find') {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (command === 'view-projects') {
        setAppView('projects');
      } else if (command === 'view-tasks') {
        setAppView('tasks');
      } else if (command === 'view-devices' && local) {
        setAppView('devices');
      } else if (command === 'pair-device' && local) {
        setAppView('devices');
        setPairRequest((n) => n + 1);
      } else if (command === 'sync-now' && local) {
        void localSync.syncNow().catch(() => undefined);
      }
    };
    window.addEventListener('qtask:command', onCommand);
    return () => window.removeEventListener('qtask:command', onCommand);
  }, [user, setAppView, local]);

  if (loading) {
    return (
      <div className="auth-page">
        <p className="muted">Loading…</p>
      </div>
    );
  }

  const pathname = getAuthPathname();
  if (pathname === '/terms') {
    return <TermsPage />;
  }
  if (pathname === '/privacy') {
    return <PrivacyPage />;
  }

  if (!user) {
    if (pathname === '/oauth/consent') {
      const returnTo = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(
        null,
        '',
        `/login?returnTo=${encodeURIComponent(returnTo)}`
      );
      return <LoginPage />;
    }
    if (pathname === '/verify-email') {
      return <VerifyEmailPage />;
    }
    if (pathname === '/reset-password') {
      return <ResetPasswordPage />;
    }
    if (pathname === '/login') {
      return <LoginPage />;
    }
    if (pathname === '/auth/oauth/callback') {
      return <OAuthCallbackPage />;
    }
    if (pathname === '/register') {
      return <RegisterPage />;
    }
    if (pathname === '/invites/accept') {
      const token = inviteAcceptToken ?? getPendingInviteToken();
      if (token) {
        return (
          <InviteAcceptPage
            token={token}
            authenticated={false}
            onAccepted={() => {}}
            onBack={() => {
              window.history.replaceState(null, '', '/');
            }}
          />
        );
      }
    }
    return <WelcomePage />;
  }

  if (mustChangePassword) {
    return (
      <div className="auth-page">
        <ChangePasswordDialog forced />
      </div>
    );
  }

  if (pathname === '/oauth/consent') {
    return <OAuthConsentPage />;
  }

  if (inviteAcceptToken) {
    return (
      <InviteAcceptPage
        token={inviteAcceptToken}
        onAccepted={(projectId) => {
          clearPendingInviteToken();
          setActiveProjectId(projectId);
          setInviteAcceptToken(null);
          window.history.replaceState(null, '', '/');
          setAppView('projects');
          handleProjectsChanged();
          refreshPendingInvites();
        }}
        onBack={() => {
          clearPendingInviteToken();
          setInviteAcceptToken(null);
          window.history.replaceState(null, '', '/');
        }}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="app-header floating-bar">
        <div className="header-row header-row-top">
          <div className="header-title-group">
            <h1>QTask</h1>
            <button
              type="button"
              className={`api-status-dot ${healthy === true ? 'ok' : healthy === false ? 'bad' : 'checking'}`}
              title={apiStatusLabel}
              aria-label={apiStatusLabel}
              onClick={() => refreshHealth()}
            />
          </div>
        </div>

        <div className="header-row header-row-search">
          <div className="header-search-group">
            <button
              type="button"
              className="header-refresh-button"
              title="Refresh data and API status"
              aria-label="Refresh data and API status"
              onClick={handleShellRefresh}
            >
              <svg
                className="header-refresh-icon"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
            <input
              ref={searchInputRef}
              type="search"
              className="header-search-input"
              data-demo-step="header-search"
              value={searchQuery}
              onChange={(event) => {
                const value = event.target.value;
                setSearchQuery(value);
                if (value.trim()) {
                  if (viewRef.current !== 'search') {
                    previousViewRef.current = viewRef.current;
                  }
                  setView('search');
                } else if (viewRef.current === 'search') {
                  setView(previousViewRef.current);
                }
              }}
              placeholder="Search projects and tasks, try task title, project name or step"
              aria-label="Search projects and tasks"
              title="Search (⌘K)"
              autoComplete="off"
            />
          </div>
          <div className="header-user">
            {local ? null : (
              <NotificationBell
                onInvitesChanged={() => {
                  refreshPendingInvites();
                  handleProjectsChanged();
                }}
                onOpenTask={openTaskFromShell}
              />
            )}
            <button
              ref={userMenuTriggerRef}
              type="button"
              className="user-menu-trigger"
              data-demo-step="user-menu"
              aria-expanded={userMenuOpen}
              aria-haspopup="menu"
              onClick={() => setUserMenuOpen((open) => !open)}
            >
              {user.displayName ?? user.email}
              <span className="user-menu-chevron" aria-hidden="true">
                ▾
              </span>
            </button>
            {userMenuOpen && (
              <UserMenu
                user={user}
                anchorRef={userMenuTriggerRef}
                onChangePassword={() => setChangePasswordOpen(true)}
                onOpenMcpSettings={() => setMcpSettingsOpen(true)}
                onOpenHousehold={() => setHouseholdOpen(true)}
                onOpenHelp={() => setView('help')}
                onStartTour={local ? undefined : handleStartTour}
                onOpenFeedback={() => {
                  setFeedbackDialogOpen(true);
                  setUserMenuOpen(false);
                }}
                feedbackEnabled={feedbackEnabled && !local}
                onOpenAbout={() => setView('about')}
                onUpdateDisplayName={(displayName) => updateProfile({ displayName })}
                onUpdatePreferences={updatePreferences}
                onSignOut={logout}
                onClose={() => setUserMenuOpen(false)}
              />
            )}
          </div>
        </div>

        <div className="header-row header-row-bottom">
          <p className="header-tagline muted">
            {local ? 'Works offline · your tasks live on this Mac and your paired devices' : 'AI-native task management · MCP server'}
          </p>
          <nav className="header-views-nav" aria-label="Views" data-demo-step="header-views">
            <span className="header-views-label">Views</span>
            {local ? null : (
              <button
                type="button"
                className={`${view === 'agent' ? 'nav-active' : ''}${agentWorking ? ' nav-working' : ''}`}
                onClick={() => setAppView('agent')}
              >
                Agent{agentWorking ? '…' : ''}
              </button>
            )}
            <button
              type="button"
              className={view === 'projects' ? 'nav-active' : ''}
              onClick={() => setAppView('projects')}
            >
              Projects
            </button>
            <button
              type="button"
              className={view === 'tasks' ? 'nav-active' : ''}
              onClick={() => setAppView('tasks')}
            >
              Tasks
            </button>
            <button
              type="button"
              className={view === 'shopping' ? 'nav-active' : ''}
              onClick={() => setAppView('shopping')}
            >
              Shopping
            </button>
            {local ? (
              <button
                type="button"
                className={view === 'devices' ? 'nav-active' : ''}
                onClick={() => setAppView('devices')}
              >
                Devices
              </button>
            ) : null}
          </nav>
        </div>
      </header>

      {pendingInviteCount > 0 ? (
        <div className="invite-banner" role="status">
          You have {pendingInviteCount} pending project invite{pendingInviteCount === 1 ? '' : 's'}.
          Open notifications to accept or decline.
        </div>
      ) : null}

      {deploymentReadOnly && deploymentMessage ? (
        <div className="warning-banner deployment-banner" role="status">
          {deploymentMessage}
        </div>
      ) : null}

      <main>
        {local ? null : (
        <div className={view === 'agent' ? 'view-panel' : 'view-panel view-panel--hidden'}>
          <AgentPage
            editsDisabled={deploymentReadOnly}
            activeProjectId={activeProjectId}
            onActiveProjectChange={setActiveProjectId}
            onTasksChanged={handleTasksChanged}
            onProjectsChanged={handleProjectsChanged}
            onProjectSuggested={setSuggestedProjectName}
            onOpenTask={(taskId, projectId) => {
              if (projectId) setActiveProjectId(projectId);
              setPendingTaskSelection({ kind: 'task', taskId });
              setAppView('tasks');
            }}
            onOpenProject={(projectId) => {
              setActiveProjectId(projectId);
              setAppView('projects');
            }}
            onNeedProject={() => setAppView('projects')}
            externalRefreshKey={shellRefreshKey}
            projectsRefreshKey={projectsVersion}
            demoPrompt={demoPrompt}
            onDemoPromptConsumed={() => setDemoPrompt(null)}
            demoPromptGeneration={demoPromptGeneration}
            restoredConversationId={sessionRestore?.agent?.conversationId}
            onSessionRestoreConsumed={sessionRestore ? handleSessionRestoreConsumed : undefined}
            isActive={view === 'agent'}
            onAgentWorkingChange={setAgentWorking}
          />
        </div>
        )}
        {view === 'projects' ? (
          <ProjectsPage
            editsDisabled={deploymentReadOnly}
            activeProjectId={activeProjectId}
            onActiveProjectChange={(projectId) => {
              setActiveProjectId(projectId);
              handleProjectsChanged();
            }}
            onOpenTask={(taskId, path, projectId) => {
              setActiveProjectId(projectId);
              setPendingTaskSelection(
                path.length === 0
                  ? { kind: 'task', taskId }
                  : { kind: 'subtask', taskId, path }
              );
              setAppView('tasks');
            }}
            onAddTask={(projectId) => {
              setActiveProjectId(projectId);
              setPendingCreateForProjectId(projectId);
              setAppView('tasks');
            }}
            onTasksChanged={handleTasksChanged}
            onProjectsChanged={handleProjectsChanged}
            externalRefreshKey={projectsVersion}
            newProjectRequest={newProjectRequest}
            onOpenHousehold={() => setHouseholdOpen(true)}
            restoredListExpanded={sessionRestore?.projects?.listExpanded}
            onSessionRestoreConsumed={sessionRestore ? handleSessionRestoreConsumed : undefined}
          />
        ) : view === 'shopping' ? (
          <ShoppingPage
            refreshKey={tasksVersion}
            onOpenTask={(taskId, path, projectId) => {
              if (projectId) setActiveProjectId(projectId);
              setPendingTaskSelection(
                path.length === 0 ? { kind: 'task', taskId } : { kind: 'subtask', taskId, path }
              );
              setAppView('tasks');
            }}
          />
        ) : view === 'search' ? (
          <SearchPage
            query={searchQuery}
            refreshKey={shellRefreshKey}
            onOpenProject={(projectId) => {
              setActiveProjectId(projectId);
              setAppView('projects');
            }}
            onOpenTask={(taskId) => {
              setPendingTaskSelection({ kind: 'task', taskId });
              setAppView('tasks');
            }}
          />
        ) : view === 'help' ? (
          <HelpPage
            onBack={() => setAppView('projects')}
            onStartTour={local ? undefined : handleStartTour}
            onOpenFeedback={feedbackEnabled && !local ? () => setFeedbackDialogOpen(true) : undefined}
            feedbackEnabled={feedbackEnabled && !local}
          />
        ) : view === 'about' ? (
          <AboutPage
            apiVersion={apiVersion}
            apiGitSha={apiGitSha}
            aiVersion={aiVersion}
            onBack={() => setAppView('projects')}
          />
        ) : view === 'devices' && local ? (
          <DevicesPage pairRequest={pairRequest} onBack={() => setAppView('projects')} />
        ) : view === 'tasks' ? (
          <TasksPage
            editsDisabled={deploymentReadOnly}
            activeProjectId={activeProjectId}
            onActiveProjectChange={setActiveProjectId}
            externalRefreshKey={tasksVersion}
            suggestedProjectName={suggestedProjectName}
            onNeedProject={() => setAppView('projects')}
            pendingSelection={pendingTaskSelection}
            onPendingSelectionApplied={() => setPendingTaskSelection(null)}
            pendingCreateForProjectId={pendingCreateForProjectId}
            onPendingCreateApplied={() => setPendingCreateForProjectId(null)}
            restoredSelection={sessionRestore?.tasks?.selection ?? undefined}
            restoredTaskListExpanded={sessionRestore?.tasks?.taskListExpanded}
            onSessionRestoreConsumed={sessionRestore ? handleSessionRestoreConsumed : undefined}
          />
        ) : null}
      </main>

      {changePasswordOpen && <ChangePasswordDialog onClose={() => setChangePasswordOpen(false)} />}
      {mcpSettingsOpen && <McpSettingsDialog onClose={() => setMcpSettingsOpen(false)} />}
      {householdOpen && <HouseholdDialog onClose={() => setHouseholdOpen(false)} onChanged={handleProjectsChanged} />}
      {feedbackDialogOpen ? (
        <FeedbackDialog
          onClose={() => setFeedbackDialogOpen(false)}
          disabled={deploymentReadOnly}
          contextUrl={window.location.href}
          imagesEnabled={feedbackImagesEnabled}
        />
      ) : null}
      {showTourPrompt ? (
        <DemoTourPrompt onStart={handleStartTour} onDismiss={handleDismissTourPrompt} />
      ) : null}
    </div>
  );
}
