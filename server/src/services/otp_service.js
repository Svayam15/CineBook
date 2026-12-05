import prisma from "../utils/prisma.js";
import logger from "../config/logger.js";
import { OTP_TYPE } from "../utils/constants.js";
import { Resend } from "resend";
import crypto from "crypto";
import bcrypt from "bcrypt";

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM_EMAIL = process.env.FROM_EMAIL;

const OTP_EXPIRY_MINS = 10;
const MAX_OTP_ATTEMPTS = 3;
const MAX_RESEND_COUNT = 3;
const OTP_BLOCK_MINS = 15;
const RESEND_BLOCK_MINS = 60;
const OTP_HASH_ROUNDS = 6; // ✅ low rounds — OTP is only 6 digits, speed matters here

// 🔢 Generate 6 digit OTP
const generateOTP = () => {
  return crypto.randomInt(100000, 999999).toString();
};

// 🔒 Hash OTP before storing
const hashOTP = async (otp) => {
  return bcrypt.hash(otp, OTP_HASH_ROUNDS);
};

// 🔒 Compare plain OTP against stored hash
const verifyOTPHash = async (plain, hashed) => {
  return bcrypt.compare(plain, hashed);
};

// 📧 Send OTP email
const sendOTPEmail = async (email, otp, type) => {
  const subjects = {
    [OTP_TYPE.SIGNUP]: "🎬 Verify your email - CineBook",
    [OTP_TYPE.ADMIN_SIGNUP]: "👑 Verify your admin account - CineBook",
    [OTP_TYPE.LOGIN]: "🔐 Your login OTP - CineBook",
    [OTP_TYPE.FORGOT_PASSWORD]: "🔑 Reset your password - CineBook",
  };

  const messages = {
    [OTP_TYPE.SIGNUP]: `Welcome! Your signup verification OTP is:`,
    [OTP_TYPE.ADMIN_SIGNUP]: `Your admin account verification OTP is:`,
    [OTP_TYPE.LOGIN]: `Your login OTP is:`,
    [OTP_TYPE.FORGOT_PASSWORD]: `Your password reset OTP is:`,
  };

  const { error } = await resend.emails.send({
    from: FROM_EMAIL,
    to: email,
    subject: subjects[type],
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 400px; margin: 0 auto;">
        <h2>🎬 CineBook</h2>
        <p>${messages[type]}</p>
        <h1 style="letter-spacing: 8px; color: #e74c3c; font-size: 36px;">${otp}</h1>
        <p>This OTP expires in <strong>10 minutes</strong>.</p>
        <p>If you didn't request this, please ignore this email.</p>
      </div>
    `,
  });

  if (error) {
    logger.error(`Resend failed for ${email} (${type}): ${error.message}`);
    const err = new Error("Could not send the OTP email. Please try again in a moment.");
    err.statusCode = 502;
    throw err;
  }
};

// 🔥 CREATE AND SEND OTP
export const createAndSendOTP = async ({ email, type, userData = null }) => {
  // Check if blocked
  const existing = await prisma.oTP.findFirst({
    where: {
      email,
      type,
      used: false,
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing?.blockedUntil && new Date() < new Date(existing.blockedUntil)) {
    const minutesLeft = Math.ceil(
      (new Date(existing.blockedUntil) - new Date()) / (1000 * 60)
    );
    const error = new Error(`Too many attempts. Try again in ${minutesLeft} minutes.`);
    error.statusCode = 429;
    throw error;
  }

  // Check resend limit
  if (existing && existing.resendCount >= MAX_RESEND_COUNT) {
    const blockedUntil = new Date(Date.now() + RESEND_BLOCK_MINS * 60 * 1000);
    await prisma.oTP.update({
      where: { id: existing.id },
      data: { blockedUntil },
    });
    const error = new Error(`Too many OTP requests. Try again in ${RESEND_BLOCK_MINS} minutes.`);
    error.statusCode = 429;
    throw error;
  }

  // Invalidate previous OTPs
  await prisma.oTP.updateMany({
    where: { email, type, used: false },
    data: { used: true },
  });

  // Generate new OTP
  const otp = generateOTP();
  const hashedOTP = await hashOTP(otp); // ✅ hash before storing
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINS * 60 * 1000);
  const resendCount = existing ? existing.resendCount + 1 : 0;

  // ✅ Store hashed OTP — plain OTP never touches the DB
  const created = await prisma.oTP.create({
    data: {
      email,
      otp: hashedOTP,
      type,
      expiresAt,
      resendCount,
      userData: userData || existing?.userData || undefined,
    },
  });

  // Send plain OTP in email — only the user sees it
  try {
    await sendOTPEmail(email, otp, type);
  } catch (err) {
    // The email never went out, so don't leave an OTP that nobody can read
    await prisma.oTP.delete({ where: { id: created.id } }).catch(() => {});
    throw err;
  }

  logger.info(`📧 OTP sent to ${email} for ${type}`);
};

// ✅ VERIFY OTP
export const verifyOTP = async ({ email, otp, type }) => {
  const record = await prisma.oTP.findFirst({
    where: {
      email,
      type,
      used: false,
    },
    orderBy: { createdAt: "desc" },
  });

  if (!record) {
    const error = new Error("OTP not found. Please request a new one.");
    error.statusCode = 400;
    throw error;
  }

  // Check if blocked
  if (record.blockedUntil && new Date() < new Date(record.blockedUntil)) {
    const minutesLeft = Math.ceil(
      (new Date(record.blockedUntil) - new Date()) / (1000 * 60)
    );
    const error = new Error(`Too many attempts. Try again in ${minutesLeft} minutes.`);
    error.statusCode = 429;
    throw error;
  }

  // Check expiry
  if (new Date() > new Date(record.expiresAt)) {
    const error = new Error("OTP expired. Please request a new one.");
    error.statusCode = 400;
    throw error;
  }

  // ✅ FIX: compare using bcrypt instead of plain string equality
  const isMatch = await verifyOTPHash(otp, record.otp);

  if (!isMatch) {
    const newAttempts = record.attempts + 1;

    if (newAttempts >= MAX_OTP_ATTEMPTS) {
      await prisma.oTP.update({
        where: { id: record.id },
        data: {
          attempts: newAttempts,
          blockedUntil: new Date(Date.now() + OTP_BLOCK_MINS * 60 * 1000),
        },
      });
      const error = new Error(`Too many wrong attempts. Blocked for ${OTP_BLOCK_MINS} minutes.`);
      error.statusCode = 429;
      throw error;
    }

    await prisma.oTP.update({
      where: { id: record.id },
      data: { attempts: newAttempts },
    });

    const remaining = MAX_OTP_ATTEMPTS - newAttempts;
    const error = new Error(`Invalid OTP. ${remaining} attempt(s) remaining.`);
    error.statusCode = 400;
    throw error;
  }

  // Mark as used
  await prisma.oTP.update({
    where: { id: record.id },
    data: { used: true },
  });

  return record;
};

// 🧹 CLEANUP EXPIRED OTPs
export const cleanupExpiredOTPs = async () => {
  try {
    const result = await prisma.oTP.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: new Date() }, used: false },
          { used: true, createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
        ],
      },
    });
    if (result.count > 0) {
      logger.info(`🧹 Cleaned up ${result.count} expired OTPs`);
    }
  } catch (err) {
    logger.error(`OTP cleanup error: ${err.message}`);
  }
};