import { useQuery } from '@tanstack/react-query';
import type { Project } from '@qtask/shared';
import { listProjects } from '../api/client';

/** What the user may do with a task's photos, from their role in its project (owner = everything). */
export function usePhotoAccess(task: { projectId?: string | null; projectIds?: string[] } | undefined) {
  const { data: projects } = useQuery({ queryKey: ['projects'], queryFn: listProjects });
  const projectId = task?.projectId ?? task?.projectIds?.[0];
  const project: Project | undefined = projects?.find((p) => p._id === projectId);
  if (!task) return { canEdit: false, canUpdateStatus: false };
  if (!projectId) return { canEdit: true, canUpdateStatus: true };
  return { canEdit: Boolean(project?.canEdit), canUpdateStatus: Boolean(project?.canUpdateStatus) };
}
