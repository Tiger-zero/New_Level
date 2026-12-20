-- Only the official initdb path executes this file, once per empty data volume.
CREATE ROLE longdoc LOGIN;
SELECT format('ALTER ROLE longdoc PASSWORD %L', pg_read_file('/run/doc-auth/db-password')) \gexec
ALTER DATABASE longdoc OWNER TO longdoc;
