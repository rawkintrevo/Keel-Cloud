import type {CallableRequest} from "firebase-functions/v2/https";
import {AppError} from "../domain/errors.js";

export interface Principal {
  uid: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
}

export function requirePrincipal<T>(request: CallableRequest<T>): Principal {
  if (!request.auth?.uid) {
    throw new AppError("unauthenticated", "Sign in to use Keel Cloud.");
  }
  const token = request.auth.token;
  return {
    uid: request.auth.uid,
    email: typeof token.email === "string" ? token.email.toLowerCase() : undefined,
    emailVerified: token.email_verified === true,
    displayName: typeof token.name === "string" ? token.name : undefined,
  };
}
