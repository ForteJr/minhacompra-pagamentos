import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedOrigin, paymentMatchesOrder } from "../src/security.ts";

test("CORS aceita somente origem HTTPS explicitamente permitida", () => {
  assert.equal(isAllowedOrigin("https://app.exemplo.com", "https://app.exemplo.com"), true);
  assert.equal(isAllowedOrigin("https://evil.exemplo", "https://app.exemplo.com"), false);
  assert.equal(isAllowedOrigin("null", "https://app.exemplo.com"), false);
  assert.equal(isAllowedOrigin("https://app.exemplo.com.evil.test", "https://app.exemplo.com"), false);
});

test("CORS nega origens web quando a allowlist não foi configurada", () => {
  assert.equal(isAllowedOrigin("https://app.exemplo.com", undefined), false);
  assert.equal(isAllowedOrigin(null, undefined), true);
});

test("CORS rejeita origem malformada e esquema inseguro", () => {
  assert.equal(isAllowedOrigin("not-an-origin", "not-an-origin"), false);
  assert.equal(isAllowedOrigin("http://app.exemplo.com", "http://app.exemplo.com"), false);
});

test("webhook exige ID, referência, moeda e valor vinculados ao pedido", () => {
  const order = { orderId: "order-123", paymentId: "987654", amountCents: 990 };
  const payment = { id: 987654, external_reference: "order-123", currency_id: "BRL", transaction_amount: 9.9 };
  assert.equal(paymentMatchesOrder(payment, order, "987654"), true);
  assert.equal(paymentMatchesOrder({ ...payment, id: 123 }, order, "987654"), false);
  assert.equal(paymentMatchesOrder({ ...payment, external_reference: "outro-pedido" }, order, "987654"), false);
  assert.equal(paymentMatchesOrder({ ...payment, currency_id: "USD" }, order, "987654"), false);
  assert.equal(paymentMatchesOrder({ ...payment, transaction_amount: 29.9 }, order, "987654"), false);
  assert.equal(paymentMatchesOrder(payment, order, "000987654"), false);
});

test("webhook não aceita valor ausente ou não numérico", () => {
  const order = { orderId: "order-123", paymentId: "987654", amountCents: 990 };
  assert.equal(paymentMatchesOrder({ id: 987654, external_reference: "order-123", currency_id: "BRL" }, order, "987654"), false);
  assert.equal(paymentMatchesOrder({ id: 987654, external_reference: "order-123", currency_id: "BRL", transaction_amount: Number.NaN }, order, "987654"), false);
});
