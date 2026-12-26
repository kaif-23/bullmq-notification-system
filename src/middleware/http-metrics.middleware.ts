
import type { RequestHandler } from "express";
import {
    Counter,
    Gauge,
    Histogram
} from "prom-client";
import { registry } from "../utils/prometheus.js";

const httpRequestsTotal = new Counter({
    name: "http_requests_total",
    help: "Total number of completed HTTP requests",
    labelNames: ["method", "route", "status_code"] as const,
    registers: [registry]
});

const httpRequestDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: ["method", "route", "status_code"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry]
});

const httpRequestsInFlight = new Gauge({
    name: "http_requests_in_flight",
    help: "Number of HTTP requests currently being handled",
    registers: [registry]
});

function getRouteLabel(req: Parameters<RequestHandler>[0]): string {
    const route = req.route?.path;

    if (route === undefined) {
        return "unmatched";
    }

    return `${req.baseUrl}${route}` || "/";
}

export const httpMetricsMiddleware: RequestHandler = (
    req,
    res,
    next
) => {
    // Do not count Prometheus scrapes as ordinary API traffic.
    if (req.path === "/metrics") {
        next();
        return;
    }

    const start = process.hrtime.bigint();
    httpRequestsInFlight.inc();

    let recorded = false;

    const recordMetrics = (closedEarly: boolean) => {
        if (recorded) return;
        recorded = true;

        const duration =
            Number(process.hrtime.bigint() - start) / 1e9;

        const labels = {
            method: req.method,
            route: getRouteLabel(req),
            status_code: String(
                closedEarly ? 499 : res.statusCode
            )
        };

        httpRequestsTotal.inc(labels);
        httpRequestDuration.observe(labels, duration);
        httpRequestsInFlight.dec();
    };

    res.once("finish", () => recordMetrics(false));

    res.once("close", () => {
        if (!res.writableFinished) {
            recordMetrics(true);
        }
    });

    next();
};
