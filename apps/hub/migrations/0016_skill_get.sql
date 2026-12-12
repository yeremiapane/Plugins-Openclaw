-- Allow a read operation ("get") whose result (the SKILL.md body) is kept in
-- `content` only briefly and is cleared by the next queue sweep.
ALTER TABLE skill_commands DROP CONSTRAINT IF EXISTS skill_commands_op_check;
ALTER TABLE skill_commands ADD CONSTRAINT skill_commands_op_check CHECK (op IN ('put','delete','get'));
