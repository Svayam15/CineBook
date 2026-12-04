import prisma from "../utils/prisma.js";
import asyncHandler from "../utils/asyncHandler.js";
import * as bookingService from "../services/booking_service.js";
import { bookingQueue } from "../queues/booking_queue.js";
import { MAX_SEATS_PER_BOOKING, CANCELLATION_HOURS_PARTIAL_REFUND, CANCELLATION_HOURS_FULL_REFUND } from "../utils/constants.js";
import logger from "../config/logger.js";
import { processRefund } from "../services/refund_service.js";
import { sendBookingCancelledEmail } from "../services/email_service.js";
import { broadcastToShow } from "../utils/sseManager.js";
import { signTicket } from "../utils/ticketSignature.js";

// 🎟️ CREATE BOOKING
export const createBooking = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { showId, seatIds } = req.body;

  if (!showId || !seatIds || seatIds.length === 0) {
    const error = new Error("showId and seatIds are required");
    error.statusCode = 400;
    throw error;
  }

  if (seatIds.length > MAX_SEATS_PER_BOOKING) {
    const error = new Error(`Cannot book more than ${MAX_SEATS_PER_BOOKING} seats at once`);
    error.statusCode = 400;
    throw error;
  }

  const allPositiveIntegers = seatIds.every(
    (id) => Number.isInteger(id) && id > 0
  );
  if (!allPositiveIntegers) {
    const error = new Error("All seatIds must be positive integers");
    error.statusCode = 400;
    throw error;
  }

  const noDuplicates = new Set(seatIds).size === seatIds.length;
  if (!noDuplicates) {
    const error = new Error("Duplicate seatIds are not allowed");
    error.statusCode = 400;
    throw error;
  }

  const existingActive = await prisma.booking.findFirst({
    where: {
      userId,
      showId,
      status: { in: ["PENDING", "PAID"] },
    },
  });

  if (existingActive) {
    const error = new Error("You already have an active booking for this show.");
    error.statusCode = 400;
    throw error;
  }

  const result = await bookingService.createBooking({
    userId,
    showId,
    seatIds,
    paymentType: "CARD",
  });

  res.status(202).json({
    success: true,
    message: "Booking request queued",
    jobId: result.jobId,
  });
});

// 📊 GET BOOKING STATUS (REST)
export const getBookingStatusRest = asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  const job = await bookingQueue.getJob(jobId);

  if (!job || job.data?.userId !== req.user.userId) {
    return res.status(404).json({ status: "failed", reason: "Job not found" });
  }

  const state = await job.getState();

  if (state === "completed") {
    return res.json({ status: "success", booking: job.returnvalue });
  }
  if (state === "failed") {
    return res.json({ status: "failed", reason: job.failedReason });
  }

  return res.json({ status: state });
});

// 📡 SSE BOOKING STATUS
export const getBookingStatus = asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  if (!jobId) throw new Error("jobId is required");

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  let closed = false;

  const hardTimeout = setTimeout(() => {
    if (!closed) {
      closed = true;
      res.write(`data: ${JSON.stringify({ status: "timeout", reason: "Please check My Bookings for your booking status" })}\n\n`);
      clearInterval(interval);
      res.end();
    }
  }, 120000);

  const interval = setInterval(async () => {
    if (closed) return;
    try {
      const job = await bookingQueue.getJob(jobId);

      if (!job || job.data?.userId !== req.user.userId) {
        closed = true;
        clearInterval(interval);
        clearTimeout(hardTimeout);
        res.write(`data: ${JSON.stringify({ status: "failed", reason: "Job not found" })}\n\n`);
        return res.end();
      }

      const state = await job.getState();

      if (state === "completed") {
        closed = true;
        clearInterval(interval);
        clearTimeout(hardTimeout);
        res.write(`data: ${JSON.stringify({ status: "success", booking: job.returnvalue })}\n\n`);
        return res.end();
      }

      if (state === "failed") {
        closed = true;
        clearInterval(interval);
        clearTimeout(hardTimeout);
        res.write(`data: ${JSON.stringify({ status: "failed", reason: job.failedReason })}\n\n`);
        return res.end();
      }

      res.write(`data: ${JSON.stringify({ status: state })}\n\n`);

    } catch (err) {
      if (!closed) {
        closed = true;
        clearInterval(interval);
        clearTimeout(hardTimeout);
        logger.error(`SSE error for job ${jobId}: ${err.message}`);
        res.end();
      }
    }
  }, 2000);

  req.on("close", () => {
    if (!closed) {
      closed = true;
      clearInterval(interval);
      clearTimeout(hardTimeout);
      res.end();
    }
  });
});

// 📋 GET MY BOOKINGS
export const getMyBookings = asyncHandler(async (req, res) => {
  const userId = req.user.userId;

  // 📄 Pagination
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 50);
  const skip = (page - 1) * limit;

  // 🔀 Filter: "upcoming" (default) or "past", based on the show's start time
  const filter = req.query.filter === "past" ? "past" : "upcoming";
  const now = new Date();

  const where = {
    userId,
    status: { notIn: ["FAILED"] },
    show: {
      startTime: filter === "upcoming" ? { gte: now } : { lt: now },
    },
  };

  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        show: { include: { movie: true, theatre: true } },
        seats: { include: { showSeat: true } },
      },
      orderBy: { show: { startTime: filter === "upcoming" ? "asc" : "desc" } },
      skip,
      take: limit,
    }),
    prisma.booking.count({ where }),
  ]);

  res.json({
    success: true,
    bookings,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      hasMore: skip + bookings.length < total,
    },
  });
});

// ❌ CANCEL BOOKING (USER)
export const cancelBooking = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { id } = req.params;
  const bookingId = parseInt(id);

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      show: { include: { movie: true, theatre: true } },
      user: true,
      seats: { include: { showSeat: true } },
    },
  });

  if (!booking || booking.userId !== userId) {
    const error = new Error("Booking not found");
    error.statusCode = 404;
    throw error;
  }

  if (booking.status === "CANCELLED") {
    const error = new Error("Booking is already cancelled");
    error.statusCode = 400;
    throw error;
  }

  if (booking.status === "FAILED") {
    const error = new Error("Cannot cancel a failed booking");
    error.statusCode = 400;
    throw error;
  }

  // ✅ BLOCK — cannot cancel a used ticket
  if (booking.isUsed) {
    const error = new Error("Cannot cancel a ticket that has already been used for entry");
    error.statusCode = 400;
    throw error;
  }

  // ── PENDING cancel ──────────────────────────────────────────────────────────
  if (booking.status === "PENDING") {
    const lockedSeats = await prisma.showSeat.findMany({
      where: { pendingBookingId: bookingId },
      select: { id: true },
    });

    await prisma.$transaction([
      prisma.showSeat.updateMany({
        where: { pendingBookingId: bookingId },
        data: { status: "AVAILABLE", lockedAt: null, pendingBookingId: null },
      }),
      prisma.booking.update({
        where: { id: bookingId },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      }),
    ]);

    sendBookingCancelledEmail({
      user: booking.user,
      booking,
      show: booking.show,
      refundAmount: 0,
      cancelledSeats: booking.seats.length,
    }).catch((err) => logger.error(`Cancel email error: ${err.message}`));

    lockedSeats.forEach((seat) => {
      broadcastToShow(booking.show.id, { seatId: seat.id, status: "AVAILABLE" });
    });

    return res.json({
      success: true,
      message: "Pending booking cancelled and seats released.",
    });
  }

  // ── PAID cancel — time-based refund ────────────────────────────────────────
  const now = new Date();
  const showTime = new Date(booking.show.startTime);
  const hoursRemaining = (showTime - now) / (1000 * 60 * 60);

  if (hoursRemaining < 0) {
    const error = new Error("Cannot cancel a show that has already started.");
    error.statusCode = 400;
    throw error;
  }

  let refundAmount;
  let message;

  if (hoursRemaining >= CANCELLATION_HOURS_FULL_REFUND) {
    refundAmount = booking.totalAmount;
    message = "Booking cancelled. 100% refund initiated.";
  } else if (hoursRemaining >= CANCELLATION_HOURS_PARTIAL_REFUND) {
    refundAmount = Math.round((booking.totalAmount || 0) * 0.5 * 100) / 100;
    message = "Booking cancelled. 50% refund initiated.";
  } else {
    refundAmount = 0;
    message = "Booking cancelled. No refund (under 4 hours to show). Seats released.";
  }

  const bookedSeatIds = booking.seats.map((bs) => bs.showSeatId);

  // Only ONE request can flip PAID -> CANCELLED. Others are stopped here,
  // before any refund is issued.
  const claimed = await prisma.$transaction(async (tx) => {
    const result = await tx.booking.updateMany({
      where: { id: bookingId, status: "PAID", isUsed: false },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        refundAmount,
      },
    });

    if (result.count !== 1) return false;

    await tx.showSeat.updateMany({
      where: { id: { in: bookedSeatIds } },
      data: { status: "AVAILABLE", lockedAt: null, pendingBookingId: null },
    });

    return true;
  });

  if (!claimed) {
    const error = new Error("This booking was just changed. Please refresh and check its status.");
    error.statusCode = 409;
    throw error;
  }

  bookedSeatIds.forEach((seatId) => {
    broadcastToShow(booking.show.id, { seatId, status: "AVAILABLE" });
  });

  if (booking.paymentType === "CARD" && booking.paymentId && refundAmount > 0) {
    try {
            await processRefund({
        bookingId,
        refundAmount,
        paymentId: booking.paymentId,
        idempotencyKey: `refund-booking-${bookingId}`,
      });
    } catch (err) {
      logger.error(`Stripe refund failed for booking ${bookingId}: ${err.message}`);

      sendBookingCancelledEmail({
        user: booking.user,
        booking,
        show: booking.show,
        refundAmount,
        cancelledSeats: booking.seats.length,
      }).catch((e) => logger.error(`Cancel email error: ${e.message}`));

      return res.json({
        success: true,
        message: `${message} (Note: Stripe refund failed — contact support)`,
        refundAmount,
      });
    }
  }

  sendBookingCancelledEmail({
    user: booking.user,
    booking,
    show: booking.show,
    refundAmount,
    cancelledSeats: booking.seats.length,
  }).catch((err) => logger.error(`Cancel email error: ${err.message}`));

  return res.json({ success: true, message, refundAmount });
});

// 🎫 GET SIGNED TICKET CODE (owner or admin)
export const getTicketCode = asyncHandler(async (req, res) => {
  const bookingId = parseInt(req.params.id);

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, userId: true, showId: true },
  });

  const isOwner = booking && booking.userId === req.user.userId;
  const isAdmin = req.user.role === "ADMIN";

  if (!booking || (!isOwner && !isAdmin)) {
    const error = new Error("Booking not found");
    error.statusCode = 404;
    throw error;
  }

  res.json({
    code: `CINEBOOK-${booking.id}-${booking.showId}-${signTicket(booking.id)}`,
  });
});