CREATE ROLE migrator LOGIN PASSWORD 'pw';
COMMENT ON ROLE migrator IS 'ALTER ROLE migrator SUPERUSER was refused by ops';
