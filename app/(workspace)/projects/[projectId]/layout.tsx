import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/serverAuth";
import { canAccessProjectRoute } from "@/lib/serverStore";

type ProjectLayoutProps = {
  children: React.ReactNode;
  params: Promise<{ projectId?: string }>;
};


export default async function ProjectLayout({ children, params }: ProjectLayoutProps) {
  const resolvedParams = await params;
  const projectId = resolvedParams.projectId ? decodeURIComponent(resolvedParams.projectId) : "";
  const session = await getSessionUser();

  if (!projectId) {
    notFound();
  }

  if (!session) {
    redirect(`/sign-in?redirect=${encodeURIComponent(`/projects/${encodeURIComponent(projectId)}`)}`);
  }

  if (!(await canAccessProjectRoute(projectId, session))) {
    notFound();
  }

  return children;
}
