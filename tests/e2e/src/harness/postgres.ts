// Ephemeral, isolated PostgreSQL instance via `docker run`.
//
// Every container is uniquely named and bound only to 127.0.0.1 on a freshly
// allocated port, and is torn down (`docker stop`, which also removes it
// because of `--rm`) at the end of each test file's `after()`. This must
// never be pointed at the live `deploy-postgres-1` container used by the
// real SuperLink deployment.
import { randomBytes } from "node:crypto";
import { findFreeTcpPort } from "./net.js";
import { run, runOk, waitUntil } from "./proc.js";

export interface EphemeralPostgres {
  readonly containerName: string;
  readonly port: number;
  readonly connectionString: string;
  stop(): Promise<void>;
}

const POSTGRES_IMAGE = "postgres:17-alpine";
const READY_TIMEOUT_MS = 30_000;

export async function startEphemeralPostgres(): Promise<EphemeralPostgres> {
  const suffix = randomBytes(4).toString("hex");
  const containerName = `superlink-e2e-pg-${suffix}`;
  const user = "superlink_e2e";
  const password = randomBytes(16).toString("hex");
  const db = "superlink_e2e";
  const port = await findFreeTcpPort();

  await runOk("docker", [
    "run",
    "-d",
    "--rm",
    "--name",
    containerName,
    "-e",
    `POSTGRES_USER=${user}`,
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "-e",
    `POSTGRES_DB=${db}`,
    "-p",
    `127.0.0.1:${String(port)}:5432`,
    POSTGRES_IMAGE,
  ]);

  try {
    await waitUntil(
      async () => {
        const r = await run("docker", ["exec", containerName, "pg_isready", "-U", user, "-d", db]);
        return r.code === 0;
      },
      { timeoutMs: READY_TIMEOUT_MS, intervalMs: 300, label: `postgres container ${containerName} ready` },
    );
  } catch (err) {
    await run("docker", ["stop", containerName]);
    throw err;
  }

  const connectionString = `postgres://${user}:${password}@127.0.0.1:${String(port)}/${db}?sslmode=disable`;

  let stopped = false;
  return {
    containerName,
    port,
    connectionString,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await run("docker", ["stop", containerName]);
    },
  };
}

export interface AuditEventRow {
  id: string;
  actorId: string;
  action: string;
  targetId: string | null;
  decision: string;
  metadata: Record<string, unknown> | null;
  happenedAt: string;
}

function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Queries the `audit_events` table directly via `docker exec ... psql`, since
 * the Hub exposes no REST endpoint over this table and the harness has no
 * `pg` npm dependency. Connects over the container's local unix socket
 * (trust auth), the same way `pg_isready` already does above -- no
 * credentials needed. Only for assertions where there is no WSS/REST
 * -visible signal to check instead (silently-dropped frames at the
 * `AuthorizePeerMessage` gate).
 */
export async function queryAuditEvents(
  pg: EphemeralPostgres,
  filter: { action?: string; targetId?: string; actorId?: string } = {},
): Promise<AuditEventRow[]> {
  const url = new URL(pg.connectionString);
  const user = decodeURIComponent(url.username);
  const db = url.pathname.replace(/^\//, "");

  const conditions: string[] = [];
  if (filter.action !== undefined) conditions.push(`action = ${sqlQuote(filter.action)}`);
  if (filter.targetId !== undefined) conditions.push(`target_id = ${sqlQuote(filter.targetId)}`);
  if (filter.actorId !== undefined) conditions.push(`actor_id = ${sqlQuote(filter.actorId)}`);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql =
    `SELECT row_to_json(t) FROM (SELECT id, actor_id AS "actorId", action, target_id AS "targetId", ` +
    `decision, metadata_json AS metadata, happened_at AS "happenedAt" FROM audit_events ${where} ` +
    `ORDER BY happened_at) t`;

  const r = await runOk("docker", ["exec", pg.containerName, "psql", "-U", user, "-d", db, "-At", "-c", sql]);
  return r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as AuditEventRow);
}

async function queryJsonRows<T>(pg: EphemeralPostgres, sql: string): Promise<T[]> {
  const url = new URL(pg.connectionString);
  const user = decodeURIComponent(url.username);
  const db = url.pathname.replace(/^\//, "");
  const r = await runOk("docker", ["exec", pg.containerName, "psql", "-U", user, "-d", db, "-At", "-c", sql]);
  return r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

export interface MessageRow {
  id: string;
  conversationId: string;
  kind: string;
  parentMessageId: string | null;
  createdAt: string;
}

/** Queries `messages` directly -- the Hub exposes no REST listing of this
 * table in the request path these tests drive, and it is the only way to
 * observe "exactly one logical message persisted despite N wire deliveries"
 * (durable-outbox dedup, DEL-02). */
export async function queryMessages(
  pg: EphemeralPostgres,
  filter: { conversationId?: string; kind?: string } = {},
): Promise<MessageRow[]> {
  const conditions: string[] = [];
  if (filter.conversationId !== undefined) conditions.push(`conversation_id = ${sqlQuote(filter.conversationId)}`);
  if (filter.kind !== undefined) conditions.push(`kind = ${sqlQuote(filter.kind)}`);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql =
    `SELECT row_to_json(t) FROM (SELECT id, conversation_id AS "conversationId", kind, ` +
    `parent_message_id AS "parentMessageId", created_at AS "createdAt" FROM messages ${where} ` +
    `ORDER BY created_at) t`;
  return await queryJsonRows(pg, sql);
}

export interface DeliveryRow {
  id: string;
  messageId: string;
  targetPeerId: string;
  state: string;
  attemptCount: number;
  ackedAt: string | null;
}

/** Queries `deliveries` directly -- the only observable signal for the
 * durable outbox's retry/ack bookkeeping (attempt_count, state, acked_at);
 * there is no REST surface over this table. */
export async function queryDeliveries(
  pg: EphemeralPostgres,
  filter: { messageId?: string; targetPeerId?: string } = {},
): Promise<DeliveryRow[]> {
  const conditions: string[] = [];
  if (filter.messageId !== undefined) conditions.push(`message_id = ${sqlQuote(filter.messageId)}`);
  if (filter.targetPeerId !== undefined) conditions.push(`target_peer_id = ${sqlQuote(filter.targetPeerId)}`);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql =
    `SELECT row_to_json(t) FROM (SELECT id, message_id AS "messageId", target_peer_id AS "targetPeerId", ` +
    `state, attempt_count AS "attemptCount", acked_at AS "ackedAt" FROM deliveries ${where} ` +
    `ORDER BY created_at) t`;
  return await queryJsonRows(pg, sql);
}
