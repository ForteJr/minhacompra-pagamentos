import test from "node:test";
import assert from "node:assert/strict";
import { activateApprovedOrderD1, getLicenseD1, registerTrialD1 } from "../src/d1-licensing.ts";

type Event = {
  order_id: string; payment_id: string; uid: string; device_id: string;
  plan: "annual" | "lifetime"; outcome: "activated" | "device_conflict";
  claim_token: string; processed_at: string;
};
type License = {
  uid: string; device_id: string; plan: "annual" | "lifetime"; status: "active";
  activated_at: string; expires_at: string | null; last_order_id: string; updated_at: string;
};

class FakeD1 {
  events = new Map<string, Event>();
  licenses = new Map<string, License>();
  failReads = false;
  trials = new Map<string, { uid: string; started_at: string; expires_at: string }>();

  prepare(sql: string) {
    let values: unknown[] = [];
    const db = this;
    return {
      bind(...args: unknown[]) { values = args; return this; },
      async first<T>() {
        if (db.failReads) throw new Error("D1 indisponível");
        if (sql.includes("SELECT uid, started_at, expires_at FROM trials")) {
          return (db.trials.get(String(values[0])) ?? null) as T | null;
        }
        if (sql.includes("SELECT plan, status, expires_at, activated_at FROM licenses")) {
          const license = [...db.licenses.values()].find(l => l.uid === values[0] && l.device_id === values[1]);
          return (license ? { plan: license.plan, status: license.status, expires_at: license.expires_at, activated_at: license.activated_at } : null) as T | null;
        }
        if (sql.includes("SELECT order_id FROM activation_events WHERE payment_id")) {
          const event = [...db.events.values()].find(e => e.payment_id === values[0]);
          return (event ? { order_id: event.order_id } : null) as T | null;
        }
        if (sql.includes("SELECT payment_id, uid, device_id, plan, outcome FROM activation_events")) {
          return (db.events.get(String(values[0])) ?? null) as T | null;
        }
        if (sql.includes("SELECT uid, device_id, last_order_id FROM licenses")) {
          return (db.licenses.get(String(values[0])) ?? null) as T | null;
        }
        if (sql.includes("SELECT outcome FROM activation_events WHERE order_id = ? AND payment_id")) {
          const e = db.events.get(String(values[0]));
          if (!e || e.payment_id !== values[1] || e.uid !== values[2] ||
              e.device_id !== values[3] || e.plan !== values[4]) return null;
          return { outcome: e.outcome } as T;
        }
        if (sql.includes("SELECT outcome FROM activation_events WHERE order_id")) {
          const e = db.events.get(String(values[0]));
          return (e ? { outcome: e.outcome } : null) as T | null;
        }
        if (sql.includes("SELECT 1 AS ok FROM licenses")) {
          const l = db.licenses.get(String(values[1]));
          return (l?.uid === values[0] && l.last_order_id === values[2] ? { ok: 1 } : null) as T | null;
        }
        throw new Error("Consulta não simulada: " + sql);
      },
      async run() {
        if (sql.includes("INSERT OR IGNORE INTO trials")) {
          const [deviceId, uid, startedAt, expiresAt] = values as [string, string, string, string, string];
          if (!db.trials.has(deviceId)) db.trials.set(deviceId, { uid, started_at: startedAt, expires_at: expiresAt });
          return { success: true };
        }
        if (sql.includes("INSERT INTO activation_events") && sql.includes("ON CONFLICT(order_id) DO UPDATE")) {
          const [order_id, payment_id, uid, device_id, plan, claim_token, processed_at] = values as
            [string, string, string, string, "annual" | "lifetime", string, string];
          const old = db.events.get(order_id);
          if (!old || (old.payment_id === payment_id && old.uid === uid && old.device_id === device_id && old.plan === plan)) {
            db.events.set(order_id, { order_id, payment_id, uid, device_id, plan, outcome: "activated", claim_token, processed_at });
          }
          return { success: true };
        }
        if (sql.includes("UPDATE activation_events SET outcome = 'activated'")) {
          const e = db.events.get(String(values[0]));
          if (e) e.outcome = "activated";
          return { success: true };
        }
        throw new Error("Comando não simulado: " + sql);
      }
    };
  }

  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    // O primeiro comando reivindica o pedido; o segundo só altera a licença
    // se o claim_token pertencer a esta execução.
    const claim = statements[0] as any;
    const license = statements[1] as any;
    const eventValues = claim.__values ?? null;
    // Captura parâmetros a partir do wrapper criado em prepare().
    await claim.run();
    await license.run();
    return [];
  }
}

test("licença legada com last_order_id igual não ganha mais 12 meses", async () => {
  const db = new FakeD1();
  const expiry = "2027-05-01T00:00:00.000Z";
  db.licenses.set("device-A", {
    uid: "user-A", device_id: "device-A", plan: "annual", status: "active",
    activated_at: "2026-05-01T00:00:00.000Z", expires_at: expiry,
    last_order_id: "order-old", updated_at: "2026-05-01T00:00:00.000Z"
  });
  const result = await activateApprovedOrderD1(db as unknown as D1Database, {
    orderId: "order-old", paymentId: "payment-old", uid: "user-A", deviceId: "device-A", plan: "annual"
  });
  assert.equal(result, "activated");
  assert.equal(db.licenses.get("device-A")?.expires_at, expiry);
  assert.equal(db.events.get("order-old")?.outcome, "activated");
});

test("repetição do mesmo pedido não cria nova renovação", async () => {
  const db = new FakeD1();
  const expiry = "2027-05-01T00:00:00.000Z";
  db.licenses.set("device-A", {
    uid: "user-A", device_id: "device-A", plan: "annual", status: "active",
    activated_at: "2026-05-01T00:00:00.000Z", expires_at: expiry,
    last_order_id: "order-1", updated_at: "2026-05-01T00:00:00.000Z"
  });
  const order = { orderId: "order-1", paymentId: "payment-1", uid: "user-A", deviceId: "device-A", plan: "annual" as const };
  assert.equal(await activateApprovedOrderD1(db as unknown as D1Database, order), "activated");
  assert.equal(await activateApprovedOrderD1(db as unknown as D1Database, order), "activated");
  assert.equal(db.licenses.get("device-A")?.expires_at, expiry);
});

test("payment_id associado a outro pedido é conflito", async () => {
  const db = new FakeD1();
  db.events.set("order-original", {
    order_id: "order-original", payment_id: "payment-shared", uid: "user-A",
    device_id: "device-A", plan: "annual", outcome: "activated",
    claim_token: "claim", processed_at: "2026-01-01T00:00:00.000Z"
  });
  const result = await activateApprovedOrderD1(db as unknown as D1Database, {
    orderId: "order-fraud", paymentId: "payment-shared", uid: "user-A", deviceId: "device-A", plan: "annual"
  });
  assert.equal(result, "device_conflict");
  assert.equal(db.events.size, 1);
});


test("consulta de licença retorna não encontrada para aparelho sem licença", async () => {
  const db = new FakeD1();
  assert.deepEqual(await getLicenseD1(db as unknown as D1Database, "user-A", "device-A"), {
    active: false, reason: "not_found"
  });
});

test("consulta de licença reconhece licença permanente ativa", async () => {
  const db = new FakeD1();
  db.licenses.set("device-A", {
    uid: "user-A", device_id: "device-A", plan: "lifetime", status: "active",
    activated_at: "2026-01-01T00:00:00.000Z", expires_at: null,
    last_order_id: "order-life", updated_at: "2026-01-01T00:00:00.000Z"
  });
  const result = await getLicenseD1(db as unknown as D1Database, "user-A", "device-A");
  assert.equal(result.active, true);
  assert.equal(result.reason, "active");
  assert.equal(result.plan, "lifetime");
  assert.equal(result.expiresAt, null);
});

test("consulta de licença identifica licença anual expirada", async () => {
  const db = new FakeD1();
  db.licenses.set("device-A", {
    uid: "user-A", device_id: "device-A", plan: "annual", status: "active",
    activated_at: "2024-01-01T00:00:00.000Z", expires_at: "2025-01-01T00:00:00.000Z",
    last_order_id: "order-expired", updated_at: "2024-01-01T00:00:00.000Z"
  });
  const result = await getLicenseD1(db as unknown as D1Database, "user-A", "device-A");
  assert.equal(result.active, false);
  assert.equal(result.reason, "expired");
});

test("trial é criado uma vez e mantém a data original em chamadas repetidas", async () => {
  const db = new FakeD1();
  const first = await registerTrialD1(db as unknown as D1Database, { uid: "user-A", deviceId: "device-A" });
  const second = await registerTrialD1(db as unknown as D1Database, { uid: "user-A", deviceId: "device-A" });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(second.startedAt, first.startedAt);
  assert.equal(second.expiresAt, first.expiresAt);
});

test("trial não pode ser transferido para outra conta no mesmo aparelho", async () => {
  const db = new FakeD1();
  await registerTrialD1(db as unknown as D1Database, { uid: "user-A", deviceId: "device-A" });
  const secondAccount = await registerTrialD1(db as unknown as D1Database, { uid: "user-B", deviceId: "device-A" });
  assert.equal(secondAccount.allowed, false);
  assert.equal(secondAccount.conflict, true);
  assert.equal(db.trials.get("device-A")?.uid, "user-A");
});

test("falha de leitura do D1 é propagada e não vira licença ativa", async () => {
  const db = new FakeD1();
  db.failReads = true;
  await assert.rejects(
    getLicenseD1(db as unknown as D1Database, "user-A", "device-A"),
    /D1 indisponível/
  );
});


test("trial iniciado há mais de 30 dias é recusado", async () => {
  const db = new FakeD1();
  const startedAt = new Date(Date.now() - 31 * 86400000).toISOString();
  const result = await registerTrialD1(db as unknown as D1Database, {
    uid: "user-A", deviceId: "device-expired", startedAt
  });
  assert.equal(result.allowed, false);
  assert.equal(result.status, "expired");
  assert.equal(result.daysRemaining, 0);
});

test("ativação rejeita pedido sem identificador de pagamento", async () => {
  const db = new FakeD1();
  await assert.rejects(
    activateApprovedOrderD1(db as unknown as D1Database, {
      orderId: "order-no-payment", uid: "user-A", deviceId: "device-A", plan: "annual"
    }),
    /Pedido sem identificador de pagamento/
  );
  assert.equal(db.events.size, 0);
});
