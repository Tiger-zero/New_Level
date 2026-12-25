-- The official image runs this script only on an empty data volume.
\getenv app_user DB_USER
\getenv app_db DB_NAME
\getenv app_password DB_PASSWORD
BEGIN;
CREATE ROLE :"app_user" LOGIN;
ALTER DATABASE :"app_db" OWNER TO :"app_user";
-- Keep the password out of the command line, SQL files and error statements.
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
ALTER ROLE :"app_user" PASSWORD :'app_password';
COMMIT;
