import { randomUUID } from "node:crypto";
import autocannon from "autocannon";

interface CommandLineArgs {
    connections: number;
    duration: number;
    url: string;
    showHelp: boolean;
}

interface LatencyStats {
    total: number;
    avg: number;
    min: number;
    max: number;
    p50: number;
    p95: number;
    p99: number;
}

function parseCommandLineArgs(argv: string[]): CommandLineArgs {
    let connections = parseInt(
        process.env.CONNECTIONS || process.env.LOAD_TEST_CONNECTIONS || "10",
        10
    );
    let duration = parseInt(
        process.env.DURATION || process.env.LOAD_TEST_DURATION || "10",
        10
    );
    let url =
        process.env.API_URL ||
        process.env.TARGET_URL ||
        process.env.URL ||
        "http://localhost:3000";
    let showHelp = false;

    let flagSetConnections = false;
    let flagSetDuration = false;
    let flagSetUrl = false;
    const positional: string[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === "-h" || arg === "--help") {
            showHelp = true;
        } else if (arg === "-c" || arg === "--connections") {
            const next = argv[++i];
            if (next && !isNaN(parseInt(next, 10))) {
                connections = parseInt(next, 10);
                flagSetConnections = true;
            }
        } else if (arg.startsWith("--connections=")) {
            const val = parseInt(arg.split("=")[1], 10);
            if (!isNaN(val)) {
                connections = val;
                flagSetConnections = true;
            }
        } else if (arg.startsWith("-c=")) {
            const val = parseInt(arg.split("=")[1], 10);
            if (!isNaN(val)) {
                connections = val;
                flagSetConnections = true;
            }
        } else if (arg === "-d" || arg === "--duration") {
            const next = argv[++i];
            if (next && !isNaN(parseInt(next, 10))) {
                duration = parseInt(next, 10);
                flagSetDuration = true;
            }
        } else if (arg.startsWith("--duration=")) {
            const val = parseInt(arg.split("=")[1], 10);
            if (!isNaN(val)) {
                duration = val;
                flagSetDuration = true;
            }
        } else if (arg.startsWith("-d=")) {
            const val = parseInt(arg.split("=")[1], 10);
            if (!isNaN(val)) {
                duration = val;
                flagSetDuration = true;
            }
        } else if (arg === "-u" || arg === "--url") {
            const next = argv[++i];
            if (next) {
                url = next;
                flagSetUrl = true;
            }
        } else if (arg.startsWith("--url=")) {
            url = arg.split("=")[1];
            flagSetUrl = true;
        } else if (arg.startsWith("-u=")) {
            url = arg.split("=")[1];
            flagSetUrl = true;
        } else if (!arg.startsWith("-")) {
            positional.push(arg);
        }
    }

    // Positional arguments fallback only if flags were not explicitly provided
    if (!flagSetConnections && positional.length >= 1 && !isNaN(parseInt(positional[0], 10))) {
        connections = parseInt(positional[0], 10);
    }
    if (!flagSetDuration && positional.length >= 2 && !isNaN(parseInt(positional[1], 10))) {
        duration = parseInt(positional[1], 10);
    }
    if (!flagSetUrl && positional.length >= 3 && positional[2].startsWith("http")) {
        url = positional[2];
    }

    return { connections, duration, url, showHelp };
}


function printUsage(): void {
    console.log(`
BullMQ Notification Creation API Load Test (Autocannon)
=======================================================
Benchmarks the real POST /api/v1/notifications/email endpoint.
Every request generates a globally unique Idempotency-Key to test full
transactional outbox and PostgreSQL insert throughput.

Usage:
  npm run load:test:notifications -- [options]
  npx tsx scripts/load-test-notifications.ts [options]
  npx tsx scripts/load-test-notifications.ts <connections> <duration> [url]

Options:
  -c, --connections <num>   Concurrent connections (e.g. 10, 25, 50, 100) [default: 10]
  -d, --duration <sec>      Benchmark duration in seconds [default: 10]
  -u, --url <url>           Base URL of the notification API [default: http://localhost:3000]
  -h, --help                Show this help message

Environment Variables:
  CONNECTIONS               Override default connections
  DURATION                  Override default duration (seconds)
  API_URL / TARGET_URL      Override default API base URL

Examples:
  npm run load:test:notifications
  npm run load:test:notifications -- -c 25 -d 15
  npm run load:test:notifications -- -c 50 -d 10 -u http://localhost:3000
`);
}

function computeLatencyStats(latencies: number[]): LatencyStats {
    if (latencies.length === 0) {
        return { total: 0, avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0 };
    }

    latencies.sort((a, b) => a - b);
    const total = latencies.length;
    const sum = latencies.reduce((acc, val) => acc + val, 0);

    const p50 = latencies[Math.floor(total * 0.5)];
    const p95 = latencies[Math.min(Math.floor(total * 0.95), total - 1)];
    const p99 = latencies[Math.min(Math.floor(total * 0.99), total - 1)];

    return {
        total,
        avg: sum / total,
        min: latencies[0],
        max: latencies[total - 1],
        p50,
        p95,
        p99
    };
}

async function run(): Promise<void> {
    const args = parseCommandLineArgs(process.argv.slice(2));

    if (args.showHelp) {
        printUsage();
        return;
    }

    const targetBaseUrl = args.url.replace(/\/+$/, "");
    const endpointPath = "/api/v1/notifications/email";
    const fullTargetUrl = `${targetBaseUrl}${endpointPath}`;

    // Unique run prefix to isolate test data and allow safe cleanup
    const runId = randomUUID().slice(0, 8);
    const keyPrefix = `loadtest-${runId}`;

    const requestPayload = JSON.stringify({
        email: `loadtest-${runId}@example.com`,
        type: "welcome",
        data: {
            testRunId: runId,
            source: "autocannon-benchmark"
        }
    });

    console.log("================================================================================");
    console.log("             BULLMQ NOTIFICATION SYSTEM - API LOAD TEST (PHASE 10)              ");
    console.log("================================================================================");
    console.log(`Target URL        : ${fullTargetUrl}`);
    console.log(`Connections       : ${args.connections}`);
    console.log(`Duration          : ${args.duration}s`);
    console.log(`Run ID            : ${runId}`);
    console.log(`Idempotency Prefix: ${keyPrefix}-<UUID>`);
    console.log(`Request Payload   : ${requestPayload}`);
    console.log("--------------------------------------------------------------------------------");
    console.log("Warming up connections and starting benchmark...\n");

    const latencies: number[] = [];
    const statusCodeCounts: Record<number, number> = {};
    const sampleErrorBodies: string[] = [];

    const instance = autocannon(
        {
            url: targetBaseUrl,
            connections: args.connections,
            duration: args.duration,
            pipelining: 1, // Disable HTTP pipelining for realistic REST API benchmarking
            requests: [
                {
                    method: "POST",
                    path: endpointPath,
                    headers: {
                        "content-type": "application/json"
                    },
                    body: requestPayload,
                    setupRequest: (req: any) => {
                        // Dynamically generate a globally unique Idempotency-Key for EVERY request
                        req.headers["idempotency-key"] = `${keyPrefix}-${randomUUID()}`;
                        return req;
                    }
                }
            ]
        },
        (err: Error | null, result: any) => {
            if (err) {
                console.error("\n[FATAL] Autocannon benchmark execution error:", err);
                process.exitCode = 1;
                return;
            }

            const latencyStats = computeLatencyStats(latencies);

            // Group status codes
            let count2xx = 0;
            let count4xx = 0;
            let count5xx = 0;
            let countOther = 0;

            for (const [codeStr, count] of Object.entries(statusCodeCounts)) {
                const code = parseInt(codeStr, 10);
                if (code >= 200 && code < 300) {
                    count2xx += count;
                } else if (code >= 400 && code < 500) {
                    count4xx += count;
                } else if (code >= 500 && code < 600) {
                    count5xx += count;
                } else {
                    countOther += count;
                }
            }

            const totalCompleted = latencyStats.total;
            const testDurationSec = result.duration || args.duration;
            const actualRps =
                testDurationSec > 0 ? totalCompleted / testDurationSec : 0;

            console.log("\n================================================================================");
            console.log("                              BENCHMARK RESULTS                                 ");
            console.log("================================================================================");
            console.log("Throughput:");
            console.log(`  Total Requests       : ${totalCompleted.toLocaleString()}`);
            console.log(`  Requests / Second    : ${actualRps.toFixed(2)} req/sec`);
            console.log(`  Reported Duration    : ${testDurationSec.toFixed(2)} seconds`);
            console.log("\nLatency Distribution:");
            console.log(`  Average Latency      : ${latencyStats.avg.toFixed(2)} ms`);
            console.log(`  p50 (Median) Latency : ${latencyStats.p50.toFixed(2)} ms`);
            console.log(`  p95 Latency          : ${latencyStats.p95.toFixed(2)} ms`);
            console.log(`  p99 Latency          : ${latencyStats.p99.toFixed(2)} ms`);
            console.log(`  Min Latency          : ${latencyStats.min.toFixed(2)} ms`);
            console.log(`  Max Latency          : ${latencyStats.max.toFixed(2)} ms`);
            console.log("\nHTTP Status Codes:");
            console.log(`  2xx (Success)        : ${count2xx}`);
            console.log(`    - 201 Created      : ${statusCodeCounts[201] || 0} (Expected for new notifications)`);
            if (statusCodeCounts[200]) {
                console.log(`    - 200 OK           : ${statusCodeCounts[200]} (Idempotent reuse)`);
            }
            console.log(`  4xx (Client Errors)  : ${count4xx}`);
            if (count4xx > 0) {
                for (const [code, count] of Object.entries(statusCodeCounts)) {
                    if (code.startsWith("4")) console.log(`    - ${code}               : ${count}`);
                }
            }
            console.log(`  5xx (Server Errors)  : ${count5xx}`);
            if (count5xx > 0) {
                for (const [code, count] of Object.entries(statusCodeCounts)) {
                    if (code.startsWith("5")) console.log(`    - ${code}               : ${count}`);
                }
            }
            if (countOther > 0) {
                console.log(`  Other Status Codes   : ${countOther}`);
            }

            console.log("\nConnection Health:");
            console.log(`  Errors (Network/IO)  : ${result.errors || 0}`);
            console.log(`  Timeouts             : ${result.timeouts || 0}`);
            console.log(`  Connection Resets    : ${result.resets || 0}`);

            if (sampleErrorBodies.length > 0) {
                console.log("\nSample Error Responses Captured:");
                sampleErrorBodies.slice(0, 3).forEach((body, idx) => {
                    console.log(`  [${idx + 1}] ${body}`);
                });
            }

            console.log("--------------------------------------------------------------------------------");

            // Quality / Pass-Fail assertions
            const hasErrors = (result.errors || 0) > 0;
            const hasTimeouts = (result.timeouts || 0) > 0;
            const hasNon2xx = count4xx > 0 || count5xx > 0 || countOther > 0;
            const createdCount = statusCodeCounts[201] || 0;
            const isPerfect201 = totalCompleted > 0 && createdCount === totalCompleted;

            if (hasErrors || hasTimeouts || hasNon2xx || !isPerfect201) {
                console.error("\n[WARNING] Benchmark failed reliability checks!");
                if (hasErrors) {
                    console.error(`  - Detected ${result.errors} network/socket error(s).`);
                }
                if (hasTimeouts) {
                    console.error(`  - Detected ${result.timeouts} request timeout(s).`);
                }
                if (hasNon2xx) {
                    console.error(`  - Detected ${count4xx + count5xx + countOther} non-2xx response(s).`);
                }
                if (!isPerfect201 && totalCompleted > 0) {
                    console.error(
                        `  - Expected 100% of responses to be HTTP 201 Created, but received ${createdCount}/${totalCompleted}.`
                    );
                }
                console.error("  Benchmark result: FAILED (Quality threshold violated)\n");
                process.exitCode = 1;
            } else if (totalCompleted === 0) {
                console.error("\n[WARNING] Benchmark failed: 0 requests were processed.\n");
                process.exitCode = 1;
            } else {
                console.log("\n[SUCCESS] Benchmark passed cleanly!");
                console.log(`  - 100% of requests (${totalCompleted.toLocaleString()}) returned HTTP 201 Created.`);
                console.log("  - Zero network errors, zero timeouts, zero database lock failures.\n");
            }

            console.log("================================================================================");
            console.log("SAFE CLEANUP INSTRUCTIONS");
            console.log("================================================================================");
            console.log("To safely delete test notifications generated during this specific run:");
            console.log("powershell:");
            console.log(`  docker compose exec postgres psql -U notification_app -d notification_production -c "DELETE FROM notification_outbox WHERE notification_id IN (SELECT id FROM notifications WHERE idempotency_key LIKE '${keyPrefix}-%'); DELETE FROM notifications WHERE idempotency_key LIKE '${keyPrefix}-%';"`);
            console.log("\nOr to delete ALL load-test notifications across all runs:");
            console.log('  docker compose exec postgres psql -U notification_app -d notification_production -c "DELETE FROM notification_outbox WHERE notification_id IN (SELECT id FROM notifications WHERE idempotency_key LIKE \'loadtest-%\'); DELETE FROM notifications WHERE idempotency_key LIKE \'loadtest-%\';"');
            console.log("================================================================================\n");
        }
    );

    // Track responses and latency
    instance.on("response", (client: any, statusCode: number, resBytes: number, responseTime: number) => {
        latencies.push(responseTime);
        statusCodeCounts[statusCode] = (statusCodeCounts[statusCode] || 0) + 1;
    });

    // Optional error body sampling
    instance.on("body", (bodyBuffer: Buffer) => {
        // Only sample if non-2xx occurred and we haven't collected too many
        if (sampleErrorBodies.length < 5) {
            const bodyStr = bodyBuffer.toString("utf8");
            if (bodyStr.includes("error") || bodyStr.includes("40") || bodyStr.includes("50")) {
                sampleErrorBodies.push(bodyStr.slice(0, 200));
            }
        }
    });

    if (process.stdout.isTTY) {
        autocannon.track(instance, {
            renderProgressBar: true,
            renderResultsTable: false
        });
    }
}

void run();
