import dotenv from "dotenv";

export function loadEnv() {
  dotenv.config({ path: process.env.STRANGER_AGENTS_GATEWAY_ENV_FILE });
  dotenv.config({ path: ".env.local" });
  dotenv.config();
}
