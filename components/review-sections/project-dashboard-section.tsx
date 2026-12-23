import { ViewLink } from "@/components/navigation-link";
import { Activity, AlertTriangle, ChevronRight, History, Settings, Users } from "lucide-react";
import type { Decision, PrismaCounts, ProjectWorkflowConflict, Report, ReviewProject, Study, WorkflowEvent, WorkspaceUser, ViewKey } from "@/lib/prismaData";
import type { ProjectAttentionItem } from "@/lib/projectAttention";
import { EmptyState, SectionTitle, StatusRow } from "@/components/prisma-review-ui";
import { getProjectPhaseProgress, getScreeningCompletion, isFullTextReportComplete } from "@/lib/workflowSelectors";
import { ResolveConflictButton } from "./resolve-conflict-button";

type ProjectUserStatRow = {
  user: WorkspaceUser;
  importedRecords: number;
  duplicatePairsResolved: number;
  screened: number;
  uploadedPdf: number;
  fullTextReviews: number;
  extractions: number;
};

type ProjectDashboardSectionProps = {
  selectedProject: ReviewProject;
  currentUserId: string;
  workflowConflicts: ProjectWorkflowConflict[];
  recordsIdentified: number;
  activeCounts: PrismaCounts;
  exportFailedCount: number;
  pendingConsensusCount?: number;
  finalizedConsensusCount?: number;
  attentionItems?: ProjectAttentionItem[];
  projectEvents: WorkflowEvent[];
  latestProjectEvents: WorkflowEvent[];
  projectUserStats: ProjectUserStatRow[];
  projectScreeningStudies: Study[];
  decisions?: Decision[];
  projectReportQueue: Report[];
  getWorkflowStepState: (step: "imports" | "screening" | "fullText" | "extraction", stage: ReviewProject["stage"]) => "complete" | "active" | "pending" | "warning";
  formatProjectPhase: (stage: ReviewProject["stage"]) => string;
  projectPhaseStatusTone: (stage: ReviewProject["stage"]) => "secure" | "info" | "warning" | "danger";
  formatMaybePolicy: (value: ReviewProject["maybePolicy"]) => string;
  formatAuditEntityLabel: (event: WorkflowEvent, project: ReviewProject, studies: Study[], reports: Report[]) => string;
  formatAuditTime: (value: string) => string;
  formatNumber: (value: number) => string;
  onOpenSettings: () => void;
  onOpenAudit: () => void;
  onNavigate: (view: ViewKey) => void;
};

export function ProjectDashboardSection({
  selectedProject,
  currentUserId,
  workflowConflicts,
  recordsIdentified,
  activeCounts,
  exportFailedCount,
  pendingConsensusCount = 0,
  finalizedConsensusCount = 0,
  attentionItems = [],
  projectEvents,
  latestProjectEvents,
  projectUserStats,
  projectScreeningStudies,
  decisions = [],
  projectReportQueue,
  getWorkflowStepState,
  formatProjectPhase,
  projectPhaseStatusTone,
  formatMaybePolicy,
  formatAuditEntityLabel,
  formatAuditTime,
  formatNumber,
  onOpenSettings,
  onOpenAudit,
  onNavigate
}: ProjectDashboardSectionProps) {
  const conflictStage = selectedProject.stage === "screening" ? "title_abstract" : selectedProject.stage === "full_text" ? "full_text" : null;
  const conflictView = selectedProject.stage === "screening" ? "screeningConflicts" : selectedProject.stage === "full_text" ? "fullTextConflicts" : null;
  const phaseConflicts = workflowConflicts.filter((conflict) => conflict.projectId === selectedProject.id && conflict.stage === conflictStage);
  const phaseProgress = getProjectPhaseProgress(selectedProject, activeCounts, projectReportQueue, formatNumber, projectScreeningStudies, decisions);
  const screeningCompletion = getScreeningCompletion(selectedProject, activeCounts, projectScreeningStudies, decisions);
  const completedFullTextReports = projectReportQueue.filter((report) => isFullTextReportComplete(report, selectedProject)).length;
  const phaseActions: Record<ReviewProject["stage"], { label: string; view: ViewKey }> = {
    setup: { label: "Import records", view: "imports" },
    import: { label: "Import records", view: "imports" },
    screening: { label: "Continue screening", view: "screening" },
    full_text: { label: "Review full text", view: "fullText" },
    extraction: { label: "Continue extraction", view: "extraction" },
    complete: { label: "Review exports", view: "exports" }
  };
  const phaseAction = selectedProject.stage === "extraction" && pendingConsensusCount > 0 && activeCounts.studiesExtracted >= activeCounts.studiesIncluded
    ? { label: "Resolve consensus", view: "consensus" as ViewKey }
    : phaseActions[selectedProject.stage];

  return (
    <div className="viewStack">
      <section className="overviewBand">
        <div>
          <p className="eyebrow">Project Overview</p>
          <h1>{selectedProject.title}</h1>
          <p className="subtle">
            {selectedProject.protocolId} · {selectedProject.organization} · {formatProjectPhase(selectedProject.stage)}
          </p>
        </div>
        <div className="overviewSideStack">
          <div className="toolbarCluster">
            {conflictView && phaseConflicts.length > 0 ? (
              <ResolveConflictButton conflicts={phaseConflicts} currentUserId={currentUserId} view={conflictView} onResolve={() => onNavigate(conflictView)} />
            ) : null}
            <ViewLink className="primaryButton" view={phaseAction.view} onNavigate={() => onNavigate(phaseAction.view)}>
              <ChevronRight size={17} />
              {phaseAction.label}
            </ViewLink>
            <ViewLink view="settings" className="ghostButton" title="Open project settings" onNavigate={onOpenSettings}>
              <Settings size={17} />
              Settings
            </ViewLink>
          </div>
        </div>
      </section>

      {attentionItems.length > 0 ? (
        <section className="projectAttention" aria-labelledby="project-attention-title">
          <h2 id="project-attention-title"><AlertTriangle size={18} aria-hidden="true" />Needs attention</h2>
          <ul className="projectAttentionList">
            {attentionItems.map((item) => (
              <li key={item.id}>
                <ViewLink className="projectAttentionLink" view={item.view} onNavigate={() => onNavigate(item.view)}>
                  {item.label}
                </ViewLink>
                {item.detail ? <span>{item.detail}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="dashboardGrid">
        <div className="panel largePanel workflowPanel">
          <SectionTitle
            icon={Activity}
            title="Review Workflow"
            action={`${formatProjectPhase(selectedProject.stage)} · ${phaseProgress.label}`}
          />
          <ol className="workflowMap" aria-label="Review workflow">
            {[
              ["Import", `${formatNumber(recordsIdentified)} records`, getWorkflowStepState("imports", selectedProject.stage)],
              ["Deduplicate", `${activeCounts.duplicateRecordsRemoved} removed`, recordsIdentified > 0 ? "complete" : "pending"],
              ["Screen", `${formatNumber(screeningCompletion.completed)}/${formatNumber(screeningCompletion.total)} screened`, getWorkflowStepState("screening", selectedProject.stage)],
              ["Full text", `${formatNumber(completedFullTextReports)}/${formatNumber(projectReportQueue.length)} reports`, getWorkflowStepState("fullText", selectedProject.stage)],
              [
                "Extract",
                `${activeCounts.studiesExtracted}/${activeCounts.studiesIncluded} extracted`,
                getWorkflowStepState("extraction", selectedProject.stage)
              ],
              [
                "Export",
                pendingConsensusCount > 0
                  ? `${pendingConsensusCount} consensus pending`
                  : exportFailedCount > 0
                    ? `${exportFailedCount} checks need review`
                    : selectedProject.stage === "complete" ? "Ready to export" : "Review in progress",
                activeCounts.studiesIncluded === 0
                  ? "pending"
                  : exportFailedCount > 0
                    ? "warning"
                    : selectedProject.stage === "complete" ? "complete" : "pending"
              ]
            ].map(([label, value, status]) => (
              <li className={`workflowNode ${status}`} key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </li>
            ))}
          </ol>
          <div className="stateRows">
            <StatusRow label="Review phase" value={formatProjectPhase(selectedProject.stage)} tone={projectPhaseStatusTone(selectedProject.stage)} />
            <StatusRow
              label="Passed title/abstract screening"
              value={`${formatNumber(activeCounts.reportsSought)} advanced to full text`}
              tone="info"
            />
            <StatusRow
              label="Extraction progress"
              value={`${activeCounts.studiesExtracted}/${activeCounts.studiesIncluded} extracted`}
              tone={
                activeCounts.studiesIncluded === 0
                  ? "info"
                  : activeCounts.studiesExtracted >= activeCounts.studiesIncluded
                    ? "secure"
                    : "warning"
              }
            />
            {activeCounts.studiesIncluded > 0 ? (
              <StatusRow
                label="Consensus progress"
                value={`${finalizedConsensusCount}/${activeCounts.studiesIncluded} finalized${pendingConsensusCount > 0 ? ` · ${pendingConsensusCount} pending` : ""}`}
                tone={finalizedConsensusCount >= activeCounts.studiesIncluded ? "secure" : "warning"}
              />
            ) : null}
            <StatusRow label="Blind mode" value={selectedProject.blindMode ? "Enabled" : "Disabled"} tone="info" />
            <StatusRow label="Maybe policy" value={formatMaybePolicy(selectedProject.maybePolicy)} tone="info" />
            <StatusRow label="Unresolved conflicts" value={`${selectedProject.conflicts} open conflicts`} tone="warning" />
          </div>
        </div>

        <div className="panel">
          <SectionTitle icon={History} title="Audit Trail" action={projectEvents.length > 5 ? `Latest 5 of ${projectEvents.length}` : "Append-only"} />
          {projectEvents.length > 0 ? (
            <>
              <div className="eventList">
                {latestProjectEvents.map((event) => (
                  <article className="eventItem" key={event.id}>
                    <div>
                      <strong>{event.action}</strong>
                      <span>
                        {event.actor} · {formatAuditEntityLabel(event, selectedProject, projectScreeningStudies, projectReportQueue)}
                      </span>
                    </div>
                    <time>{formatAuditTime(event.time)}</time>
                  </article>
                ))}
              </div>
              <div className="auditTrailActions">
                <ViewLink view="audit" className="ghostButton" onNavigate={onOpenAudit}>
                  <History size={17} />
                  Full Audit
                </ViewLink>
              </div>
            </>
          ) : (
            <EmptyState
              icon={History}
              title="No project events yet"
              description="Imports, decisions, adjudications, and exports will create append-only audit events for this review."
            />
          )}
        </div>
      </section>

      <section className="panel">
        <SectionTitle icon={Users} title="Reviewer Activity" action="Per-user project stats" />
        <div className="tableWrap">
          <table className="reviewerActivityTable">
            <colgroup>
              <col className="reviewerColumn" />
              <col className="importedRecordsColumn" />
              <col className="dedupResolvedColumn" />
              <col className="screenedColumn" />
              <col className="uploadedPdfColumn" />
              <col className="fullTextColumn" />
              <col className="extractionsColumn" />
            </colgroup>
            <thead>
              <tr>
                <th>Reviewer</th>
                <th>Imported records</th>
                <th>Duplicate pairs resolved</th>
                <th>Screened</th>
                <th>Uploaded PDF</th>
                <th>Full text reviews</th>
                <th>Extractions</th>
              </tr>
            </thead>
            <tbody>
              {projectUserStats.map((row) => (
                <tr key={row.user.id}>
                  <td>
                    <strong>{row.user.name}</strong>
                    <span>{row.user.title}</span>
                  </td>
                  <td>{row.importedRecords}</td>
                  <td>{row.duplicatePairsResolved}</td>
                  <td>{selectedProject.blindMode && row.user.id !== currentUserId ? "Hidden" : row.screened}</td>
                  <td>{row.uploadedPdf}</td>
                  <td>{selectedProject.blindMode && row.user.id !== currentUserId ? "Hidden" : row.fullTextReviews}</td>
                  <td>{row.extractions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

    </div>
  );
}
