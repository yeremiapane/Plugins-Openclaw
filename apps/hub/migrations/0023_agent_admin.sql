-- "agent-add" / "agent-update" / "agent-delete": add, rename and delete an agent of the local gateway
ALTER TABLE skill_commands DROP CONSTRAINT IF EXISTS skill_commands_op_check;
ALTER TABLE skill_commands ADD CONSTRAINT skill_commands_op_check CHECK (op IN ('put','delete','get','install','inspect','config-get','config-put','config-models','config-raw-get','config-raw-put','secret-key','model-install','model-login','agent-add','agent-update','agent-delete'));
