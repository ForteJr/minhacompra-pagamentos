import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../src/index";

const db = env.DB;
const records = new Map<string, string>();
const kv = {
  get: async (key: string) => records.get(key) ?? null,
  put: async (key: string, value: string) => { records.set(key, value); }
};

async function signature(paymentId: string, requestId: string, timestamp: string, secret: string) {
  const manifest = `id:${paymentId};request-id:${requestId};ts:${timestamp};`;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest)));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return `ts=${timestamp},v1=${hex}`;
}

async function prepareSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS licenses (
      uid TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
      status TEXT NOT NULL CHECK (status = 'active'), activated_at TEXT NOT NULL,
      expires_at TEXT, last_order_id TEXT NOT NULL UNIQUE, updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS trials (
      device_id TEXT PRIMARY KEY, uid TEXT NOT NULL, started_at TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS activation_events (
      order_id TEXT PRIMARY KEY, payment_id TEXT NOT NULL UNIQUE, uid TEXT NOT NULL,
      device_id TEXT NOT NULL, plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
      outcome TEXT NOT NULL CHECK (outcome IN ('activated', 'device_conflict')),
      claim_token TEXT NOT NULL, processed_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_activation_events_device ON activation_events(device_id)",
    "CREATE INDEX IF NOT EXISTS idx_trials_uid ON trials(uid)"
  ];
  for (const sql of statements) await db.prepare(sql).run();
}

function makeEnv(includeDb = true) {
  return {
    ORDERS: kv,
    ...(includeDb ? { DB: db } : {}),
    MP_ACCESS_TOKEN: "test-access-token",
    MP_WEBHOOK_SECRET: "test-webhook-secret",
    LICENSE_ANNUAL_PRICE_CENTS: "990",
    LICENSE_LIFETIME_PRICE_CENTS: "2990",
    FIREBASE_PROJECT_ID: "minhacompra-4f16b"
  } as never;
}

beforeAll(prepareSchema);
beforeEach(async () => {
  records.clear();
  await db.batch([
    db.prepare("DELETE FROM activation_events"),
    db.prepare("DELETE FROM licenses"),
    db.prepare("DELETE FROM trials")
  ]);
  vi.unstubAllGlobals();
});

describe("rotas HTTP reais do Worker com D1", () => {
  it("confirma webhook aprovado e grava licença no D1", async () => {
    const order = {
      orderId: "http-order-annual", uid: "http-user", plan: "annual" as const,
      deviceId: "http-device-01", paymentId: "7654321", status: "pending" as const,
      activationStatus: "waiting_payment" as const, amountCents: 990,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    records.set(`order:${order.orderId}`, JSON.stringify(order));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      id: 7654321, status: "approved", external_reference: order.orderId,
      transaction_amount: 9.9, currency_id: "BRL"
    }), { status: 200, headers: { "content-type": "application/json" } })));

    const requestId = "http-request-1";
    const timestamp = "1700000000";
    const headers = new Headers({
      "content-type": "application/json",
      "x-request-id": requestId,
      "x-signature": await signature(order.paymentId!, requestId, timestamp, "test-webhook-secret")
    });
    const request = new Request(
      "https://worker.test/api/webhook?type=payment&data.id=7654321",
      { method: "POST", headers, body: JSON.stringify({ type: "payment", data: { id: "7654321" } }) }
    );

    const response = await worker.fetch(request, makeEnv(), {} as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });

    const license = await db.prepare(
      "SELECT uid, device_id, plan, last_order_id FROM licenses WHERE device_id = ?"
    ).bind(order.deviceId).first<{ uid: string; device_id: string; plan: string; last_order_id: string }>();
    expect(license).toEqual({
      uid: order.uid, device_id: order.deviceId, plan: "annual", last_order_id: order.orderId
    });

    const savedOrder = JSON.parse(records.get(`order:${order.orderId}`)!);
    expect(savedOrder.status).toBe("approved");
    expect(savedOrder.activationStatus).toBe("activated");
  });

  it("webhook repetido não estende duas vezes a mesma licença", async () => {
    const order = {
      orderId: "http-order-repeat", uid: "http-user-repeat", plan: "annual" as const,
      deviceId: "http-device-repeat", paymentId: "7654322", status: "pending" as const,
      activationStatus: "waiting_payment" as const, amountCents: 990,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    records.set(`order:${order.orderId}`, JSON.stringify(order));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      id: 7654322, status: "approved", external_reference: order.orderId,
      transaction_amount: 9.9, currency_id: "BRL"
    }), { status: 200 })));

    const requestId = "http-request-repeat";
    const timestamp = "1700000001";
    const sig = await signature(order.paymentId!, requestId, timestamp, "test-webhook-secret");
    const makeRequest = () => new Request(
      "https://worker.test/api/webhook?type=payment&data.id=7654322",
      { method: "POST", headers: {
        "content-type": "application/json", "x-request-id": requestId, "x-signature": sig
      }, body: JSON.stringify({ type: "payment", data: { id: "7654322" } }) }
    );

    expect((await worker.fetch(makeRequest(), makeEnv(), {} as never)).status).toBe(200);
    const before = await db.prepare("SELECT expires_at FROM licenses WHERE device_id = ?")
      .bind(order.deviceId).first<{ expires_at: string }>();
    expect((await worker.fetch(makeRequest(), makeEnv(), {} as never)).status).toBe(200);
    const after = await db.prepare("SELECT expires_at FROM licenses WHERE device_id = ?")
      .bind(order.deviceId).first<{ expires_at: string }>();
    expect(after?.expires_at).toBe(before?.expires_at);
  });

  it("não confirma pagamento aprovado quando o binding D1 está ausente", async () => {
    const order = {
      orderId: "http-order-no-db", uid: "http-user-no-db", plan: "annual" as const,
      deviceId: "http-device-no-db", paymentId: "7654323", status: "pending" as const,
      activationStatus: "waiting_payment" as const, amountCents: 990,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    records.set(`order:${order.orderId}`, JSON.stringify(order));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      id: 7654323, status: "approved", external_reference: order.orderId,
      transaction_amount: 9.9, currency_id: "BRL"
    }), { status: 200 })));

    const requestId = "http-request-no-db";
    const timestamp = "1700000002";
    const request = new Request(
      "https://worker.test/api/webhook?type=payment&data.id=7654323",
      { method: "POST", headers: {
        "content-type": "application/json", "x-request-id": requestId,
        "x-signature": await signature(order.paymentId!, requestId, timestamp, "test-webhook-secret")
      }, body: JSON.stringify({ type: "payment", data: { id: "7654323" } }) }
    );

    const response = await worker.fetch(request, makeEnv(false), {} as never);
    expect(response.status).toBe(503);
    const savedOrder = JSON.parse(records.get(`order:${order.orderId}`)!);
    expect(savedOrder.status).toBe("pending");
  });

  it("exige autenticação nas rotas de PIX, pedido, licença e teste", async () => {
    const cases = [
      new Request("https://worker.test/api/pix", { method: "POST", body: "{}" }),
      new Request("https://worker.test/api/orders/order-1"),
      new Request("https://worker.test/api/license?deviceId=device-123"),
      new Request("https://worker.test/api/trial", { method: "POST", body: JSON.stringify({ deviceId: "device-123" }) })
    ];
    for (const request of cases) {
      const response = await worker.fetch(request, makeEnv(), {} as never);
      expect(response.status).toBe(401);
    }
  });
});
