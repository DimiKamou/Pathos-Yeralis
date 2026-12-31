// Runs tests/ against a throwaway SQLite database (never your DATABASE_URL).
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pathos-test-"));
const schema = readFileSync("prisma/schema.prisma", "utf8");
const env = {
  ...process.env,
  DATABASE_PROVIDER: "sqlite",
  DATABASE_URL: `file:${join(dir, "test.db")}`,
  NODE_ENV: "test",
  RESEND_API_KEY: "",
  STRIPE_SECRET_KEY: "sk_test_fake0000000000",
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_test_fake0000000000",
  STRIPE_WEBHOOK_SECRET: "whsec_fake0000000000",
};
const run = (cmd) => execSync(cmd, { stdio: "inherit", env });
try {
  run("node scripts/db-provider.mjs");
  run("npx prisma db push");
  run("npx tsx --test tests/*.test.ts");
} catch {
  process.exitCode = 1;
} finally {
  // Put a Postgres checkout back the way it was.
  if (readFileSync("prisma/schema.prisma", "utf8") !== schema) {
    writeFileSync("prisma/schema.prisma", schema);
    execSync("npx prisma generate", { stdio: "ignore" });
  }
  rmSync(dir, { recursive: true, force: true });
}
