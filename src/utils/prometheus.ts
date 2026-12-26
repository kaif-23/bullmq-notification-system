
import {
    Registry,
    collectDefaultMetrics,
    Gauge
} from "prom-client";

export const registry = new Registry();

registry.setDefaultLabels({
    service: "notification-api"
});

// CPU, memory, event loop and other Node.js process metrics
collectDefaultMetrics({ register: registry });

export const queueWaiting = new Gauge({
    name: "notification_queue_waiting",
    help: "Number of email jobs waiting in BullMQ",
    registers: [registry]
});

export const queueActive = new Gauge({
    name: "notification_queue_active",
    help: "Number of email jobs currently active",
    registers: [registry]
});

export const queueFailed = new Gauge({
    name: "notification_queue_failed",
    help: "Number of failed email jobs in BullMQ",
    registers: [registry]
});

export const outboxPending = new Gauge({
    name: "notification_outbox_pending",
    help: "Number of pending transactional outbox records",
    registers: [registry]
});

export const outboxPublishing = new Gauge({
    name: "notification_outbox_publishing",
    help: "Number of outbox records being published",
    registers: [registry]
});
