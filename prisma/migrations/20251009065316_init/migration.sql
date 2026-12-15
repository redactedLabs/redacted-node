/*
  Warnings:

  - You are about to drop the column `sub_address` on the `accounts` table. All the data in the column will be lost.
  - You are about to drop the column `sub_address_key` on the `accounts` table. All the data in the column will be lost.

*/
-- DropIndex
DROP INDEX "accounts_sub_address_key";

-- DropIndex
DROP INDEX "accounts_sub_address_key_key";

-- AlterTable
ALTER TABLE "accounts" DROP COLUMN "sub_address",
DROP COLUMN "sub_address_key";
