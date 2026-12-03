import type { LicenseRecord, TrialRecord } from "./legacy-types";

type LegacyKV = Pick<KVNamespace, "list" | "get">;

export type MigrationIssue = {
  key: string;
  reason: string;
};

export type MigrationReport = {
  dryRun: boolean;
  scannedLicenses: number;
  scannedTrials: number;
  readyLicenses: number;
  readyTrials: number;
  importedLicenses: number;
  importedTrials: number;
  alreadyPresent: number;
  conflicts: MigrationIssue[];
};

/**
 * Copies canonical KV records into D1 without deleting or changing KV.
 * Dry-run is the default. Existing D1 rows are never overwritten.
 *
 * This helper is intentionally not wired to an HTTP route. It must only be
 * called from a separately reviewed, authenticated migration procedure after
 * the D1 database and binding have been configured.
 */
export async function migrateLegacyKvToD1(
  kv: LegacyKV,
  db: D1Database,
  options: { dryRun?: boolean } = {}
): Promise<MigrationReport> {
  const dryRun = options.dryRun !== false;
  const report: MigrationReport = {
    dryRun,
    scannedLicenses: 0,
    scannedTrials: 0,
    readyLicenses: 0,
    readyTrials: 0,
    importedLicenses: 0,
    importedTrials: 0,
    alreadyPresent: 0,
    conflicts: []
  };

  const seenUids = new Map<string, string>();
  const seenDevices = new Map<string, string>();

  let cursor: string | undefined;
  do {
    const page: { keys: Array<{ name: string }>; list_complete: boolean; cursor?: string } = await kv.list({ prefix: "license:device:", cursor, limit: 1000 });
    for (const item of page.keys) {
      report.scannedLicenses++;
      const key = item.name;
      const raw = await kv.get(key);
      if (!raw) {
        report.conflicts.push({ key, reason: "Registro desapareceu durante a leitura." });
        continue;
      }

      let license: LicenseRecord;
      try {
        license = JSON.parse(raw) as LicenseRecord;
      } catch {
        report.conflicts.push({ key, reason: "JSON da licença inválido." });
        continue;
      }

      if (
        !license.uid || !license.deviceId || key !== `license:device:${license.deviceId}` ||
        !["annual", "lifetime"].includes(license.plan) ||
        license.status !== "active" || !license.activatedAt ||
        !license.lastOrderId ||
        (license.plan === "lifetime" ? license.expiresAt !== null : !license.expiresAt)
      ) {
        report.conflicts.push({ key, reason: "Campos obrigatórios ausentes ou inconsistentes." });
        continue;
      }

      const priorUid = seenUids.get(license.uid);
      const priorDevice = seenDevices.get(license.deviceId);
      if ((priorUid && priorUid !== license.deviceId) || (priorDevice && priorDevice !== license.uid)) {
        report.conflicts.push({ key, reason: "Conflito entre vínculos de conta e aparelho no KV." });
        continue;
      }
      seenUids.set(license.uid, license.deviceId);
      seenDevices.set(license.deviceId, license.uid);

      const uidRaw = await kv.get(`license:uid:${license.uid}`);
      if (!uidRaw) {
        report.conflicts.push({ key, reason: "Índice license:uid correspondente não encontrado." });
        continue;
      }
      try {
        const uidLicense = JSON.parse(uidRaw) as LicenseRecord;
        if (uidLicense.uid !== license.uid || uidLicense.deviceId !== license.deviceId ||
            uidLicense.lastOrderId !== license.lastOrderId) {
          report.conflicts.push({ key, reason: "Índice license:uid diverge do registro por aparelho." });
          continue;
        }
      } catch {
        report.conflicts.push({ key, reason: "Índice license:uid contém JSON inválido." });
        continue;
      }

      const existing = await db.prepare(
        "SELECT uid, device_id, plan, status, activated_at, expires_at, last_order_id FROM licenses WHERE device_id = ? OR uid = ? OR last_order_id = ?"
      ).bind(license.deviceId, license.uid, license.lastOrderId)
        .first<{ uid: string; device_id: string; plan: string; status: string; activated_at: string; expires_at: string | null; last_order_id: string }>();

      if (existing) {
        const same = existing.uid === license.uid &&
          existing.device_id === license.deviceId &&
          existing.plan === license.plan &&
          existing.status === license.status &&
          existing.activated_at === license.activatedAt &&
          existing.expires_at === license.expiresAt &&
          existing.last_order_id === license.lastOrderId;
        if (same) report.alreadyPresent++;
        else report.conflicts.push({ key, reason: "D1 já contém vínculo diferente para conta, aparelho ou pedido." });
        continue;
      }

      report.readyLicenses++;
      if (!dryRun) {
        await db.prepare(
          "INSERT INTO licenses (uid, device_id, plan, status, activated_at, expires_at, last_order_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          license.uid, license.deviceId, license.plan, license.status,
          license.activatedAt, license.expiresAt, license.lastOrderId,
          license.activatedAt
        ).run();
        report.importedLicenses++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  cursor = undefined;
  do {
    const page: { keys: Array<{ name: string }>; list_complete: boolean; cursor?: string } = await kv.list({ prefix: "trial:device:", cursor, limit: 1000 });
    for (const item of page.keys) {
      report.scannedTrials++;
      const key = item.name;
      const raw = await kv.get(key);
      if (!raw) {
        report.conflicts.push({ key, reason: "Registro desapareceu durante a leitura." });
        continue;
      }

      let trial: TrialRecord;
      try {
        trial = JSON.parse(raw) as TrialRecord;
      } catch {
        report.conflicts.push({ key, reason: "JSON do teste gratuito inválido." });
        continue;
      }
      if (!trial.uid || !trial.deviceId || key !== `trial:device:${trial.deviceId}` ||
          !trial.startedAt || !trial.expiresAt || !trial.createdAt ||
          !Number.isFinite(Date.parse(trial.startedAt)) ||
          !Number.isFinite(Date.parse(trial.expiresAt)) ||
          !Number.isFinite(Date.parse(trial.createdAt))) {
        report.conflicts.push({ key, reason: "Campos obrigatórios ou datas do teste inválidos." });
        continue;
      }

      const existing = await db.prepare(
        "SELECT uid, started_at, expires_at, created_at FROM trials WHERE device_id = ?"
      ).bind(trial.deviceId)
        .first<{ uid: string; started_at: string; expires_at: string; created_at: string }>();

      if (existing) {
        const same = existing.uid === trial.uid &&
          existing.started_at === trial.startedAt &&
          existing.expires_at === trial.expiresAt &&
          existing.created_at === trial.createdAt;
        if (same) report.alreadyPresent++;
        else report.conflicts.push({ key, reason: "D1 já contém teste diferente para este aparelho." });
        continue;
      }

      report.readyTrials++;
      if (!dryRun) {
        await db.prepare(
          "INSERT INTO trials (device_id, uid, started_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
        ).bind(trial.deviceId, trial.uid, trial.startedAt, trial.expiresAt, trial.createdAt).run();
        report.importedTrials++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return report;
}
