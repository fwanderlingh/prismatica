const stateVersion = 1;

const tableConfigs = [
  {
    tableName: "import_batches",
    arrayKey: "imports",
    idColumn: "id",
    extraColumns: ["project_id", "position"],
    valuesForItem: (item, index) => [item.id, item.projectId ?? null, index, JSON.stringify(item)]
  },
  {
    tableName: "review_extraction_templates",
    arrayKey: "extractionTemplates",
    idColumn: "id",
    extraColumns: ["project_id", "position"],
    valuesForItem: (item, index) => [item.id, item.projectId ?? null, index, JSON.stringify(item)]
  },
  {
    tableName: "review_extraction_responses",
    arrayKey: "extractionResponses",
    idColumn: "id",
    extraColumns: ["project_id", "study_id", "report_id", "template_id", "user_id", "position"],
    valuesForItem: (item, index) => [
      item.id,
      item.projectId ?? null,
      item.studyId ?? null,
      item.reportId ?? null,
      item.templateId ?? null,
      item.userId ?? null,
      index,
      JSON.stringify(item)
    ]
  },
  {
    tableName: "review_extraction_consensus",
    arrayKey: "extractionConsensus",
    idColumn: "id",
    extraColumns: ["project_id", "study_id", "report_id", "template_id", "position"],
    valuesForItem: (item, index) => [
      item.id,
      item.projectId ?? null,
      item.studyId ?? null,
      item.reportId ?? null,
      item.templateId ?? null,
      index,
      JSON.stringify(item)
    ]
  },
  {
    tableName: "review_decisions",
    arrayKey: "decisions",
    idColumn: "id",
    extraColumns: ["project_id", "study_id", "report_id", "user_id", "position"],
    valuesForItem: (item, index) => [
      item.id,
      item.projectId ?? null,
      item.studyId ?? null,
      item.reportId ?? null,
      item.userId ?? null,
      index,
      JSON.stringify(item)
    ]
  },
  {
    tableName: "workflow_events",
    arrayKey: "events",
    idColumn: "id",
    extraColumns: ["entity", "position"],
    valuesForItem: (item, index) => [item.id, item.entity ?? null, index, JSON.stringify(item)]
  },
  {
    tableName: "review_dedup_candidates",
    arrayKey: "dedupCandidates",
    idColumn: "id",
    extraColumns: ["record_a_id", "record_b_id", "position"],
    valuesForItem: (item, index) => [item.id, item.recordA?.id ?? null, item.recordB?.id ?? null, index, JSON.stringify(item)]
  }
];

function normalizeTheme(value) {
  return value === "light" || value === "dark" ? value : "system";
}

function normalizeTimestamp(value) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function clampCheckoutWindowMinutes(value, fallback) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.max(1, Math.min(600, Math.round(numericValue)));
}

function clampPdfUploadMaxSizeMb(value, fallback) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.max(1, Math.min(500, Math.round(numericValue)));
}

function defaultState() {
  return {
    version: stateVersion,
    authSettings: {
      registrationEnabled: true
    },
    reviewSettings: {
      screeningCheckoutWindowMinutes: 60,
      extractionCheckoutWindowMinutes: 120,
      auditHistoryLimit: 100,
      pdfUploadMaxSizeMb: 50,
      notificationDurationSeconds: 5
    },
    users: [],
    projects: [],
    imports: [],
    studies: [],
    reports: [],
    extractionTemplates: [],
    extractionResponses: [],
    extractionConsensus: [],
    decisions: [],
    screeningCheckouts: [],
    events: [],
    dedupCandidates: []
  };
}

const dedupProjectSql = "COALESCE(payload->>'projectId', payload->'recordA'->>'projectId', payload->'recordB'->>'projectId', 'demo-review')";

async function readRows(client, tableName, projectIds) {
  const projectExpression = tableName === "review_dedup_candidates"
    ? dedupProjectSql
    : "COALESCE(project_id, payload->>'projectId')";
  const filter = projectIds ? ` WHERE ${projectExpression} = ANY($1::text[])` : "";
  const result = await client.query(`SELECT payload::text AS payload FROM ${tableName}${filter} ORDER BY position ASC`, projectIds ? [projectIds] : []);
  return result.rows.map((row) => JSON.parse(row.payload));
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function readJsonObject(value) {
  if (value && typeof value === "object") {
    return value;
  }
  return null;
}

async function readProjects(client, projectIds, forUpdate = false) {
  const result = await client.query(
    `
      SELECT
        id, title, organization, protocol_id, blind_mode,
        abstract_required_votes, full_text_required_votes, extraction_required_votes,
        maybe_policy, require_sequential_phases, reviewers, last_event, description, search_strategies,
        status, stage, owner_id, owner_ids, member_ids,
        created_at_text, updated_at_text, due_date,
        records_total, records_screened, conflicts, studies_included,
        payload
      FROM review_projects
      ${projectIds ? "WHERE id = ANY($1::text[])" : ""}
      ORDER BY position ASC ${forUpdate ? "FOR UPDATE NOWAIT" : ""}
    `, projectIds ? [projectIds] : []
  );

  return result.rows.map((row) => {
    const payload = readJsonObject(row.payload);
    return {
      id: row.id,
      title: row.title ?? payload?.title ?? "",
      organization: row.organization ?? payload?.organization ?? "",
      protocolId: row.protocol_id ?? payload?.protocolId ?? "",
      blindMode: row.blind_mode ?? payload?.blindMode ?? false,
      abstractRequiredVotes: row.abstract_required_votes ?? payload?.abstractRequiredVotes ?? 2,
      fullTextRequiredVotes: row.full_text_required_votes ?? payload?.fullTextRequiredVotes ?? 2,
      extractionRequiredVotes: row.extraction_required_votes ?? payload?.extractionRequiredVotes ?? 2,
      exclusionReasons: asArray(payload?.exclusionReasons).filter((reason) => typeof reason === "string" && reason.trim().length > 0),
      maybePolicy: row.maybe_policy ?? payload?.maybePolicy ?? "advance_to_full_text",
      requireSequentialPhases: row.require_sequential_phases ?? payload?.requireSequentialPhases ?? true,
      reviewers: row.reviewers ?? payload?.reviewers ?? 0,
      lastEvent: row.last_event ?? payload?.lastEvent ?? "",
      description: row.description ?? payload?.description ?? "",
      searchStrategies: row.search_strategies ?? payload?.searchStrategies ?? "",
      status: row.status ?? payload?.status ?? "draft",
      stage: row.stage ?? payload?.stage ?? "setup",
      ownerId: row.owner_id ?? payload?.ownerId ?? "",
      ownerIds: asArray(row.owner_ids ?? payload?.ownerIds),
      memberIds: asArray(row.member_ids ?? payload?.memberIds),
      createdAt: row.created_at_text ?? payload?.createdAt ?? "",
      updatedAt: row.updated_at_text ?? payload?.updatedAt ?? "",
      dueDate: row.due_date ?? payload?.dueDate ?? "",
      recordsTotal: row.records_total ?? payload?.recordsTotal ?? 0,
      recordsScreened: row.records_screened ?? payload?.recordsScreened ?? 0,
      conflicts: row.conflicts ?? payload?.conflicts ?? 0,
      studiesIncluded: row.studies_included ?? payload?.studiesIncluded ?? 0
    };
  });
}

export async function readStudies(client, projectIds) {
  const result = await client.query(
    `
      SELECT
        id, import_item_id, project_id, import_batch_id,
        title, abstract, authors, journal, year, doi, source, stage,
        keywords, raw_citation, parser_warnings, payload
      FROM review_studies
      ${projectIds ? "WHERE COALESCE(project_id, payload->>'projectId') = ANY($1::text[])" : ""}
      ORDER BY position ASC
    `, projectIds ? [projectIds] : []
  );

  return result.rows.map((row) => {
    const payload = readJsonObject(row.payload);
    const study = {
      id: row.id,
      projectId: row.project_id ?? payload?.projectId,
      importBatchId: row.import_batch_id ?? payload?.importBatchId,
      title: row.title ?? payload?.title ?? "",
      abstract: row.abstract ?? payload?.abstract ?? "",
      authors: asArray(row.authors ?? payload?.authors),
      journal: row.journal ?? payload?.journal ?? "",
      year: row.year ?? payload?.year ?? 0,
      doi: row.doi ?? payload?.doi ?? "",
      source: row.source ?? payload?.source ?? "",
      stage: row.stage ?? payload?.stage ?? "title_abstract",
      keywords: asArray(row.keywords ?? payload?.keywords),
      rawCitation: row.raw_citation ?? payload?.rawCitation,
      parserWarnings: asArray(row.parser_warnings ?? payload?.parserWarnings),
      comments: Array.isArray(payload?.comments) ? payload.comments : undefined
    };

    const importItemId = row.import_item_id ?? payload?.importItemId;
    if (typeof importItemId === "number") {
      study.importItemId = importItemId;
    }

    return study;
  });
}

export async function readReports(client, projectIds, reportId) {
  const filters = [];
  const values = [];
  if (projectIds) {
    filters.push("COALESCE(project_id, payload->>'projectId') = ANY($1::text[])");
    values.push(projectIds);
  }
  if (reportId !== undefined) {
    if (!projectIds) throw new Error("A report lookup requires a project.");
    filters.push("id = $2");
    values.push(reportId);
  }
  if (projectIds) {
    // Keep orphaned attachments out of listings and downloads, even when a
    // legacy report points at a real study in a different project.
    filters.push(`EXISTS (
      SELECT 1 FROM review_studies study
      WHERE study.id = COALESCE(review_reports.study_id, review_reports.payload->>'studyId')
        AND COALESCE(study.project_id, study.payload->>'projectId')
          = COALESCE(review_reports.project_id, review_reports.payload->>'projectId')
    )`);
  }
  const result = await client.query(
    `
      SELECT
        id, project_id, study_id, title, citation, retrieval_status,
        pdf_name, file_name, mime_type, size, checksum, storage_path,
        uploaded_by_user_id, uploaded_by_user_name,
        full_text_status, full_text_status_label, full_text_vote_count, full_text_required_votes,
        is_pdf_validated, validation_notes, notes, payload
      FROM review_reports
      ${filters.length ? "WHERE " + filters.join(" AND ") : ""}
      ORDER BY position ASC
    `, values
  );

  return result.rows.map((row) => {
    const payload = readJsonObject(row.payload);
    return {
      id: row.id,
      projectId: row.project_id ?? payload?.projectId ?? "",
      studyId: row.study_id ?? payload?.studyId ?? "",
      title: row.title ?? payload?.title ?? "",
      citation: row.citation ?? payload?.citation ?? "",
      retrievalStatus: row.retrieval_status ?? payload?.retrievalStatus ?? "not_sought",
      pdfName: row.pdf_name ?? payload?.pdfName,
      fileName: row.file_name ?? payload?.fileName,
      mimeType: row.mime_type ?? payload?.mimeType,
      size: row.size ?? payload?.size,
      checksum: row.checksum ?? payload?.checksum,
      storagePath: row.storage_path ?? payload?.storagePath,
      uploadedByUserId: row.uploaded_by_user_id ?? payload?.uploadedByUserId,
      uploadedByUserName: row.uploaded_by_user_name ?? payload?.uploadedByUserName,
      fullTextStatus: row.full_text_status ?? payload?.fullTextStatus,
      fullTextStatusLabel: row.full_text_status_label ?? payload?.fullTextStatusLabel,
      fullTextVoteCount: row.full_text_vote_count ?? payload?.fullTextVoteCount,
      fullTextRequiredVotes: row.full_text_required_votes ?? payload?.fullTextRequiredVotes,
      isPdfValidated: row.is_pdf_validated ?? payload?.isPdfValidated ?? false,
      validationNotes: asArray(row.validation_notes ?? payload?.validationNotes),
      notes: row.notes ?? payload?.notes ?? 0
    };
  });
}

export async function readRelationalState(client, projectIds, reviewerId, projectAccess) {
  const projects = await readProjects(client, projectIds);
  // A single project includes only its team and the actor, even for an admin.
  // An administrator's full workspace still includes the account directory.
  const reviewerIds = reviewerId === undefined ? null : new Set([reviewerId]);
  if (reviewerIds) {
    for (const project of projects) {
      reviewerIds.add(project.ownerId);
      for (const id of project.ownerIds) reviewerIds.add(id);
      for (const id of project.memberIds) reviewerIds.add(id);
    }
  }
  const restrictProfiles = reviewerIds && !projectAccess?.isAdmin;
  const personal = (column) => restrictProfiles ? `CASE WHEN id = $1 THEN ${column} END AS ${column}` : column;
  const usersResult = await client.query(
    `
      SELECT id, name, is_admin, initials, title, avatar_color,
             ${personal("email")}, ${personal("organization")}, ${personal("timezone")},
             ${personal("website_theme")}, ${personal("website_palette")}, ${personal("website_width")},
             ${projectIds ? "'redacted'::text AS password_hash, 'redacted'::text AS password_salt" : "password_hash, password_salt"},
             created_at, updated_at, ${projectIds ? "'{}'::jsonb AS email_auth" : "email_auth"}
      FROM app_users
      ${reviewerIds ? (restrictProfiles ? "WHERE id = ANY($2::text[])" : "WHERE id = ANY($1::text[])") : ""}
      ORDER BY created_at ASC, id ASC
    `, reviewerIds ? (restrictProfiles ? [reviewerId, [...reviewerIds]] : [[...reviewerIds]]) : []
  );
  const authSettingsResult = await client.query(
    `
      SELECT
        registration_enabled, transactional_email_enabled
      FROM auth_settings
      WHERE id = 1
    `
  );
  const reviewSettingsResult = await client.query(
    `
      SELECT
        screening_checkout_window_minutes,
        extraction_checkout_window_minutes,
        pdf_upload_max_size_mb,
        audit_history_limit,
        notification_duration_seconds
      FROM review_settings
      WHERE id = 1
    `
  );

  const imports = await readRows(client, "import_batches", projectIds);
  const studies = await readStudies(client, projectIds);
  const reports = await readReports(client, projectIds);
  const extractionTemplates = await readRows(client, "review_extraction_templates", projectIds);
  const extractionResponses = await readRows(client, "review_extraction_responses", projectIds);
  const extractionConsensus = await readRows(client, "review_extraction_consensus", projectIds);
  const decisions = await readRows(client, "review_decisions", projectIds);
  const checkoutRows = await client.query(
    `SELECT payload FROM review_screening_checkouts ${projectIds ? "WHERE project_id = ANY($1::text[])" : ""} ORDER BY project_id ASC`,
    projectIds ? [projectIds] : []
  );
  const screeningCheckouts = checkoutRows.rows.flatMap((row) => asArray(row.payload));
  const auditLimit = normalizeAuditHistoryLimit(reviewSettingsResult.rows[0]?.audit_history_limit);
  const dedupCandidates = await readRows(client, "review_dedup_candidates", projectIds);
  const eventRows = projectAccess
    ? await client.query(
        `SELECT payload::text AS payload FROM workflow_events
         WHERE entity = ANY($1::text[]) ORDER BY workflow_events.payload->>'time' DESC, position ASC, id ASC LIMIT $2`,
        [projectIds.concat(studies.map(row => row.id), reports.map(row => row.id), dedupCandidates.map(row => row.id)), auditLimit]
      )
    : await client.query(
        `${rankedWorkflowEventsSql()}
         SELECT payload::text AS payload FROM ranked_events WHERE project_rank <= $1
         ${projectIds ? "AND (project_owner_id = ANY($2::text[]) OR (project_owner_id = '' AND 'demo-review' = ANY($2::text[])))" : ""}
         ORDER BY payload->>'time' DESC, position ASC, id ASC`, projectIds ? [auditLimit, projectIds] : [auditLimit]
      );
  const events = eventRows.rows.map((row) => JSON.parse(row.payload));

  const hasRelationalState =
    usersResult.rowCount > 0 ||
    authSettingsResult.rowCount > 0 ||
    reviewSettingsResult.rowCount > 0 ||
    projects.length > 0 ||
    imports.length > 0 ||
    studies.length > 0 ||
    reports.length > 0 ||
    extractionTemplates.length > 0 ||
    extractionResponses.length > 0 ||
    extractionConsensus.length > 0 ||
    decisions.length > 0 ||
    screeningCheckouts.length > 0 ||
    events.length > 0 ||
    dedupCandidates.length > 0;

  if (!hasRelationalState) {
    return null;
  }

  return {
    version: stateVersion,
    authSettings: {
      registrationEnabled: authSettingsResult.rows[0]?.registration_enabled ?? true,
      transactionalEmailEnabled: authSettingsResult.rows[0]?.transactional_email_enabled ?? false,
    },
    reviewSettings: {
      screeningCheckoutWindowMinutes: reviewSettingsResult.rows[0]?.screening_checkout_window_minutes ?? 60,
      extractionCheckoutWindowMinutes: reviewSettingsResult.rows[0]?.extraction_checkout_window_minutes ?? 120,
      auditHistoryLimit: normalizeAuditHistoryLimit(reviewSettingsResult.rows[0]?.audit_history_limit),
      pdfUploadMaxSizeMb: reviewSettingsResult.rows[0]?.pdf_upload_max_size_mb ?? 50,
      notificationDurationSeconds: reviewSettingsResult.rows[0]?.notification_duration_seconds ?? 5
    },
    users: usersResult.rows.map((row) => ({
      id: row.id,
      name: row.name,
      isAdmin: row.is_admin,
      initials: row.initials,
      title: row.title,
      avatarColor: row.avatar_color,
      ...(!restrictProfiles || row.id === reviewerId ? {
        email: row.email,
        organization: row.organization,
        timezone: row.timezone,
        websiteTheme: row.website_theme,
        websitePalette: row.website_palette === "coffee" ? "coffee" : "teal",
        websiteWidth: row.website_width === "limited" ? "limited" : "full"
      } : {}),
      emailAuth: row.email_auth ?? {},
      passwordHash: row.password_hash,
      passwordSalt: row.password_salt,
      createdAt: normalizeTimestamp(row.created_at?.toISOString?.() ?? row.created_at),
      updatedAt: normalizeTimestamp(row.updated_at?.toISOString?.() ?? row.updated_at)
    })),
    projects,
    imports,
    studies,
    reports,
    extractionTemplates,
    extractionResponses,
    extractionConsensus,
    decisions,
    screeningCheckouts,
    events,
    dedupCandidates
  };
}

async function readAuthAccount(client, action, identifier, excludedUserIds) {
  const loginColumns = action === "read-login-account"
    ? `'id', id, 'name', name, 'email', email, 'initials', initials, 'organization', organization,
       'title', title, 'timezone', timezone, 'avatarColor', avatar_color, 'websiteTheme', website_theme,
       'websitePalette', website_palette, 'websiteWidth', website_width,
       'passwordHash', password_hash, 'passwordSalt', password_salt,`
    : "";
  const accountColumns = `${loginColumns}
    'isAdmin', is_admin, 'emailAuth', jsonb_build_object(
      'verificationRequired', email_auth->'verificationRequired', 'sessionVersion', email_auth->'sessionVersion')`;
  const condition = action === "read-login-account" ? "lower(email) = $1" : "id = $1";
  const result = await client.query(`
    SELECT EXISTS (SELECT 1 FROM app_users WHERE is_admin AND email <> '' AND id <> ALL($2::text[])) AS ready,
      COALESCE((SELECT transactional_email_enabled FROM auth_settings WHERE id = 1), FALSE) AS "transactionalEmailEnabled",
      (SELECT jsonb_build_object(${accountColumns}) FROM app_users
       WHERE ${condition} AND id <> ALL($2::text[])
       ORDER BY created_at ASC, id ASC LIMIT 1) AS account
  `, [identifier, excludedUserIds]);
  return result.rows[0];
}

// A single statement gives guards and report reads the same authorization
// decision. Distinguish an absent project from a private one for seed routes.
export async function readProjectAccess(client, projectId, userId, excludedUserIds = [], sessionVersion) {
  const result = await client.query(`
    SELECT actor.is_admin AS "isAdmin", COALESCE(actor.email_auth->>'sessionVersion', '') AS "sessionVersion",
      CASE
        WHEN settings.transactional_email_enabled AND actor.email_auth->'verificationRequired' = 'true'::jsonb THEN 401
        WHEN project.id IS NULL THEN 404
        WHEN owner.id IS NULL THEN 403
        WHEN actor.is_admin OR owner.id = actor.id
          OR COALESCE(project.owner_ids, project.payload->'ownerIds') @> jsonb_build_array(actor.id)
          OR COALESCE(project.member_ids, project.payload->'memberIds') @> jsonb_build_array(actor.id) THEN 200
        ELSE 403
      END AS status
    FROM app_users actor
    LEFT JOIN auth_settings settings ON settings.id = 1
    LEFT JOIN review_projects project ON project.id = $1
    LEFT JOIN app_users owner ON owner.id = COALESCE(project.owner_id, project.payload->>'ownerId')
      AND owner.id <> ALL($3::text[])
    WHERE actor.id = $2 AND actor.id <> ALL($3::text[])
  `, [projectId, userId, excludedUserIds]);
  const access = result.rows[0];
  if (sessionVersion !== undefined && access?.sessionVersion !== sessionVersion) return { status: 401 };
  return access?.status === 200 ? access : { status: access?.status ?? 401 };
}

async function readFormerContributorIds(client, state) {
  // Validate historical votes and extractions without loading former members' profiles.
  const visible = new Set(state.users.map(user => user.id));
  const contributors = new Set();
  for (const rows of [state.decisions, state.extractionResponses, state.screeningCheckouts]) {
    for (const { userId } of rows) {
      if (userId && !visible.has(userId)) contributors.add(userId);
    }
  }
  for (const { finalizedByUserId } of state.extractionConsensus) {
    if (finalizedByUserId && finalizedByUserId !== "system" && !visible.has(finalizedByUserId)) contributors.add(finalizedByUserId);
  }
  if (!contributors.size) return [];
  const result = await client.query("SELECT id FROM app_users WHERE id = ANY($1::text[])", [[...contributors]]);
  return result.rows.map(row => row.id);
}

async function readWorkspaceContents(client, userId, excludedUserIds) {
  const auth = await readAuthAccount(client, "read-session-account", userId, excludedUserIds);
  if (!auth.ready || !auth.account || (auth.transactionalEmailEnabled && auth.account.emailAuth?.verificationRequired)) {
    return { ready: auth.ready, state: null };
  }
  const projects = await client.query(`
    SELECT id FROM review_projects
    WHERE $2::boolean OR COALESCE(owner_id, payload->>'ownerId') = $1
       OR COALESCE(owner_ids, payload->'ownerIds') @> jsonb_build_array($1::text)
       OR COALESCE(member_ids, payload->'memberIds') @> jsonb_build_array($1::text)
    ORDER BY position ASC
  `, [userId, auth.account.isAdmin]);
  const state = await readRelationalState(client, projects.rows.map((row) => row.id), auth.account.isAdmin ? undefined : userId);
  const formerContributorIds = state && !auth.account.isAdmin ? await readFormerContributorIds(client, state) : [];
  return { ready: true, state, formerContributorIds };
}

async function readWorkspaceState(client, userId, excludedUserIds) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const workspace = await readWorkspaceContents(client, userId, excludedUserIds);
    await client.query("COMMIT");
    return workspace;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Read only the metadata needed to validate a management command. The xmin
// values come from the same snapshot as the permissions and edited fields.
async function readManagementState(client, { kind, userId, targetUserId, projectId, email, memberIds = [] }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const auth = (await client.query(`
      SELECT xmin::text AS version, registration_enabled AS "registrationEnabled",
        transactional_email_enabled AS "transactionalEmailEnabled" FROM auth_settings WHERE id = 1
    `)).rows[0];
    const review = (await client.query(`
      SELECT xmin::text AS version, screening_checkout_window_minutes AS "screeningCheckoutWindowMinutes",
        extraction_checkout_window_minutes AS "extractionCheckoutWindowMinutes",
        audit_history_limit AS "auditHistoryLimit", pdf_upload_max_size_mb AS "pdfUploadMaxSizeMb",
        notification_duration_seconds AS "notificationDurationSeconds"
      FROM review_settings WHERE id = 1
    `)).rows[0];
    const expected = { authSettings: auth?.version ?? null, reviewSettings: review?.version ?? null, projects: {}, users: {} };
    let projects = [];
    if (["create-project", "team", "delete-project", "delete-user"].includes(kind)) {
      const account = kind === "delete-user" ? targetUserId : userId;
      const projectVersions = await client.query(`
        SELECT id, xmin::text AS version FROM review_projects
        WHERE id = $1 OR COALESCE(owner_id, payload->>'ownerId') = $2
          OR COALESCE(owner_ids, payload->'ownerIds') @> jsonb_build_array($2::text)
          OR COALESCE(member_ids, payload->'memberIds') @> jsonb_build_array($2::text)
      `, [projectId ?? null, account]);
      expected.projects = Object.fromEntries(projectVersions.rows.map(row => [row.id, row.version]));
      if (projectVersions.rowCount) projects = await readProjects(client, Object.keys(expected.projects));
    }
    const ids = new Set([userId, ...memberIds]);
    if (targetUserId) ids.add(targetUserId);
    for (const project of projects) {
      ids.add(project.ownerId);
      for (const id of project.ownerIds) ids.add(id);
      for (const id of project.memberIds) ids.add(id);
    }
    const accounts = await client.query(`
      SELECT id, xmin::text AS version, name, email, is_admin AS "isAdmin", organization,
        CASE WHEN id = $3 THEN email_auth ELSE '{}'::jsonb END AS "emailAuth",
        CASE WHEN id = $4 THEN COALESCE(email_auth->>'sessionVersion', '') END AS "actorVersion",
        'redacted' AS "passwordHash", 'redacted' AS "passwordSalt"
      FROM app_users WHERE id = ANY($1::text[]) OR lower(email) = $2
    `, [[...ids], email?.trim().toLowerCase() || null, targetUserId ?? null, userId]);
    expected.users = Object.fromEntries(accounts.rows.map(row => [row.id, row.version]));
    const sessionVersion = accounts.rows.find(row => row.id === userId)?.actorVersion;
    const users = accounts.rows.map(({ version, actorVersion, ...user }) => user);
    const userCount = ["create-user", "team"].includes(kind) && email
      ? (await client.query("SELECT count(*)::int AS count FROM app_users")).rows[0].count : users.length;
    await client.query("COMMIT");
    return { state: { users, projects, authSettings: auth, reviewSettings: review }, expected, sessionVersion, userCount };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function readLegacyBlobState(client) {
  const result = await client.query("SELECT state_json::text AS state_json FROM app_state_store WHERE id = 1");
  const payload = result.rows[0]?.state_json;
  return typeof payload === "string" ? payload : "";
}

async function truncateReviewStateTables(client) {
  await client.query(`
    TRUNCATE TABLE
      review_projects,
      import_batches,
      review_studies,
      review_reports,
      review_extraction_templates,
      review_extraction_responses,
      review_extraction_consensus,
      review_decisions,
      review_screening_checkouts,
      workflow_events,
      review_dedup_candidates
  `);
}

export async function writeUsers(client, state) {
  await client.query("DELETE FROM app_users");
  for (const user of state.users ?? []) await insertUser(client, user);
}

async function insertUser(client, user) {
  await client.query(
    `
      INSERT INTO app_users (
        id, name, email, is_admin, initials, organization, title,
        timezone, avatar_color, website_theme, password_hash, password_salt,
        created_at, updated_at, website_width, email_auth, website_palette
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
    `,
    [
      user.id,
      user.name,
      user.email,
      Boolean(user.isAdmin),
      user.initials,
      user.organization,
      user.title,
      user.timezone,
      user.avatarColor,
      normalizeTheme(user.websiteTheme),
      user.passwordHash,
      user.passwordSalt,
      normalizeTimestamp(user.createdAt),
      normalizeTimestamp(user.updatedAt),
      user.websiteWidth === "limited" ? "limited" : "full",
      JSON.stringify(user.emailAuth ?? {}),
      user.websitePalette === "coffee" ? "coffee" : "teal"
    ]
  );
}

async function readRegistrationState(client, excludedUserIds) {
  const result = await client.query(`
    SELECT count(*)::int AS "userCount",
           COALESCE(bool_or(is_admin AND email <> ''), false) AS ready,
           COALESCE((SELECT registration_enabled FROM auth_settings WHERE id = 1), true) AS "registrationEnabled",
           COALESCE((SELECT transactional_email_enabled FROM auth_settings WHERE id = 1), false) AS "transactionalEmailEnabled"
      FROM app_users WHERE id <> ALL($1::text[])
  `, [excludedUserIds]);
  return result.rows[0];
}

// Only runs before the first account exists or when repairing a legacy administrator.
async function initializeAuth(client, { admin, authSettings, hasJsonFile, excludedUserIds }) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('prismatica:initialize-state'))");
    await client.query("LOCK TABLE app_users, auth_settings IN SHARE ROW EXCLUSIVE MODE");
    const accounts = await readRegistrationState(client, excludedUserIds);
    if (!accounts.ready) {
      // Preserve the one-time import of a pre-existing store on first startup.
      if (!accounts.userCount && !(await client.query("SELECT 1 FROM auth_settings WHERE id = 1")).rowCount) {
        const legacy = await readLegacyBlobState(client);
        if ((legacy || hasJsonFile) && !await hasStoredRows(client)) {
          await client.query("ROLLBACK");
          return { importLegacy: true, snapshot: legacy ? JSON.parse(legacy) : null };
        }
      }
      const existing = await client.query(`
        SELECT id FROM app_users WHERE (is_admin OR id = $1) AND id <> ALL($2::text[])
        ORDER BY is_admin DESC, created_at, id LIMIT 1
      `, [admin.id, excludedUserIds]);
      if (existing.rowCount) {
        await client.query("UPDATE app_users SET is_admin = TRUE, email = COALESCE(NULLIF(email, ''), $2) WHERE id = $1",
          [existing.rows[0].id, admin.email]);
      } else {
        await insertUser(client, admin);
      }
      await client.query(`INSERT INTO auth_settings (id, registration_enabled, transactional_email_enabled)
        VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING`, [authSettings.registrationEnabled, authSettings.transactionalEmailEnabled]);
    }
    await client.query("COMMIT");
    return { importLegacy: false };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function registerAccount(client, { user, excludedUserIds }) {
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE app_users IN ROW EXCLUSIVE MODE");
    const settings = (await client.query(`
      SELECT registration_enabled, transactional_email_enabled FROM auth_settings WHERE id = 1 FOR SHARE
    `)).rows[0];
    if (settings?.registration_enabled === false || (settings?.transactional_email_enabled ?? false) !== user.emailAuth.verificationRequired) {
      await client.query("ROLLBACK");
      return { status: "settings-changed" };
    }
    const existing = await client.query("SELECT 1 FROM app_users WHERE lower(email) = $1 AND id <> ALL($2::text[]) LIMIT 1",
      [user.email, excludedUserIds]);
    if (existing.rowCount) {
      await client.query("ROLLBACK");
      return { status: "duplicate" };
    }
    // New emails are normalized to lower case. The unique constraint also
    // protects two concurrent registrations that both passed the lookup.
    await insertUser(client, user);
    await client.query("COMMIT");
    return { status: "created" };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error?.code === "23505") return { status: "duplicate" };
    throw error;
  }
}

async function writeAuthSettings(client, state) {
  await client.query(
    `
      INSERT INTO auth_settings (
        id, registration_enabled, transactional_email_enabled, updated_at
      )
      VALUES (1, $1, $2, NOW())
      ON CONFLICT (id)
      DO UPDATE SET
        registration_enabled = EXCLUDED.registration_enabled,
        transactional_email_enabled = EXCLUDED.transactional_email_enabled,
        updated_at = NOW()
    `,
    [
      state.authSettings?.registrationEnabled ?? true,
      state.authSettings?.transactionalEmailEnabled ?? false
    ]
  );
}

async function writeReviewSettings(client, state) {
  await client.query(
    `
      INSERT INTO review_settings (
        id, screening_checkout_window_minutes,
        extraction_checkout_window_minutes, pdf_upload_max_size_mb, audit_history_limit, notification_duration_seconds, updated_at
      )
      VALUES (1, $1, $2, $3, $4, COALESCE($5::smallint, 5), NOW())
      ON CONFLICT (id)
      DO UPDATE SET
        screening_checkout_window_minutes = EXCLUDED.screening_checkout_window_minutes,
        extraction_checkout_window_minutes = EXCLUDED.extraction_checkout_window_minutes,
        pdf_upload_max_size_mb = EXCLUDED.pdf_upload_max_size_mb,
        audit_history_limit = EXCLUDED.audit_history_limit,
        notification_duration_seconds = COALESCE($5, review_settings.notification_duration_seconds),
        updated_at = NOW()
    `,
    [
      clampCheckoutWindowMinutes(state.reviewSettings?.screeningCheckoutWindowMinutes, 60),
      clampCheckoutWindowMinutes(state.reviewSettings?.extractionCheckoutWindowMinutes, 120),
      clampPdfUploadMaxSizeMb(state.reviewSettings?.pdfUploadMaxSizeMb, 50),
      normalizeAuditHistoryLimit(state.reviewSettings?.auditHistoryLimit),
      state.reviewSettings?.notificationDurationSeconds ?? null
    ]
  );
}

async function writeProjects(client, state, positionOffset = 0, upsert = false) {
  const projects = Array.isArray(state.projects) ? state.projects : [];
  for (let index = 0; index < projects.length; index += 1) {
    const project = projects[index];
    await client.query(
      `
        INSERT INTO review_projects (
          id, position, title, organization, protocol_id, blind_mode,
          abstract_required_votes, full_text_required_votes, extraction_required_votes,
          maybe_policy, require_sequential_phases, reviewers, last_event, description, search_strategies,
          status, stage, owner_id, owner_ids, member_ids,
          created_at_text, updated_at_text, due_date,
          records_total, records_screened, conflicts, studies_included,
          payload
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9,
          $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19::jsonb, $20::jsonb,
          $21, $22, $23,
          $24, $25, $26, $27,
          $28::jsonb
        )
        ${upsert ? `ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title, organization = EXCLUDED.organization, protocol_id = EXCLUDED.protocol_id,
          blind_mode = EXCLUDED.blind_mode, abstract_required_votes = EXCLUDED.abstract_required_votes,
          full_text_required_votes = EXCLUDED.full_text_required_votes, extraction_required_votes = EXCLUDED.extraction_required_votes,
          maybe_policy = EXCLUDED.maybe_policy, require_sequential_phases = EXCLUDED.require_sequential_phases,
          reviewers = EXCLUDED.reviewers, last_event = EXCLUDED.last_event, description = EXCLUDED.description,
          search_strategies = EXCLUDED.search_strategies, status = EXCLUDED.status, stage = EXCLUDED.stage,
          owner_id = EXCLUDED.owner_id, owner_ids = EXCLUDED.owner_ids, member_ids = EXCLUDED.member_ids,
          updated_at_text = EXCLUDED.updated_at_text, due_date = EXCLUDED.due_date,
          records_total = EXCLUDED.records_total, records_screened = EXCLUDED.records_screened,
          conflicts = EXCLUDED.conflicts, studies_included = EXCLUDED.studies_included, payload = EXCLUDED.payload` : ""}
      `,
      [
        project.id,
        positionOffset + index,
        project.title,
        project.organization,
        project.protocolId,
        Boolean(project.blindMode),
        Number(project.abstractRequiredVotes ?? 2),
        Number(project.fullTextRequiredVotes ?? 2),
        Number(project.extractionRequiredVotes ?? 2),
        project.maybePolicy,
        Boolean(project.requireSequentialPhases ?? true),
        Number(project.reviewers ?? 0),
        project.lastEvent,
        project.description,
        project.searchStrategies ?? "",
        project.status,
        project.stage,
        project.ownerId,
        JSON.stringify(asArray(project.ownerIds)),
        JSON.stringify(asArray(project.memberIds)),
        project.createdAt,
        project.updatedAt,
        project.dueDate,
        Number(project.recordsTotal ?? 0),
        Number(project.recordsScreened ?? 0),
        Number(project.conflicts ?? 0),
        Number(project.studiesIncluded ?? 0),
        JSON.stringify(project)
      ]
    );
  }
}

function updateInsertedColumns(table, columns) {
  // A concurrent insert in another project can claim the same ID after the
  // revision check. Enforce ownership in the upsert itself, under the row lock.
  const sameProject = table === "review_dedup_candidates"
    ? `${dedupProjectSql.replaceAll("payload", table + ".payload")} = ${dedupProjectSql.replaceAll("payload", "EXCLUDED.payload")}`
    : `COALESCE(${table}.project_id, ${table}.payload->>'projectId') = EXCLUDED.project_id`;
  return `ON CONFLICT (id) DO UPDATE SET ${columns.map((column) => `${column} = EXCLUDED.${column}`).join(", ")}
          WHERE ${sameProject}`;
}

function requireProjectWrite(result) {
  if (!result.rowCount) throw new Error("Screening persistence cannot move records between reviews.");
}

async function writeStudies(client, state, positionOffset = 0, upsert = false) {
  const studies = Array.isArray(state.studies) ? state.studies : [];
  for (let index = 0; index < studies.length; index += 1) {
    const study = studies[index];
    const result = await client.query(
      `
        INSERT INTO review_studies (
          id, project_id, import_batch_id, position, import_item_id,
          title, abstract, authors, journal, year, doi, source, stage,
          keywords, raw_citation, parser_warnings, payload
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8::jsonb, $9, $10, $11, $12, $13,
          $14::jsonb, $15, $16::jsonb, $17::jsonb
        )
        ${upsert ? updateInsertedColumns("review_studies", ["project_id", "import_batch_id", "import_item_id", "title", "abstract", "authors", "journal", "year", "doi", "source", "stage", "keywords", "raw_citation", "parser_warnings", "payload"]) : ""}
      `,
      [
        study.id,
        study.projectId ?? null,
        study.importBatchId ?? null,
        positionOffset + index,
        typeof study.importItemId === "number" ? study.importItemId : null,
        study.title,
        study.abstract,
        JSON.stringify(asArray(study.authors)),
        study.journal,
        Number(study.year ?? 0),
        study.doi,
        study.source,
        study.stage,
        JSON.stringify(asArray(study.keywords)),
        study.rawCitation ?? null,
        study.parserWarnings ? JSON.stringify(asArray(study.parserWarnings)) : null,
        JSON.stringify(study)
      ]
    );
    if (upsert) requireProjectWrite(result);
  }
}

async function writeReports(client, state, positionOffset = 0, upsert = false) {
  const reports = Array.isArray(state.reports) ? state.reports : [];
  for (let index = 0; index < reports.length; index += 1) {
    const report = reports[index];
    const result = await client.query(
      `
        INSERT INTO review_reports (
          id, project_id, study_id, position,
          title, citation, retrieval_status,
          pdf_name, file_name, mime_type, size, checksum, storage_path,
          uploaded_by_user_id, uploaded_by_user_name,
          full_text_status, full_text_status_label, full_text_vote_count, full_text_required_votes,
          is_pdf_validated, validation_notes, notes, payload
        ) VALUES (
          $1, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15,
          $16, $17, $18, $19,
          $20, $21::jsonb, $22, $23::jsonb
        )
        ${upsert ? updateInsertedColumns("review_reports", ["project_id", "study_id", "title", "citation", "retrieval_status", "pdf_name", "file_name", "mime_type", "size", "checksum", "storage_path", "uploaded_by_user_id", "uploaded_by_user_name", "full_text_status", "full_text_status_label", "full_text_vote_count", "full_text_required_votes", "is_pdf_validated", "validation_notes", "notes", "payload"]) : ""}
      `,
      [
        report.id,
        report.projectId,
        report.studyId,
        positionOffset + index,
        report.title,
        report.citation,
        report.retrievalStatus,
        report.pdfName ?? null,
        report.fileName ?? null,
        report.mimeType ?? null,
        typeof report.size === "number" ? report.size : null,
        report.checksum ?? null,
        report.storagePath ?? null,
        report.uploadedByUserId ?? null,
        report.uploadedByUserName ?? null,
        report.fullTextStatus ?? null,
        report.fullTextStatusLabel ?? null,
        typeof report.fullTextVoteCount === "number" ? report.fullTextVoteCount : null,
        typeof report.fullTextRequiredVotes === "number" ? report.fullTextRequiredVotes : null,
        Boolean(report.isPdfValidated),
        JSON.stringify(asArray(report.validationNotes)),
        Number(report.notes ?? 0),
        JSON.stringify(report)
      ]
    );
    if (upsert) requireProjectWrite(result);
  }
}

export async function writeReviewTables(client, state) {
  for (const config of tableConfigs) {
    const items = Array.isArray(state[config.arrayKey]) ? state[config.arrayKey] : [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const columnList = [config.idColumn, ...config.extraColumns, "payload"];
      const placeholders = columnList.map((_, valueIndex) => `$${valueIndex + 1}`).join(", ");
      await client.query(
        `INSERT INTO ${config.tableName} (${columnList.join(", ")}) VALUES (${placeholders})`,
        config.valuesForItem(item, index)
      );
    }
  }
  const checkoutsByProject = new Map();
  const projectIds = new Set(asArray(state.projects).map((project) => project.id));
  for (const checkout of asArray(state.screeningCheckouts)) {
    if (!projectIds.has(checkout.projectId)) continue;
    const checkouts = checkoutsByProject.get(checkout.projectId) ?? [];
    checkouts.push(checkout);
    checkoutsByProject.set(checkout.projectId, checkouts);
  }
  for (const [projectId, checkouts] of checkoutsByProject) {
    await writeScreeningCheckouts(client, projectId, checkouts);
  }
  // Resolve ownership after all records (including duplicate candidates) are saved.
  await pruneWorkflowEvents(client, state.reviewSettings?.auditHistoryLimit);
}

function normalizeAuditHistoryLimit(value) {
  const limit = Number(value);
  return Number.isFinite(limit) && limit >= 1 ? Math.min(10000, Math.round(limit)) : 100;
}

function rankedWorkflowEventsSql() {
  return `WITH ranked_events AS (
    SELECT e.*, COALESCE(
        c.payload->>'projectId', c.payload->'recordA'->>'projectId',
        c.payload->'recordB'->>'projectId',
        CASE WHEN c.id IS NOT NULL THEN 'demo-review' END,
        r.project_id, r.payload->>'projectId',
        s.project_id, s.payload->>'projectId', p.id, ''
      ) AS project_owner_id, ROW_NUMBER() OVER (
      PARTITION BY COALESCE(
        c.payload->>'projectId', c.payload->'recordA'->>'projectId',
        c.payload->'recordB'->>'projectId',
        CASE WHEN c.id IS NOT NULL THEN 'demo-review' END,
        r.project_id, r.payload->>'projectId',
        s.project_id, s.payload->>'projectId', p.id, ''
      )
      ORDER BY e.payload->>'time' DESC, e.position ASC, e.id ASC
    ) AS project_rank
    FROM workflow_events e
    LEFT JOIN review_projects p ON p.id = e.entity
    LEFT JOIN review_studies s ON s.id = e.entity
    LEFT JOIN review_reports r ON r.id = e.entity
    LEFT JOIN review_dedup_candidates c ON c.id = e.entity
  )`;
}

async function pruneWorkflowEvents(client, limit) {
  await client.query(
    `${rankedWorkflowEventsSql()}
     DELETE FROM workflow_events WHERE id IN (
       SELECT id FROM ranked_events WHERE project_rank > $1
     )`,
    [normalizeAuditHistoryLimit(limit)]
  );
}

export async function appendWorkflowEvent(client, event) {
  // Serialize incremental appends so each project keeps its newest events.
  await client.query("LOCK TABLE workflow_events IN SHARE ROW EXCLUSIVE MODE");
  await client.query(
    `INSERT INTO workflow_events (id, entity, position, payload)
     VALUES ($1, $2, COALESCE((SELECT MIN(position) FROM workflow_events), 0) - 1, $3::jsonb)
     ON CONFLICT (id) DO UPDATE SET entity = EXCLUDED.entity, payload = EXCLUDED.payload`,
    [event.id, event.entity ?? null, JSON.stringify(event)]
  );
  const settings = await client.query("SELECT audit_history_limit FROM review_settings WHERE id = 1");
  await pruneWorkflowEvents(client, settings.rows[0]?.audit_history_limit);
}

async function writeImportStudyMutation(client, mutation) {
  await client.query("BEGIN");
  try {
    if (mutation.__expectedRevision !== undefined) {
      await lockStateTables(client);
      if (await readStorageRevision(client) !== mutation.__expectedRevision) {
        await client.query("ROLLBACK");
        return { updated: false };
      }
    }
    const { study, studyPosition, batch, batchPosition, project, reports, event, dedupCandidates } = mutation;
    await client.query(
      `
        INSERT INTO review_studies (
          id, project_id, import_batch_id, position, import_item_id,
          title, abstract, authors, journal, year, doi, source, stage,
          keywords, raw_citation, parser_warnings, payload
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8::jsonb, $9, $10, $11, $12, $13,
          $14::jsonb, $15, $16::jsonb, $17::jsonb
        )
        ON CONFLICT (id) DO UPDATE SET
          project_id = EXCLUDED.project_id,
          import_batch_id = EXCLUDED.import_batch_id,
          import_item_id = EXCLUDED.import_item_id,
          title = EXCLUDED.title,
          abstract = EXCLUDED.abstract,
          authors = EXCLUDED.authors,
          journal = EXCLUDED.journal,
          year = EXCLUDED.year,
          doi = EXCLUDED.doi,
          source = EXCLUDED.source,
          stage = EXCLUDED.stage,
          keywords = EXCLUDED.keywords,
          raw_citation = EXCLUDED.raw_citation,
          parser_warnings = EXCLUDED.parser_warnings,
          payload = EXCLUDED.payload
      `,
      [
        study.id,
        study.projectId ?? null,
        study.importBatchId ?? null,
        studyPosition,
        typeof study.importItemId === "number" ? study.importItemId : null,
        study.title,
        study.abstract,
        JSON.stringify(asArray(study.authors)),
        study.journal,
        Number(study.year ?? 0),
        study.doi,
        study.source,
        study.stage,
        JSON.stringify(asArray(study.keywords)),
        study.rawCitation ?? null,
        JSON.stringify(asArray(study.parserWarnings)),
        JSON.stringify(study)
      ]
    );
    await client.query(
      `
        INSERT INTO import_batches (id, project_id, position, payload)
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (id) DO UPDATE SET
          project_id = EXCLUDED.project_id,
          payload = EXCLUDED.payload
      `,
      [batch.id, batch.projectId ?? null, batchPosition, JSON.stringify(batch)]
    );

    const projectUpdate = await client.query(
      `
        UPDATE review_projects SET
          status = $1,
          stage = $2,
          last_event = $3,
          updated_at_text = $4,
          records_total = $5,
          records_screened = $6,
          conflicts = $7,
          studies_included = $8,
          payload = $9::jsonb
        WHERE id = $10
      `,
      [
        project.status,
        project.stage,
        project.lastEvent,
        project.updatedAt,
        Number(project.recordsTotal ?? 0),
        Number(project.recordsScreened ?? 0),
        Number(project.conflicts ?? 0),
        Number(project.studiesIncluded ?? 0),
        JSON.stringify(project),
        project.id
      ]
    );
    if (projectUpdate.rowCount !== 1) {
      throw new Error("Project was not found while saving the imported citation.");
    }

    for (const { report } of reports) {
      await client.query(
        `
          UPDATE review_reports SET title = $1, citation = $2, payload = $3::jsonb
          WHERE id = $4 AND project_id = $5 AND study_id = $6
        `,
        [report.title, report.citation, JSON.stringify(report), report.id, report.projectId, report.studyId]
      );
    }

    await appendWorkflowEvent(client, event);

    if (Array.isArray(dedupCandidates)) {
      await client.query(
        `
          DELETE FROM review_dedup_candidates
          WHERE record_a_id IN (SELECT id FROM review_studies WHERE project_id = $1)
             OR record_b_id IN (SELECT id FROM review_studies WHERE project_id = $1)
        `,
        [project.id]
      );
      const positionResult = await client.query("SELECT COALESCE(MAX(position), 0) AS max_position FROM review_dedup_candidates");
      const firstPosition = Number(positionResult.rows[0]?.max_position ?? 0) + 1;
      for (let index = 0; index < dedupCandidates.length; index += 1) {
        const candidate = dedupCandidates[index];
        await client.query(
          `
            INSERT INTO review_dedup_candidates (id, record_a_id, record_b_id, position, payload)
            VALUES ($1, $2, $3, $4, $5::jsonb)
            ON CONFLICT (id) DO UPDATE SET
              record_a_id = EXCLUDED.record_a_id,
              record_b_id = EXCLUDED.record_b_id,
              position = EXCLUDED.position,
              payload = EXCLUDED.payload
          `,
          [candidate.id, candidate.recordA?.id ?? null, candidate.recordB?.id ?? null, firstPosition + index, JSON.stringify(candidate)]
        );
      }
    }

    await client.query("COMMIT");
    return { updated: true };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") {
      return { updated: false };
    }
    throw error;
  }
}

const stateTables = [
  ["app_users", "id"], ["auth_settings", "id"], ["review_settings", "id"],
  ["review_projects", "id"], ["import_batches", "id"], ["review_studies", "id"],
  ["review_reports", "id"], ["review_extraction_templates", "id"],
  ["review_extraction_responses", "id"], ["review_extraction_consensus", "id"],
  ["review_decisions", "id"], ["review_screening_checkouts", "project_id"],
  ["workflow_events", "id"], ["review_dedup_candidates", "id"]
];

// A legacy backup must never replace a partially populated relational store.
// Check for a single row in each table without reading any workspace payloads.
async function hasStoredRows(client) {
  const checks = stateTables.map(([table]) => `EXISTS (SELECT 1 FROM ${table})`);
  const result = await client.query(`SELECT ${checks.join(" OR ")} AS populated`);
  return result.rows[0].populated;
}

async function lockStateTables(client) {
  // Full replacements and legacy writers must exclude incremental writes.
  await client.query(`LOCK TABLE ${stateTables.map(([table]) => table).join(", ")} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
}

async function readStorageRevision(client, projectId, userId) {
  // xmin changes on every database update, including full-state replacement.
  // Hashing IDs and transaction IDs avoids serializing every citation's payload.
  const entries = stateTables.filter(([table]) => projectId === undefined || table !== "workflow_events")
    .map(([table, idColumn]) => {
      let condition = "";
      if (projectId !== undefined) {
        if (table === "app_users") {
          condition = ` WHERE id IN (
            SELECT $2::text
            UNION SELECT COALESCE(owner_id, payload->>'ownerId') FROM review_projects WHERE id = $1
            UNION SELECT jsonb_array_elements_text(COALESCE(owner_ids, payload->'ownerIds')) FROM review_projects WHERE id = $1
            UNION SELECT jsonb_array_elements_text(COALESCE(member_ids, payload->'memberIds')) FROM review_projects WHERE id = $1
            UNION SELECT COALESCE(user_id, payload->>'userId') FROM review_decisions WHERE COALESCE(project_id, payload->>'projectId') = $1
            UNION SELECT COALESCE(user_id, payload->>'userId') FROM review_extraction_responses WHERE COALESCE(project_id, payload->>'projectId') = $1
          )`;
        } else if (table === "auth_settings" || table === "review_settings") condition = " WHERE id = 1";
        else if (table === "review_projects") condition = " WHERE id = $1";
        else if (table === "review_dedup_candidates") condition = ` WHERE ${dedupProjectSql} = $1`;
        else if (table === "review_screening_checkouts") condition = " WHERE project_id = $1";
        else condition = " WHERE COALESCE(project_id, payload->>'projectId') = $1";
      }
      return `'${table}', (SELECT COALESCE(jsonb_agg(jsonb_build_array(${idColumn}, xmin::text) ORDER BY ${idColumn}), '[]'::jsonb) FROM ${table}${condition})`;
    });
  const result = await client.query(
    `SELECT md5(jsonb_build_object(${entries.join(", ")})::text) AS revision`,
    projectId === undefined ? [] : [projectId, userId]
  );
  return result.rows[0].revision;
}

export async function readScreeningRevision(client, projectId, userId) {
  return readStorageRevision(client, projectId, userId);
}

async function readStateSnapshot(client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const state = await readRelationalState(client);
    const globalRevision = await readStorageRevision(client);
    const legacy = state ? "" : await readLegacyBlobState(client);
    await client.query("COMMIT");
    return {
      state: state ? { ...state, __storageRevision: globalRevision }
        : legacy ? { ...JSON.parse(legacy), __storageRevision: globalRevision } : null
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function readScreeningState(client, { projectId, userId, excludedUserIds, sessionVersion }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const access = await readProjectAccess(client, projectId, userId, excludedUserIds, sessionVersion);
    if (access.status !== 200) {
      await client.query("COMMIT");
      return access.status === 401
        ? { state: null, status: 401, error: "Your session is no longer valid. Sign in again." }
        : { state: null, status: 403, error: "You do not have access to that project." };
    }
    const state = await readRelationalState(client, [projectId], userId, access);
    const formerContributorIds = await readFormerContributorIds(client, state);
    const revision = await readScreeningRevision(client, projectId, userId);
    await client.query("COMMIT");
    return { state, revision, formerContributorIds, sessionVersion: access.sessionVersion };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function writeScreeningCheckouts(client, projectId, checkouts) {
  if (checkouts.length === 0) {
    await client.query("DELETE FROM review_screening_checkouts WHERE project_id = $1", [projectId]);
    return;
  }
  await client.query(
    `INSERT INTO review_screening_checkouts (project_id, payload) VALUES ($1, $2::jsonb)
     ON CONFLICT (project_id) DO UPDATE SET payload = EXCLUDED.payload`,
    [projectId, JSON.stringify(checkouts)]
  );
}

async function writeScreeningProject(client, currentProject, project) {
  // Screening owns summary fields; metadata and membership stay with their writers.
  const updated = {
    ...currentProject,
    status: project.status,
    stage: project.stage,
    lastEvent: project.lastEvent,
    updatedAt: project.updatedAt,
    recordsTotal: project.recordsTotal,
    recordsScreened: project.recordsScreened,
    conflicts: project.conflicts,
    studiesIncluded: project.studiesIncluded
  };
  await client.query(
    `UPDATE review_projects SET status = $1, stage = $2, last_event = $3,
       updated_at_text = $4, records_total = $5, records_screened = $6,
       conflicts = $7, studies_included = $8, payload = $9::jsonb WHERE id = $10`,
    [updated.status, updated.stage, updated.lastEvent, updated.updatedAt,
      Number(updated.recordsTotal ?? 0), Number(updated.recordsScreened ?? 0),
      Number(updated.conflicts ?? 0), Number(updated.studiesIncluded ?? 0),
      JSON.stringify(updated), updated.id]
  );
}

// The project row is locked throughout this append. Avoid ranking or pruning
// the audit history of other reviews while recording a screening decision.
async function appendScreeningEvents(client, projectId, events, auditLimit) {
  if (!events.length) return;
  const scope = `entity IN (
    SELECT $1::text
    UNION ALL SELECT id FROM review_studies WHERE COALESCE(project_id, payload->>'projectId') = $1
    UNION ALL SELECT id FROM review_reports WHERE COALESCE(project_id, payload->>'projectId') = $1
    UNION ALL SELECT id FROM review_dedup_candidates WHERE ${dedupProjectSql} = $1
  )`;
  for (const event of events) {
    await client.query(
      `INSERT INTO workflow_events (id, entity, position, payload)
       VALUES ($2, $3, COALESCE((SELECT MIN(position) FROM workflow_events WHERE ${scope}), 0) - 1, $4::jsonb)`,
      [projectId, event.id, event.entity ?? null, JSON.stringify(event)]
    );
  }
  await client.query(
    `DELETE FROM workflow_events WHERE id IN (
       SELECT id FROM workflow_events WHERE ${scope}
       ORDER BY payload->>'time' DESC, position ASC, id ASC OFFSET $2
     )`, [projectId, normalizeAuditHistoryLimit(auditLimit)]
  );
}

export async function writeScreeningPatch(client, mutation) {
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const { userId, projectId, revision, project, changes = {}, screeningCheckouts, events = [], sessionVersion } = mutation;
    // Compatible across reviews. This conflicts with legacy state replacements,
    // while the row lock serializes changes within just this project.
    await client.query("LOCK TABLE review_projects IN ROW EXCLUSIVE MODE NOWAIT");
    const actorResult = await client.query(
      `SELECT id, is_admin, email_auth->>'sessionVersion' AS session_version,
              email_auth->'verificationRequired' AS verification_required
       FROM app_users WHERE id = $1 FOR SHARE`, [userId]
    );
    const actor = actorResult.rows[0];
    const authSettings = await client.query("SELECT transactional_email_enabled FROM auth_settings WHERE id = 1 FOR SHARE");
    const reviewSettings = await client.query("SELECT audit_history_limit FROM review_settings WHERE id = 1 FOR SHARE");
    const [currentProject] = await readProjects(client, [projectId], true);
    let accessError;
    if (!actor || (sessionVersion !== undefined && (actor.session_version ?? "") !== sessionVersion) ||
        (authSettings.rows[0]?.transactional_email_enabled && actor.verification_required)) {
      accessError = { updated: false, status: 401, error: "Your session is no longer valid. Sign in again." };
    } else if (!currentProject || (!actor.is_admin && ![
      currentProject.ownerId, ...asArray(currentProject.ownerIds), ...(mutation.updateSettings ? [] : asArray(currentProject.memberIds))
    ].includes(userId))) {
      accessError = { updated: false, status: 403, error: "You do not have access to that project." };
    }
    if (accessError) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return accessError;
    }
    if (!revision || await readScreeningRevision(client, projectId, userId) !== revision) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { updated: false };
    }
    const patchTables = {
      studies: "review_studies", reports: "review_reports",
      decisions: "review_decisions", extractionConsensus: "review_extraction_consensus",
      extractionTemplates: "review_extraction_templates", extractionResponses: "review_extraction_responses",
      imports: "import_batches", dedupCandidates: "review_dedup_candidates"
    };
    if ((project && project.id !== projectId) || !Array.isArray(screeningCheckouts) ||
        screeningCheckouts.some((checkout) => checkout.projectId !== projectId) ||
        !Array.isArray(events) || Object.keys(changes).some((key) => !Object.hasOwn(patchTables, key))) {
      throw new Error("Screening persistence data is incomplete.");
    }
    for (const [key, change] of Object.entries(changes)) {
      if (!Array.isArray(change.upserts) || !Array.isArray(change.deleteIds) ||
          change.upserts.some((item) => !item.id || (key === "dedupCandidates"
            ? (item.projectId ?? item.recordA?.projectId ?? item.recordB?.projectId ?? "demo-review") !== projectId
            : item.projectId !== projectId)) ||
          change.deleteIds.some((id) => typeof id !== "string")) {
        throw new Error("Screening persistence data is incomplete.");
      }
    }
    for (const [key, change] of Object.entries(changes)) {
      const table = patchTables[key];
      const owner = key === "dedupCandidates" ? dedupProjectSql : "COALESCE(project_id, payload->>'projectId')";
      if (change.deleteIds.length > 0) {
        await client.query(
          `DELETE FROM ${table} WHERE id = ANY($1::text[]) AND ${owner} = $2`,
          [change.deleteIds, projectId]
        );
      }
      if (change.upserts.length === 0) continue;
      const positions = await client.query(
        `SELECT COALESCE(MAX(position), -1) + 1 AS position FROM ${table}
          WHERE ${owner} = $1`, [projectId]
      );
      const firstPosition = Number(positions.rows[0].position);
      if (key === "studies") {
        await writeStudies(client, { studies: change.upserts }, firstPosition, true);
      } else if (key === "reports") {
        await writeReports(client, { reports: change.upserts }, firstPosition, true);
      } else {
        const config = tableConfigs.find((candidate) => candidate.arrayKey === key);
        const columns = [config.idColumn, ...config.extraColumns, "payload"];
        for (let index = 0; index < change.upserts.length; index += 1) {
          const result = await client.query(
            `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((_, valueIndex) => `$${valueIndex + 1}`).join(", ")})
             ${updateInsertedColumns(table, columns.filter((column) => column !== "id" && column !== "position"))}`,
            config.valuesForItem(change.upserts[index], firstPosition + index)
          );
          requireProjectWrite(result);
        }
      }
    }
    if (project && mutation.updateSettings) {
      // Settings edits never grant access or change the project's ordering.
      await writeProjects(client, { projects: [{
        ...project, ownerId: currentProject.ownerId, ownerIds: currentProject.ownerIds, memberIds: currentProject.memberIds
      }] }, 0, true);
    } else if (project) {
      await writeScreeningProject(client, currentProject, project);
    }
    if (mutation.checkoutsChanged !== false) await writeScreeningCheckouts(client, projectId, screeningCheckouts);
    if (mutation.replacedPdf) {
      const job = mutation.replacedPdf;
      if (job.projectId !== projectId || !changes.reports?.upserts.some(item => item.id === job.reportId)) {
        throw new Error("Missing replacement for the queued attachment.");
      }
      await enqueuePdfDeletion(client, job);
    }
    await appendScreeningEvents(client, projectId, events, reviewSettings.rows[0]?.audit_history_limit);
    await client.query("COMMIT");
    transactionOpen = false;
    return { updated: true };
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") {
      return { updated: false };
    }
    throw error;
  }
}

async function enqueuePdfDeletion(client, job) {
  await client.query(
    "INSERT INTO pdf_deletion_queue (id, target, job) VALUES ($1, $2, $3::jsonb)",
    [job.id, job.target, JSON.stringify(job)]
  );
}

async function detachReportPdf(client, { userId, job, event }) {
  const { projectId, reportId, report } = job;
  await client.query("BEGIN");
  try {
    // Recheck membership under row locks and match the exact attachment that
    // was authorized. An unrelated review edit does not invalidate this save.
    const actor = (await client.query(
      "SELECT is_admin, email_auth FROM app_users WHERE id = $1 FOR SHARE", [userId]
    )).rows[0];
    const settings = await client.query("SELECT transactional_email_enabled FROM auth_settings WHERE id = 1 FOR SHARE");
    if (!actor || (settings.rows[0]?.transactional_email_enabled && actor.email_auth?.verificationRequired)) {
      await client.query("ROLLBACK");
      return { updated: false, status: 401, error: "Your session is no longer valid. Sign in again." };
    }
    const access = await client.query(
      `SELECT id FROM review_projects WHERE id = $1 AND (
        $3::boolean OR COALESCE(owner_id, payload->>'ownerId') = $2
        OR COALESCE(owner_ids, payload->'ownerIds') @> jsonb_build_array($2::text)
        OR COALESCE(member_ids, payload->'memberIds') @> jsonb_build_array($2::text)
      ) FOR SHARE`, [projectId, userId, actor.is_admin]
    );
    if (!access.rowCount) {
      await client.query("ROLLBACK");
      return { updated: false, status: 403, error: "You do not have access to that project." };
    }
    const detached = await client.query(
      `UPDATE review_reports SET
         pdf_name = NULL, file_name = NULL, mime_type = NULL, size = NULL, checksum = NULL,
         storage_path = NULL, uploaded_by_user_id = NULL, uploaded_by_user_name = NULL,
         is_pdf_validated = FALSE, validation_notes = '[]'::jsonb,
         payload = (COALESCE(payload, '{}'::jsonb) - ARRAY['pdfName','fileName','mimeType','size',
           'checksum','storagePath','uploadedByUserId','uploadedByUserName'])
           || '{"isPdfValidated":false,"validationNotes":[]}'::jsonb
       WHERE id = $1 AND project_id = $2
         AND COALESCE(checksum, payload->>'checksum', '') = $3
         AND COALESCE(storage_path, payload->>'storagePath', '') = $4`,
      [reportId, projectId, report.checksum || "", report.storagePath || ""]
    );
    if (detached.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { updated: false, status: 409, error: "This PDF has changed. Refresh the page before deleting it." };
    }
    await enqueuePdfDeletion(client, job);
    await appendWorkflowEvent(client, event);
    await client.query("COMMIT");
    return { updated: true };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") {
      return { updated: false, status: 409, error: "The report changed while saving. Please try again." };
    }
    throw error;
  }
}

export async function writeFullStateMutation(client, parsed) {
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    // Let concurrent first requests see the winner's committed seed before
    // checking for an empty database. Normal writes still use NOWAIT.
    if (parsed.__initializeIfEmpty) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('prismatica:initialize-state'))");
    }
    await lockStateTables(client);
    if ((parsed.__initializeIfEmpty && await hasStoredRows(client)) ||
        (parsed.__expectedRevision !== undefined && await readStorageRevision(client) !== parsed.__expectedRevision)) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { updated: false };
    }
    const nextState = { ...defaultState(), ...parsed };
    await writeAuthSettings(client, nextState);
    await writeReviewSettings(client, nextState);
    if (parsed.__initializeIfEmpty) {
      for (const user of nextState.users) await insertUser(client, user);
    } else {
      // Only an explicit offline replacement can clear existing tables.
      await writeUsers(client, nextState);
      await truncateReviewStateTables(client);
    }
    await writeProjects(client, nextState);
    await writeStudies(client, nextState);
    await writeReports(client, nextState);
    await writeReviewTables(client, nextState);
    if (parsed.__replacedPdf) await enqueuePdfDeletion(client, parsed.__replacedPdf);
    const revision = parsed.__initializeIfEmpty ? undefined : await readStorageRevision(client);
    await client.query("COMMIT");
    transactionOpen = false;
    return { updated: true, revision };
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") return { updated: false };
    throw error;
  }
}

async function readImportState(client, projectId, payload) {
  if (payload?.userId !== undefined) return readScreeningState(client, payload);
  // The offline CLI also supports reading a snapshot without an actor.
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const state = await readRelationalState(client);
    const revision = await readScreeningRevision(client, projectId);
    await client.query("COMMIT");
    return { state, revision };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function writeImportBatchMutation(client, mutation) {
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    // Use the same lock order as screening. Other reviews remain writable.
    await client.query("LOCK TABLE review_projects IN ROW EXCLUSIVE MODE NOWAIT");
    const { userId, projectId, sessionVersion, revision, project, batch, studies, reports, dedupCandidates, event } = mutation;
    const users = await client.query(
      `SELECT id, is_admin, email_auth->>'sessionVersion' AS session_version,
              email_auth->'verificationRequired' AS verification_required
       FROM app_users WHERE id = $1 FOR SHARE`, [userId]
    );
    const actor = users.rows[0];
    const authSettings = await client.query("SELECT transactional_email_enabled FROM auth_settings WHERE id = 1 FOR SHARE");
    const reviewSettings = await client.query("SELECT audit_history_limit FROM review_settings WHERE id = 1 FOR SHARE");
    const [currentProject] = await readProjects(client, [projectId], true);
    let accessError;
    if (!actor || (sessionVersion !== undefined && (actor.session_version ?? "") !== sessionVersion) ||
        (authSettings.rows[0]?.transactional_email_enabled && actor.verification_required)) {
      accessError = { updated: false, status: 401, error: "Your session is no longer valid. Sign in again." };
    } else if (!currentProject || (!actor.is_admin && ![
      currentProject.ownerId, ...asArray(currentProject.ownerIds), ...asArray(currentProject.memberIds)
    ].includes(userId))) {
      accessError = { updated: false, status: 403, error: "You do not have access to that project." };
    }
    if (accessError) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return accessError;
    }
    const revisionActor = sessionVersion === undefined ? undefined : userId;
    if (!revision || await readScreeningRevision(client, projectId, revisionActor) !== revision) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { updated: false };
    }

    const studyIds = new Set(asArray(studies).map(study => study.id));
    if (project?.id !== projectId || batch?.projectId !== projectId || event?.entity !== projectId ||
        !Array.isArray(studies) || !Array.isArray(reports) || !Array.isArray(dedupCandidates) ||
        studies.some((study) => study.projectId !== projectId || study.importBatchId !== batch.id) ||
        reports.some((report) => report.projectId !== projectId || !studyIds.has(report.studyId)) ||
        dedupCandidates.some((candidate) =>
          !candidate.id || (candidate.projectId ?? candidate.recordA?.projectId ?? candidate.recordB?.projectId ?? "demo-review") !== projectId)) {
      throw new Error("Import batch persistence data is incomplete.");
    }

    const firstPosition = async (table) => {
      const positions = await client.query(
        `SELECT COALESCE(MIN(position), 0) AS position FROM ${table}
         WHERE COALESCE(project_id, payload->>'projectId') = $1`, [projectId]
      );
      return Number(positions.rows[0].position);
    };
    await client.query(
      "INSERT INTO import_batches (id, project_id, position, payload) VALUES ($1, $2, $3, $4::jsonb)",
      [batch.id, projectId, await firstPosition("import_batches") - 1, JSON.stringify(batch)]
    );
    if (studies.length) await writeStudies(client, { studies }, await firstPosition("review_studies") - studies.length);
    if (reports.length) await writeReports(client, { reports }, await firstPosition("review_reports") - reports.length);

    // Preserve all fresh project metadata; an import owns only these summary fields.
    const updatedProject = {
      ...currentProject,
      status: project.status,
      stage: project.stage,
      lastEvent: project.lastEvent,
      updatedAt: project.updatedAt,
      recordsTotal: project.recordsTotal
    };
    await client.query(
      `UPDATE review_projects SET status = $1, stage = $2, last_event = $3,
         updated_at_text = $4, records_total = $5, payload = $6::jsonb WHERE id = $7`,
      [updatedProject.status, updatedProject.stage, updatedProject.lastEvent, updatedProject.updatedAt,
        Number(updatedProject.recordsTotal ?? 0), JSON.stringify(updatedProject), projectId]
    );

    // The discovery shortlist can shrink as a review grows. Retire only
    // unreviewed pairs. Resolved or reopened pairs keep their decisions.
    await client.query(
      `DELETE FROM review_dedup_candidates
       WHERE ${dedupProjectSql} = $1
         AND NOT EXISTS (SELECT 1 FROM unnest($2::text[]) AS retained(id)
           WHERE retained.id = review_dedup_candidates.id)
         AND COALESCE(payload->>'status', 'pending') = 'pending'
         AND payload->>'reopened' IS DISTINCT FROM 'true'`,
      [projectId, dedupCandidates.map(candidate => candidate.id)]
    );
    // Each pair carries both citations. Bound each JSON parameter even when
    // one import produces a large number of potential duplicates.
    const candidateBatchSize = 128;
    for (let offset = 0; offset < dedupCandidates.length; offset += candidateBatchSize) {
      // Exclude unchanged rows before ON CONFLICT, so they are neither locked
      // nor rewritten. Preserve positions of existing pairs and append new ones.
      const result = await client.query(
        `WITH changed AS (
           SELECT candidate, ordinality
           FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS incoming(candidate, ordinality)
           WHERE NOT EXISTS (SELECT 1 FROM review_dedup_candidates
             WHERE id = candidate->>'id' AND payload = candidate)
         ), written AS (
           INSERT INTO review_dedup_candidates (id, record_a_id, record_b_id, position, payload)
           SELECT candidate->>'id', candidate->'recordA'->>'id', candidate->'recordB'->>'id',
             (SELECT COALESCE(MAX(position), -1) FROM review_dedup_candidates WHERE ${dedupProjectSql} = $1)
               + ROW_NUMBER() OVER (ORDER BY ordinality), candidate
           FROM changed
           ${updateInsertedColumns("review_dedup_candidates", ["record_a_id", "record_b_id", "payload"])}
             AND COALESCE(review_dedup_candidates.payload->>'status', 'pending') = COALESCE(EXCLUDED.payload->>'status', 'pending')
           RETURNING id
         )
         SELECT (SELECT count(*) FROM changed) = (SELECT count(*) FROM written) AS complete`,
        [projectId, JSON.stringify(dedupCandidates.slice(offset, offset + candidateBatchSize))]
      );
      if (!result.rows[0].complete) throw new Error("Import cannot move duplicate pairs or replace review decisions.");
    }
    await appendScreeningEvents(client, projectId, [event], reviewSettings.rows[0]?.audit_history_limit);
    await client.query("COMMIT");
    transactionOpen = false;
    return { updated: true };
  } catch (error) {
    if (transactionOpen) {
      await client.query("ROLLBACK");
    }
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") {
      return { updated: false };
    }
    throw error;
  }
}

async function writeDedupDecisions(client, mutation) {
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    if (mutation.__expectedRevision !== undefined) {
      await lockStateTables(client);
      if (await readStorageRevision(client) !== mutation.__expectedRevision) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { updated: false };
      }
    }
    const { candidates, project, event } = mutation;
    const projectLock = await client.query("SELECT id FROM review_projects WHERE id = $1 FOR UPDATE", [project.id]);
    if (projectLock.rowCount !== 1) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return { updated: false };
    }

    for (const { candidate, expectedStatus } of candidates) {
      const current = await client.query(
        "SELECT payload->>'status' AS status FROM review_dedup_candidates WHERE id = $1 FOR UPDATE",
        [candidate.id]
      );
      if (current.rows[0]?.status !== expectedStatus) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { updated: false };
      }
    }

    for (const { candidate, expectedStatus } of candidates) {
      const update = await client.query(
        `
          UPDATE review_dedup_candidates SET
            record_a_id = $1,
            record_b_id = $2,
            payload = $3::jsonb
          WHERE id = $4 AND payload->>'status' = $5
        `,
        [candidate.recordA?.id ?? null, candidate.recordB?.id ?? null, JSON.stringify(candidate), candidate.id, expectedStatus]
      );
      if (update.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { updated: false };
      }
    }

    const projectUpdate = await client.query(
      `
        UPDATE review_projects SET
          status = $1,
          stage = $2,
          last_event = $3,
          updated_at_text = $4,
          records_total = $5,
          records_screened = $6,
          conflicts = $7,
          studies_included = $8,
          payload = $9::jsonb
        WHERE id = $10
      `,
      [
        project.status,
        project.stage,
        project.lastEvent,
        project.updatedAt,
        Number(project.recordsTotal ?? 0),
        Number(project.recordsScreened ?? 0),
        Number(project.conflicts ?? 0),
        Number(project.studiesIncluded ?? 0),
        JSON.stringify(project),
        project.id
      ]
    );
    if (projectUpdate.rowCount !== 1) {
      throw new Error("Project was not found while saving the deduplication decision.");
    }

    await appendWorkflowEvent(client, event);
    await client.query("COMMIT");
    transactionOpen = false;
    return { updated: true };
  } catch (error) {
    if (transactionOpen) {
      await client.query("ROLLBACK");
    }
    if (error?.code === "55P03" || error?.code === "40P01" || error?.code === "40001") {
      return { updated: false };
    }
    throw error;
  }
}

export async function writeUserRoleMutation(client, mutation) {
  await client.query("BEGIN");
  try {
    // Serialize role changes and validate fresh roles, including the acting administrator.
    await client.query("LOCK TABLE app_users IN SHARE ROW EXCLUSIVE MODE");
    const { rows: users } = await client.query("SELECT id, is_admin FROM app_users");
    const actor = users.find(user => user.id === mutation.adminUserId);
    const target = users.find(user => user.id === mutation.targetUserId);
    let error;
    if (!actor) error = { error: "Your session is no longer valid. Sign in again.", status: 401 };
    else if (!actor.is_admin) error = { error: "Administrator access is required.", status: 403 };
    else if (typeof mutation.isAdmin !== "boolean") error = { error: "Administrator access must be true or false.", status: 400 };
    else if (!target) error = { error: "Account not found.", status: 404 };
    else if (!mutation.isAdmin && target.is_admin && users.filter(user => user.is_admin).length <= 1) error = { error: "The last administrator cannot be removed.", status: 400 };
    else if (!mutation.isAdmin && target.id === actor.id) error = { error: "Ask another administrator to revoke your administrator access.", status: 400 };
    if (error) {
      await client.query("ROLLBACK");
      return error;
    }
    const changed = target.is_admin !== mutation.isAdmin;
    if (changed) {
      await client.query(`UPDATE app_users SET is_admin = $1,
        email_auth = COALESCE(email_auth, '{}'::jsonb) || jsonb_build_object('sessionVersion', $2::text),
        updated_at = NOW() WHERE id = $3`, [mutation.isAdmin, mutation.sessionVersion, target.id]);
    }
    await client.query("COMMIT");
    return { changed };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Each operation uses a single checked-out client for the lifetime of its transaction.
export async function executePostgresOperation(client, action, payload) {
  switch (action) {
    case "read-auth-config": {
      const result = await client.query("SELECT registration_enabled, transactional_email_enabled FROM auth_settings WHERE id = 1");
      return {
        registrationEnabled: result.rows[0]?.registration_enabled ?? true,
        transactionalEmailEnabled: result.rows[0]?.transactional_email_enabled ?? false
      };
    }
    case "read":
      return (await readStateSnapshot(client)).state;
    case "initialize-auth":
      return initializeAuth(client, payload);
    case "seed-if-empty":
      return writeFullStateMutation(client, { ...payload, __initializeIfEmpty: true });
    case "read-registration-state":
      return readRegistrationState(client, payload.excludedUserIds);
    case "register-account":
      return registerAccount(client, payload);
    case "read-login-account":
      return readAuthAccount(client, action, payload.email, payload.excludedUserIds);
    case "read-session-account":
      return readAuthAccount(client, action, payload.userId, payload.excludedUserIds);
    case "read-workspace-state":
      return readWorkspaceState(client, payload.userId, payload.excludedUserIds);
    case "read-management-state":
      return readManagementState(client, payload);
    case "write-management": {
      const { writeManagementMutation } = await import("./postgresManagement.mjs");
      return writeManagementMutation(client, payload, {
        insertUser, writeAuthSettings, writeReviewSettings, writeProjects, appendScreeningEvents, pruneWorkflowEvents, readWorkspaceContents
      });
    }
    case "read-screening-state":
      return readScreeningState(client, payload);
    case "write-screening-patch":
      return writeScreeningPatch(client, payload);
    case "read-candidate-project": {
      const pair = await client.query(`SELECT ${dedupProjectSql} AS project FROM review_dedup_candidates WHERE id = $1`, [payload.candidateId]);
      return pair.rows[0]?.project ?? null;
    }
    case "read-import-state":
      return readImportState(client, payload.projectId, payload);
    case "write-import-batch":
      return writeImportBatchMutation(client, payload);
    case "write-user-role":
      return writeUserRoleMutation(client, payload);
    case "write-import-study":
      return writeImportStudyMutation(client, payload);
    case "write-dedup-decisions":
      return writeDedupDecisions(client, payload);
    case "detach-report-pdf":
      return detachReportPdf(client, payload);
    case "write":
      return writeFullStateMutation(client, payload);
    default:
      throw new Error("Unknown PostgreSQL state operation.");
  }
}
