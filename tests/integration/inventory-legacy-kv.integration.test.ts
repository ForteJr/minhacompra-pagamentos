import { describe, expect, it } from "vitest";
import { inventoryLegacyKv } from "../../src/inventory-legacy-kv";

function fakeKv(entries: Record<string, string>) {
  const values = new Map(Object.entries(entries));
  let reads = 0;
  return {
    values,
    getReads: () => reads,
    get: async (key: string) => { reads++; return values.get(key) ?? null; },
    list: async ({ cursor, limit }: { cursor?: string; limit?: number }) => {
      const all = [...values.keys()].sort();
      const start = cursor ? Math.max(0, all.findIndex(k => k > cursor)) : 0;
      const page = all.slice(start, start + (limit ?? 1000));
      const complete = start + page.length >= all.length;
      return {
        keys: page.map(name => ({ name })),
        list_complete: complete,
        cursor: complete ? undefined : page[page.length - 1]
      };
    }
  };
}

describe("inventário KV somente leitura", () => {
  it("conta pedidos, licenças, testes e chaves desconhecidas sem alterar dados", async () => {
    const order = {
      orderId: "order-001", uid: "private-user-id", plan: "annual",
      paymentId: "private-payment-id", status: "approved", amountCents: 990,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z"
    };
    const data = {
      "order:order-001": JSON.stringify(order),
      "order:order-002": "{broken",
      "license:device:device-01": JSON.stringify({ uid: "u1", deviceId: "device-01" }),
      "license:uid:u1": JSON.stringify({ uid: "u1", deviceId: "device-01" }),
      "trial:device:device-02": JSON.stringify({
        uid: "u2", deviceId: "device-02",
        startedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-31T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z"
      }),
      "other:metadata": "untouched"
    };
    const kv = fakeKv(data);
    const before = [...kv.values.entries()];
    const report = await inventoryLegacyKv(kv as unknown as KVNamespace);

    expect(report.readOnly).toBe(true);
    expect(report.scannedKeys).toBe(6);
    expect(report.orders.total).toBe(1);
    expect(report.orders.byStatus.approved).toBe(1);
    expect(report.orders.byPlan.annual).toBe(1);
    expect(report.orders.malformed).toBe(1);
    expect(report.licensesByDevice).toBe(1);
    expect(report.licensesByUid).toBe(1);
    expect(report.trialsByDevice).toBe(1);
    expect(report.unknownKeys).toBe(1);
    expect([...kv.values.entries()]).toEqual(before);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("private-user-id");
    expect(serialized).not.toContain("private-payment-id");
  });

  it("aponta pedidos com campos incompletos sem revelar valores", async () => {
    const kv = fakeKv({
      "order:bad": JSON.stringify({ orderId: "wrong", uid: "", status: "mystery" })
    });
    const report = await inventoryLegacyKv(kv as unknown as KVNamespace);
    expect(report.orders.missingFields).toBe(1);
    expect(report.issues).toContainEqual({
      category: "order", reason: "invalid-or-incomplete-order-fields", count: 1
    });
  });
});
