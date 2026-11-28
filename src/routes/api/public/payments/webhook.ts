import { createFileRoute } from "@tanstack/react-router";
import { verifyWebhook, EventName, getPaddleClient, type PaddleEnv } from "@/lib/paddle.server";

// Privileged client, loaded lazily inside the handler (never at module scope).
let _supabase: any = null;
async function getSupabase(): Promise<any> {
  if (!_supabase) {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    _supabase = supabaseAdmin;
  }
  return _supabase;
}

// Throwing makes the handler return 400, so Paddle retries delivery
// instead of treating a failed save as success.
function must(result: { error: { message: string } | null }, what: string) {
  if (result.error) throw new Error(`${what} failed: ${result.error.message}`);
}

const DAY_PASS_PRICE_ID = "day_pass_one_time";
const LIFETIME_PRICE_ID = "lifetime_one_time";

async function handleTransactionCompleted(data: any, env: PaddleEnv) {
  const userId = data.customData?.userId;
  if (!userId) {
    console.warn("Skipping transaction: no userId in customData");
    return;
  }
  const item = data.items?.[0];
  // Transaction webhooks often omit importMeta, so fall back to looking the
  // price up in Paddle to get its human-readable (external) id.
  let priceExternalId: string | undefined = item?.price?.importMeta?.externalId;
  const rawPriceId: string | undefined = item?.price?.id ?? item?.priceId;
  if (!priceExternalId && rawPriceId) {
    const price = await getPaddleClient(env).prices.get(rawPriceId);
    priceExternalId = price.importMeta?.externalId ?? undefined;
  }
  if (!priceExternalId) {
    // Throw so Paddle retries and the failure is visible in logs.
    throw new Error(`Cannot identify plan for transaction ${data.id} (price ${rawPriceId})`);
  }

  let kind: "day_pass" | "lifetime";
  let expiresAt: string | null = null;
  if (priceExternalId === DAY_PASS_PRICE_ID) {
    kind = "day_pass";
    expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  } else if (priceExternalId === LIFETIME_PRICE_ID) {
    kind = "lifetime";
  } else {
    throw new Error(`Unknown price external id: ${priceExternalId}`);
  }

  const productExternalId = kind === "lifetime" ? "lifetime_unlock" : "day_pass";

  const db = await getSupabase();
  const res = await db.from("purchases").upsert(
    {
      user_id: userId,
      paddle_transaction_id: data.id,
      paddle_customer_id: data.customerId ?? null,
      price_id: priceExternalId,
      product_id: productExternalId,
      kind,
      expires_at: expiresAt,
      environment: env,
    },
    { onConflict: "paddle_transaction_id" },
  );
  must(res, "Saving purchase");
  console.log("Purchase recorded", { txn: data.id, kind, env });
}

async function handleTransactionPaymentFailed(data: any, env: PaddleEnv) {
  const userId = data.customData?.userId;
  if (!userId) return;
  const lastPayment = Array.isArray(data.payments)
    ? data.payments[data.payments.length - 1]
    : null;
  const reason =
    lastPayment?.errorCode ||
    lastPayment?.methodDetails?.type ||
    "payment_failed";
  const db = await getSupabase();
  const res = await db.from("payment_failures").insert({
    user_id: userId,
    paddle_transaction_id: data.id,
    reason: String(reason).slice(0, 200),
    environment: env,
  });
  must(res, "Saving payment failure");
}

// User policy: revoke entitlement on FULL refunds only.
async function handleAdjustment(data: any, env: PaddleEnv) {
  const action = data.action; // refund | chargeback | credit | ...
  const type = data.type; // full | partial
  const status = data.status; // pending | approved | rejected | reversed
  const transactionId = data.transactionId;
  if (!transactionId) return;
  const revokes = (action === "refund" || action === "chargeback") && type === "full";
  const active = status === "approved" || status === "pending";
  if (!revokes || !active) return;

  const db = await getSupabase();
  const res = await db
    .from("purchases")
    .delete()
    .eq("paddle_transaction_id", transactionId)
    .eq("environment", env);
  must(res, "Revoking purchase");
}

async function handleWebhook(req: Request, env: PaddleEnv) {
  const event = await verifyWebhook(req, env);
  switch (event.eventType) {
    case EventName.TransactionCompleted:
      await handleTransactionCompleted(event.data, env);
      break;
    case EventName.TransactionPaymentFailed:
      await handleTransactionPaymentFailed(event.data, env);
      break;
    case EventName.AdjustmentCreated:
    case EventName.AdjustmentUpdated:
      await handleAdjustment(event.data, env);
      break;
    default:
      console.log("Unhandled event:", event.eventType);
  }
}

export const Route = createFileRoute("/api/public/payments/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const url = new URL(request.url);
        const envParam = url.searchParams.get("env");
        if (envParam !== "sandbox" && envParam !== "live") {
          return new Response("Invalid env", { status: 400 });
        }
        const env: PaddleEnv = envParam;
        try {
          await handleWebhook(request, env);
          return Response.json({ received: true });
        } catch (e) {
          console.error("Webhook error:", e);
          return new Response("Webhook error", { status: 400 });
        }
      },
    },
  },
});
