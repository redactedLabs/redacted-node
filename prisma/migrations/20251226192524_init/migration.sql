/*
  Warnings:

  - You are about to drop the column `spent_gas` on the `accounts` table. All the data in the column will be lost.
  - Added the required column `gas_amount` to the `accounts` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "accounts" DROP COLUMN "spent_gas",
ADD COLUMN     "gas_amount" BIGINT NOT NULL;
