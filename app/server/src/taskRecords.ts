// task_records — the shared task list.
//
// Same model as leave_records / booking_records: the database holds the
// durable copy, the browser's localStorage is only a cache of it. A task
// an admin assigns to a colleague therefore shows up in that colleague's
// browser, and clearing the browser cache does not lose it.
//
// Identity is the numeric id. The seed TASKS[] fixtures keep their
// bundle id (1..10, written at boot with source = 'SEED'); a task
// created in the app gets an id from task_records_id_seq (starts at
// 1000) so it can never collide with a fixture id.

import { getPool } from './db.ts';

export type TaskStatus = 'OPEN' | 'IN_PROGRESS' | 'DONE';
export type TaskPriority = 'HIGH' | 'NORMAL' | 'LOW';

export interface TaskDbRow {
  id: number;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string;
  assignedById: number;
  assigneeId: number;
  progressPercent: number;
  completionNote: string;
  completedAt: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDbInput {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate: string;
  assignedById: number;
  assigneeId: number;
  progressPercent?: number;
  completionNote?: string;
  completedAt?: string | null;
}

const SELECT_COLS = `id, title, description, status, priority, due_date::text,
                     assigned_by_id, assignee_id, progress_percent, completion_note,
                     completed_at::text, source, created_at::text, updated_at::text`;

export async function listTaskRecords(): Promise<TaskDbRow[]> {
  const r = await getPool().query(
    `SELECT ${SELECT_COLS} FROM task_records ORDER BY due_date ASC, id ASC`
  );
  return r.rows.map(rowToTask);
}

export async function getTaskRecord(id: number): Promise<TaskDbRow | null> {
  const r = await getPool().query(`SELECT ${SELECT_COLS} FROM task_records WHERE id = $1 LIMIT 1`, [id]);
  if (r.rowCount === 0) return null;
  return rowToTask(r.rows[0]);
}

/** Create a task. The id comes from task_records_id_seq (starts at 1000)
 *  so every browser addresses the same task by the same number. */
export async function createTaskRecord(input: TaskDbInput): Promise<TaskDbRow> {
  const r = await getPool().query(
    `INSERT INTO task_records
       (id, title, description, status, priority, due_date, assigned_by_id,
        assignee_id, progress_percent, completion_note, completed_at, source)
     VALUES (nextval('task_records_id_seq'::regclass), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'USER')
     RETURNING ${SELECT_COLS}`,
    [
      input.title,
      input.description ?? '',
      input.status ?? 'OPEN',
      input.priority ?? 'NORMAL',
      input.dueDate,
      input.assignedById,
      input.assigneeId,
      input.progressPercent ?? 0,
      input.completionNote ?? '',
      input.completedAt ?? null
    ]
  );
  return rowToTask(r.rows[0]);
}

export async function updateTaskRecord(id: number, input: Partial<TaskDbInput>): Promise<TaskDbRow | null> {
  const sets: string[] = [];
  const vals: any[] = [];
  let i = 1;
  if (input.title !== undefined)          { sets.push(`title = $${i++}`);            vals.push(input.title); }
  if (input.description !== undefined)    { sets.push(`description = $${i++}`);      vals.push(input.description); }
  if (input.status !== undefined)         { sets.push(`status = $${i++}`);           vals.push(input.status); }
  if (input.priority !== undefined)       { sets.push(`priority = $${i++}`);        vals.push(input.priority); }
  if (input.dueDate !== undefined)        { sets.push(`due_date = $${i++}`);         vals.push(input.dueDate); }
  if (input.assignedById !== undefined)   { sets.push(`assigned_by_id = $${i++}`);   vals.push(input.assignedById); }
  if (input.assigneeId !== undefined)     { sets.push(`assignee_id = $${i++}`);      vals.push(input.assigneeId); }
  if (input.progressPercent !== undefined){ sets.push(`progress_percent = $${i++}`); vals.push(input.progressPercent); }
  if (input.completionNote !== undefined) { sets.push(`completion_note = $${i++}`); vals.push(input.completionNote); }
  if (input.completedAt !== undefined)    { sets.push(`completed_at = $${i++}`);     vals.push(input.completedAt); }
  sets.push(`updated_at = NOW()`);
  vals.push(id);
  const r = await getPool().query(
    `UPDATE task_records SET ${sets.join(', ')} WHERE id = $${i} RETURNING ${SELECT_COLS}`,
    vals
  );
  if (r.rowCount === 0) return null;
  return rowToTask(r.rows[0]);
}

export async function deleteTaskRecord(id: number): Promise<boolean> {
  const r = await getPool().query('DELETE FROM task_records WHERE id = $1', [id]);
  return (r.rowCount ?? 0) > 0;
}

// ---------- helpers ----------

function rowToTask(r: any): TaskDbRow {
  return {
    id: Number(r.id),
    title: r.title,
    description: r.description ?? '',
    status: (r.status === 'DONE' ? 'DONE' : r.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN'),
    priority: (r.priority === 'HIGH' ? 'HIGH' : r.priority === 'LOW' ? 'LOW' : 'NORMAL'),
    dueDate: r.due_date,
    assignedById: Number(r.assigned_by_id),
    assigneeId: Number(r.assignee_id),
    progressPercent: Number(r.progress_percent || 0),
    completionNote: r.completion_note ?? '',
    completedAt: r.completed_at ?? null,
    source: r.source ?? 'USER',
    createdAt: r.created_at ?? '',
    updatedAt: r.updated_at ?? ''
  };
}
