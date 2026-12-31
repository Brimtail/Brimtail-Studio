export class StudioError extends Error {
  constructor(
    readonly code: "not_found" | "unauthorized" | "forbidden" | "invalid" | "conflict" | "halted" | "limit",
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Also used for anything in another project, so IDs never reveal that another project's data exists. */
export const notFound = (what: string) => new StudioError("not_found", `${what} not found`, 404);
export const unauthorized = (msg = "Session is not authorized") => new StudioError("unauthorized", msg, 401);
export const forbidden = (msg: string) => new StudioError("forbidden", msg, 403);
export const invalid = (msg: string) => new StudioError("invalid", msg, 400);
export const conflict = (msg: string) => new StudioError("conflict", msg, 409);
export const halted = () => new StudioError("halted", "The studio is stopped by the user (emergency stop). Wait for the user to resume.", 423);
export const limitReached = (msg: string) => new StudioError("limit", msg, 429);
