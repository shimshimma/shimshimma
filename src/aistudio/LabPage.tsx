import ShimLabView from "@/aistudio/ShimLabView";
import { loadLabShimsFromDisk } from "@/aistudio/lab";

export default async function LabPage({ initialSlug }: { initialSlug: string | null }) {
  const labShims = await loadLabShimsFromDisk();
  return <ShimLabView initialShims={labShims} initialSlug={initialSlug} />;
}
