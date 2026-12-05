import jwt from "jsonwebtoken";
import prisma from "../utils/prisma.js";
import { passwordVersion } from "../utils/passwordVersion.js";

const JWT_SECRET = process.env.JWT_SECRET;

export const authMiddleware = async (req, res, next) => {
  try {
    const token = req.cookies.token;

    if (!token) {
      return res.status(401).json({ message: "Unauthorized: No token" });
    }

    const decoded = jwt.verify(token, JWT_SECRET); // { userId, role }

    // Always use the CURRENT user and role from the database,
    // not the role that was baked into the token when it was issued.
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, role: true, password: true },
    });

    if (!user) {
      return res.status(401).json({ message: "Unauthorized: User no longer exists" });
    }

        // Token must match the user's current password (invalidates old sessions after a reset)
    if (decoded.pv !== passwordVersion(user.password)) {
      return res.status(401).json({ message: "Session expired, please login again" });
    }

    req.user = { userId: user.id, role: user.role };
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Session expired, please login again" });
    }
    if (err.name === "JsonWebTokenError" || err.name === "NotBeforeError") {
      return res.status(401).json({ message: "Unauthorized: Invalid token" });
    }
    // Anything else (e.g. database problem) is a server error, not a bad login
    next(err);
  }
};