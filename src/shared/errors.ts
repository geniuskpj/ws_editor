/** Typed HTTP error carried by workspace/terminal layers; server.onError maps it to JSON. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }

  static badRequest(message: string): AppError {
    return new AppError(400, "bad_request", message);
  }
  static unauthorized(message = "missing or invalid token"): AppError {
    return new AppError(401, "unauthorized", message);
  }
  static forbidden(message = "outside the workspace root"): AppError {
    return new AppError(403, "forbidden", message);
  }
  static notFound(message = "not found"): AppError {
    return new AppError(404, "not_found", message);
  }
  /** mtime drift between the caller's base and the file on disk. */
  static conflict(message: string): AppError {
    return new AppError(409, "conflict", message);
  }
  static tooLarge(message: string): AppError {
    return new AppError(413, "too_large", message);
  }
  static unsupportedMedia(message = "binary file (NUL bytes)"): AppError {
    return new AppError(415, "unsupported_media", message);
  }
  static notImplemented(message: string): AppError {
    return new AppError(501, "not_implemented", message);
  }
  static internal(message = "internal error"): AppError {
    return new AppError(500, "internal", message);
  }
}
