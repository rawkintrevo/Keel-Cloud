export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function safeMessage(error: unknown): {code: string; message: string} {
  if (error instanceof AppError) {
    return {code: error.code, message: error.message};
  }
  return {
    code: "internal",
    message: "The operation could not be completed. Check the operation details and try again.",
  };
}
