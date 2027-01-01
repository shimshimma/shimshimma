import StudioPage from "@/app/StudioPage";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolvedParams = await searchParams;
  return <StudioPage searchParams={resolvedParams} />;
}
