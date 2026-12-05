import { Resend } from "resend";
import logger from "../config/logger.js";

const resend = new Resend(process.env.RESEND_API_KEY);

if (!process.env.FROM_EMAIL) {
  throw new Error("FROM_EMAIL is not defined in environment variables");
}

const FROM_EMAIL = process.env.FROM_EMAIL;

// 🛡️ Escape HTML-significant characters before interpolating into email templates.
// Applied to any field that originates from user or admin input (names, movie
// titles, theatre names/locations) to prevent HTML/markup injection into emails.
const escapeHtml = (value) => {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
};

// Resend returns { error } instead of throwing, so check it ourselves.
// Throwing here lets each function's existing catch log the real failure.
const sendMail = async (payload) => {
  const { error } = await resend.emails.send(payload);
  if (error) {
    throw new Error(`${error.name || "ResendError"}: ${error.message}`);
  }
};

// 🎟️ BOOKING CONFIRMED + PAYMENT SUCCESSFUL
export const sendBookingConfirmationEmail = async ({ user, booking, show, seats }) => {
  try {
    const seatList = seats
      .map((s) => `Row ${escapeHtml(s.showSeat.row)} - Seat ${s.showSeat.number} (${escapeHtml(s.seatType)})`)
      .join("\n");

    await sendMail({
      from: FROM_EMAIL,
      to: user.email,
      subject: `🎬 Booking Confirmed - ${show.movie.title}`,
      html: `
        <h2>Booking Confirmed! 🎉</h2>
        <p>Hi ${escapeHtml(user.name)},</p>
        <p>Your booking for <strong>${escapeHtml(show.movie.title)}</strong> is confirmed!</p>
        <hr/>
        <h3>Booking Details:</h3>
        <p><strong>Movie:</strong> ${escapeHtml(show.movie.title)} (${escapeHtml(show.showType)})</p>
        <p><strong>Theatre:</strong> ${escapeHtml(show.theatre.name)}, ${escapeHtml(show.theatre.location)}</p>
        <p><strong>Date & Time:</strong> ${new Date(show.startTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })}</p>
        <p><strong>Seats:</strong></p>
        <pre>${seatList}</pre>
        <p><strong>Total Paid:</strong> ₹${booking.totalAmount}</p>
        <p><strong>Payment Method:</strong> ${booking.paymentType === "CARD" ? "Card" : "Cash"}</p>
        <p><strong>Payment ID:</strong> ${booking.paymentId}</p>
        <hr/>
        <p>Enjoy the movie! 🍿</p>
      `,
    });

    logger.info(`📧 Booking confirmation email sent to ${user.email}`);
  } catch (err) {
    logger.error(`Email error (booking confirmation): ${err.message}`);
  }
};

// ❌ SHOW CANCELLED BY ADMIN
export const sendShowCancelledEmail = async ({ user, booking, show, refundAmount }) => {
  try {

    await sendMail({
      from: FROM_EMAIL,
      to: user.email,
      subject: `❌ Show Cancelled - ${show.movie.title}`,
      html: `
        <h2>Show Cancelled</h2>
        <p>Hi ${escapeHtml(user.name)},</p>
        <p>This show was cancelled by <strong>CineBook</strong>. We apologize for the inconvenience.</p>
        <hr/>
        <h3>Show Details:</h3>
        <p><strong>Movie:</strong> ${escapeHtml(show.movie.title)}</p>
        <p><strong>Theatre:</strong> ${escapeHtml(show.theatre.name)}, ${escapeHtml(show.theatre.location)}</p>
        <p><strong>Date & Time:</strong> ${new Date(show.startTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })}</p>
        <hr/>
        <h3>Refund Details:</h3>
        ${booking.paymentType === "CARD"
          ? `<p><strong>Refund Amount:</strong> ₹${refundAmount} (100% full refund)</p>
             <p>Refund will be credited to your original payment method within 5-7 business days.</p>`
          : `<p>You paid via <strong>CASH</strong>. Please visit the theatre to collect your full refund of ₹${refundAmount}.</p>`
        }
        <hr/>
        <p>We apologize for the inconvenience. 🙏</p>
      `,
    });

    logger.info(`📧 Show cancelled email sent to ${user.email}`);
  } catch (err) {
    logger.error(`Email error (show cancelled): ${err.message}`);
  }
};

// 🔄 BOOKING CANCELLED BY USER OR ADMIN
export const sendBookingCancelledEmail = async ({
  user, booking, show, refundAmount, cancelledSeats, cancelledBy = "user"
}) => {
  try {
    const neverPaid = !booking.paymentId && booking.paymentType === "CARD";
    const isAdminCancel = cancelledBy === "admin";

    const now = new Date();
    const showTime = new Date(show.startTime);
    const hoursRemaining = (showTime - now) / (1000 * 60 * 60);

    let refundPolicyText = "";
    if (neverPaid) {
      refundPolicyText = ""; // no refund text needed
    } else if (isAdminCancel) {
      refundPolicyText = "✅ Full refund applied (cancelled by CineBook)";
    } else if (hoursRemaining >= 24) {
      refundPolicyText = "✅ Full refund applied (cancelled more than 24 hours before show)";
    } else if (hoursRemaining >= 4) {
      refundPolicyText = "⚠️ 50% refund applied (cancelled between 4-24 hours before show)";
    } else {
      refundPolicyText = "❌ No refund (cancelled less than 4 hours before show)";
    }

    const cancelledByText = isAdminCancel
      ? `<p>This booking was cancelled by <strong>CineBook</strong>.</p>`
      : `<p>Your booking cancellation has been processed.</p>`;

    const refundSection = neverPaid
      ? `<p>No payment was made for this booking, so no refund is applicable.</p>`
      : booking.paymentType === "CARD"
      ? `
        <p><strong>Refund Amount:</strong> ₹${refundAmount}</p>
        <p>${refundPolicyText}</p>
        ${refundAmount > 0
          ? `<p>Refund will be credited to your original payment method within 5-7 business days.</p>`
          : ""}
      `
      : refundAmount > 0
        ? `<p>You paid via <strong>CASH</strong>. Please visit the theatre to collect your refund of ₹${refundAmount}.</p>`
        : `<p>No refund applicable as per cancellation policy.</p>`;

await sendMail({
      from: FROM_EMAIL,
      to: user.email,
      subject: `🔄 Booking Cancelled - ${show.movie.title}`,
      html: `
        <h2>Booking Cancelled</h2>
        <p>Hi ${escapeHtml(user.name)},</p>
        ${cancelledByText}
        <hr/>
        <h3>Booking Details:</h3>
        <p><strong>Movie:</strong> ${escapeHtml(show.movie.title)}</p>
        <p><strong>Theatre:</strong> ${escapeHtml(show.theatre.name)}, ${escapeHtml(show.theatre.location)}</p>
        <p><strong>Date & Time:</strong> ${new Date(show.startTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })}</p>
        <p><strong>Cancelled Seats:</strong> ${cancelledSeats}</p>
        <hr/>
        <h3>Refund Details:</h3>
        ${refundSection}
        <hr/>
        <p>Thank you for using CineBook! 🎬</p>
      `,
    });

    logger.info(`📧 Booking cancelled email sent to ${user.email}`);
  } catch (err) {
    logger.error(`Email error (booking cancelled): ${err.message}`);
  }
};

// 🔑 PASSWORD RESET SUCCESSFUL
export const sendPasswordResetSuccessEmail = async ({ user }) => {
  try {
    await sendMail({
      from: FROM_EMAIL,
      to: user.email,
      subject: "🔑 Password Reset Successful - CineBook",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 400px; margin: 0 auto;">
          <h2>🎬 CineBook</h2>
          <h3>Password Reset Successful ✅</h3>
          <p>Hi ${escapeHtml(user.name)},</p>
          <p>Your password has been reset successfully.</p>
          <p>Please <strong>login again</strong> with your new password.</p>
          <hr/>
          <p>If you did not reset your password, please contact support immediately.</p>
        </div>
      `,
    });
    logger.info(`📧 Password reset success email sent to ${user.email}`);
  } catch (err) {
    logger.error(`Email error (password reset success): ${err.message}`);
  }
};

// 📅 SHOW RESCHEDULED EMAIL
export const sendShowRescheduledEmail = async ({ user, booking, show, oldStartTime }) => {
  try {
await sendMail({
      from: process.env.FROM_EMAIL,
      to: user.email,
      subject: `Show Rescheduled — ${show.movie?.title}`,
      html: `
        <h2>Show Rescheduled</h2>
        <p>Hi ${escapeHtml(user.name)},</p>
        <p>The show you booked has been rescheduled.</p>
        <table>
          <tr><td><strong>Movie</strong></td><td>${escapeHtml(show.movie?.title)}</td></tr>
          <tr><td><strong>Theatre</strong></td><td>${escapeHtml(show.theatre?.name)}, ${escapeHtml(show.theatre?.location)}</td></tr>
          <tr><td><strong>Old Time</strong></td><td>${new Date(oldStartTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })}</td></tr>
          <tr><td><strong>New Time</strong></td><td>${new Date(show.startTime).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })}</td></tr>
          <tr><td><strong>Booking ID</strong></td><td>#${booking.id}</td></tr>
        </table>
        <p>Your seats remain confirmed. Sorry for the inconvenience.</p>
        <p>— CineBook Team</p>
      `,
    });
  } catch (err) {
    logger.error(`Reschedule email failed: ${err.message}`);
  }
};
