import { after, NextResponse } from 'next/server';
import { connectMongoose } from '@/lib/mongoose';
import { Order } from '@/models/Order';
import { Booking } from '@/models/Booking';
import { fulfillPaidOrder } from '@/lib/orderFulfillment';
import { fulfillPaidBooking } from '@/lib/bookingFulfillment';
import { verifyRazorpayWebhook } from '@/lib/razorpay';
import { getInrEquivalent } from '@/lib/money';

interface RazorpayWebhookPayload {
  event?: string;
  payload?: {
    order?: { entity?: { id?: string } };
    payment?: {
      entity?: {
        id?: string;
        order_id?: string;
        amount?: number;
        base_amount?: number;
        currency?: string;
      };
    };
  };
}

function scheduleFulfillment(kind: 'order' | 'booking', ref: string, fn: () => Promise<void>) {
  after(async () => {
    try {
      await fn();
      console.log(`[razorpay webhook] ${kind} fulfilled`, ref);
    } catch (err) {
      console.error(`[razorpay webhook] ${kind} fulfillment failed`, ref, err);
    }
  });
}

const MISSING_PAYMENT_ID = {
  $or: [
    { razorpayPaymentId: null },
    { razorpayPaymentId: { $exists: false } },
    { razorpayPaymentId: '' },
  ],
};

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = req.headers.get('x-razorpay-signature') ?? '';

  if (!signature) {
    console.warn(
      '[razorpay webhook] missing x-razorpay-signature header (set a Secret on the Razorpay webhook)',
    );
    return NextResponse.json({ ok: false, reason: 'missing-signature' }, { status: 400 });
  }

  if (!verifyRazorpayWebhook(rawBody, signature)) {
    console.warn(
      '[razorpay webhook] invalid signature (ensure RAZORPAY_WEBHOOK_SECRET matches Razorpay)',
    );
    return NextResponse.json({ ok: false, reason: 'invalid-signature' }, { status: 400 });
  }

  let event: RazorpayWebhookPayload;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object') {
      return NextResponse.json({ ok: false, reason: 'invalid-json' }, { status: 400 });
    }
    event = parsed as RazorpayWebhookPayload;
  } catch {
    return NextResponse.json({ ok: false, reason: 'invalid-json' }, { status: 400 });
  }

  if (event.event !== 'order.paid' && event.event !== 'payment.captured') {
    return NextResponse.json({ ok: true, skipped: true });
  }

  const paymentEntity = event.payload?.payment?.entity;
  const razorpayOrderId = event.payload?.order?.entity?.id || paymentEntity?.order_id;
  const razorpayPaymentId = paymentEntity?.id;
  const baseAmountPaise =
    paymentEntity?.base_amount ||
    (paymentEntity?.currency === 'INR' ? paymentEntity?.amount : undefined);
  const settledInr = baseAmountPaise ? Math.round(baseAmountPaise / 100) : undefined;

  if (!razorpayOrderId) {
    return NextResponse.json({ ok: true, skipped: true, reason: 'missing-order-id' });
  }

  try {
    await connectMongoose();

    // Try shop order first
    const order = await Order.findOne({ razorpayOrderId });
    if (order) {
      if (order.paymentStatus !== 'paid') {
        const inrAmount = settledInr || getInrEquivalent(order.total, order.currency);
        const claimed = await Order.findOneAndUpdate(
          { _id: order._id, paymentStatus: { $ne: 'paid' } },
          {
            $set: {
              paymentStatus: 'paid',
              status: 'confirmed',
              razorpayPaymentId: razorpayPaymentId || null,
              inrAmount,
            },
          },
          { new: true },
        );
        if (claimed) {
          scheduleFulfillment('order', claimed.orderNumber, () => fulfillPaidOrder(claimed));
        }
        return NextResponse.json({ ok: true });
      }
      if (!order.razorpayPaymentId && razorpayPaymentId) {
        await Order.updateOne(
          { _id: order._id, ...MISSING_PAYMENT_ID },
          {
            $set: {
              razorpayPaymentId,
              ...(!order.inrAmount
                ? { inrAmount: settledInr || getInrEquivalent(order.total, order.currency) }
                : {}),
            },
          },
        );
        console.log('[razorpay webhook] order payment ID updated', order.orderNumber);
      }
      return NextResponse.json({ ok: true });
    }

    // Try booking
    const booking = await Booking.findOne({ razorpayOrderId });
    if (booking) {
      if (booking.paymentStatus !== 'paid') {
        const inrAmount = settledInr || getInrEquivalent(booking.servicePrice, booking.currency);
        const claimed = await Booking.findOneAndUpdate(
          { _id: booking._id, paymentStatus: { $ne: 'paid' } },
          {
            $set: {
              paymentStatus: 'paid',
              status: 'booked',
              ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
              inrAmount,
            },
          },
          { new: true },
        );
        if (claimed) {
          scheduleFulfillment('booking', claimed.bookingNumber, () => fulfillPaidBooking(claimed));
        }
        return NextResponse.json({ ok: true });
      }
      if (!booking.razorpayPaymentId && razorpayPaymentId) {
        await Booking.updateOne(
          { _id: booking._id, ...MISSING_PAYMENT_ID },
          {
            $set: {
              razorpayPaymentId,
              ...(!booking.inrAmount
                ? {
                    inrAmount:
                      settledInr || getInrEquivalent(booking.servicePrice, booking.currency),
                  }
                : {}),
            },
          },
        );
        console.log('[razorpay webhook] booking payment ID updated', booking.bookingNumber);
      }
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ ok: true, skipped: true });
  } catch (err) {
    console.error('[razorpay webhook] db error', err);
    return NextResponse.json({ ok: false, reason: 'db-error' }, { status: 500 });
  }
}
