import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "ok",
        provider: "test",
        model: "test-model",
      })),
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping zombie liveness tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("heartbeat zombie liveness sweep", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-zombie-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    vi.clearAllMocks();
    runningProcesses.clear();
    await db.execute(sql.raw(`TRUNCATE TABLE "companies" CASCADE`));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedZombieRun(opts: { staleMins?: number; adapterType?: string } = {}) {
    const staleMins = opts.staleMins ?? 15;
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const issuePrefix = `Z${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Test Co",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "idle",
      adapterType: opts.adapterType ?? "claude_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } },
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `${issuePrefix}-1`,
      title: "Test issue",
      status: "in_progress",
      assigneeAgentId: agentId,
      executionRunId: runId,
    });

    const staleTime = new Date(Date.now() - staleMins * 60 * 1000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      startedAt: staleTime,
      lastOutputAt: staleTime,
      updatedAt: staleTime,
      contextSnapshot: { issueId },
    });

    return { companyId, agentId, issueId, runId, db };
  }

  it("sweepZombieRuns flips a stale running run to failed", async () => {
    const { runId } = await seedZombieRun({ staleMins: 15 });
    const svc = heartbeatService(db as any, {});

    const result = await svc.sweepZombieRuns();
    expect(result.swept).toBe(1);

    const [run] = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("liveness_timeout");
  });

  it("sweepZombieRuns does not touch a recently active run", async () => {
    const { runId } = await seedZombieRun({ staleMins: 2 });
    const svc = heartbeatService(db as any, {});

    const result = await svc.sweepZombieRuns();
    expect(result.swept).toBe(0);

    const [run] = await db.select({ status: heartbeatRuns.status })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe("running");
  });

  it("sweepZombieRuns nulls executionRunId on the linked issue", async () => {
    const { issueId } = await seedZombieRun({ staleMins: 15 });
    const svc = heartbeatService(db as any, {});

    await svc.sweepZombieRuns();

    const [issue] = await db.select({ executionRunId: issues.executionRunId })
      .from(issues).where(eq(issues.id, issueId));
    expect(issue?.executionRunId).toBeNull();
  });
});
