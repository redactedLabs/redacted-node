-- CreateTable
CREATE TABLE "BlackList" (
    "id" TEXT NOT NULL,
    "public_address" TEXT NOT NULL,

    CONSTRAINT "BlackList_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BlackList_public_address_key" ON "BlackList"("public_address");
