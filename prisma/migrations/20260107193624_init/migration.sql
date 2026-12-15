/*
  Warnings:

  - You are about to drop the `BlackList` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropTable
DROP TABLE "BlackList";

-- CreateTable
CREATE TABLE "blacklist" (
    "id" TEXT NOT NULL,
    "public_address" TEXT NOT NULL,

    CONSTRAINT "blacklist_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "blacklist_public_address_key" ON "blacklist"("public_address");
