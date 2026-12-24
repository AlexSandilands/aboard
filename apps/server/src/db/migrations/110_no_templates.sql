-- Task templates are gone: a recurring rule has its own text since 109, and a task made from a template kept its copy.
-- The "created" lines of the Logbook still name the template.
ALTER TABLE tasks DROP COLUMN template_id;
DROP TABLE task_templates;
