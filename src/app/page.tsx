import { isShimLabMode } from "@/core/app-config";

export const dynamic = "force-dynamic";

function firstParam(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return (val[0] ?? "").trim();
  return typeof val === "string" ? val.trim() : "";
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolvedParams = await searchParams;

  if (isShimLabMode()) {
    const { default: LabPage } = await import("@/aistudio/LabPage");
    return <LabPage initialSlug={firstParam(resolvedParams.shim) || null} />;
  }

  const { default: StudioPage } = await import("@/app/StudioPage");
  return <StudioPage searchParams={resolvedParams} />;
}
