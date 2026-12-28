/**
 * /clear fence marker — shared between server (chat route slices model
 * context at the last marker) and client (renders + appends it). Kept in
 * its own module so client code doesn't pull in server-only deps.
 */
export const CLEAR_MARKER = "[Context: ---- Conversation cleared ----]";
