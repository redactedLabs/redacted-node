/*
  Warnings:

  - You are about to drop the `txs` table. If the table is not empty, all the data it contains will be lost.
  - A unique constraint covering the columns `[sub_address]` on the table `accounts` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[sub_address_key]` on the table `accounts` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `spent_gas` to the `accounts` table without a default value. This is not possible if the table is not empty.
  - Added the required column `sub_address` to the `accounts` table without a default value. This is not possible if the table is not empty.
  - Added the required column `sub_address_key` to the `accounts` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "spent_gas" BIGINT NOT NULL,
ADD COLUMN     "sub_address" TEXT NOT NULL,
ADD COLUMN     "sub_address_key" TEXT NOT NULL;

-- DropTable
DROP TABLE "txs";

-- CreateIndex
CREATE UNIQUE INDEX "accounts_sub_address_key" ON "accounts"("sub_address");

-- CreateIndex
CREATE UNIQUE INDEX "accounts_sub_address_key_key" ON "accounts"("sub_address_key");
