// Task API client — writes to /api/tasks and reads the rows back.
//
// The database is the durable copy of the task list: a task an admin
// assigns to a colleague shows up in that colleague's browser, and
// clearing the browser cache does not lose it. The server owns the
// numeric id (task_records.id, from a sequence that starts at 1000), so
// every browser addresses the same task by the same number.
//
// The write helpers swallow errors so a network blip never blocks a
// save — the browser-side record is already saved by then.
import { jsonFetch } from './fetch';
import type { Task, TaskPriority, TaskStatus } from '../types';

export const TaskMirror = {
  /** Create a task and return the id the server assigned (null when the
   *  write failed — the caller then keeps its browser-local id). */
  async create(t: Omit<Task, 'id'> & { id?: number }): Promise<number | null> {
    try {
      const r = await jsonFetch<{ ok: boolean; id?: number }>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: t.title,
          description: t.description || '',
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
          assignedById: t.assignedById,
          assigneeId: t.assigneeId,
          progressPercent: t.progressPercent ?? 0,
          completionNote: t.completionNote || '',
          completedAt: t.completedAt ?? null
        })
      });
      return Number.isFinite(Number(r?.id)) ? Number(r.id) : null;
    } catch {
      return null;
    }
  },

  /** Update an existing task row. */
  async update(id: number, t: Partial<Task>): Promise<void> {
    try {
      await jsonFetch(`/api/tasks/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          title: t.title,
          description: t.description,
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
          assignedById: t.assignedById,
          assigneeId: t.assigneeId,
          progressPercent: t.progressPercent,
          completionNote: t.completionNote,
          completedAt: t.completedAt ?? null
        })
      });
    } catch {
      // Best-effort.
    }
  },

  /** Read every task back from the database. */
  async fetchAll(): Promise<Task[]> {
    const r = await jsonFetch<{ records: ServerTaskRow[] }>('/api/tasks');
    return r.records.map(rowToTask);
  }
};

/** The server sends the task row with camelCase keys (see
 *  server/src/taskRecords.ts rowToTask). The snake_case names are kept
 *  as a fallback so a row that comes straight off the SQL layer still
 *  maps — a missing assignee used to come back as null, which made
 *  every assigned task invisible in the assignee's list. */
function rowToTask(row: ServerTaskRow): Task {
  const assigneeId = row.assigneeId ?? row.assignee_id;
  const assignedById = row.assignedById ?? row.assigned_by_id;
  return {
    id: Number(row.id),
    title: row.title,
    description: row.description || '',
    status: (row.status === 'DONE' ? 'DONE' : row.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN') as TaskStatus,
    priority: (row.priority === 'HIGH' ? 'HIGH' : row.priority === 'LOW' ? 'LOW' : 'NORMAL') as TaskPriority,
    dueDate: row.dueDate ?? row.due_date ?? '',
    assignedById: Number(assignedById ?? 0),
    assigneeId: Number(assigneeId ?? 0),
    progressPercent: Number(row.progressPercent ?? row.progress_percent ?? 0),
    completionNote: row.completionNote ?? row.completion_note ?? '',
    completedAt: row.completedAt ?? row.completed_at ?? null,
    createdAt: row.createdAt ?? row.created_at ?? undefined
  };
}

interface ServerTaskRow {
  id: number;
  title: string;
  description: string;
  status: string;
  priority: string;
  dueDate?: string;
  due_date?: string;
  assignedById?: number;
  assigned_by_id?: number;
  assigneeId?: number;
  assignee_id?: number;
  progressPercent?: number;
  progress_percent?: number;
  completionNote?: string;
  completion_note?: string;
  completedAt?: string | null;
  completed_at?: string | null;
  createdAt?: string;
  created_at?: string;
}
