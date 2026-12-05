import crypto from "crypto";

// Fingerprint of the current password hash. It changes whenever the password changes,
// which invalidates every older login token.
export const passwordVersion = (passwordHash) =>
  crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update(passwordHash)
    .digest("hex")
    .slice(0, 16);