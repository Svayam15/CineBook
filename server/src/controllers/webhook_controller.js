import Stripe from "stripe";
import prisma from "../utils/prisma.js";
import { sendBookingConfirmationEmail } from "../services/email_service.js";
import logger from "../config/logger.js";
import { broadcastToShow } from "../utils/sseManager.js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

export const handleWebhook = async (req, res) => {
  const sig = req.headers["stripe-signature"];

  if (!sig) {
    logger.error("Webhook: No stripe-signature header");
    return res.status(400).json({ message: "No signature" });
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    logger.error(`Webhook signature verification failed: ${err.message}`);
    return res.status(400).json({ message: `Webhook Error: ${err.message}` });
  }

  const paymentIntent = event.data.object;
  const bookingId = parseInt(paymentIntent.metadata?.bookingId);

  if (!bookingId) {
    logger.warn(`Webhook: No bookingId in metadata for event ${event.type}`);
    return res.status(200).json({ received: true });
  }

  try {
    switch (event.type) {

      // ✅ PAYMENT SUCCEEDED
      case "payment_intent.succeeded": {
        const booking = await prisma.booking.findUnique({
          where: { id: bookingId },
          include: {
            show: { include: { movie: true, theatre: true } },
            user: true,
          },
        });

        if (!booking) {
          logger.warn(`Webhook: Booking ${bookingId} not found`);
          break;
        }

        // Already paid — idempotency check
        if (booking.status === "PAID") {
          logger.info(`Webhook: Booking ${bookingId} already paid, skipping`);
          break;
        }

        const lockedSeats = await prisma.showSeat.findMany({
          where: { pendingBookingId: bookingId, status: "LOCKED" },
        });

        if (lockedSeats.length === 0) {
          logger.warn(`Webhook: No locked seats for booking ${bookingId}`);

          const existingBookingSeats = await prisma.bookingSeat.findMany({
            where: { bookingId },
          });

          if (existingBookingSeats.length > 0) {
            await prisma.booking.update({
              where: { id: bookingId },
              data: { status: "PAID", paymentId: paymentIntent.id },
            });
                    } else {
            logger.error(`Webhook: Booking ${bookingId} seats expired — refunding payment`);
            try {
              const refund = await stripe.refunds.create(
                { payment_intent: paymentIntent.id },
                { idempotencyKey: `expired-refund-${paymentIntent.id}` }
              );
              await prisma.booking.update({
                where: { id: bookingId },
                data: {
                  paymentId: paymentIntent.id,
                  refundId: refund.id,
                  refundAmount: booking.totalAmount,
                },
              });
              logger.info(`Webhook: Auto-refunded ${refund.id} for expired booking ${bookingId}`);
            } catch (refundErr) {
              logger.error(`Webhook: AUTO-REFUND FAILED for booking ${bookingId}: ${refundErr.message}`);
              return res.status(500).json({ message: "Refund failed" });
            }
            break;
          }

          break;
        }

        // ✅ Confirm booking in transaction
        await prisma.$transaction(async (tx) => {
          await tx.showSeat.updateMany({
            where: { pendingBookingId: bookingId },
            data: { status: "BOOKED", lockedAt: null, pendingBookingId: null },
          });

          await tx.bookingSeat.createMany({
            data: lockedSeats.map((seat) => ({
              bookingId,
              showSeatId: seat.id,
              seatType: seat.type,
              seatPrice: seat.type === "GOLDEN"
                ? (booking.show.goldenPrice || 0)
                : booking.show.regularPrice,
            })),
          });

          await tx.booking.update({
            where: { id: bookingId },
            data: {
              status: "PAID",
              paymentId: paymentIntent.id,
            },
          });
        });

        // ✅ Broadcast BOOKED to all clients viewing this show
        lockedSeats.forEach((seat) => {
          broadcastToShow(booking.show.id, { seatId: seat.id, status: "BOOKED" });
        });

        logger.info(`Webhook: Broadcast BOOKED for ${lockedSeats.length} seats on show ${booking.show.id}`);

        // ✅ Send confirmation email
        const updatedBooking = await prisma.booking.findUnique({
          where: { id: bookingId },
        });

        const bookingSeats = await prisma.bookingSeat.findMany({
          where: { bookingId },
          include: { showSeat: true },
        });

        sendBookingConfirmationEmail({
          user: booking.user,
          booking: updatedBooking,
          show: booking.show,
          seats: bookingSeats,
        }).catch((err) => logger.error(`Webhook confirmation email error: ${err.message}`));

        logger.info(`Webhook: Booking ${bookingId} confirmed via webhook ✅`);
        break;
      }

      // ❌ PAYMENT FAILED
      case "payment_intent.payment_failed": {
        const booking = await prisma.booking.findUnique({
          where: { id: bookingId },
        });

        if (!booking || booking.status !== "PENDING") break;

        // ✅ Get seats before releasing so we can broadcast
        const failedSeats = await prisma.showSeat.findMany({
          where: { pendingBookingId: bookingId },
          select: { id: true },
        });

        await prisma.$transaction(async (tx) => {
          await tx.showSeat.updateMany({
            where: { pendingBookingId: bookingId },
            data: { status: "AVAILABLE", lockedAt: null, pendingBookingId: null },
          });

          await tx.booking.update({
            where: { id: bookingId },
            data: { status: "FAILED" },
          });
        });

        // ✅ Broadcast AVAILABLE — seats freed up
        failedSeats.forEach((seat) => {
          broadcastToShow(booking.showId, { seatId: seat.id, status: "AVAILABLE" });
        });

        logger.info(`Webhook: Booking ${bookingId} marked FAILED ❌`);
        break;
      }

      // 🚫 PAYMENT CANCELED
      case "payment_intent.canceled": {
        const booking = await prisma.booking.findUnique({
          where: { id: bookingId },
        });

        if (!booking || booking.status !== "PENDING") break;

        // ✅ Get seats before releasing so we can broadcast
        const cancelledSeats = await prisma.showSeat.findMany({
          where: { pendingBookingId: bookingId },
          select: { id: true },
        });

        await prisma.$transaction(async (tx) => {
          await tx.showSeat.updateMany({
            where: { pendingBookingId: bookingId },
            data: { status: "AVAILABLE", lockedAt: null, pendingBookingId: null },
          });

          await tx.booking.update({
            where: { id: bookingId },
            data: { status: "FAILED" },
          });
        });

        // ✅ Broadcast AVAILABLE — seats freed up
        cancelledSeats.forEach((seat) => {
          broadcastToShow(booking.showId, { seatId: seat.id, status: "AVAILABLE" });
        });

        logger.info(`Webhook: Booking ${bookingId} cancelled by customer 🚫`);
        break;
      }

      default:
        logger.warn(`Webhook: Unhandled event type ${event.type}`);
    }

    return res.status(200).json({ received: true });

  } catch (err) {
    logger.error(`Webhook processing error: ${err.message}`);
    return res.status(500).json({ message: "Webhook processing failed" });
  }
};