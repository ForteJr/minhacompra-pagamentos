import { createRemoteJWKSet, jwtVerify } from "jose";
import { isAllowedOrigin, paymentMatchesOrder } from "./security";

interface Env {
  ORDERS: KVNamespace;
  MP_ACCESS_TOKEN: string;
  MP_WEBHOOK_SECRET: string;
  LICENSE_ANNUAL_PRICE_CENTS: string;
  LICENSE_LIFETIME_PRICE_CENTS: string;
  FIREBASE_PROJECT_ID: string;
  CORS_ALLOWED_ORIGINS?: string;
}

type OrderRecord = {
  orderId: string;
  uid: string;
  plan: "annual" | "lifetime";
  deviceId: string;
  paymentId?: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  activationStatus?: "waiting_payment" | "activated" | "device_conflict";
  amountCents: number;
  createdAt: string;
  updatedAt: string;
};

type LicenseRecord = {
  uid: string;
  deviceId: string;
  plan: "annual" | "lifetime";
  status: "active";
  activatedAt: string;
  expiresAt: string | null;
  lastOrderId: string;
};

type TrialRecord = {
  uid: string;
  deviceId: string;
  startedAt: string;
  expiresAt: string;
  createdAt: string;
};

const firebaseKeys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function corsHeaders(request: Request, env: Env): Headers {
  const origin = request.headers.get("Origin");
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Request-Id",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  });
  if (origin && isAllowedOrigin(origin, env.CORS_ALLOWED_ORIGINS)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}

async function authenticatedUid(request: Request, env: Env): Promise<string | null> {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;

  try {
    const token = header.slice(7);
    const { payload } = await jwtVerify(token, firebaseKeys, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID
    });
    if (typeof payload.sub !== "string" || !payload.sub) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

function validDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(value);
}

async function createPix(request: Request, env: Env, uid: string): Promise<Response> {
  let body: { email?: string; plan?: string; deviceId?: string };
  try {
    body = await request.json() as { email?: string; plan?: string; deviceId?: string };
  } catch {
    return json({ error: "JSON inválido." }, 400);
  }

  if (body.plan !== "annual" && body.plan !== "lifetime") {
    return json({ error: "Selecione um plano válido: annual ou lifetime." }, 400);
  }
  const plan = body.plan;
  const deviceId = body.deviceId;
  if (!validDeviceId(deviceId)) return json({ error: "Identificador do aparelho inválido ou ausente." }, 400);

  const existingLicenseRaw = await env.ORDERS.get(`license:uid:${uid}`);
  if (existingLicenseRaw) {
    const existingLicense = JSON.parse(existingLicenseRaw) as LicenseRecord;
    if (existingLicense.deviceId !== deviceId) {
      return json({ error: "Esta conta já possui uma licença vinculada a outro aparelho." }, 409);
    }
  }
  const deviceLicenseRaw = await env.ORDERS.get(`license:device:${deviceId}`);
  if (deviceLicenseRaw) {
    const deviceLicense = JSON.parse(deviceLicenseRaw) as LicenseRecord;
    if (deviceLicense.uid !== uid) {
      return json({ error: "Este aparelho já está vinculado a outra conta." }, 409);
    }
    if (deviceLicense.plan === "lifetime" && plan === "annual") {
      return json({ error: "Este aparelho já possui uma licença permanente ativa." }, 409);
    }
  }

  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Informe um e-mail válido para o pagamento." }, 400);
  }

  const configuredPrice = plan === "annual"
    ? env.LICENSE_ANNUAL_PRICE_CENTS
    : env.LICENSE_LIFETIME_PRICE_CENTS;
  const priceCents = Number(configuredPrice);
  if (!Number.isSafeInteger(priceCents) || priceCents < 100) {
    return json({ error: "Preço do plano ainda não configurado no servidor." }, 503);
  }
  if (!env.MP_ACCESS_TOKEN) return json({ error: "Credencial do Mercado Pago não configurada." }, 503);

  const orderId = crypto.randomUUID();
  const amount = Number((priceCents / 100).toFixed(2));
  const now = new Date().toISOString();

  const mpResponse = await fetch("https://api.mercadopago.com/v1/payments", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.MP_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": orderId
    },
    body: JSON.stringify({
      transaction_amount: amount,
      description: plan === "annual"
        ? "Plano anual MinhaCompra - 12 meses"
        : "Licença permanente MinhaCompra",
      payment_method_id: "pix",
      payer: { email },
      external_reference: orderId,
      notification_url: "https://minhacompra-pagamentos.forte-jr.workers.dev/api/webhook"
    })
  });

  const payment = await mpResponse.json() as {
    id?: number;
    status?: string;
    message?: string;
    point_of_interaction?: {
      transaction_data?: { qr_code?: string; qr_code_base64?: string; ticket_url?: string };
    };
  };

  if (!mpResponse.ok || !payment.id) {
    return json({ error: "Não foi possível criar o PIX.", details: payment.message || "Falha no provedor." }, 502);
  }

  const record: OrderRecord = {
    orderId,
    uid,
    plan,
    deviceId,
    paymentId: String(payment.id),
    status: "pending",
    activationStatus: "waiting_payment",
    amountCents: priceCents,
    createdAt: now,
    updatedAt: now
  };
  await env.ORDERS.put(`order:${orderId}`, JSON.stringify(record));

  const pix = payment.point_of_interaction?.transaction_data;
  return json({
    orderId,
    paymentId: String(payment.id),
    status: "pending",
    activationStatus: "waiting_payment",
    plan,
    amount,
    qrCode: pix?.qr_code || null,
    qrCodeBase64: pix?.qr_code_base64 || null,
    ticketUrl: pix?.ticket_url || null
  }, 201);
}

async function verifyWebhookSignature(request: Request, env: Env, paymentId: string): Promise<boolean> {
  const signature = request.headers.get("x-signature") || "";
  const requestId = request.headers.get("x-request-id") || "";
  const parts = Object.fromEntries(signature.split(",").map(part => {
    const [key, ...value] = part.trim().split("=");
    return [key, value.join("=")];
  }));
  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1 || !requestId || !env.MP_WEBHOOK_SECRET) return false;

  const manifest = `id:${paymentId};request-id:${requestId};ts:${ts};`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.MP_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest)));
  const expected = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (expected.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}


function addOneYear(date: Date): Date {
  const result = new Date(date);
  result.setUTCFullYear(result.getUTCFullYear() + 1);
  return result;
}

async function activateApprovedOrder(env: Env, order: OrderRecord): Promise<void> {
  if (!validDeviceId(order.deviceId)) {
    order.activationStatus = "device_conflict";
    order.updatedAt = new Date().toISOString();
    await env.ORDERS.put(`order:${order.orderId}`, JSON.stringify(order));
    return;
  }
  const licenseKey = `license:device:${order.deviceId}`;
  const existingRaw = await env.ORDERS.get(licenseKey);
  const existing = existingRaw ? JSON.parse(existingRaw) as LicenseRecord : null;

  // Webhooks podem ser reenviados: não estender duas vezes o mesmo pedido anual.
  if (existing?.lastOrderId === order.orderId) {
    order.activationStatus = "activated";
    order.updatedAt = new Date().toISOString();
    await env.ORDERS.put(`order:${order.orderId}`, JSON.stringify(order));
    return;
  }

  if (existing && (existing.deviceId !== order.deviceId || existing.uid !== order.uid)) {
    order.activationStatus = "device_conflict";
    order.updatedAt = new Date().toISOString();
    await env.ORDERS.put(`order:${order.orderId}`, JSON.stringify(order));
    return;
  }

  const now = new Date();
  let license: LicenseRecord;
  if (existing?.plan === "lifetime" || order.plan === "lifetime") {
    license = {
      uid: order.uid, deviceId: order.deviceId, plan: "lifetime",
      status: "active", activatedAt: existing?.activatedAt || now.toISOString(),
      expiresAt: null, lastOrderId: order.orderId
    };
  } else {
    const oldExpiry = existing?.expiresAt ? new Date(existing.expiresAt) : now;
    const base = oldExpiry > now ? oldExpiry : now;
    license = {
      uid: order.uid, deviceId: order.deviceId, plan: "annual",
      status: "active", activatedAt: existing?.activatedAt || now.toISOString(),
      expiresAt: addOneYear(base).toISOString(), lastOrderId: order.orderId
    };
  }

  await env.ORDERS.put(licenseKey, JSON.stringify(license));
  await env.ORDERS.put(`license:uid:${order.uid}`, JSON.stringify(license));
  order.activationStatus = "activated";
  order.updatedAt = now.toISOString();
  await env.ORDERS.put(`order:${order.orderId}`, JSON.stringify(order));
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const body = await request.json().catch(() => ({})) as { data?: { id?: string | number }; type?: string };
  const queryType = url.searchParams.get("type");
  const queryPaymentId = url.searchParams.get("data.id") || "";
  // Para o tópico Pagamentos, o Mercado Pago documenta data.id na query string
  // como o identificador usado no manifesto da assinatura.
  if (queryType !== "payment" || !queryPaymentId) {
    return json({ error: "Notificação de pagamento inválida ou incompleta." }, 400);
  }
  const paymentId = queryPaymentId.toLowerCase();
  if (body.type && body.type !== "payment") {
    return json({ error: "Tipo de notificação não permitido." }, 400);
  }
  if (body.data?.id !== undefined && String(body.data.id).toLowerCase() !== paymentId) {
    return json({ error: "Identificador do pagamento divergente." }, 400);
  }

  if (!await verifyWebhookSignature(request, env, paymentId)) {
    return json({ error: "Assinatura do webhook inválida." }, 401);
  }

  const lookup = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { "Authorization": `Bearer ${env.MP_ACCESS_TOKEN}` }
  });
  if (!lookup.ok) return json({ error: "Não foi possível consultar o pagamento." }, 502);

  const payment = await lookup.json() as {
    id?: number;
    status?: string;
    external_reference?: string;
    transaction_amount?: number;
    currency_id?: string;
  };
  const orderId = payment.external_reference;
  if (!orderId) return json({ received: true });

  const key = `order:${orderId}`;
  const raw = await env.ORDERS.get(key);
  if (!raw) {
    // O pedido pode ainda não ter sido gravado quando o webhook chega.
    // Responder com erro temporário solicita nova tentativa do provedor.
    return json({ error: "Pedido ainda não disponível; tente novamente." }, 503);
  }
  const order = JSON.parse(raw) as OrderRecord;

  // Nenhum status altera o pedido sem confirmar ID, referência, moeda e valor.
  if (!paymentMatchesOrder(payment, order, paymentId)) {
    return json({ error: "Pagamento não corresponde ao pedido." }, 409);
  }

  // Um webhook atrasado nunca rebaixa uma licença já aprovada.
  if (order.status === "approved") return json({ received: true });

  if (payment.status === "approved") {
    order.status = "approved";
    await activateApprovedOrder(env, order);
  } else if (payment.status === "rejected" || payment.status === "cancelled") {
    order.status = payment.status;
    order.updatedAt = new Date().toISOString();
    await env.ORDERS.put(key, JSON.stringify(order));
  }

  // A licença é registrada após confirmação do pagamento; a liberação efetiva depende do app validar este registro.
  return json({ received: true });
}


async function getOrder(env: Env, uid: string, orderId: string): Promise<Response> {
  const raw = await env.ORDERS.get(`order:${orderId}`);
  if (!raw) return json({ error: "Pedido não encontrado." }, 404);
  const order = JSON.parse(raw) as OrderRecord;
  if (order.uid !== uid) return json({ error: "Acesso negado." }, 403);
  return json({
    orderId: order.orderId,
    status: order.status,
    activationStatus: order.activationStatus || "waiting_payment",
    plan: order.plan,
    amountCents: order.amountCents,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  });
}

async function registerTrial(request: Request, env: Env, uid: string): Promise<Response> {
  let body: { deviceId?: string; startedAt?: string };
  try {
    body = await request.json() as { deviceId?: string; startedAt?: string };
  } catch {
    return json({ error: "JSON inválido." }, 400);
  }
  const deviceId = body.deviceId;
  if (!validDeviceId(deviceId)) {
    return json({ error: "Identificador do aparelho inválido ou ausente." }, 400);
  }

  const key = `trial:device:${deviceId}`;
  const existingRaw = await env.ORDERS.get(key);
  let trial: TrialRecord;

  if (existingRaw) {
    trial = JSON.parse(existingRaw) as TrialRecord;
    // Registros antigos sem UID são vinculados à primeira conta autenticada que os validar.
    if (!trial.uid) {
      trial.uid = uid;
      await env.ORDERS.put(key, JSON.stringify(trial));
    } else if (trial.uid !== uid) {
      return json({ error: "Este aparelho já iniciou o teste gratuito em outra conta." }, 409);
    }
  } else {
    const now = new Date();
    let startedAt = now;
    if (body.startedAt) {
      const supplied = new Date(body.startedAt);
      if (!Number.isNaN(supplied.getTime()) && supplied.getTime() <= now.getTime() + 5 * 60 * 1000) {
        startedAt = supplied;
      }
    }
    const expiresAt = new Date(startedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    trial = {
      uid,
      deviceId,
      startedAt: startedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString()
    };
    await env.ORDERS.put(key, JSON.stringify(trial));
  }

  const expired = new Date(trial.expiresAt).getTime() <= Date.now();
  return json({
    allowed: !expired,
    status: expired ? "expired" : "trial",
    startedAt: trial.startedAt,
    expiresAt: trial.expiresAt,
    daysRemaining: Math.max(0, Math.ceil((new Date(trial.expiresAt).getTime() - Date.now()) / 86400000))
  });
}

async function getLicense(request: Request, env: Env, uid: string): Promise<Response> {
  const deviceId = new URL(request.url).searchParams.get("deviceId");
  if (!validDeviceId(deviceId)) return json({ error: "Identificador do aparelho inválido ou ausente." }, 400);
  const raw = await env.ORDERS.get(`license:device:${deviceId}`);
  if (!raw) return json({ active: false, reason: "not_found" });
  const license = JSON.parse(raw) as LicenseRecord;
  if (license.uid !== uid) return json({ active: false, reason: "account_mismatch" }, 403);
  if (license.deviceId !== deviceId) return json({ active: false, reason: "device_mismatch" }, 403);
  const expired = license.expiresAt !== null && new Date(license.expiresAt).getTime() <= Date.now();
  return json({
    active: !expired,
    reason: expired ? "expired" : "active",
    plan: license.plan,
    expiresAt: license.expiresAt,
    activatedAt: license.activatedAt
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      const origin = request.headers.get("Origin");
      if (origin && !isAllowedOrigin(origin, env.CORS_ALLOWED_ORIGINS)) {
        return new Response(null, { status: 403, headers: cors });
      }
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    let response: Response;

    if (url.pathname === "/health" && request.method === "GET") {
      response = json({ ok: true, service: "minhacompra-pagamentos" });
    } else if (url.pathname === "/api/webhook" && request.method === "POST") {
      response = await handleWebhook(request, env);
    } else if (url.pathname === "/api/pix" && request.method === "POST") {
      const uid = await authenticatedUid(request, env);
      if (!uid) response = json({ error: "Autenticação Firebase inválida ou ausente." }, 401);
      else response = await createPix(request, env, uid);
    } else if (url.pathname.startsWith("/api/orders/") && request.method === "GET") {
      const uid = await authenticatedUid(request, env);
      const orderId = decodeURIComponent(url.pathname.slice("/api/orders/".length));
      response = uid ? await getOrder(env, uid, orderId) : json({ error: "Autenticação Firebase inválida ou ausente." }, 401);
    } else if (url.pathname === "/api/license" && request.method === "GET") {
      const uid = await authenticatedUid(request, env);
      response = uid ? await getLicense(request, env, uid) : json({ error: "Autenticação Firebase inválida ou ausente." }, 401);
    } else if (url.pathname === "/api/trial" && request.method === "POST") {
      const uid = await authenticatedUid(request, env);
      response = uid ? await registerTrial(request, env, uid) : json({ error: "Autenticação Firebase inválida ou ausente." }, 401);
    } else {
      response = json({ error: "Rota não encontrada." }, 404);
    }

    const headers = new Headers(response.headers);
    cors.forEach((value, key) => headers.set(key, value));
    return new Response(response.body, { status: response.status, headers });
  }
};
