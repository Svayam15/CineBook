import crypto from "crypto";

// Signature for a ticket QR. Only the server can create a valid one.
export const signTicket = (bookingId) =>
  crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update(`ticket:${bookingId}`)
    .digest("hex")
    .slice(0, 16);

export const verifyTicketSignature = (bookingId, sig) => {
  if (typeof sig !== "string") return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(signTicket(bookingId));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};