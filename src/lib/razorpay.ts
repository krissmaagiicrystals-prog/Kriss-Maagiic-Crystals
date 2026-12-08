import crypto from 'crypto';
import Razorpay from 'razorpay';

export function isRazorpayConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

export function getRazorpayKeyId(): string | null {
  return process.env.RAZORPAY_KEY_ID ?? null;
}

export function getRazorpayClient(): Razorpay | null {
  const key_id = process.env.RAZORPAY_KEY_ID;
  const key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret) return null;
  return new Razorpay({ key_id, key_secret });
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPaymentSignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
): boolean {
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!secret || !signature) return false;
  const body = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return timingSafeHexEqual(expected, signature.trim());
}

export function verifyRazorpayWebhook(
  rawBody: string,
  signature: string,
): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error('[razorpay] RAZORPAY_WEBHOOK_SECRET is not configured');
    return false;
  }
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeHexEqual(expected, signature.trim());
}


/** Razorpay expects amount in paise (INR × 100). */
export function toPaise(amountInr: number): number {
  return Math.round(amountInr * 100);
}

export async function getRazorpayOrderStatus(
  razorpayOrderId: string,
): Promise<{ orderStatus: string; razorpayPaymentId?: string }> {
  const client = getRazorpayClient();
  if (!client) throw new Error('Razorpay client not configured');

  const order = await client.orders.fetch(razorpayOrderId);
  
  let razorpayPaymentId: string | undefined;
  if (order.status === 'paid') {
    try {
      const response = await client.orders.fetchPayments(razorpayOrderId);
      const payments = Array.isArray(response) ? response : (response?.items || []);
      const successfulPayment = payments.find(
        (p: any) => p.status === 'captured'
      );
      if (successfulPayment) {
        razorpayPaymentId = successfulPayment.id;
      }
    } catch (err) {
      console.error(`Failed to fetch payments for Razorpay order ${razorpayOrderId}:`, err);
    }
  }

  return {
    orderStatus: order.status, // 'created' | 'attempted' | 'paid'
    razorpayPaymentId,
  };
}

export function getActivePaymentGateway(): 'razorpay' | 'cashfree' {
  const envGateway = process.env.NEXT_PUBLIC_PAYMENT_GATEWAY || process.env.PAYMENT_GATEWAY;
  if (envGateway === 'razorpay') return 'razorpay';
  if (envGateway === 'cashfree') return 'cashfree';

  if (isRazorpayConfigured()) return 'razorpay';
  return 'cashfree';
}

export async function getActivePaymentGatewayFromDb(): Promise<'razorpay' | 'cashfree' | 'whatsapp'> {
  try {
    const { Setting } = await import('@/models/Setting');
    const setting = await Setting.findOne({ key: 'payment_gateway' }).lean();
    if (setting && ['razorpay', 'cashfree', 'whatsapp'].includes(setting.value)) {
      return setting.value as 'razorpay' | 'cashfree' | 'whatsapp';
    }
  } catch (err) {
    console.error('Failed to get payment gateway from DB settings:', err);
  }

  const gateway = getActivePaymentGateway();
  return gateway as 'razorpay' | 'cashfree';
}


