CREATE TABLE "notification_push_deliveries" (
  "notificationId" TEXT NOT NULL,
  "endpointHash" TEXT NOT NULL,
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" TEXT,
  CONSTRAINT "notification_push_deliveries_pkey" PRIMARY KEY ("notificationId", "endpointHash"),
  CONSTRAINT "notification_push_deliveries_notificationId_fkey"
    FOREIGN KEY ("notificationId") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "notification_push_deliveries_availableAt_idx"
  ON "notification_push_deliveries"("availableAt");
