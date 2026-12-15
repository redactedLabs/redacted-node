/*
  Warnings:

  - A unique constraint covering the columns `[public_address]` on the table `accounts` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "accounts_public_address_key" ON "accounts"("public_address");
