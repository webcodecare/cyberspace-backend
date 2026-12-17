-- Additive and backward compatible: no rows are deleted or rewritten.
-- Existing products get isActive = true through the column default.
ALTER TABLE "Product" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

-- SKU becomes optional. The existing unique index stays; PostgreSQL allows any number of NULLs in it.
ALTER TABLE "Product" ALTER COLUMN "sku" DROP NOT NULL;
