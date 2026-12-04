import test from "node:test";
import assert from "node:assert/strict";
import { activateApprovedOrderD1 } from "../src/d1-licensing.ts";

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

  prepare(sql: string) {
    let values: unknown[] = [];
    const db = this;
    return {
      bind(...args: unknown[]) { values = args; return this; },
      async first<T>() {
        if (db.failReads) throw new Error("D1 indisponível");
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
