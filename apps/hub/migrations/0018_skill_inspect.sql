-- "inspect": the machine downloads a source and returns the list of skills in
-- it (kept in `content` briefly, like a "get" result).
ALTER TABLE skill_commands DROP CONSTRAINT IF EXISTS skill_commands_op_check;
ALTER TABLE skill_commands ADD CONSTRAINT skill_commands_op_check CHECK (op IN ('put','delete','get','install','inspect'));
