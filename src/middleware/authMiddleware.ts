import { Request, Response, NextFunction } from "express";
import { auth } from "../firebase.js";
import { DecodedIdToken } from "firebase-admin/auth";

// Extend Express Request interface to include 'user'
declare global {
  namespace Express {
    interface Request {
      user?: {
        uid: string;
        email?: string;
        email_verified?: boolean;
      };
    }
  }
}

export const firebaseAuthMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No token" });
    }

    const token = authHeader.split(" ")[1];

    const decodedToken: DecodedIdToken = await auth.verifyIdToken(token);

    // 4. Verificar revocación del token (opcional pero recomendado)
    const user = await auth.getUser(decodedToken.uid);
    if (
      user.tokensValidAfterTime &&
      decodedToken.auth_time < parseInt(user.tokensValidAfterTime, 10)
    ) {
      return res.status(401).json({
        error: "Token revoked",
        code: "TOKEN_REVOKED",
      });
    }

    // 5. Adjuntar información del usuario
    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email,
      email_verified: decodedToken.email_verified,
    };

    next();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as any).code === "string"
    ) {
      if ((error as any).code === "auth/id-token-expired") {
        return res.status(401).json({
          error: "Token expired",
          code: "TOKEN_EXPIRED",
        });
      }

      if ((error as any).code.startsWith("auth/")) {
        return res.status(403).json({
          error: "Invalid authentication token",
          code: "INVALID_TOKEN",
        });
      }
    }

    res.status(500).json({
      error: "Internal authentication error",
      code: "INTERNAL_ERROR",
    });
  }
};
