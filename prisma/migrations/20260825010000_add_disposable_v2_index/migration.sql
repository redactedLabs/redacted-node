-- This cache contains only ciphertext and public chain metadata. It is safe to
-- drop and rebuild from the V2 contract's append-only note log.
CREATE TABLE "v2_notes" (
    "deployment" TEXT NOT NULL,
    "index" BIGINT NOT NULL,
    "commitment" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "encrypted_note" TEXT NOT NULL,
    "block_height" BIGINT NOT NULL,
    "indexed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "v2_notes_pkey" PRIMARY KEY ("deployment", "index")
);

CREATE INDEX "v2_notes_deployment_block_height_idx"
    ON "v2_notes"("deployment", "block_height");

CREATE TABLE "v2_tree_state" (
    "deployment" TEXT NOT NULL,
    "next_index" BIGINT NOT NULL,
    "root" TEXT NOT NULL,
    "root_sequence" BIGINT NOT NULL,
    "depth" INTEGER NOT NULL,
    "synced_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "v2_tree_state_pkey" PRIMARY KEY ("deployment")
);
