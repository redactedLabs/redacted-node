-- CreateTable
CREATE TABLE "key_value_mappings" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "key_value_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "txs" (
    "id" TEXT NOT NULL,
    "stealth" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "tokenA" TEXT NOT NULL,
    "tokenB" TEXT NOT NULL,
    "amountA" TEXT NOT NULL,
    "amountB" TEXT NOT NULL,
    "liquidity_amount" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "block_timestamp" INTEGER NOT NULL,
    "hash" TEXT NOT NULL,

    CONSTRAINT "txs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "key_value_mappings_key_key" ON "key_value_mappings"("key");
