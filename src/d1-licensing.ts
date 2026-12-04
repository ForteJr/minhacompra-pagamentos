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

  // Nunca reaplicar um pedido que já consta como último pedido da licença.
  // Isso protege licenças importadas do KV, cujo histórico pode não existir em activation_events.
  const paymentOwner = await db.prepare(
    "SELECT order_id FROM activation_events WHERE payment_id = ?"
  ).bind(order.paymentId).first<{ order_id: string }>();
  if (paymentOwner && paymentOwner.order_id !== order.orderId) return "device_conflict";

  const priorEvent = await db.prepare(
    "SELECT payment_id, uid, device_id, plan, outcome FROM activation_events WHERE order_id = ?"
  ).bind(order.orderId).first<{ payment_id: string; uid: string; device_id: string; plan: "annual" | "lifetime"; outcome: "activated" | "device_conflict" }>();
  if (priorEvent && (priorEvent.payment_id !== order.paymentId || priorEvent.uid !== order.uid ||
      priorEvent.device_id !== order.deviceId || priorEvent.plan !== order.plan)) {
    return "device_conflict";
  }

  const currentLicense = await db.prepare(
    "SELECT uid, device_id, last_order_id FROM licenses WHERE device_id = ? OR uid = ?"
  ).bind(order.deviceId, order.uid).first<{ uid: string; device_id: string; last_order_id: string }>();

  // A conta e o aparelho são vínculos exclusivos; conflito deve ser um resultado
  // de negócio previsível, não uma falha SQL/HTTP 500.
  if (currentLicense &&
      (currentLicense.uid !== order.uid || currentLicense.device_id !== order.deviceId)) {
    return "device_conflict";
  }

  if (currentLicense?.uid === order.uid && currentLicense.device_id === order.deviceId &&
      currentLicense.last_order_id === order.orderId) {
    // Reconstrói o marcador de idempotência quando a licença veio do KV legado.
    await db.prepare(
      "INSERT INTO activation_events (order_id, payment_id, uid, device_id, plan, outcome, claim_token, processed_at) " +
      "VALUES (?, ?, ?, ?, ?, 'activated', ?, ?) " +
      "ON CONFLICT(order_id) DO UPDATE SET outcome = 'activated' " +
      "WHERE activation_events.payment_id = excluded.payment_id " +
      "AND activation_events.uid = excluded.uid " +
      "AND activation_events.device_id = excluded.device_id " +
      "AND activation_events.plan = excluded.plan"
    ).bind(order.orderId, order.paymentId, order.uid, order.deviceId, order.plan, claimToken, now).run();
    const confirmed = await db.prepare(
      "SELECT outcome FROM activation_events WHERE order_id = ? AND payment_id = ? AND uid = ? AND device_id = ? AND plan = ?"
    ).bind(order.orderId, order.paymentId, order.uid, order.deviceId, order.plan)
      .first<{ outcome: "activated" | "device_conflict" }>();
    if (confirmed?.outcome === "activated") return "activated";
    return "device_conflict";
  }

  if (priorEvent?.outcome === "activated") return "activated";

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
      ),
      db.prepare(
        `UPDATE activation_events
         SET outcome = 'activated'
         WHERE order_id = ? AND claim_token = ?
           AND EXISTS (
             SELECT 1 FROM licenses
             WHERE uid = ? AND device_id = ? AND last_order_id = ?
           )`
      ).bind(order.orderId, claimToken, order.uid, order.deviceId, order.orderId)
    ]);
  } catch (error) {
    // Repetição do mesmo pedido: devolve o resultado já registrado.
    const priorEvent = await db.prepare(
      "SELECT payment_id, uid, device_id, plan, outcome FROM activation_events WHERE order_id = ?"
    ).bind(order.orderId).first<{ payment_id: string; uid: string; device_id: string; plan: "annual" | "lifetime"; outcome: "activated" | "device_conflict" }>();
    if (priorEvent) {
      const sameOrder = priorEvent.payment_id === order.paymentId &&
        priorEvent.uid === order.uid && priorEvent.device_id === order.deviceId &&
        priorEvent.plan === order.plan;
      return sameOrder ? priorEvent.outcome : "device_conflict";
    }

    // Um payment_id não pode ser reutilizado por outro pedido.
    const paymentOwner = await db.prepare(
      "SELECT order_id FROM activation_events WHERE payment_id = ?"
    ).bind(order.paymentId).first<{ order_id: string }>();
    if (paymentOwner && paymentOwner.order_id !== order.orderId) {
      return "device_conflict";
    }

    // Também cobre corrida entre pedidos diferentes da mesma conta em aparelhos
    // distintos: a restrição UNIQUE(uid) pode rejeitar o segundo batch.
    const conflictingLicense = await db.prepare(
      "SELECT uid, device_id FROM licenses WHERE uid = ? OR device_id = ?"
    ).bind(order.uid, order.deviceId)
      .first<{ uid: string; device_id: string }>();
    if (conflictingLicense &&
        (conflictingLicense.uid !== order.uid || conflictingLicense.device_id !== order.deviceId)) {
      return "device_conflict";
    }

    // Erros operacionais do D1 devem subir, não virar falso conflito de aparelho.
    throw error;
  }

  const event = await db.prepare(
    "SELECT payment_id, uid, device_id, plan, outcome FROM activation_events WHERE order_id = ?"
  ).bind(order.orderId).first<{ payment_id: string; uid: string; device_id: string; plan: "annual" | "lifetime"; outcome: "activated" | "device_conflict" }>();

  if (!event || event.payment_id !== order.paymentId || event.uid !== order.uid ||
      event.device_id !== order.deviceId || event.plan !== order.plan) {
    return "device_conflict";
  }
  return event.outcome;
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
