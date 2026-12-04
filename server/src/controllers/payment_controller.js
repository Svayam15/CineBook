import Stripe from "stripe";
import prisma from "../utils/prisma.js";
import { calculateRefund } from "../services/booking_service.js";
import { processRefund } from "../services/refund_service.js";
import { sendBookingConfirmationEmail } from "../services/email_service.js";
import { broadcastToShow } from "../utils/sseManager.js";
import logger from "../config/logger.js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// 🛡️ Validate and coerce bookingId to a positive integer, or null if invalid
const parseBookingId = (value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
};

// 🔥 CREATE PAYMENT INTENT
export const createOrder = async (req, res) => {
  try {
    const { bookingId: rawBookingId } = req.body;

    const bookingId = parseBookingId(rawBookingId);
    if (!bookingId) {
      return res.status(400).json({ message: "Invalid or missing bookingId" });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { show: true },
    });

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // ✅ FIX 1: ownership check — user can only pay for their own booking
    if (booking.userId !== req.user.userId && req.user.role !== "ADMIN") {
      return res.status(403).json({ message: "Forbidden" });
    }

    if (booking.status === "PAID") return res.status(400).json({ message: "Booking already paid" });
    if (booking.status === "FAILED") return res.status(400).json({ message: "Booking expired. Please book again." });
    if (booking.status === "CANCELLED") return res.status(400).json({ message: "Booking was cancelled" });
    if (!booking.show.isActive) return res.status(400).json({ message: "This show has been cancelled" });

    const lockedSeats = await prisma.showSeat.findMany({
      where: { pendingBookingId: bookingId, status: "LOCKED" },
    });

    if (lockedSeats.length === 0) {
      return res.status(400).json({ message: "Seat reservation expired. Please book again." });
    }

    const amountInPaise = Math.round(booking.totalAmount * 100);

    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInPaise,
      currency: "inr",
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      metadata: { bookingId: String(bookingId) },
    });

    return res.json({
      clientSecret: paymentIntent.client_secret,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      bookingId,
      totalAmount: booking.totalAmount,
      expiresAt: lockedSeats[0].lockedAt
      ? new Date(new Date(lockedSeats[0].lockedAt).getTime() + 10 * 60 * 1000)
        : null,
    });
  } catch (err) {
    logger.error(`Create order error: ${err.message}`);
    return res.status(500).json({ message: "Failed to create payment intent" });
  }
};

// 🔥 VERIFY PAYMENT
export const verifyPayment = async (req, res) => {
  try {
    const { paymentIntentId, bookingId: rawBookingId } = req.body;

    const bookingId = parseBookingId(rawBookingId);
    if (!bookingId) {
      return res.status(400).json({ message: "Invalid or missing bookingId" });
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    if (paymentIntent.status !== "succeeded") {
      return res.status(400).json({ message: "Payment not successful" });
    }

    const [lockedSeats, booking] = await Promise.all([
      prisma.showSeat.findMany({
        where: { pendingBookingId: bookingId, status: "LOCKED" },
      }),
      prisma.booking.findUnique({
        where: { id: bookingId },
        include: {
          show: { include: { movie: true, theatre: true } },
          user: true,
        },
      }),
    ]);

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // ✅ FIX 1: ownership check
    if (booking.userId !== req.user.userId && req.user.role !== "ADMIN") {
      return res.status(403).json({ message: "Forbidden" });
    }

        // ✅ Payment must belong to THIS booking and cover its full amount
    if (
      paymentIntent.metadata?.bookingId !== String(bookingId) ||
      paymentIntent.amount !== Math.round((booking.totalAmount || 0) * 100)
    ) {
      logger.warn(
        `Payment mismatch: intent ${paymentIntentId} used for booking ${bookingId}`
      );
      return res
        .status(400)
        .json({ message: "Payment does not match this booking" });
    }

    // ✅ Webhook already processed — return success gracefully
    if (booking.status === "PAID") {
      return res.json({
        message: "Payment successful! Seats confirmed. 🎉",
        booking,
      });
    }

    if (lockedSeats.length === 0) {
      return res.status(400).json({ message: "Seat reservation expired" });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await tx.showSeat.updateMany({
        where: { pendingBookingId: bookingId },
        data: { status: "BOOKED", lockedAt: null, pendingBookingId: null },
      });

      // ✅ FIX 2: guard against duplicate BookingSeats if webhook already created them
      const existingBookingSeats = await tx.bookingSeat.count({
        where: { bookingId },
      });

      if (existingBookingSeats === 0) {
        await tx.bookingSeat.createMany({
          data: lockedSeats.map((seat) => ({
            bookingId,
            showSeatId: seat.id,
            seatType: seat.type,
            seatPrice:
              seat.type === "GOLDEN"
                ? booking.show.goldenPrice || 0
                : booking.show.regularPrice,
          })),
        });
      }

      return tx.booking.update({
        where: { id: bookingId },
        data: { status: "PAID", paymentId: paymentIntentId },
      });
    });

    const bookingSeats = await prisma.bookingSeat.findMany({
      where: { bookingId },
      include: { showSeat: true },
    });

    sendBookingConfirmationEmail({
      user: booking.user,
      booking: updated,
      show: booking.show,
      seats: bookingSeats,
    }).catch((err) => logger.error(`Confirmation email error: ${err.message}`));

    logger.info(`Payment verified for booking ${bookingId}`);

    return res.json({
      message: "Payment successful! Seats confirmed. 🎉",
      booking: updated,
    });
  } catch (err) {
    logger.error(`Verify payment error: ${err.message}`);
    return res.status(500).json({ message: "Payment verification failed" });
  }
};

// 🔥 CANCEL BOOKING PAYMENT (refund)
export const cancelAndRefund = async (req, res) => {
  try {
    const { bookingId: rawBookingId, seatIds } = req.body;

    const bookingId = parseBookingId(rawBookingId);
    if (!bookingId) {
      return res.status(400).json({ message: "Invalid or missing bookingId" });
    }

    if (
      seatIds !== undefined &&
      (!Array.isArray(seatIds) ||
        seatIds.length === 0 ||
        !seatIds.every((id) => Number.isInteger(id) && id > 0))
    ) {
      return res
        .status(400)
        .json({ message: "seatIds must be a non-empty list of positive integers" });
    }

    const cancelledByAdmin = req.user.role === "ADMIN";

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { show: true, seats: true },
    });

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // ✅ ownership check
    if (!cancelledByAdmin && booking.userId !== req.user.userId) {
      return res.status(403).json({ message: "Forbidden" });
    }

    if (booking.status !== "PAID") {
      return res.status(400).json({ message: "Only paid bookings can be refunded" });
    }

    // ✅ cannot cancel a ticket already used for entry
    if (booking.isUsed) {
      return res
        .status(400)
        .json({ message: "Cannot cancel a ticket that has already been used for entry" });
    }

    const seatsToCancel = seatIds || booking.seats.map((s) => s.showSeatId);
    const cancelledSeatsData = booking.seats.filter((bs) =>
      seatsToCancel.includes(bs.showSeatId)
    );

    if (
      cancelledSeatsData.length === 0 ||
      (seatIds && cancelledSeatsData.length !== new Set(seatIds).size)
    ) {
      return res.status(400).json({ message: "Some seats do not belong to this booking" });
    }

    const cancelledAmount = cancelledSeatsData.reduce((sum, bs) => sum + bs.seatPrice, 0);
    const refundAmount = calculateRefund(
      cancelledAmount,
      booking.show.startTime,
      cancelledByAdmin
    );
    const cancelledIds = cancelledSeatsData.map((bs) => bs.showSeatId);

    const conflict = () => {
      const e = new Error("This booking was just changed. Please refresh and try again.");
      e.statusCode = 409;
      return e;
    };

    // ✅ DATABASE FIRST. Only one request can win; the rest stop here,
    // before any money moves.
    await prisma.$transaction(async (tx) => {
      // Gate: booking must still be PAID and unused (also locks the row)
      const gate = await tx.booking.updateMany({
        where: { id: bookingId, status: "PAID", isUsed: false },
        data: { totalAmount: { decrement: cancelledAmount }, refundAmount },
      });
      if (gate.count !== 1) throw conflict();

      // Claim the seats: if another request already removed them, stop
      const removed = await tx.bookingSeat.deleteMany({
        where: { bookingId, showSeatId: { in: cancelledIds } },
      });
      if (removed.count !== cancelledIds.length) throw conflict();

      await tx.showSeat.updateMany({
        where: { id: { in: cancelledIds } },
        data: { status: "AVAILABLE", lockedAt: null, pendingBookingId: null },
      });

      const remainingSeats = await tx.bookingSeat.count({ where: { bookingId } });

      await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: remainingSeats === 0 ? "CANCELLED" : "PAID",
          cancelledAt: remainingSeats === 0 ? new Date() : null,
        },
      });
    });

    // ✅ Stripe refund AFTER the database is safely updated
    let refundFailed = false;
    if (booking.paymentType === "CARD" && booking.paymentId && refundAmount > 0) {
      try {
                await processRefund({
          bookingId,
          refundAmount,
          paymentId: booking.paymentId,
          idempotencyKey: `refund-booking-${bookingId}-seats-${[...cancelledIds]
            .sort((a, b) => a - b)
            .join("-")}`,
        });
      } catch (refundErr) {
        refundFailed = true;
        logger.error(
          `Stripe refund FAILED for booking ${bookingId} (₹${refundAmount}): ${refundErr.message}`
        );
      }
    }

    logger.info(`Booking ${bookingId} cancelled. Refund: ₹${refundAmount}`);

    // 🔴 Notify anyone viewing this show's seat map that these seats are free again
    cancelledIds.forEach((seatId) => {
      broadcastToShow(booking.show.id, { seatId, status: "AVAILABLE" });
    });

    const baseMessage =
      booking.paymentType === "CASH"
        ? "Booking cancelled. Customer will collect cash refund manually."
        : `Booking cancelled. Refund of ₹${refundAmount} processed.`;

    return res.json({
      message: refundFailed
        ? "Booking cancelled, but the card refund failed. Please contact support."
        : baseMessage,
      refundAmount,
      paymentType: booking.paymentType,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message });
    }
    logger.error(`Cancel refund error: ${err.message}`);
    return res.status(500).json({ message: "Failed to cancel booking" });
  }
};