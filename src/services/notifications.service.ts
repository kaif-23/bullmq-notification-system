import { PoolClient } from "pg";
import { db } from "../config/database.js";
import type { Notification } from "../types/notification.types.js";
import type { EmailNotificationRequest } from "../utils/notification-request.js";
import { observeTiming } from "../utils/metrics.js";
import { logInfo } from "../utils/logger.js";

export interface OperationTimingBreakdown {
    poolAcquisitionMs: number;
    notificationInsertMs: number;
    idempotencyLookupMs?: number;
    outboxInsertMs?: number;
    commitMs?: number;
    rollbackMs?: number;
    totalDatabaseMs: number;
}

export type CreateNotificationResult =
    | { notification: Notification; created: true; timings: OperationTimingBreakdown }
    | { notification: Notification; created: false; timings: OperationTimingBreakdown }
    | { conflict: true; timings: OperationTimingBreakdown };

// Configurable log sampling: default 1% in production, 100% if LOG_OPERATION_TIMINGS=true
const shouldLogTimingSample = (): boolean => {
    if (process.env.LOG_OPERATION_TIMINGS === "true") return true;
    const sampleRate = Number(process.env.TIMING_LOG_SAMPLE_RATE ?? "0.01");
    return Math.random() < sampleRate;
};

// ─── Create ───────────────────────────────────────────────────────────────────

export async function createNotificationWithOutbox(
    idempotencyKey: string,
    request: EmailNotificationRequest,
    requestFingerprint: string,
    requestId?: string
): Promise<CreateNotificationResult> {
    const totalStart = performance.now();

    // 1. Connection Pool Acquisition
    const poolStart = performance.now();
    const client = await db.connect();
    const poolAcquisitionMs = performance.now() - poolStart;
    observeTiming("db_operation_duration_ms", poolAcquisitionMs, {
        operation: "pool_acquisition"
    });

    let notificationInsertMs = 0;
    let idempotencyLookupMs: number | undefined;
    let outboxInsertMs: number | undefined;
    let commitMs: number | undefined;
    let rollbackMs: number | undefined;

    try {
        await client.query("BEGIN");

        // 2. Notification INSERT with ON CONFLICT
        const insertStart = performance.now();
        const notificationResult = await client.query<Notification>(
            `
            INSERT INTO notifications
                (idempotency_key, email, type, request_fingerprint)
            VALUES
                ($1, $2, $3, $4)
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING *
            `,
            [idempotencyKey, request.email, request.type, requestFingerprint]
        );
        notificationInsertMs = performance.now() - insertStart;
        observeTiming("db_operation_duration_ms", notificationInsertMs, {
            operation: "notification_insert"
        });

        // 3. Conflict / Idempotency handling
        if (notificationResult.rows.length === 0) {
            const lookupStart = performance.now();
            const existingResult = await client.query<Notification>(
                `
                SELECT *
                FROM notifications
                WHERE idempotency_key = $1
                `,
                [idempotencyKey]
            );

            const existing = existingResult.rows[0];
            if (!existing) {
                throw new Error("Idempotent notification lookup returned no row");
            }

            const legacyRequestMatches =
                existing.request_fingerprint === null &&
                existing.email === request.email &&
                existing.type === request.type &&
                Object.keys(request.data).length === 0;

            if (
                existing.request_fingerprint !== requestFingerprint &&
                !legacyRequestMatches
            ) {
                const rollbackStart = performance.now();
                await client.query("ROLLBACK");
                rollbackMs = performance.now() - rollbackStart;
                observeTiming("db_operation_duration_ms", rollbackMs, {
                    operation: "transaction_rollback"
                });

                const totalDatabaseMs = performance.now() - totalStart;
                const timings: OperationTimingBreakdown = {
                    poolAcquisitionMs,
                    notificationInsertMs,
                    idempotencyLookupMs: performance.now() - lookupStart,
                    rollbackMs,
                    totalDatabaseMs
                };

                return { conflict: true, timings };
            }

            if (legacyRequestMatches) {
                await client.query(
                    `
                    UPDATE notifications
                    SET request_fingerprint = $2
                    WHERE id = $1
                    `,
                    [existing.id, requestFingerprint]
                );
            }

            idempotencyLookupMs = performance.now() - lookupStart;
            observeTiming("db_operation_duration_ms", idempotencyLookupMs, {
                operation: "idempotency_lookup"
            });

            const commitStart = performance.now();
            await client.query("COMMIT");
            commitMs = performance.now() - commitStart;
            observeTiming("db_operation_duration_ms", commitMs, {
                operation: "transaction_commit"
            });

            const totalDatabaseMs = performance.now() - totalStart;
            const timings: OperationTimingBreakdown = {
                poolAcquisitionMs,
                notificationInsertMs,
                idempotencyLookupMs,
                commitMs,
                totalDatabaseMs
            };

            if (shouldLogTimingSample()) {
                logInfo("db_transaction_timing", {
                    requestId,
                    operation: "idempotent_reuse",
                    poolAcquisitionMs: Number(poolAcquisitionMs.toFixed(2)),
                    notificationInsertMs: Number(notificationInsertMs.toFixed(2)),
                    idempotencyLookupMs: Number(idempotencyLookupMs.toFixed(2)),
                    commitMs: Number(commitMs.toFixed(2)),
                    totalDatabaseMs: Number(totalDatabaseMs.toFixed(2))
                });
            }

            return {
                notification: existing,
                created: false,
                timings
            };
        }

        const notification = notificationResult.rows[0];

        // 4. Outbox Event INSERT
        const outboxStart = performance.now();
        await client.query(
            `
            INSERT INTO notification_outbox
                (notification_id, event_type, payload)
            VALUES
                ($1, $2, $3)
            `,
            [
                notification.id,
                request.type,
                JSON.stringify({
                    notificationId: notification.id,
                    email: request.email,
                    type: request.type,
                    data: request.data,
                    requestId
                })
            ]
        );
        outboxInsertMs = performance.now() - outboxStart;
        observeTiming("db_operation_duration_ms", outboxInsertMs, {
            operation: "outbox_insert"
        });

        // 5. Transaction COMMIT (WAL sync flush)
        const commitStart = performance.now();
        await client.query("COMMIT");
        commitMs = performance.now() - commitStart;
        observeTiming("db_operation_duration_ms", commitMs, {
            operation: "transaction_commit"
        });

        const totalDatabaseMs = performance.now() - totalStart;
        const timings: OperationTimingBreakdown = {
            poolAcquisitionMs,
            notificationInsertMs,
            outboxInsertMs,
            commitMs,
            totalDatabaseMs
        };

        if (shouldLogTimingSample()) {
            logInfo("db_transaction_timing", {
                requestId,
                operation: "notification_created",
                poolAcquisitionMs: Number(poolAcquisitionMs.toFixed(2)),
                notificationInsertMs: Number(notificationInsertMs.toFixed(2)),
                outboxInsertMs: Number(outboxInsertMs.toFixed(2)),
                commitMs: Number(commitMs.toFixed(2)),
                totalDatabaseMs: Number(totalDatabaseMs.toFixed(2))
            });
        }

        return {
            notification,
            created: true,
            timings
        };
    } catch (error) {
        const rollbackStart = performance.now();
        try {
            await client.query("ROLLBACK");
            rollbackMs = performance.now() - rollbackStart;
            observeTiming("db_operation_duration_ms", rollbackMs, {
                operation: "transaction_rollback"
            });
        } catch {
            // Ignore secondary rollback failure
        }
        throw error;
    } finally {
        client.release();
    }
}

// ─── Read ─────────────────────────────────────────────────────────────────────

export async function getNotificationById(
    notificationId: number
): Promise<Notification | null> {
    const result = await db.query<Notification>(
        `
        SELECT *
        FROM notifications
        WHERE id = $1
        `,
        [notificationId]
    );

    return result.rows[0] ?? null;
}

// ─── State transitions ────────────────────────────────────────────────────────

/**
 * Claim a notification for processing.
 * - First attempt: requires status = 'pending'
 * - Retry (attemptsMade > 0): also allows status = 'processing'
 *   (the previous attempt left it in processing after throwing)
 */
export async function claimNotification(
    notificationId: number,
    isRetry: boolean
): Promise<boolean> {
    const result = await db.query(
        `
        UPDATE notifications
        SET status = 'processing',
            updated_at = NOW()
        WHERE id = $1
          AND (
              status = 'pending'
              OR ($2 = true AND status = 'processing')
          )
        RETURNING id
        `,
        [notificationId, isRetry]
    );

    return result.rowCount === 1;
}

export async function incrementNotificationAttempts(
    notificationId: number
): Promise<number> {
    const result = await db.query<{ attempts: number }>(
        `
        UPDATE notifications
        SET attempts = attempts + 1,
            updated_at = NOW()
        WHERE id = $1
        RETURNING attempts
        `,
        [notificationId]
    );

    return result.rows[0]?.attempts ?? 0;
}

export async function markNotificationSent(
    notificationId: number
): Promise<void> {
    await db.query(
        `
        UPDATE notifications
        SET status = 'sent',
            updated_at = NOW()
        WHERE id = $1
          AND status = 'processing'
        `,
        [notificationId]
    );
}

export async function markNotificationFailed(
    notificationId: number
): Promise<void> {
    await db.query(
        `
        UPDATE notifications
        SET status = 'failed',
            updated_at = NOW()
        WHERE id = $1
          AND status = 'processing'
        `,
        [notificationId]
    );
}

/**
 * Atomically transition a notification from 'failed' → 'pending' for replay.
 * Must be called inside an existing transaction (caller provides client).
 * Returns true if the row was updated (i.e. it was in 'failed' state).
 * Returns false if the notification was not in 'failed' state (concurrent replay guard).
 */
export async function resetNotificationForReplay(
    client: PoolClient,
    notificationId: number
): Promise<boolean> {
    const result = await client.query(
        `
        UPDATE notifications
        SET status = 'pending',
            updated_at = NOW()
        WHERE id = $1
          AND status = 'failed'
        RETURNING id
        `,
        [notificationId]
    );

    return result.rowCount === 1;
}