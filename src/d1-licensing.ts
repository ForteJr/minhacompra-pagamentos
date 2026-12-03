export type D1OrderRecord = {
  orderId: string;
  uid: string;
  plan: "annual" | "lifetime";
  deviceId: string;
  paymentId?: string;
};

export type D1TrialInput = {
  uid: string;
  deviceId: string;
  startedAt?: string;
};

export async function registerTrialD1(
  db: D1Database,
  input: D1TrialInput
): Promise<{ allowed: boolean; status: "trial" | "expired"; startedAt: string; expiresAt: string; daysRemaining: number; conflict?: boolean }> {
  const now = new Date();
  let start = now;
  if (input.startedAt) {
    const supplied = new Date(input.startedAt);
    if (!Number.isNaN(supplied.getTime()) && supplied.getTime() <= now.getTime() + 5 * 60_000) {
      start = supplied;
    }
  }
  const startedAt = start.toISOString();
  const expiresAt = new Date(start.getTime() + 30 * 86400_000).toISOString();
  const createdAt = now.toISOString();

  // INSERT OR IGNORE makes the device_id primary key the concurrency guard.
  await db.prepare(
    "INSERT OR IGNORE INTO trials (device_id, uid, started_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(input.deviceId, input.uid, startedAt, expiresAt, createdAt).run();

  const trial = await db.prepare(
    "SELECT uid, started_at, expires_at FROM trials WHERE device_id = ?"
  ).bind(input.deviceId).first<{ uid: string; started_at: string; expires_at: string }>();

  if (!trial) throw new Error("Não foi possível confirmar o registro do teste.");
  if (trial.uid !== input.uid) {
    return { allowed: false, status: "expired", startedAt: trial.started_at, expiresAt: trial.expires_at, daysRemaining: 0, conflict: true };
  }

  const expired = new Date(trial.expires_at).getTime() <= Date.now();
  return {
    allowed: !expired,
    status: expired ? "expired" : "trial",
    startedAt: trial.started_at,
    expiresAt: trial.expires_at,
    daysRemaining: Math.max(0, Math.ceil((new Date(trial.expires_at).getTime() - Date.now()) / 86400000))
  };
}

export async function activateApprovedOrderD1(
  db: D1Database,
  order: D1OrderRecord
): Promise<"activated" | "device_conflict"> {
  if (!order.paymentId) throw new Error("Pedido sem identificador de pagamento.");
  const now = new Date().toISOString();
  const claimToken = crypto.randomUUID();

  try {
    await db.batch([
      db.prepare(
        `INSERT INTO activation_events
          (order_id, payment_id, uid, device_id, plan, outcome, claim_token, processed_at)
         VALUES (?, ?, ?, ?, ?, 'device_conflict', ?, ?)
         ON CONFLICT(order_id) DO NOTHING`
      ).bind(order.orderId, order.paymentId, order.uid, order.deviceId, order.plan, claimToken, now),
      db.prepare(
        `INSERT INTO licenses
          (uid, device_id, plan, status, activated_at, expires_at, last_order_id, updated_at)
         SELECT ?, ?, ?, 'active', ?, CASE WHEN ? = 'lifetime' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', datetime(?, '+1 year')) END, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM activation_events WHERE order_id = ? AND claim_token = ?
         )
         ON CONFLICT(device_id) DO UPDATE SET
           plan = CASE WHEN licenses.plan = 'lifetime' OR excluded.plan = 'lifetime' THEN 'lifetime' ELSE 'annual' END,
           expires_at = CASE
             WHEN licenses.plan = 'lifetime' OR excluded.plan = 'lifetime' THEN NULL
             ELSE strftime('%Y-%m-%dT%H:%M:%fZ', datetime(max(julianday(licenses.expires_at), julianday(excluded.activated_at)), '+1 year'))
           END,
           last_order_id = excluded.last_order_id,
           updated_at = excluded.updated_at
         WHERE licenses.uid = excluded.uid`
      ).bind(
        order.uid, order.deviceId, order.plan, now, order.plan, now,
        order.orderId, now, order.orderId, claimToken
      )
    ]);
  } catch (error) {
    // Repetição do mesmo pedido: devolve o resultado já registrado.
    const priorEvent = await db.prepare(
      "SELECT outcome FROM activation_events WHERE order_id = ?"
    ).bind(order.orderId).first<{ outcome: "activated" | "device_conflict" }>();
    if (priorEvent) return priorEvent.outcome;

    // Um payment_id não pode ser reutilizado por outro pedido.
    const paymentOwner = await db.prepare(
      "SELECT order_id FROM activation_events WHERE payment_id = ?"
    ).bind(order.paymentId).first<{ order_id: string }>();
    if (paymentOwner && paymentOwner.order_id !== order.orderId) {
      return "device_conflict";
    }

    // Erros operacionais do D1 devem subir, não virar falso conflito de aparelho.
    throw error;
  }

  const event = await db.prepare(
    "SELECT outcome FROM activation_events WHERE order_id = ?"
  ).bind(order.orderId).first<{ outcome: "activated" | "device_conflict" }>();

  if (event?.outcome === "activated") return "activated";

  const matchingLicense = await db.prepare(
    "SELECT 1 AS ok FROM licenses WHERE uid = ? AND device_id = ? AND last_order_id = ?"
  ).bind(order.uid, order.deviceId, order.orderId).first<{ ok: number }>();

  if (matchingLicense) {
    await db.prepare(
      "UPDATE activation_events SET outcome = 'activated' WHERE order_id = ?"
    ).bind(order.orderId).run();
    return "activated";
  }
  return "device_conflict";
}

export async function getLicenseD1(
  db: D1Database,
  uid: string,
  deviceId: string
): Promise<{ active: boolean; reason: string; plan?: string; expiresAt?: string | null; activatedAt?: string }> {
  const license = await db.prepare(
    "SELECT plan, status, expires_at, activated_at FROM licenses WHERE uid = ? AND device_id = ?"
  ).bind(uid, deviceId).first<{ plan: "annual" | "lifetime"; status: "active"; expires_at: string | null; activated_at: string }>();

  if (!license) return { active: false, reason: "not_found" };
  const expired = license.expires_at !== null && new Date(license.expires_at).getTime() <= Date.now();
  return {
    active: !expired,
    reason: expired ? "expired" : "active",
    plan: license.plan,
    expiresAt: license.expires_at,
    activatedAt: license.activated_at
  };
}
