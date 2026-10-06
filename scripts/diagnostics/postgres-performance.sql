-- =============================================================================
-- BullMQ Notification System — PostgreSQL Performance Diagnostic Suite
-- Compatible with PostgreSQL 16 (and Alpine Docker Compose deployment)
--
-- USAGE (via PowerShell from project root):
--   docker compose exec postgres psql -U notification_app -d notification_production -f /scripts/postgres-performance.sql
-- Or run any section interactively:
--   docker compose exec postgres psql -U notification_app -d notification_production -c "<QUERY>"
-- =============================================================================

\echo '========================================================================'
\echo ' 1. ACTIVE SESSIONS & WAIT EVENTS (Excluding this diagnostic session)'
\echo '========================================================================'

SELECT
    pid,
    usename,
    state,
    wait_event_type,
    wait_event,
    ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::numeric, 2) AS xact_duration_sec,
    ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - state_change))::numeric, 2) AS state_age_sec,
    LEFT(query, 80) AS query_preview
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY xact_duration_sec DESC NULLS LAST;

\echo '========================================================================'
\echo ' 2. IDLE IN TRANSACTION CONNECTIONS (Investigating potential leak/holds)'
\echo ' Note: Sub-second durations are normal during high concurrent pipelining.'
\echo ' Only investigate sessions held idle for several seconds.'
\echo '========================================================================'

SELECT
    pid,
    usename,
    client_addr,
    wait_event_type,
    wait_event,
    ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - state_change))::numeric, 3) AS idle_duration_sec,
    LEFT(query, 100) AS last_query
FROM pg_stat_activity
WHERE datname = current_database()
  AND state = 'idle in transaction'
  AND pid <> pg_backend_pid()
ORDER BY state_change ASC;

\echo '========================================================================'
\echo ' 3. LOCK WAITS & BLOCKING SESSIONS (If any requests are blocked)'
\echo '========================================================================'

SELECT
    blocked_locks.pid     AS blocked_pid,
    blocked_activity.usename  AS blocked_user,
    blocking_locks.pid    AS blocking_pid,
    blocking_activity.usename AS blocking_user,
    blocked_activity.query    AS blocked_statement,
    blocking_activity.query   AS current_statement_in_blocking_process
FROM  pg_catalog.pg_locks         blocked_locks
JOIN pg_catalog.pg_stat_activity blocked_activity ON blocked_activity.pid = blocked_locks.pid
JOIN pg_catalog.pg_locks         blocking_locks 
    ON blocking_locks.locktype = blocked_locks.locktype
    AND blocking_locks.database IS NOT DISTINCT FROM blocked_locks.database
    AND blocking_locks.relation IS NOT DISTINCT FROM blocked_locks.relation
    AND blocking_locks.page IS NOT DISTINCT FROM blocked_locks.page
    AND blocking_locks.tuple IS NOT DISTINCT FROM blocked_locks.tuple
    AND blocking_locks.virtualxid IS NOT DISTINCT FROM blocked_locks.virtualxid
    AND blocking_locks.transactionid IS NOT DISTINCT FROM blocked_locks.transactionid
    AND blocking_locks.classid IS NOT DISTINCT FROM blocked_locks.classid
    AND blocking_locks.objid IS NOT DISTINCT FROM blocked_locks.objid
    AND blocking_locks.objsubid IS NOT DISTINCT FROM blocked_locks.objsubid
    AND blocking_locks.pid != blocked_locks.pid
JOIN pg_catalog.pg_stat_activity blocking_activity ON blocking_activity.pid = blocking_locks.pid
WHERE NOT blocked_locks.granted;

\echo '========================================================================'
\echo ' 4. WAL (WRITE-AHEAD LOG) & COMMIT SYNC PERFORMANCE (PostgreSQL 16)'
\echo ' High wal_sync_time indicates disk/fsync IO bottlenecks during COMMIT'
\echo '========================================================================'

SELECT
    wal_records,
    wal_fpi,
    ROUND((wal_bytes / (1024 * 1024))::numeric, 2) AS wal_mb,
    wal_buffers_full,
    wal_write,
    wal_sync,
    ROUND(wal_write_time::numeric, 2) AS wal_write_time_ms,
    ROUND(wal_sync_time::numeric, 2) AS wal_sync_time_ms
FROM pg_stat_wal;

\echo '========================================================================'
\echo ' 5. DATABASE TRANSACTION & CONFLICT TOTALS'
\echo '========================================================================'

SELECT
    datname,
    xact_commit,
    xact_rollback,
    deadlocks,
    temp_files,
    ROUND((temp_bytes / (1024 * 1024))::numeric, 2) AS temp_mb,
    blk_read_time,
    blk_write_time
FROM pg_stat_database
WHERE datname = current_database();

\echo '========================================================================'
\echo ' 6. TOP QUERIES BY TOTAL EXECUTION TIME (Requires pg_stat_statements)'
\echo ' If empty, pg_stat_statements extension is not installed.'
\echo '========================================================================'

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') THEN
        RAISE NOTICE 'pg_stat_statements is active. Showing top queries:';
    ELSE
        RAISE WARNING 'pg_stat_statements is NOT enabled. See scripts/diagnostics/enable-pg-stat-statements.sql for setup.';
    END IF;
END $$;

-- Query 6A: Ranked by Total Execution Time (Overall CPU & IO impact)
SELECT
    calls,
    ROUND(total_exec_time::numeric, 2) AS total_ms,
    ROUND(mean_exec_time::numeric, 2) AS mean_ms,
    ROUND(max_exec_time::numeric, 2) AS max_ms,
    rows,
    shared_blks_hit,
    shared_blks_read,
    ROUND((100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0))::numeric, 2) AS cache_hit_pct,
    temp_blks_read,
    temp_blks_written,
    LEFT(query, 120) AS query_preview
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT 10;

-- Query 6B: Ranked by Mean (Average) Execution Time (Per-request latency impact)
SELECT
    calls,
    ROUND(mean_exec_time::numeric, 2) AS mean_ms,
    ROUND(max_exec_time::numeric, 2) AS max_ms,
    ROUND(total_exec_time::numeric, 2) AS total_ms,
    rows,
    LEFT(query, 120) AS query_preview
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND calls >= 5
ORDER BY mean_exec_time DESC
LIMIT 10;
