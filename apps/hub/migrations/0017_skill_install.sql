-- Allow "install": the command's `content` carries the source URL (the machine
-- itself downloads the skill), and is cleared when the command finishes.
ALTER TABLE skill_commands DROP CONSTRAINT IF EXISTS skill_commands_op_check;
ALTER TABLE skill_commands ADD CONSTRAINT skill_commands_op_check CHECK (op IN ('put','delete','get','install'));
