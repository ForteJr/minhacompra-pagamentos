export function isAllowedOrigin(origin: string | null, configured: string | undefined): boolean {
  // Chamadas nativas e servidor-servidor não enviam Origin.
  if (!origin) return true;
  if (!configured) return false;

  let normalized: string;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")) {
      return false;
    }
    normalized = parsed.origin;
  } catch {
    return false;
  }

  return configured.split(",").map(value => value.trim()).filter(Boolean).includes(normalized);
}

export function paymentMatchesOrder(
  payment: { id?: number; external_reference?: string; currency_id?: string; transaction_amount?: number },
  order: { paymentId?: string; orderId: string; amountCents: number },
  receivedPaymentId: string
): boolean {
  return typeof payment.id === "number" &&
    String(payment.id) === receivedPaymentId &&
    String(payment.id) === order.paymentId &&
    payment.external_reference === order.orderId &&
    payment.currency_id === "BRL" &&
    Number.isFinite(payment.transaction_amount) &&
    Math.round((payment.transaction_amount as number) * 100) === order.amountCents;
}
