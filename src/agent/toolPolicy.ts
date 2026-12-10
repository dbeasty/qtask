import { toolDefinitions } from './tools.js';

const WRITE_TOOLS = new Set([
  'create_task',
  'update_task',
  'create_project',
  'update_project',
  'assign_task',
  'share_project',
  'share_task',
  'add_task_link',
  // Shopping (docs/Shopping_Plan.md §6): per-item writes, approved like any other write.
  // plan_materials in particular must never write before the user has seen the estimates.
  'add_shopping_items',
  'update_shopping_item',
  'plan_materials',
  // Vision proposals (§5.7): reading a private photo with the model needs the user's OK, and its
  // result is only a proposal — applying it goes through the write tools above, approved again.
  'read_photo',
]);

const STAGED_CREATE_TOOLS = new Set(['create_task', 'create_project']);

export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name);
}

export function isStagedCreateTool(name: string): boolean {
  return STAGED_CREATE_TOOLS.has(name);
}

// Derived from toolDefinitions rather than hand-maintained, so this list
// can't silently drift out of sync with the tools the agent actually has
// (a stale list here made parseTextToolCall.ts reject valid calls to any
// tool added after the list was last updated).
export const KNOWN_TOOL_NAMES = toolDefinitions.map((tool) => tool.name);
