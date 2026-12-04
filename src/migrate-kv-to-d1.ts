import type { LicenseRecord, TrialRecord } from "./legacy-types";

type LegacyKV = Pick<KVNamespace, "list" | "get">;

export type MigrationIssue = { key: string; reason: string };

export type MigrationReport = {
  dryRun: boolean;
  scannedLicenses: number;
  scannedLicenseIndexes: number;
  scannedTrials: number;
  readyLicenses: number;
  readyTrials: number;
  importedLicenses: number;
  importedTrials: number;
  alreadyPresent: number;
  conflicts: MigrationIssue[];
};

type LicenseRow = {
  uid: string;
  device_id: string;
  plan: "annual" | "lifetime";
  status: "active";
  activated_at: string;
  expires_at: string | null;
  last_order_id: string;
  updated_at: string;
};

type TrialRow = {
  device_id: string;
  uid: string;
  started_at: string;
  expires_at: string;
  created_at: string;
};

const validDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

const sameLicense = (a: LicenseRecord, b: LicenseRecord): boolean =>
  a.uid === b.uid && a.deviceId === b.deviceId && a.plan === b.plan &&
  a.status === b.status && a.activatedAt === b.activatedAt &&
  a.expiresAt === b.expiresAt && a.lastOrderId === b.lastOrderId;

/**
 * Migração em duas fases: primeiro valida TODOS os registros e índices;
 * só depois importa. Dry-run é o padrão. Nunca apaga nem altera o KV.
 * Se houver qualquer conflito, o modo de importação não grava nenhum registro.
 */
export async function migrateLegacyKvToD1(
  kv: LegacyKV,
  db: D1Database,
  options: { dryRun?: boolean } = {}
): Promise<MigrationReport> {
  const dryRun = options.dryRun !== false;
  const report: MigrationReport = {
    dryRun, scannedLicenses: 0, scannedLicenseIndexes: 0, scannedTrials: 0,
    readyLicenses: 0, readyTrials: 0, importedLicenses: 0, importedTrials: 0,
    alreadyPresent: 0, conflicts: []
  };
  const licenses: LicenseRow[] = [];
  const trials: TrialRow[] = [];
  const seenUids = new Map<string, string>();
  const seenDevices = new Map<string, string>();
  const licenseKeys = new Set<string>();

  let cursor: string | undefined;
  do {
    const page: { keys: Array<{ name: string }>; list_complete: boolean; cursor?: string } = await kv.list({ prefix: "license:device:", cursor, limit: 1000 });
    for (const item of page.keys) {
      report.scannedLicenses++;
      const key = item.name;
      licenseKeys.add(key);
      const raw = await kv.get(key);
      if (!raw) {
        report.conflicts.push({ key, reason: "Registro desapareceu durante a leitura." });
        continue;
      }
      let license: LicenseRecord;
      try { license = JSON.parse(raw) as LicenseRecord; }
      catch {
        report.conflicts.push({ key, reason: "JSON da licença inválido." });
        continue;
      }
      const activated = validDate(license.activatedAt);
      const expiry = license.expiresAt === null || validDate(license.expiresAt);
      if (!license.uid || !license.deviceId || key !== `license:device:${license.deviceId}` ||
          !["annual", "lifetime"].includes(license.plan) || license.status !== "active" ||
          !activated || !license.lastOrderId || !expiry ||
          (license.plan === "lifetime" ? license.expiresAt !== null :
            license.expiresAt === null || Date.parse(license.expiresAt) <= Date.parse(license.activatedAt))) {
        report.conflicts.push({ key, reason: "Campos, plano ou datas da licença inválidos." });
        continue;
      }
      const priorDevice = seenUids.get(license.uid);
      const priorUid = seenDevices.get(license.deviceId);
      if ((priorDevice && priorDevice !== license.deviceId) || (priorUid && priorUid !== license.uid)) {
        report.conflicts.push({ key, reason: "Conflito entre vínculos de conta e aparelho no KV." });
        continue;
      }
      seenUids.set(license.uid, license.deviceId);
      seenDevices.set(license.deviceId, license.uid);

      const uidKey = `license:uid:${license.uid}`;
      const uidRaw = await kv.get(uidKey);
      if (!uidRaw) {
        report.conflicts.push({ key, reason: "Índice license:uid correspondente não encontrado." });
        continue;
      }
      try {
        const uidLicense = JSON.parse(uidRaw) as LicenseRecord;
        if (!sameLicense(uidLicense, license)) {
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
        const same = existing.uid === license.uid && existing.device_id === license.deviceId &&
          existing.plan === license.plan && existing.status === license.status &&
          existing.activated_at === license.activatedAt && existing.expires_at === license.expiresAt &&
          existing.last_order_id === license.lastOrderId;
        if (same) report.alreadyPresent++;
        else report.conflicts.push({ key, reason: "D1 já contém vínculo diferente para conta, aparelho ou pedido." });
        continue;
      }
      licenses.push({
        uid: license.uid, device_id: license.deviceId, plan: license.plan, status: "active",
        activated_at: license.activatedAt, expires_at: license.expiresAt,
        last_order_id: license.lastOrderId, updated_at: license.activatedAt
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  // Verifica também o sentido inverso: índices por UID sem registro canônico.
  cursor = undefined;
  do {
    const page: { keys: Array<{ name: string }>; list_complete: boolean; cursor?: string } = await kv.list({ prefix: "license:uid:", cursor, limit: 1000 });
    for (const item of page.keys) {
      report.scannedLicenseIndexes++;
      const raw = await kv.get(item.name);
      if (!raw) {
        report.conflicts.push({ key: item.name, reason: "Índice por conta desapareceu durante a leitura." });
        continue;
      }
      try {
        const record = JSON.parse(raw) as LicenseRecord;
        const expectedKey = `license:uid:${record.uid}`;
        const deviceKey = `license:device:${record.deviceId}`;
        if (!record.uid || !record.deviceId || item.name !== expectedKey || !licenseKeys.has(deviceKey)) {
          report.conflicts.push({ key: item.name, reason: "Índice por conta órfão ou com chave inconsistente." });
          continue;
        }
        const deviceRaw = await kv.get(deviceKey);
        if (!deviceRaw || !sameLicense(JSON.parse(deviceRaw) as LicenseRecord, record)) {
          report.conflicts.push({ key: item.name, reason: "Índice por conta não corresponde integralmente ao registro por aparelho." });
        }
      } catch {
        report.conflicts.push({ key: item.name, reason: "JSON do índice por conta inválido." });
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
        report.conflicts.push({ key, reason: "Registro de teste desapareceu durante a leitura." });
        continue;
      }
      let trial: TrialRecord;
      try { trial = JSON.parse(raw) as TrialRecord; }
      catch {
        report.conflicts.push({ key, reason: "JSON do teste gratuito inválido." });
        continue;
      }
      if (!trial.uid || !trial.deviceId || key !== `trial:device:${trial.deviceId}` ||
          !validDate(trial.startedAt) || !validDate(trial.expiresAt) || !validDate(trial.createdAt) ||
          Date.parse(trial.expiresAt) <= Date.parse(trial.startedAt)) {
        report.conflicts.push({ key, reason: "Campos ou datas do teste gratuito inválidos." });
        continue;
      }
      const existing = await db.prepare(
        "SELECT uid, started_at, expires_at, created_at FROM trials WHERE device_id = ?"
      ).bind(trial.deviceId)
        .first<{ uid: string; started_at: string; expires_at: string; created_at: string }>();
      if (existing) {
        const same = existing.uid === trial.uid && existing.started_at === trial.startedAt &&
          existing.expires_at === trial.expiresAt && existing.created_at === trial.createdAt;
        if (same) report.alreadyPresent++;
        else report.conflicts.push({ key, reason: "D1 já contém teste diferente para este aparelho." });
        continue;
      }
      trials.push({
        device_id: trial.deviceId, uid: trial.uid, started_at: trial.startedAt,
        expires_at: trial.expiresAt, created_at: trial.createdAt
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  report.readyLicenses = licenses.length;
  report.readyTrials = trials.length;

  // Não iniciar uma importação parcial se a pré-validação encontrou qualquer divergência.
  if (!dryRun && report.conflicts.length === 0) {
    const statements = [
      ...licenses.map(row => db.prepare(
        "INSERT INTO licenses (uid, device_id, plan, status, activated_at, expires_at, last_order_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(row.uid, row.device_id, row.plan, row.status, row.activated_at, row.expires_at, row.last_order_id, row.updated_at)),
      ...trials.map(row => db.prepare(
        "INSERT INTO trials (device_id, uid, started_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(row.device_id, row.uid, row.started_at, row.expires_at, row.created_at))
    ];
    for (let i = 0; i < statements.length; i += 50) {
      await db.batch(statements.slice(i, i + 50));
    }
    report.importedLicenses = licenses.length;
    report.importedTrials = trials.length;
  }

  return report;
}
