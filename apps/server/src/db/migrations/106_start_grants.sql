-- The start lease (ADR 0048): each leave Cortex gave a machine to start a task's work, by the task's fence count then and
-- when Cortex answered. A task moved off the machine waits to start anywhere else until that leave ran out or the
-- machine answered its give-up. No foreign keys: a grant outlives the machine (removed) and the task, as the leave
-- outlives them there.
CREATE TABLE start_grants (
  task_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  machine_name TEXT NOT NULL,
  fence INTEGER NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (task_id, machine_id)
);
