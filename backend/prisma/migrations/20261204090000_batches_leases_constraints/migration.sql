-- Introduces the Batch table (idempotency + per-batch rate-limit snapshot), SENDING
-- leases, completedAt for stable history ordering, and CHECK constraints for the
-- status invariants. Existing rows are carried over: every legacy batchId becomes a
-- Batch row that takes its content from the batch's first email.

-- 1. Batch table --------------------------------------------------------------
CREATE TABLE "Batch" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "senderAccountId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "subject" TEXT NOT NULL,
    "textBody" TEXT NOT NULL,
    "htmlBody" TEXT,
    "startAt" TIMESTAMPTZ(3) NOT NULL,
    "delayBetweenEmailsMs" INTEGER NOT NULL,
    "hourlyLimit" INTEGER NOT NULL,
    "recipientCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Batch_pkey" PRIMARY KEY ("id")
);

-- 2. Backfill batches from legacy rows ------------------------------------------
-- Legacy rows without a batch get one batch per (user, sender).
WITH orphan_groups AS (
    SELECT "userId", "senderAccountId", gen_random_uuid() AS batch_id
    FROM "Email"
    WHERE "batchId" IS NULL
    GROUP BY "userId", "senderAccountId"
)
UPDATE "Email" e
SET "batchId" = g.batch_id
FROM orphan_groups g
WHERE e."batchId" IS NULL AND e."userId" = g."userId" AND e."senderAccountId" = g."senderAccountId";

INSERT INTO "Batch" (
    "id", "userId", "senderAccountId", "idempotencyKey", "requestHash", "subject", "textBody",
    "htmlBody", "startAt", "delayBetweenEmailsMs", "hourlyLimit", "recipientCount", "createdAt"
)
SELECT
    first."batchId",
    first."userId",
    first."senderAccountId",
    'legacy:' || first."batchId",
    repeat('0', 64),
    first."subject",
    first."textBody",
    first."htmlBody",
    stats.start_at,
    LEAST(GREATEST(s."minDelayMs", 0), 3600000),
    LEAST(GREATEST(s."hourlyLimit", 1), 10000),
    stats.recipient_count,
    stats.created_at
FROM (
    SELECT DISTINCT ON ("batchId") *
    FROM "Email"
    ORDER BY "batchId", "scheduledAt", "createdAt"
) AS first
JOIN (
    SELECT "batchId", MIN("scheduledAt") AS start_at, COUNT(*)::INTEGER AS recipient_count, MIN("createdAt") AS created_at
    FROM "Email"
    GROUP BY "batchId"
) AS stats ON stats."batchId" = first."batchId"
JOIN "SenderAccount" s ON s."id" = first."senderAccountId";

-- 3. Email: new lease / history columns, backfilled ------------------------------
ALTER TABLE "Email"
    ADD COLUMN "claimToken" UUID,
    ADD COLUMN "claimedAt" TIMESTAMPTZ(3),
    ADD COLUMN "completedAt" TIMESTAMPTZ(3);

UPDATE "Email" SET "completedAt" = COALESCE("sentAt", "updatedAt")
WHERE "status" IN ('SENT', 'FAILED', 'CANCELLED');

UPDATE "Email" SET "claimToken" = gen_random_uuid(), "claimedAt" = COALESCE("lastAttemptAt", "updatedAt")
WHERE "status" = 'SENDING';

-- Content now lives on Batch (it was copied per recipient). BullMQ job ids are the
-- email id, so the derived per-row keys are no longer needed. Recipients were
-- already de-duplicated per batch by the old API, so the new unique index holds.
ALTER TABLE "Email" DROP CONSTRAINT "Email_senderAccountId_fkey";
DROP INDEX "Email_batchId_idx";
DROP INDEX "Email_bullmqJobId_key";
DROP INDEX "Email_idempotencyKey_key";
DROP INDEX "Email_senderAccountId_status_scheduledAt_idx";
DROP INDEX "Email_status_nextAttemptAt_idx";

ALTER TABLE "Email"
    DROP COLUMN "bullmqJobId",
    DROP COLUMN "fromEmail",
    DROP COLUMN "htmlBody",
    DROP COLUMN "idempotencyKey",
    DROP COLUMN "maxAttempts",
    DROP COLUMN "subject",
    DROP COLUMN "textBody",
    DROP COLUMN "version",
    ALTER COLUMN "batchId" SET NOT NULL;

-- 4. Users: demo flag; drop the unused Auth.js adapter tables (sessions are JWTs) --
ALTER TABLE "User" DROP COLUMN "emailVerified",
    ADD COLUMN "isDemo" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Account" DROP CONSTRAINT "Account_userId_fkey";
ALTER TABLE "Session" DROP CONSTRAINT "Session_userId_fkey";
DROP TABLE "Account";
DROP TABLE "Session";
DROP TABLE "VerificationToken";

-- 5. Indexes and foreign keys ---------------------------------------------------
CREATE UNIQUE INDEX "Batch_userId_idempotencyKey_key" ON "Batch"("userId", "idempotencyKey");
CREATE INDEX "Batch_userId_createdAt_idx" ON "Batch"("userId", "createdAt" DESC);
CREATE UNIQUE INDEX "Email_batchId_toEmail_key" ON "Email"("batchId", "toEmail");
CREATE INDEX "Email_userId_completedAt_id_idx" ON "Email"("userId", "completedAt" DESC, "id" DESC);
CREATE INDEX "Email_status_id_idx" ON "Email"("status", "id");

ALTER TABLE "Batch" ADD CONSTRAINT "Batch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Batch" ADD CONSTRAINT "Batch_senderAccountId_fkey" FOREIGN KEY ("senderAccountId") REFERENCES "SenderAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Email" ADD CONSTRAINT "Email_senderAccountId_fkey" FOREIGN KEY ("senderAccountId") REFERENCES "SenderAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Email" ADD CONSTRAINT "Email_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "Batch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. Invariants the application relies on (Prisma does not model CHECKs) ----------
ALTER TABLE "Batch"
    ADD CONSTRAINT "Batch_limits_check" CHECK (
        "hourlyLimit" BETWEEN 1 AND 10000
        AND "delayBetweenEmailsMs" BETWEEN 0 AND 3600000
        AND "recipientCount" BETWEEN 1 AND 5000
    ),
    ADD CONSTRAINT "Batch_requestHash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "SenderAccount"
    ADD CONSTRAINT "SenderAccount_limits_check" CHECK (
        "hourlyLimit" BETWEEN 1 AND 10000 AND "minDelayMs" BETWEEN 0 AND 3600000
    );

ALTER TABLE "Email"
    ADD CONSTRAINT "Email_attemptCount_check" CHECK ("attemptCount" >= 0),
    ADD CONSTRAINT "Email_toEmail_lowercase_check" CHECK ("toEmail" = lower("toEmail")),
    ADD CONSTRAINT "Email_sending_lease_check" CHECK (
        "status" <> 'SENDING' OR ("claimToken" IS NOT NULL AND "claimedAt" IS NOT NULL)
    ),
    ADD CONSTRAINT "Email_sent_check" CHECK ("status" <> 'SENT' OR "sentAt" IS NOT NULL),
    ADD CONSTRAINT "Email_terminal_completed_check" CHECK (
        "status" NOT IN ('SENT', 'FAILED', 'CANCELLED') OR "completedAt" IS NOT NULL
    );
