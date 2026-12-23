import { ViewLink } from "@/components/navigation-link";
import { useId } from "react";
import { AlertTriangle, ArrowLeft, FileText, Lock, Mail, Plus, UserPlus, Users, X } from "lucide-react";
import type { AppUser, WorkspaceUser } from "@/lib/prismaData";
import { SectionTitle } from "@/components/prisma-review-ui";
import type { NewProjectForm } from "@/components/use-new-project-state";

type FormSubmitEvent = {
  preventDefault: () => void;
};

export type NewProjectInviteDraft = {
  name: string;
  email: string;
  title: string;
};

type NewProjectSectionProps = {
  currentUser: AppUser;
  users: WorkspaceUser[];
  newProjectForm: NewProjectForm;
  canCreate: boolean;
  isCreatingProject: boolean;
  creationStatus: string;
  creationSummary: string;
  onBack: () => void;
  onSubmit: (event: FormSubmitEvent) => void;
  onTitleChange: (value: string) => void;
  onOrganizationChange: (value: string) => void;
  onProtocolIdChange: (value: string) => void;
  onDueDateChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onSearchStrategiesChange: (value: string) => void;
  onBlindModeChange: (value: boolean) => void;
  onAbstractVotesChange: (value: number) => void;
  onFullTextVotesChange: (value: number) => void;
  onExtractionVotesChange: (value: number) => void;
  onMaybePolicyChange: (value: NewProjectForm["maybePolicy"]) => void;
  teamMessage: string;
  memberSearch: string;
  onMemberSearchChange: (value: string) => void;
  memberSearchResults: WorkspaceUser[];
  onAddMember: (userId: string) => void;
  onRemoveMember: (userId: string) => void;
  inviteDraft: NewProjectInviteDraft;
  onInviteNameChange: (value: string) => void;
  onInviteEmailChange: (value: string) => void;
  onInviteTitleChange: (value: string) => void;
  onQueueInvite: () => void;
  canShowInviteForm: boolean;
  queuedInvites: NewProjectInviteDraft[];
  onRemoveQueuedInvite: (email: string) => void;
};

export function NewProjectSection({
  currentUser,
  users,
  newProjectForm,
  canCreate,
  isCreatingProject,
  creationStatus,
  creationSummary,
  onBack,
  onSubmit,
  onTitleChange,
  onOrganizationChange,
  onProtocolIdChange,
  onDueDateChange,
  onDescriptionChange,
  onSearchStrategiesChange,
  onBlindModeChange,
  onAbstractVotesChange,
  onFullTextVotesChange,
  onExtractionVotesChange,
  onMaybePolicyChange,
  teamMessage,
  memberSearch,
  onMemberSearchChange,
  memberSearchResults,
  onAddMember,
  onRemoveMember,
  inviteDraft,
  onInviteNameChange,
  onInviteEmailChange,
  onInviteTitleChange,
  onQueueInvite,
  canShowInviteForm,
  queuedInvites,
  onRemoveQueuedInvite
}: NewProjectSectionProps) {
  const projectFormId = useId();
  const selectedMembers = newProjectForm.memberIds
    .map((memberId) => users.find((user) => user.id === memberId))
    .filter((user): user is WorkspaceUser => Boolean(user));

  return (
    <div className="viewStack">
      <section className="overviewBand">
        <div>
          <p className="eyebrow">New review</p>
          <h1>Create Review Project</h1>
          <p className="subtle">Set up the project shell, blind voting policy, and team membership before importing citations.</p>
        </div>
        <ViewLink view="dashboard" className="ghostButton" onNavigate={onBack}>
          <ArrowLeft size={17} />
          Back
        </ViewLink>
      </section>

      <div className="projectForm">
        <section className="panel formActions formActionsProminent">
          <div>
            <strong>{creationStatus}</strong>
            <span>{creationSummary}</span>
          </div>
          <button className="primaryButton" type="submit" form={projectFormId} disabled={!canCreate || isCreatingProject}>
            {isCreatingProject ? <span className="inlineSpinner" aria-hidden="true" /> : <Plus size={17} />}
            {isCreatingProject ? "Creating..." : "Create Review"}
          </button>
        </section>

        <form className="panel" id={projectFormId} aria-label="Create review project" onSubmit={onSubmit}>
          <SectionTitle icon={FileText} title="Review Details" action="Required setup" />
          <div className="formGrid">
            <label>
              <span>Review title</span>
              <input value={newProjectForm.title} onChange={(event) => onTitleChange(event.target.value)} placeholder="Ultimate Question of Life, the Universe, and Everything" />
            </label>
            <label>
              <span>Organization</span>
              <input value={newProjectForm.organization} onChange={(event) => onOrganizationChange(event.target.value)} placeholder="Evidence Methods Unit" />
            </label>
            <label>
              <span>Protocol ID</span>
              <input value={newProjectForm.protocolId} onChange={(event) => onProtocolIdChange(event.target.value)} placeholder="PROSPERO or draft protocol" />
            </label>
            <label>
              <span>Due date (dd-mm-yyyy)</span>
              <input inputMode="numeric" pattern="[0-9]{2}-[0-9]{2}-[0-9]{4}" value={newProjectForm.dueDate} onChange={(event) => onDueDateChange(event.target.value)} placeholder="30-09-2026" />
            </label>
          </div>
          <label className="wideField">
            <span>Description</span>
            <textarea value={newProjectForm.description} onChange={(event) => onDescriptionChange(event.target.value)} placeholder="Briefly describe the review question and scope." />
          </label>
          <label className="wideField">
            <span>Search strategies backup</span>
            <textarea
              className="strategyTextarea"
              value={newProjectForm.searchStrategies}
              onChange={(event) => onSearchStrategiesChange(event.target.value)}
              placeholder="Optional. Paste database names, keywords, Boolean strings, dates, filters, and search-platform notes."
            />
          </label>
        </form>

        <section className="settingsGrid">
          <div className="panel">
            <SectionTitle icon={Lock} title="Screening Policy" action="Workflow state machine" />
            <label className="toggleRow">
              <input type="checkbox" form={projectFormId} checked={newProjectForm.blindMode} onChange={(event) => onBlindModeChange(event.target.checked)} />
              <span />
              <strong>Enable blind mode</strong>
            </label>
            <div className="formGrid compactFormGrid">
              <label>
                <span>Title/abstract votes</span>
                <input type="number" form={projectFormId} min={1} max={4} value={newProjectForm.abstractRequiredVotes} onChange={(event) => onAbstractVotesChange(Number(event.target.value))} />
              </label>
              <label>
                <span>Full-text votes</span>
                <input type="number" form={projectFormId} min={2} max={4} value={newProjectForm.fullTextRequiredVotes} onChange={(event) => onFullTextVotesChange(Number(event.target.value))} />
              </label>
              <label>
                <span>Extraction votes</span>
                <input type="number" form={projectFormId} min={1} max={4} value={newProjectForm.extractionRequiredVotes} onChange={(event) => onExtractionVotesChange(Number(event.target.value))} />
              </label>
            </div>
            <label className="fieldLabel" htmlFor="new-project-maybe-policy">
              Maybe policy
            </label>
            <select id="new-project-maybe-policy" form={projectFormId} value={newProjectForm.maybePolicy} onChange={(event) => onMaybePolicyChange(event.target.value as NewProjectForm["maybePolicy"])}>
              <option value="advance_to_full_text">Advance to full text</option>
              <option value="third_vote">Request third vote</option>
              <option value="conflict">Treat as conflict</option>
            </select>
          </div>

          <div className="panel">
            <SectionTitle icon={Users} title="Team" action={`${newProjectForm.memberIds.length} selected`} />
            <div className="addMemberSearch">
              <div className="addMemberBox addMemberBoxSearch">
                <label>
                  <span>{currentUser.isAdmin ? "Search Reviewers" : "Find a teammate or invite by email"}</span>
                  <input
                    value={memberSearch}
                    onChange={(event) => onMemberSearchChange(event.target.value)}
                    placeholder="Name or email"
                  />
                </label>
              </div>

              {memberSearchResults.length > 0 ? (
                <div className="teamSearchResultsOverlay">
                  <div className="teamList teamSearchResultsList">
                    {memberSearchResults.map((user) => (
                      <div className="teamMember" key={user.id}>
                        <span className="avatar" style={{ background: user.avatarColor }}>
                          {user.initials}
                        </span>
                        <div>
                          <strong>{user.name}</strong>
                          {user.email && <span>{user.email}</span>}
                        </div>
                        <span>{user.title}</span>
                        <button className="ghostButton" type="button" onClick={() => onAddMember(user.id)} disabled={user.id === currentUser.id}>
                          <UserPlus size={16} />
                          Add
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            {canShowInviteForm ? (
              <form
                className="inviteForm"
                aria-label="Queue reviewer invitation"
                onSubmit={(event) => {
                  event.preventDefault();
                  onQueueInvite();
                }}
              >
                <p className="subtle">When you create this review, people without an account will get a new account. Copy each temporary password shown afterward and send it to the person.</p>
                <label>
                  <span>Name</span>
                  <input value={inviteDraft.name} onChange={(event) => onInviteNameChange(event.target.value)} placeholder="Reviewer name" />
                </label>
                <label>
                  <span>Email</span>
                  <input value={inviteDraft.email} onChange={(event) => onInviteEmailChange(event.target.value)} placeholder="reviewer@organization.org" />
                </label>
                <label>
                  <span>Role Title</span>
                  <input value={inviteDraft.title} onChange={(event) => onInviteTitleChange(event.target.value)} placeholder="Reviewer" />
                </label>
                <button className="ghostButton" type="submit">
                  <Mail size={16} />
                  Queue Invitation
                </button>
              </form>
            ) : null}

            <div className="teamList">
              {selectedMembers.map((user) => (
                <div className="teamMember" key={user.id}>
                  <span className="avatar" style={{ background: user.avatarColor }}>
                    {user.initials}
                  </span>
                  <div>
                    <strong>{user.name}</strong>
                    {user.email && <span>{user.email}</span>}
                  </div>
                  <span>{user.id === currentUser.id ? "Project owner" : user.title}</span>
                  <button className="ghostButton" type="button" onClick={() => onRemoveMember(user.id)} disabled={user.id === currentUser.id}>
                    <X size={16} />
                    Remove
                  </button>
                </div>
              ))}
            </div>

            {queuedInvites.length > 0 ? (
              <div className="inviteForm">
                <label className="fieldLabel">Pending invitations</label>
                <div className="teamList">
                  {queuedInvites.map((invite) => (
                    <div className="teamMember" key={invite.email}>
                      <span className="avatar" aria-hidden="true">
                        <Mail size={16} />
                      </span>
                      <div>
                        <strong>{invite.name}</strong>
                        <span>{invite.email}</span>
                      </div>
                      <span>{invite.title}</span>
                      <button className="ghostButton" type="button" onClick={() => onRemoveQueuedInvite(invite.email)}>
                        <X size={16} />
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {teamMessage ? (
              <div className="validationItem warning">
                <AlertTriangle size={17} />
                <span>{teamMessage}</span>
              </div>
            ) : null}
          </div>
        </section>

        <section className="panel formActions">
          <div>
            <strong>{creationStatus}</strong>
            <span>{creationSummary}</span>
          </div>
          <button className="primaryButton" type="submit" form={projectFormId} disabled={!canCreate || isCreatingProject}>
            {isCreatingProject ? <span className="inlineSpinner" aria-hidden="true" /> : <Plus size={17} />}
            {isCreatingProject ? "Creating..." : "Create Review"}
          </button>
        </section>
      </div>
    </div>
  );
}
