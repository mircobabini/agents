/** Error thrown by harness session orchestration and mapped to HTTP responses by `sessionErrorResponse`. */
export class SessionError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "session_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
