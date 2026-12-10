-- CreateTable
CREATE TABLE "SolutionShowcase" (
    "id" SERIAL NOT NULL,
    "categoryId" INTEGER NOT NULL,
    "image" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SolutionShowcase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SolutionShowcaseTranslation" (
    "id" SERIAL NOT NULL,
    "showcaseId" INTEGER NOT NULL,
    "lang" "Lang" NOT NULL,
    "description" TEXT NOT NULL,

    CONSTRAINT "SolutionShowcaseTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SolutionShowcase_categoryId_isActive_sortOrder_idx" ON "SolutionShowcase"("categoryId", "isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "SolutionShowcaseTranslation_showcaseId_lang_key" ON "SolutionShowcaseTranslation"("showcaseId", "lang");

-- AddForeignKey
ALTER TABLE "SolutionShowcase" ADD CONSTRAINT "SolutionShowcase_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "SolutionCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SolutionShowcaseTranslation" ADD CONSTRAINT "SolutionShowcaseTranslation_showcaseId_fkey" FOREIGN KEY ("showcaseId") REFERENCES "SolutionShowcase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
