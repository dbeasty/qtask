export const MCP_READ_TOOLS = new Set([
  'find_tasks',
  'get_task',
  'get_workload',
  'get_project',
  'summarize_project',
  'list_projects',
  'get_project_tracking',
  'get_shopping_list',
  'where_is',
]);

export const MCP_WRITE_TOOLS = new Set([
  'create_task',
  'update_task',
  'update_project',
  'create_project',
  'assign_task',
  'share_project',
  'share_task',
  'add_task_link',
  'add_comment',
  'add_shopping_items',
  'update_shopping_item',
  'plan_materials',
  'read_photo',
]);

export const MCP_SESSION_TOOLS = new Set([
  'set_active_project',
  'list_pending_proposals',
  'approve_proposal',
  'reject_proposal',
]);

export const MCP_INTERNAL_TOOLS = new Set([...MCP_SESSION_TOOLS]);

export function isReadOnlyMode(): boolean {
  return process.env.READ_ONLY_MODE === 'true';
}
