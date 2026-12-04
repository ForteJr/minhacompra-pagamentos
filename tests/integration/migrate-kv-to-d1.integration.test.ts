import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrateLegacyKvToD1 } from "../../src/migrate-kv-to-d1";

const db = env.DB;
const now = new Date().toISOString();
const license = {
  uid: "migration-user-a",
  deviceId: "migration-device-a",
  plan: "annual" as const,
  status: "active" as const,
  activatedAt: now,
  expiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
  lastOrderId: "migration-order-a"
};
const trial = {
  uid: "migration-user-trial",
  deviceId: "migration-device-trial",
  startedAt: now,
  expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
  createdAt: now
};

function makeKv(entries: Record<string, string>) {
  const values = new Map(Object.entries(entries));
  return {
    get: async (key: string) => values.get(key) ?? null,
    list: async ({ prefix, cursor }: { prefix?: string; cursor?: string }) => {
      const keys = [...values.keys()]
        .filter(key => key.startsWith(prefix ?? ""))
        .filter(key => !cursor || key > cursor)
        .sort()
        .map(name => ({ name }));
      return { keys, list_complete: true };
    }
  } as unknown as KVNamespace;
}

async function createSchema() {
  await db.prepare(`CREATE TABLE IF NOT EXISTS licenses (
    uid TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
    status TEXT NOT NULL CHECK (status = 'active'), activated_at TEXT NOT NULL,
    expires_at TEXT, last_order_id TEXT NOT NULL UNIQUE, updated_at TEXT NOT NULL
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS trials (
    device_id TEXT PRIMARY KEY, uid TEXT NOT NULL, started_at TEXT NOT NULL,
    expires_at TEXT NOT NULL, created_at TEXT NOT NULL
  )`).run();
}

const entries = () => ({
  [`license:device:${license.deviceId}`]: JSON.stringify(license),
  [`license:uid:${license.uid}`]: JSON.stringify(license),
  [`trial:device:${trial.deviceId}`]: JSON.stringify(trial)
});

beforeAll(createSchema);
beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM licenses WHERE uid = ?").bind(license.uid),
    db.prepare("DELETE FROM trials WHERE device_id = ?").bind(trial.deviceId)
  ]);
});

describe("migração segura de registros KV para D1", () => {
  it("dry-run valida licenças e testes sem gravar no D1", async () => {
    const report = await migrateLegacyKvToD1(makeKv(entries()), db);
    expect(report.dryRun).toBe(true);
    expect(report.readyLicenses).toBe(1);
    expect(report.readyTrials).toBe(1);
    expect(report.importedLicenses).toBe(0);
    expect(report.importedTrials).toBe(0);
    expect(report.conflicts).toHaveLength(0);
    const count = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses WHERE uid = ?"
    ).bind(license.uid).first<{ total: number }>();
    expect(count?.total).toBe(0);
  });

  it("importa registros validados e uma repetição reconhece os mesmos dados", async () => {
    const kv = makeKv(entries());
    const imported = await migrateLegacyKvToD1(kv, db, { dryRun: false });
    expect(imported.importedLicenses).toBe(1);
    expect(imported.importedTrials).toBe(1);
    expect(imported.conflicts).toHaveLength(0);

    const repeated = await migrateLegacyKvToD1(kv, db, { dryRun: false });
    expect(repeated.importedLicenses).toBe(0);
    expect(repeated.importedTrials).toBe(0);
    expect(repeated.alreadyPresent).toBe(2);
    expect(repeated.conflicts).toHaveLength(0);
  });

  it("bloqueia toda a importação quando encontra índice de licença órfão", async () => {
    const data = {
      ...entries(),
      "license:uid:orphan-user": JSON.stringify({
        ...license, uid: "orphan-user", deviceId: "missing-device"
      })
    };
    const report = await migrateLegacyKvToD1(makeKv(data), db, { dryRun: false });
    expect(report.conflicts.some(issue => issue.reason.includes("órfão"))).toBe(true);
    expect(report.importedLicenses).toBe(0);
    expect(report.importedTrials).toBe(0);
    const count = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses WHERE uid = ?"
    ).bind(license.uid).first<{ total: number }>();
    expect(count?.total).toBe(0);
  });

  it("rejeita índice UID divergente mesmo quando os campos principais coincidem", async () => {
    const divergent = {
      ...license,
      expiresAt: new Date(Date.now() + 400 * 86400000).toISOString()
    };
    const data = {
      ...entries(),
      [`license:uid:${license.uid}`]: JSON.stringify(divergent)
    };
    const report = await migrateLegacyKvToD1(makeKv(data), db, { dryRun: false });
    expect(report.conflicts.some(issue => issue.reason.includes("diverge"))).toBe(true);
    expect(report.importedLicenses).toBe(0);
  });
});
