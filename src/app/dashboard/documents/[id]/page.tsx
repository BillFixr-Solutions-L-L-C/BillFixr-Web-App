import { renderDocumentAnalysis } from "@/lib/documentAnalysisPage";

export default async function DocumentAnalysisPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return renderDocumentAnalysis(id);
}
