export type LegacyKvInventory = {
  scannedKeys: number;
  orders: { total: number; byStatus: Record<string, number>; byPlan: Record<string, number>; malformed: number; missingFields: number };
  licensesByDevice: number;
  licensesByUid: number;
  trialsByDevice: number;
  unknownKeys: number;
  issues: Array<{ category: string; reason: string; count: number }>;
  readOnly: true;
};

type KVReader = Pick<KVNamespace, "list" | "get">;

const isDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * Inventário estritamente somente leitura. Não imprime UIDs, e-mails, IDs de
 * pagamento, QR codes nem conteúdo bruto. Não grava, apaga ou altera KV.
 */
export async function inventoryLegacyKv(kv: KVReader): Promise<LegacyKvInventory> {
  const result: LegacyKvInventory = {
    scannedKeys: 0,
    orders: { total: 0, byStatus: {}, byPlan: {}, malformed: 0, missingFields: 0 },
    licensesByDevice: 0,
    licensesByUid: 0,
    trialsByDevice: 0,
    unknownKeys: 0,
    issues: [],
    readOnly: true
  };
  const issueCounts = new Map<string, number>();
  const addIssue = (category: string, reason: string) => {
    const key = `${category}|${reason}`;
    issueCounts.set(key, (issueCounts.get(key) ?? 0) + 1);
  };

  let cursor: string | undefined;
  do {
    const page = await kv.list({ cursor, limit: 1000 });
    for (const item of page.keys) {
      result.scannedKeys++;
      const key = item.name;
      const category = key.startsWith("order:") ? "order" :
        key.startsWith("license:device:") ? "license-device" :
        key.startsWith("license:uid:") ? "license-uid" :
        key.startsWith("trial:device:") ? "trial-device" : "unknown";
      if (category === "order") result.orders.total++;

      if (category === "unknown") {
        result.unknownKeys++;
        continue;
      }
      const raw = await kv.get(key);
      if (raw === null) {
        addIssue(category, "key-without-readable-value");
        continue;
      }
      let value: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not-object");
        value = parsed as Record<string, unknown>;
      } catch {
        if (category === "order") result.orders.malformed++;
        addIssue(category, "invalid-json-or-shape");
        continue;
      }

      if (category === "order") {
        const status = typeof value.status === "string" ? value.status : "missing";
        const plan = typeof value.plan === "string" ? value.plan : "missing";
        result.orders.byStatus[status] = (result.orders.byStatus[status] ?? 0) + 1;
        result.orders.byPlan[plan] = (result.orders.byPlan[plan] ?? 0) + 1;
        const valid = typeof value.orderId === "string" && key === `order:${value.orderId}` &&
          typeof value.uid === "string" && value.uid.length > 0 &&
          (plan === "annual" || plan === "lifetime") &&
          ["pending", "approved", "rejected", "cancelled"].includes(status) &&
          Number.isSafeInteger(value.amountCents) && (value.amountCents as number) > 0 &&
          isDate(value.createdAt) && isDate(value.updatedAt);
        if (!valid) {
          result.orders.missingFields++;
          addIssue("order", "invalid-or-incomplete-order-fields");
        }
        if (value.paymentId !== undefined && typeof value.paymentId !== "string") {
          addIssue("order", "invalid-payment-id-type");
        }
      } else if (category === "license-device") {
        result.licensesByDevice++;
        if (!value.uid || !value.deviceId || key !== `license:device:${String(value.deviceId)}`) {
          addIssue(category, "invalid-or-inconsistent-key-fields");
        }
      } else if (category === "license-uid") {
        result.licensesByUid++;
        if (!value.uid || key !== `license:uid:${String(value.uid)}` || !value.deviceId) {
          addIssue(category, "invalid-or-inconsistent-key-fields");
        }
      } else {
        result.trialsByDevice++;
        if (!value.uid || !value.deviceId || key !== `trial:device:${String(value.deviceId)}` ||
            !isDate(value.startedAt) || !isDate(value.expiresAt) || !isDate(value.createdAt)) {
          addIssue(category, "invalid-or-incomplete-trial-fields");
        }
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  result.issues = [...issueCounts.entries()].map(([key, count]) => {
    const [category, reason] = key.split("|");
    return { category, reason, count };
  });
  return result;
}
