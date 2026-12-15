/*
  Warnings:

  - A unique constraint covering the columns `[stealth]` on the table `accounts` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "nonce" TEXT NOT NULL DEFAULT '0';

-- CreateTable
CREATE TABLE "metadata" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "metadata_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "balances" (
    "id" TEXT NOT NULL,
    "stealth" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "denom" TEXT NOT NULL,

    CONSTRAINT "balances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accounts_stealth_key" ON "accounts"("stealth");
