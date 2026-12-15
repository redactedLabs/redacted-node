-- CreateTable
CREATE TABLE "accounts" (
    "id" TEXT NOT NULL,
    "stealth" TEXT NOT NULL,
    "public_address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);
