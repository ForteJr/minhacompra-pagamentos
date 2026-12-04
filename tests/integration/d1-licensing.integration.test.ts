import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  activateApprovedOrderD1,
  getLicenseD1,
  registerTrialD1
} from "../../src/d1-licensing";

const db = env.DB;

beforeAll(async () => {
  const statements = [
    `CREATE TABLE IF NOT EXISTS licenses (
      uid TEXT NOT NULL UNIQUE,
      device_id TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
      status TEXT NOT NULL CHECK (status = 'active'),
      activated_at TEXT NOT NULL,
      expires_at TEXT,
      last_order_id TEXT NOT NULL UNIQUE,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS trials (
      device_id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      started_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS activation_events (
      order_id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL UNIQUE,
      uid TEXT NOT NULL,
      device_id TEXT NOT NULL,
      plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
      outcome TEXT NOT NULL CHECK (outcome IN ('activated', 'device_conflict')),
      claim_token TEXT NOT NULL,
      processed_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_activation_events_device ON activation_events(device_id)",
    "CREATE INDEX IF NOT EXISTS idx_trials_uid ON trials(uid)"
  ];

  for (const statement of statements) {
    await db.prepare(statement).run();
  }
});
beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM activation_events"),
    db.prepare("DELETE FROM licenses"),
    db.prepare("DELETE FROM trials")
  ]);
});

describe("licenciamento com D1 local real", () => {
  it("cria trial uma única vez e impede transferir para outra conta", async () => {
    const first = await registerTrialD1(db, { uid: "uid-a", deviceId: "device-a" });
    const repeated = await registerTrialD1(db, { uid: "uid-a", deviceId: "device-a" });
    const otherAccount = await registerTrialD1(db, { uid: "uid-b", deviceId: "device-a" });

    expect(first.allowed).toBe(true);
    expect(repeated.startedAt).toBe(first.startedAt);
    expect(repeated.expiresAt).toBe(first.expiresAt);
    expect(otherAccount.allowed).toBe(false);
    expect(otherAccount.conflict).toBe(true);
  });

  it("recusa trial expirado", async () => {
    const startedAt = new Date(Date.now() - 31 * 86400000).toISOString();
    const result = await registerTrialD1(db, {
      uid: "uid-expired",
      deviceId: "device-expired",
      startedAt
    });

    expect(result.allowed).toBe(false);
    expect(result.status).toBe("expired");
    expect(result.daysRemaining).toBe(0);
  });

  it("ativa licença anual, consulta e não renova duas vezes o mesmo pedido", async () => {
    const order = {
      orderId: "order-annual",
      paymentId: "payment-annual",
      uid: "uid-annual",
      deviceId: "device-annual",
      plan: "annual" as const
    };

    expect(await activateApprovedOrderD1(db, order)).toBe("activated");
    const firstLicense = await getLicenseD1(db, order.uid, order.deviceId);
    expect(firstLicense.active).toBe(true);
    expect(firstLicense.plan).toBe("annual");

    expect(await activateApprovedOrderD1(db, order)).toBe("activated");
    const rows = await db.prepare(
      "SELECT COUNT(*) AS total FROM activation_events WHERE order_id = ?"
    ).bind(order.orderId).first<{ total: number }>();
    expect(rows?.total).toBe(1);
  });

  it("ativa licença permanente sem data de expiração", async () => {
    const order = {
      orderId: "order-lifetime",
      paymentId: "payment-lifetime",
      uid: "uid-lifetime",
      deviceId: "device-lifetime",
      plan: "lifetime" as const
    };

    expect(await activateApprovedOrderD1(db, order)).toBe("activated");
    const license = await getLicenseD1(db, order.uid, order.deviceId);
    expect(license.active).toBe(true);
    expect(license.plan).toBe("lifetime");
    expect(license.expiresAt).toBeNull();
  });

  it("não permite reutilizar pagamento em outro pedido", async () => {
    const first = {
      orderId: "order-original",
      paymentId: "payment-reused",
      uid: "uid-a",
      deviceId: "device-a",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-fraud",
      deviceId: "device-b"
    };

    expect(await activateApprovedOrderD1(db, first)).toBe("activated");
    expect(await activateApprovedOrderD1(db, second)).toBe("device_conflict");
    const count = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses WHERE device_id = ?"
    ).bind("device-b").first<{ total: number }>();
    expect(count?.total).toBe(0);
  });

  it("não permite vincular um mesmo aparelho a outra conta", async () => {
    const first = {
      orderId: "order-device-a",
      paymentId: "payment-device-a",
      uid: "uid-a",
      deviceId: "device-shared",
      plan: "annual" as const
    };
    const second = {
      orderId: "order-device-b",
      paymentId: "payment-device-b",
      uid: "uid-b",
      deviceId: "device-shared",
      plan: "annual" as const
    };

    expect(await activateApprovedOrderD1(db, first)).toBe("activated");
    expect(await activateApprovedOrderD1(db, second)).toBe("device_conflict");
    const license = await getLicenseD1(db, "uid-a", "device-shared");
    expect(license.active).toBe(true);
    expect((await getLicenseD1(db, "uid-b", "device-shared")).active).toBe(false);
  });

  it("renova plano anual em um novo pedido sem perder o prazo anterior", async () => {
    const first = {
      orderId: "order-renewal-1",
      paymentId: "payment-renewal-1",
      uid: "uid-renewal",
      deviceId: "device-renewal",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-renewal-2",
      paymentId: "payment-renewal-2"
    };

    expect(await activateApprovedOrderD1(db, first)).toBe("activated");
    const before = await db.prepare(
      "SELECT expires_at FROM licenses WHERE device_id = ?"
    ).bind(first.deviceId).first<{ expires_at: string }>();
    expect(before?.expires_at).toBeTruthy();

    expect(await activateApprovedOrderD1(db, second)).toBe("activated");
    const after = await db.prepare(
      "SELECT expires_at, last_order_id FROM licenses WHERE device_id = ?"
    ).bind(first.deviceId).first<{ expires_at: string; last_order_id: string }>();

    expect(after?.last_order_id).toBe(second.orderId);
    expect(new Date(after!.expires_at).getTime()).toBeGreaterThanOrEqual(
      new Date(before!.expires_at).getTime() + 364 * 86400000
    );
  });

  it("ativa dois pedidos anuais simultâneos da mesma conta sem perder renovação", async () => {
    const first = {
      orderId: "order-race-a",
      paymentId: "payment-race-a",
      uid: "uid-race",
      deviceId: "device-race",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-race-b",
      paymentId: "payment-race-b"
    };

    const results = await Promise.all([
      activateApprovedOrderD1(db, first),
      activateApprovedOrderD1(db, second)
    ]);
    expect(results).toEqual(["activated", "activated"]);

    const license = await db.prepare(
      "SELECT expires_at FROM licenses WHERE device_id = ?"
    ).bind(first.deviceId).first<{ expires_at: string }>();
    expect(new Date(license!.expires_at).getTime()).toBeGreaterThanOrEqual(
      Date.now() + 729 * 86400000
    );

    const outcomes = await db.prepare(
      "SELECT COUNT(*) AS total FROM activation_events WHERE device_id = ? AND outcome = 'activated'"
    ).bind(first.deviceId).first<{ total: number }>();
    expect(outcomes?.total).toBe(2);
  });

  it("permite somente uma conta quando dois pagamentos concorrem pelo mesmo aparelho", async () => {
    const first = {
      orderId: "order-account-race-a",
      paymentId: "payment-account-race-a",
      uid: "uid-account-a",
      deviceId: "device-account-race",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-account-race-b",
      paymentId: "payment-account-race-b",
      uid: "uid-account-b"
    };

    const results = await Promise.all([
      activateApprovedOrderD1(db, first),
      activateApprovedOrderD1(db, second)
    ]);
    expect(results.filter(result => result === "activated")).toHaveLength(1);
    expect(results.filter(result => result === "device_conflict")).toHaveLength(1);

    const licenses = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses WHERE device_id = ?"
    ).bind(first.deviceId).first<{ total: number }>();
    expect(licenses?.total).toBe(1);
  });

  it("não permite que o mesmo pagamento seja reivindicado por pedidos simultâneos", async () => {
    const first = {
      orderId: "order-payment-race-a",
      paymentId: "payment-payment-race",
      uid: "uid-payment-a",
      deviceId: "device-payment-a",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-payment-race-b",
      uid: "uid-payment-b",
      deviceId: "device-payment-b"
    };

    const results = await Promise.all([
      activateApprovedOrderD1(db, first),
      activateApprovedOrderD1(db, second)
    ]);
    expect(results.filter(result => result === "activated")).toHaveLength(1);
    expect(results.filter(result => result === "device_conflict")).toHaveLength(1);

    const events = await db.prepare(
      "SELECT COUNT(*) AS total FROM activation_events WHERE payment_id = ?"
    ).bind(first.paymentId).first<{ total: number }>();
    const licenses = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses"
    ).first<{ total: number }>();
    expect(events?.total).toBe(1);
    expect(licenses?.total).toBe(1);
  });

  it("recusa vincular a mesma conta a um segundo aparelho", async () => {
    const first = {
      orderId: "order-same-account-first",
      paymentId: "payment-same-account-first",
      uid: "uid-same-account",
      deviceId: "device-first",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-same-account-second",
      paymentId: "payment-same-account-second",
      deviceId: "device-second"
    };

    expect(await activateApprovedOrderD1(db, first)).toBe("activated");
    expect(await activateApprovedOrderD1(db, second)).toBe("device_conflict");
    expect((await getLicenseD1(db, first.uid, first.deviceId)).active).toBe(true);
    expect((await getLicenseD1(db, first.uid, second.deviceId)).active).toBe(false);
  });

  it("resolve concorrência da mesma conta em dois aparelhos sem erro operacional", async () => {
    const first = {
      orderId: "order-same-account-race-a",
      paymentId: "payment-same-account-race-a",
      uid: "uid-same-account-race",
      deviceId: "device-same-account-a",
      plan: "annual" as const
    };
    const second = {
      ...first,
      orderId: "order-same-account-race-b",
      paymentId: "payment-same-account-race-b",
      deviceId: "device-same-account-b"
    };

    const results = await Promise.all([
      activateApprovedOrderD1(db, first),
      activateApprovedOrderD1(db, second)
    ]);
    expect(results.filter(result => result === "activated")).toHaveLength(1);
    expect(results.filter(result => result === "device_conflict")).toHaveLength(1);

    const licenses = await db.prepare(
      "SELECT COUNT(*) AS total FROM licenses WHERE uid = ?"
    ).bind(first.uid).first<{ total: number }>();
    expect(licenses?.total).toBe(1);
  });

  it("webhooks simultâneos do mesmo pedido ativam uma única vez", async () => {
    const order = {
      orderId: "order-concurrent",
      paymentId: "payment-concurrent",
      uid: "uid-concurrent",
      deviceId: "device-concurrent",
      plan: "annual" as const
    };

    const results = await Promise.all([
      activateApprovedOrderD1(db, order),
      activateApprovedOrderD1(db, order)
    ]);

    expect(results).toEqual(["activated", "activated"]);
    const events = await db.prepare(
      "SELECT COUNT(*) AS total FROM activation_events WHERE order_id = ?"
    ).bind(order.orderId).first<{ total: number }>();
    const license = await db.prepare(
      "SELECT last_order_id, expires_at FROM licenses WHERE device_id = ?"
    ).bind(order.deviceId).first<{ last_order_id: string; expires_at: string }>();

    expect(events?.total).toBe(1);
    expect(license?.last_order_id).toBe(order.orderId);
    expect(license?.expires_at).toBeTruthy();
  });

});
