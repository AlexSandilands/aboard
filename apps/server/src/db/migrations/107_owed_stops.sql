-- The start lease (ADR 0048): each stop of a task sent to a machine, by the stop's fence count, until the machine has
-- kept it (it answered the stop, or took it in the batch it is told as it connects). Kept by itself, not worked out
-- from the task's hold or its runs: a run that ended here while its machine was away still left that machine owed the
-- stop. No foreign keys: the stop is owed to the machine whatever becomes of the task, and a removed machine is told
-- nothing more.
CREATE TABLE owed_stops (
  task_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  below INTEGER NOT NULL,
  PRIMARY KEY (task_id, machine_id)
);
