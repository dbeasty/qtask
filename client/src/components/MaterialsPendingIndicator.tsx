import type { Subtask, Task } from '../types';
import { materialsPending } from '../utils/shopping';

/**
 * Small "materials pending" badge (docs/Shopping_Plan.md §5.3 readiness): warns that a task or
 * subtask still has things to buy. Warn only — it never blocks. Shopping lists show their own
 * progress, and finished work has nothing left to warn about.
 */
export function MaterialsPendingIndicator({ node }: { node: Task | Subtask }) {
  if ((node as Task).kind === 'shopping' || node.status === 'done') return null;
  const { needed, total } = materialsPending(node);
  if (needed === 0) return null;
  return (
    <span
      className="materials-pending-indicator"
      title={`${needed} of ${total} materials still to buy`}
      aria-label={`${needed} of ${total} materials still to buy`}
    >
      🛒 {needed}
    </span>
  );
}
