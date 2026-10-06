import { Router } from "express";
import { asyncHandler } from "../utils/async-handler.js";
import {
    getQueueStats,
    getQueueJobs,
    getOutboxStats,
    getMetrics,
    getDbDiagnostics
} from "../controllers/queue.controller.js";

const router = Router();

// Internal operational and observability routes
router.get("/queue-stats", asyncHandler(getQueueStats));
router.get("/queue-jobs", asyncHandler(getQueueJobs));
router.get("/outbox-stats", asyncHandler(getOutboxStats));
router.get("/metrics", asyncHandler(getMetrics));
router.get("/db-diagnostics", asyncHandler(getDbDiagnostics));

export default router;
