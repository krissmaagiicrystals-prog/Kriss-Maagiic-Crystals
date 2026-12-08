import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  afterCallbacks,
  mockConnectMongoose,
  mockOrderFindOne,
  mockOrderFindOneAndUpdate,
  mockOrderUpdateOne,
  mockBookingFindOne,
  mockBookingFindOneAndUpdate,
  mockBookingUpdateOne,
  mockFulfillPaidOrder,
  mockFulfillPaidBooking,
} = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<void> | void>,
  mockConnectMongoose: vi.fn(),
  mockOrderFindOne: vi.fn(),
  mockOrderFindOneAndUpdate: vi.fn(),
  mockOrderUpdateOne: vi.fn(),
  mockBookingFindOne: vi.fn(),
  mockBookingFindOneAndUpdate: vi.fn(),
  mockBookingUpdateOne: vi.fn(),
  mockFulfillPaidOrder: vi.fn(),
  mockFulfillPaidBooking: vi.fn(),
}));

vi.mock('next/server', async () => {
  const actual = await vi.importActual<typeof import('next/server')>('next/server');
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      afterCallbacks.push(cb);
    },
  };
});

vi.mock('@/lib/mongoose', () => ({
  connectMongoose: mockConnectMongoose,
}));

vi.mock('@/models/Order', () => ({
  Order: {
    findOne: mockOrderFindOne,
    findOneAndUpdate: mockOrderFindOneAndUpdate,
    updateOne: mockOrderUpdateOne,
  },
}));

vi.mock('@/models/Booking', () => ({
  Booking: {
    findOne: mockBookingFindOne,
    findOneAndUpdate: mockBookingFindOneAndUpdate,
    updateOne: mockBookingUpdateOne,
  },
}));

vi.mock('@/lib/orderFulfillment', () => ({
  fulfillPaidOrder: mockFulfillPaidOrder,
}));

vi.mock('@/lib/bookingFulfillment', () => ({
  fulfillPaidBooking: mockFulfillPaidBooking,
}));

import { POST } from '@/app/api/payments/razorpay/webhook/route';
import { verifyRazorpayWebhook } from '@/lib/razorpay';

function sign(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

function makeReq(body: string, signature?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (signature !== undefined) headers['x-razorpay-signature'] = signature;
  return new Request('https://www.krissmaagiiccrystals.com/api/payments/razorpay/webhook', {
    method: 'POST',
    headers,
    body,
  });
}

describe('Razorpay webhook verification and POST handler', () => {
  const originalSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  beforeEach(() => {
    afterCallbacks.length = 0;
    vi.clearAllMocks();
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret';
    mockConnectMongoose.mockResolvedValue({});
    mockFulfillPaidOrder.mockResolvedValue(undefined);
    mockFulfillPaidBooking.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
    } else {
      process.env.RAZORPAY_WEBHOOK_SECRET = originalSecret;
    }
  });

  it('trims whitespace on RAZORPAY_WEBHOOK_SECRET and signature', () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = '  trimmed_secret\n';
    const body = JSON.stringify({ event: 'payment.authorized' });
    const sig = sign(body, 'trimmed_secret');
    expect(verifyRazorpayWebhook(body, ` ${sig} `)).toBe(true);
    expect(verifyRazorpayWebhook(body, 'deadbeef')).toBe(false);
  });

  it('returns 400 missing-signature when x-razorpay-signature header is absent', async () => {
    const res = await POST(makeReq(JSON.stringify({ event: 'order.paid' })));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, reason: 'missing-signature' });
    expect(mockConnectMongoose).not.toHaveBeenCalled();
  });

  it('returns 400 invalid-signature when signature does not match', async () => {
    const body = JSON.stringify({ event: 'order.paid' });
    const res = await POST(makeReq(body, 'bad_signature'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, reason: 'invalid-signature' });
  });

  it('returns 200 skipped for unhandled event types like payment.authorized', async () => {
    const body = JSON.stringify({ event: 'payment.authorized', payload: {} });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: true });
    expect(mockConnectMongoose).not.toHaveBeenCalled();
  });

  it('returns 200 skipped when order_id is absent on payment.captured', async () => {
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_123' } } },
    });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      skipped: true,
      reason: 'missing-order-id',
    });
    expect(mockConnectMongoose).not.toHaveBeenCalled();
  });

  it('atomically marks an unpaid order as paid and runs fulfillment in after()', async () => {
    const orderDoc = {
      _id: 'ord_db_1',
      orderNumber: 'KMC-1001',
      paymentStatus: 'unpaid',
      total: 1450,
      currency: 'INR',
    };
    const claimedDoc = { ...orderDoc, paymentStatus: 'paid', status: 'confirmed' };
    mockOrderFindOne.mockResolvedValue(orderDoc);
    mockOrderFindOneAndUpdate.mockResolvedValue(claimedDoc);

    const body = JSON.stringify({
      event: 'order.paid',
      payload: {
        order: { entity: { id: 'order_rzp_1' } },
        payment: { entity: { id: 'pay_rzp_1', amount: 145000, currency: 'INR' } },
      },
    });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockOrderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    // Fulfillment is deferred to after() so the HTTP response returns immediately
    expect(mockFulfillPaidOrder).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(mockFulfillPaidOrder).toHaveBeenCalledWith(claimedDoc);
  });

  it('does not double-fulfill if another concurrent request already claimed the order', async () => {
    mockOrderFindOne.mockResolvedValue({
      _id: 'ord_db_1',
      orderNumber: 'KMC-1001',
      paymentStatus: 'unpaid',
      total: 1450,
      currency: 'INR',
    });
    mockOrderFindOneAndUpdate.mockResolvedValue(null);

    const body = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: { entity: { id: 'pay_rzp_1', order_id: 'order_rzp_1', amount: 145000, currency: 'INR' } },
      },
    });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(afterCallbacks).toHaveLength(0);
    expect(mockFulfillPaidOrder).not.toHaveBeenCalled();
  });

  it('atomically marks an unpaid booking as paid and runs booking fulfillment in after()', async () => {
    const bookingDoc = {
      _id: 'bkg_db_1',
      bookingNumber: 'BKG-2001',
      paymentStatus: 'unpaid',
      servicePrice: 999,
      currency: 'INR',
    };
    const claimedDoc = { ...bookingDoc, paymentStatus: 'paid', status: 'booked' };
    mockOrderFindOne.mockResolvedValue(null);
    mockBookingFindOne.mockResolvedValue(bookingDoc);
    mockBookingFindOneAndUpdate.mockResolvedValue(claimedDoc);

    const body = JSON.stringify({
      event: 'order.paid',
      payload: {
        order: { entity: { id: 'order_rzp_b1' } },
        payment: { entity: { id: 'pay_rzp_b1', amount: 99900, currency: 'INR' } },
      },
    });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(mockFulfillPaidBooking).toHaveBeenCalledWith(claimedDoc);
  });

  it('returns 500 db-error JSON when connectMongoose throws', async () => {
    mockConnectMongoose.mockRejectedValue(new Error('Atlas timeout'));
    const body = JSON.stringify({
      event: 'order.paid',
      payload: { order: { entity: { id: 'order_rzp_1' } } },
    });
    const res = await POST(makeReq(body, sign(body, 'test_webhook_secret')));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, reason: 'db-error' });
  });
});
