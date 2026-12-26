import { Request, Response } from "express";
import { emailQueue } from "../queues/email.queue.js";
import { db, getPoolDiagnostics } from "../config/database.js";
import { getMetricsSnapshot, setGauge } from "../utils/metrics.js";
import {
    registry, queueWaiting, queueActive, queueFailed,
    outboxPending, outboxPublishing
} from "../utils/prometheus.js";
export const getQueueStats = async (req: Request, res: Response) => {
    const counts = await emailQueue.getJobCounts(
        "waiting",
        "active",
        "completed",
        "failed",
        "delayed"
    );

    res.json(counts);
};

export const getQueueJobs = async (req: Request, res: Response) => {
    const jobs = await emailQueue.getJobs(
        ["waiting", "active", "completed", "failed", "delayed"],
        0,
        9
    );

    res.json(await Promise.all(jobs.map(async (job) => ({
        id: job.id,
        name: job.name,
        notificationId: job.data.notificationId,
        type: job.data.type,
        status: await job.getState(),
        attemptsMade: job.attemptsMade,
        failedReason: job.failedReason,
        timestamp: job.timestamp,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn
    }))));
};

export const getMetrics = async (req: Request, res: Response) => {
    const counts = await emailQueue.getJobCounts("waiting", "active", "failed");
    const outboxCounts = await db.query<{ status: string; count: number }>(
        `SELECT status, COUNT(*)::int AS count
         FROM notification_outbox
         GROUP BY status`
    );
    const stalePublishing = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM notification_outbox
         WHERE status = 'publishing'
           AND claimed_at < NOW() - INTERVAL '5 minutes'`
    );
    const outboxByStatus = new Map(
        outboxCounts.rows.map((row) => [row.status, row.count])
    );

    // Queue depth gauges
    setGauge("queue_waiting", counts.waiting ?? 0);
    setGauge("queue_active", counts.active ?? 0);
    setGauge("queue_failed", counts.failed ?? 0);
    setGauge("outbox_pending", outboxByStatus.get("pending") ?? 0);
    setGauge("outbox_publishing", outboxByStatus.get("publishing") ?? 0);
    setGauge("outbox_stale_publishing", stalePublishing.rows[0]?.count ?? 0);

    // Database connection pool gauges
    const pool = getPoolDiagnostics();
    setGauge("db_pool_total", pool.totalCount);
    setGauge("db_pool_idle", pool.idleCount);
    setGauge("db_pool_waiting", pool.waitingCount);
    setGauge("db_pool_max", pool.max);

    res.json({
        generatedAt: new Date().toISOString(),
        ...getMetricsSnapshot()
    });
};

export const getOutboxStats = async (req: Request, res: Response) => {
    const counts = await db.query<{ status: string; count: number }>(
        `SELECT status, COUNT(*)::int AS count
             FROM notification_outbox
             GROUP BY status`
    );
    const stale = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
             FROM notification_outbox
             WHERE status = 'publishing'
               AND claimed_at < NOW() - INTERVAL '5 minutes'`
    );
    const byStatus = new Map(counts.rows.map((row) => [row.status, row.count]));

    res.json({
        pending: byStatus.get("pending") ?? 0,
        publishing: byStatus.get("publishing") ?? 0,
        published: byStatus.get("published") ?? 0,
        stalePublishing: stale.rows[0]?.count ?? 0
    });
};

export const getDbDiagnostics = async (req: Request, res: Response) => {
    const pool = getPoolDiagnostics();

    // Query active/idle sessions and wait events without locking
    const sessions = await db.query<{
        pid: number;
        state: string;
        wait_event_type: string | null;
        wait_event: string | null;
        transaction_age_seconds: number | null;
        query_snippet: string;
    }>(
        `
        SELECT
            pid,
            state,
            wait_event_type,
            wait_event,
            ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::numeric, 2) AS transaction_age_seconds,
            LEFT(query, 120) AS query_snippet
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state IS NOT NULL
        ORDER BY transaction_age_seconds DESC NULLS LAST
        LIMIT 20
        `
    );

    res.json({
        generatedAt: new Date().toISOString(),
        pool,
        sessions: sessions.rows
    });
};


export const getPrometheusMetrics = async (
    req: Request,
    res: Response
) => {
    const counts = await emailQueue.getJobCounts(
        "waiting", "active", "failed"
    );

    const outbox = await db.query<{ status: string; count: number }>(
        `SELECT status, COUNT(*)::int AS count
         FROM notification_outbox
         GROUP BY status`
    );

    const outboxByStatus = new Map(
        outbox.rows.map((row) => [row.status, row.count])
    );

    queueWaiting.set(counts.waiting ?? 0);
    queueActive.set(counts.active ?? 0);
    queueFailed.set(counts.failed ?? 0);
    outboxPending.set(outboxByStatus.get("pending") ?? 0);
    outboxPublishing.set(outboxByStatus.get("publishing") ?? 0);

    res.set("Content-Type", registry.contentType);
    res.end(await registry.metrics());
};
