import type { AppMutationPayload, AppStatePayload } from "./apiTypes";
import type { ReviewProject } from "./prismaData";
import { getDedupCandidateProjectId } from "./workflowSelectors";

// Keep related collections in one React update. A response for one review can
// arrive after a different review has been updated or removed.
export type WorkspaceData = Omit<AppStatePayload, "currentUser" | "authSettings" | "reviewSettings"> & {
  currentUserId: string;
};

export function workspaceData(payload: AppStatePayload): WorkspaceData {
  return {
    currentUserId: payload.currentUser.id,
    users: payload.users,
    projects: payload.projects,
    imports: payload.imports,
    studies: payload.studies,
    reports: payload.reports,
    extractionTemplates: payload.extractionTemplates,
    extractionResponses: payload.extractionResponses,
    extractionConsensus: payload.extractionConsensus,
    decisions: payload.decisions,
    workflowConflicts: payload.workflowConflicts,
    events: payload.events,
    dedupCandidates: payload.dedupCandidates
  };
}

function projectEntities(data: Pick<WorkspaceData, "studies" | "reports" | "dedupCandidates">, projectId: string) {
  const ids = new Set([projectId]);
  for (const study of data.studies) if (study.projectId === projectId) ids.add(study.id);
  for (const report of data.reports) if (report.projectId === projectId) ids.add(report.id);
  for (const pair of data.dedupCandidates) if (getDedupCandidateProjectId(pair) === projectId) ids.add(pair.id);
  return ids;
}

export function validateProjectResponse(payload: AppMutationPayload, projectId: string) {
  const rows = [payload.imports, payload.studies, payload.reports, payload.extractionTemplates,
    payload.extractionResponses, payload.extractionConsensus, payload.decisions, payload.workflowConflicts];
  if (!projectId || payload.projectScopeId !== projectId || payload.projects.length !== 1 ||
      payload.projects[0].id !== projectId || rows.some(items => items.some(item => item.projectId !== projectId)) ||
      payload.dedupCandidates.some(pair => getDedupCandidateProjectId(pair) !== projectId)) {
    throw new Error("The server returned data for a different review. Please refresh the page.");
  }
  const ids = projectEntities(payload, projectId);
  if (payload.events.some(event => !ids.has(event.entity))) {
    throw new Error("The server returned an unexpected audit history. Please refresh the page.");
  }
}

// Keep the incoming review's server order and the relative order of every
// other review. An empty array also removes rows deleted by another reviewer.
function replaceRows<T>(previous: T[], next: T[], belongs: (item: T) => boolean): T[] {
  const first = previous.findIndex(belongs);
  if (first === -1) return next.length ? previous.concat(next) : previous;
  return previous.slice(0, first).concat(next, previous.slice(first + 1).filter(item => !belongs(item)));
}

function mergeDirectory(previous: WorkspaceData, payload: AppStatePayload, projects: ReviewProject[]) {
  const directory = new Map(previous.users.map(user => [user.id, user]));
  // Preferences may have changed while a checkout was pending.
  for (const user of payload.users) {
    if (user.id !== previous.currentUserId) directory.set(user.id, user);
  }
  if (payload.currentUser.isAdmin) return Array.from(directory.values());
  const visible = new Set([previous.currentUserId]);
  for (const project of projects) {
    visible.add(project.ownerId);
    for (const id of project.ownerIds) visible.add(id);
    for (const id of project.memberIds) visible.add(id);
  }
  return Array.from(directory.values()).filter(user => visible.has(user.id));
}

function mergeEvents(previous: WorkspaceData, payload: AppStatePayload, projectId: string) {
  // Previous entities include reports that were just removed or reopened.
  const oldEntities = projectEntities(previous, projectId);
  const retained = previous.events.filter(event => !oldEntities.has(event.entity));
  return payload.events.concat(retained).sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

function isCurrentReview(previous: WorkspaceData, payload: AppStatePayload, projectId: string) {
  if (previous.currentUserId !== payload.currentUser.id || !previous.projects.some(project => project.id === projectId)) return false;
  const viewer = previous.users.find(user => user.id === previous.currentUserId);
  // An old administrator snapshot may include private profiles. The cached
  // viewer must still have the same role when this update is applied.
  return Boolean(viewer && "isAdmin" in viewer && viewer.isAdmin === payload.currentUser.isAdmin);
}

export function mergeProjectWorkspace(previous: WorkspaceData, payload: AppStatePayload, projectId: string): WorkspaceData {
  if (!isCurrentReview(previous, payload, projectId)) return previous;
  const projects = previous.projects.map(project => project.id === projectId ? payload.projects[0] : project);
  const belongs = (row: { projectId?: string }) => row.projectId === projectId;
  return {
    currentUserId: previous.currentUserId,
    users: mergeDirectory(previous, payload, projects),
    projects,
    imports: replaceRows(previous.imports, payload.imports, belongs),
    studies: replaceRows(previous.studies, payload.studies, belongs),
    reports: replaceRows(previous.reports, payload.reports, belongs),
    extractionTemplates: replaceRows(previous.extractionTemplates, payload.extractionTemplates, belongs),
    extractionResponses: replaceRows(previous.extractionResponses, payload.extractionResponses, belongs),
    extractionConsensus: replaceRows(previous.extractionConsensus, payload.extractionConsensus, belongs),
    decisions: replaceRows(previous.decisions, payload.decisions, belongs),
    workflowConflicts: replaceRows(previous.workflowConflicts, payload.workflowConflicts, belongs),
    events: mergeEvents(previous, payload, projectId),
    dedupCandidates: replaceRows(previous.dedupCandidates, payload.dedupCandidates,
      pair => getDedupCandidateProjectId(pair) === projectId)
  };
}

export function mergePaperComment(previous: WorkspaceData, payload: AppMutationPayload, projectId: string, studyId: string) {
  if (!isCurrentReview(previous, payload, projectId)) return previous;
  const updated = payload.studies.find(study => study.id === studyId && study.projectId === projectId);
  if (!updated) return previous;
  return {
    ...previous,
    studies: previous.studies.map(study => study.id === studyId && study.projectId === projectId
      ? { ...study, comments: updated.comments }
      : study),
    events: payload.projectScopeId ? mergeEvents(previous, payload, projectId) : payload.events
  };
}
