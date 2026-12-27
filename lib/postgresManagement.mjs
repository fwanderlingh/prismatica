// Management requests prepare their changes from a metadata snapshot. Lock
// and compare only the rows that authorize or participate in this operation.
class ManagementError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const conflict = "The data changed while saving. Refresh the page and try again.";
const projectKey = "COALESCE(project_id, payload->>'projectId')";
const candidateKey = "COALESCE(payload->>'projectId', payload->'recordA'->>'projectId', payload->'recordB'->>'projectId', 'demo-review')";
const projectColumns = `id, xmin::text AS version,
  COALESCE(owner_id, payload->>'ownerId') AS owner,
  COALESCE(owner_ids, payload->'ownerIds', '[]'::jsonb) AS owners,
  COALESCE(member_ids, payload->'memberIds', '[]'::jsonb) AS members`;

function checkVersion(row, expected) {
  if ((row?.version ?? null) !== (expected ?? null)) throw new ManagementError(409, conflict);
}

async function lockSettings(client, mutation) {
  const { kind, expected } = mutation;
  // A fresh database may not yet have a singleton to lock. Serialize the
  // first insert with other writers of the same setting.
  if (kind === "auth-settings" || kind === "review-settings") {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prismatica:${kind}`]);
  }
  const auth = (await client.query(`
    SELECT transactional_email_enabled, xmin::text AS version FROM auth_settings
    WHERE id = 1 FOR ${kind === "auth-settings" ? "UPDATE" : "SHARE"}
  `)).rows[0];
  if (kind === "auth-settings") checkVersion(auth, expected.authSettings);
  const review = (await client.query(`
    SELECT audit_history_limit, xmin::text AS version FROM review_settings
    WHERE id = 1 FOR ${kind === "review-settings" ? "UPDATE" : "SHARE"}
  `)).rows[0];
  if (kind === "review-settings") checkVersion(review, expected.reviewSettings);
  return { requireVerification: auth?.transactional_email_enabled, auditLimit: review?.audit_history_limit ?? 100 };
}

async function lockActor(client, mutation, requireVerification) {
  const { userId, sessionVersion, kind, expected } = mutation;
  const actor = (await client.query(`
    SELECT is_admin, xmin::text AS version, email_auth->>'sessionVersion' AS session_version,
           email_auth->'verificationRequired' AS verification_required
      FROM app_users WHERE id = $1 FOR SHARE
  `, [userId])).rows[0];
  if (!actor || (actor.session_version ?? "") !== sessionVersion ||
      (requireVerification && actor.verification_required)) {
    throw new ManagementError(401, "Your session is no longer valid. Sign in again.");
  }
  if (!actor.is_admin && !["create-project", "delete-project", "team"].includes(kind)) {
    throw new ManagementError(403, "Administrator access is required.");
  }
  checkVersion(actor, expected.users[userId]);
  return actor;
}

async function lockTeamUsers(client, { project, user, expected }) {
  const ids = new Set([project.ownerId, ...project.ownerIds, ...project.memberIds]);
  if (!project.ownerIds.includes(project.ownerId) || !project.ownerIds.every(id => project.memberIds.includes(id)) ||
      (user && !ids.has(user.id))) {
    throw new ManagementError(400, "Invalid project team.");
  }
  if (user) ids.delete(user.id);
  // Account deletion takes FOR UPDATE before inspecting project memberships.
  // Keep the referenced accounts alive until the new team has been committed.
  const { rows } = await client.query(`
    SELECT id, xmin::text AS version FROM app_users WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE
  `, [[...ids]]);
  if (rows.length !== ids.size) throw new ManagementError(409, conflict);
  for (const row of rows) checkVersion(row, expected.users[row.id]);
}

async function checkTeamSelection(client, { userId, memberIds }, actor, current) {
  // An invitation names an email address. A selection by ID, however, requires
  // the reviewer to still be on one of the actor's teams at commit time.
  if (actor.is_admin || !memberIds?.length) return;
  const needed = new Set(memberIds);
  needed.delete(userId);
  if (current) {
    for (const id of [current.owner, ...current.owners, ...current.members]) needed.delete(id);
  }
  if (!needed.size) return;
  const { rows } = await client.query(`
    SELECT ${projectColumns} FROM review_projects
    WHERE (COALESCE(owner_id, payload->>'ownerId') = $1
       OR COALESCE(owner_ids, payload->'ownerIds') ? $1
       OR COALESCE(member_ids, payload->'memberIds') ? $1)
      AND (COALESCE(owner_id, payload->>'ownerId') = ANY($2::text[])
       OR COALESCE(owner_ids, payload->'ownerIds') ?| $2::text[]
       OR COALESCE(member_ids, payload->'memberIds') ?| $2::text[])
    ORDER BY id FOR SHARE
  `, [userId, [...needed]]);
  for (const row of rows) {
    for (const id of [row.owner, ...row.owners, ...row.members]) needed.delete(id);
  }
  if (needed.size) throw new ManagementError(409, "Your available reviewers changed. Refresh the page and try again.");
}

async function insertAccount(client, user, helpers) {
  if (!user || user.isAdmin) throw new ManagementError(400, "Invalid account details.");
  const duplicate = await client.query("SELECT 1 FROM app_users WHERE lower(email) = lower($1) LIMIT 1", [user.email]);
  if (duplicate.rowCount) throw new ManagementError(409, "That email already has an account.");
  await helpers.insertUser(client, user);
}

async function saveTeam(client, project) {
  const { ownerId, ownerIds, memberIds, reviewers, updatedAt, lastEvent } = project;
  const fields = { ownerId, ownerIds, memberIds, reviewers, updatedAt, lastEvent };
  await client.query(`
    UPDATE review_projects SET owner_id = $2, owner_ids = $3::jsonb, member_ids = $4::jsonb,
      reviewers = $5, updated_at_text = $6, last_event = $7,
      payload = COALESCE(payload, '{}'::jsonb) || $8::jsonb WHERE id = $1
      AND (owner_id, owner_ids, member_ids, reviewers, updated_at_text, last_event)
        IS DISTINCT FROM ($2, $3::jsonb, $4::jsonb, $5, $6, $7)
  `, [project.id, ownerId, JSON.stringify(ownerIds), JSON.stringify(memberIds), reviewers,
    updatedAt, lastEvent, JSON.stringify(fields)]);
}

async function deleteProjects(client, ids) {
  if (!ids.length) return;
  // Resolve event ownership before removing its study, report or duplicate.
  await client.query(`
    DELETE FROM workflow_events WHERE entity = ANY($1::text[]) OR entity IN (
      SELECT id FROM review_studies WHERE ${projectKey} = ANY($1::text[])
      UNION ALL SELECT id FROM review_reports WHERE ${projectKey} = ANY($1::text[])
      UNION ALL SELECT id FROM review_dedup_candidates WHERE ${candidateKey} = ANY($1::text[])
    )
  `, [ids]);
  await client.query("DELETE FROM review_screening_checkouts WHERE project_id = ANY($1::text[])", [ids]);
  await client.query(`DELETE FROM review_dedup_candidates WHERE ${candidateKey} = ANY($1::text[])`, [ids]);
  for (const table of ["review_extraction_consensus", "review_extraction_responses", "review_extraction_templates",
    "review_decisions", "review_reports", "review_studies", "import_batches"]) {
    await client.query(`DELETE FROM ${table} WHERE ${projectKey} = ANY($1::text[])`, [ids]);
  }
  await client.query("DELETE FROM review_projects WHERE id = ANY($1::text[])", [ids]);
}

async function changeProject(client, mutation, actor, helpers) {
  const { kind, projectId, userId, project, user, expected } = mutation;
  if (kind !== "delete-project") await lockTeamUsers(client, mutation);
  if (kind === "create-project") {
    if (project.ownerId !== userId) throw new ManagementError(403, "Invalid project owner.");
    await checkTeamSelection(client, mutation, actor);
    const position = await client.query("SELECT COALESCE(MIN(position), 0) - 1 AS position FROM review_projects");
    await helpers.writeProjects(client, { projects: [project] }, position.rows[0].position);
    return;
  }
  const current = (await client.query(`
    SELECT ${projectColumns} FROM review_projects WHERE id = $1 FOR UPDATE
  `, [projectId])).rows[0];
  if (!current) throw new ManagementError(404, "Review not found.");
  if (current.owner !== userId && !current.owners.includes(userId) && !(kind === "delete-project" && actor.is_admin)) {
    throw new ManagementError(403, "Only project owners can change this project.");
  }
  checkVersion(current, expected.projects[projectId]);
  if (kind === "delete-project") return deleteProjects(client, [projectId]);
  if (project.id !== projectId) throw new ManagementError(400, "Invalid project team.");
  await checkTeamSelection(client, mutation, actor, current);
  if (user) await insertAccount(client, user, helpers);
  await saveTeam(client, project);
}

async function deleteAccount(client, mutation) {
  const { targetUserId, projects, deletedProjectIds, expected } = mutation;
  const retained = new Map(projects.map(project => [project.id, project]));
  const removed = new Set(deletedProjectIds);
  // A former team member can still have votes or checkouts. Serialize their
  // removal with screening writes in those reviews, even after they left.
  const { rows } = await client.query(`
    SELECT ${projectColumns} FROM review_projects
    WHERE COALESCE(owner_id, payload->>'ownerId') = $1
       OR COALESCE(owner_ids, payload->'ownerIds') @> jsonb_build_array($1::text)
       OR COALESCE(member_ids, payload->'memberIds') @> jsonb_build_array($1::text)
       OR id IN (
         SELECT ${projectKey} FROM review_decisions WHERE COALESCE(user_id, payload->>'userId') = $1
         UNION ALL SELECT ${projectKey} FROM review_extraction_responses WHERE COALESCE(user_id, payload->>'userId') = $1
         UNION ALL SELECT ${projectKey} FROM review_extraction_consensus WHERE payload->>'finalizedByUserId' = $1
         UNION ALL SELECT project_id FROM review_screening_checkouts WHERE payload @> $2::jsonb
       )
    ORDER BY id FOR UPDATE
  `, [targetUserId, JSON.stringify([{ userId: targetUserId }])]);
  let affected = 0;
  for (const row of rows) {
    const owners = new Set([row.owner, ...row.owners]);
    if (!owners.has(targetUserId) && !row.members.includes(targetUserId)) continue;
    affected++;
    checkVersion(row, expected.projects[row.id]);
    if (owners.has(targetUserId) && owners.size === 1) {
      if (!removed.has(row.id)) throw new ManagementError(409, conflict);
    } else {
      const next = retained.get(row.id);
      if (!next || next.ownerId === targetUserId || next.ownerIds.includes(targetUserId) ||
          next.memberIds.includes(targetUserId)) throw new ManagementError(409, conflict);
    }
  }
  if (affected !== retained.size + removed.size) throw new ManagementError(409, conflict);
  await deleteProjects(client, deletedProjectIds);
  for (const project of retained.values()) await saveTeam(client, project);
  for (const table of ["review_decisions", "review_extraction_responses"]) {
    await client.query(`DELETE FROM ${table} WHERE COALESCE(user_id, payload->>'userId') = $1`, [targetUserId]);
  }
  await client.query("DELETE FROM review_extraction_consensus WHERE payload->>'finalizedByUserId' = $1", [targetUserId]);
  await client.query(`
    WITH affected AS (
      SELECT project_id, (
        SELECT jsonb_agg(item ORDER BY ord) FROM jsonb_array_elements(payload) WITH ORDINALITY AS c(item, ord)
         WHERE item->>'userId' IS DISTINCT FROM $1
      ) AS remaining
      FROM review_screening_checkouts WHERE payload @> $2::jsonb
    ), saved AS (
      UPDATE review_screening_checkouts c SET payload = a.remaining
      FROM affected a WHERE c.project_id = a.project_id AND a.remaining IS NOT NULL
    )
    DELETE FROM review_screening_checkouts c USING affected a
    WHERE c.project_id = a.project_id AND a.remaining IS NULL
  `, [targetUserId, JSON.stringify([{ userId: targetUserId }])]);
  await client.query("DELETE FROM app_users WHERE id = $1", [targetUserId]);
}

async function changeAccount(client, mutation) {
  const { targetUserId, userId, user, kind, expected } = mutation;
  const account = (await client.query(`
    SELECT is_admin, xmin::text AS version FROM app_users WHERE id = $1 FOR UPDATE
  `, [targetUserId])).rows[0];
  if (!account) throw new ManagementError(404, "Account not found.");
  if (account.is_admin || targetUserId === userId) throw new ManagementError(400, "Admin accounts cannot be changed here.");
  checkVersion(account, expected.users[targetUserId]);
  if (kind === "delete-user") return deleteAccount(client, mutation);
  if (user.id !== targetUserId || !user.emailAuth?.sessionVersion) throw new ManagementError(400, "Invalid password reset.");
  await client.query(`
    UPDATE app_users SET password_hash = $2, password_salt = $3, email_auth = $4::jsonb, updated_at = $5
    WHERE id = $1
  `, [targetUserId, user.passwordHash, user.passwordSalt, JSON.stringify(user.emailAuth), user.updatedAt]);
}

async function appendManagementEvents(client, events, limit) {
  // Account actions and deletion notices have no live project. Bound their
  // histories by entity without ranking records in every review.
  for (const event of events) {
    await client.query(`
      INSERT INTO workflow_events (id, entity, position, payload) VALUES (
        $1, $2, COALESCE((SELECT MIN(position) FROM workflow_events WHERE entity = $2), 0) - 1, $3::jsonb)
    `, [event.id, event.entity, JSON.stringify(event)]);
    await client.query(`
      DELETE FROM workflow_events WHERE id IN (
        SELECT id FROM workflow_events WHERE entity = $1
        ORDER BY payload->>'time' DESC, position ASC, id ASC OFFSET $2
      )
    `, [event.entity, limit]);
  }
}

export async function writeManagementMutation(client, mutation, helpers) {
  // A generated password can only be returned once. If its workspace read
  // fails, roll back the credential change so the operator can safely retry.
  const includeWorkspace = Boolean(mutation.user && mutation.excludedUserIds);
  await client.query(includeWorkspace ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
  try {
    const { kind, events } = mutation;
    const { requireVerification, auditLimit } = await lockSettings(client, mutation);
    const actor = await lockActor(client, mutation, requireVerification);
    switch (kind) {
      case "auth-settings":
        await helpers.writeAuthSettings(client, mutation);
        break;
      case "review-settings":
        await helpers.writeReviewSettings(client, mutation);
        break;
      case "create-user":
        await insertAccount(client, mutation.user, helpers);
        break;
      case "reset-password":
      case "delete-user":
        await changeAccount(client, mutation);
        break;
      case "create-project":
      case "delete-project":
      case "team":
        await changeProject(client, mutation, actor, helpers);
        break;
      default:
        throw new Error("Unknown management operation.");
    }
    if (kind === "team" || kind === "create-project") {
      await helpers.appendScreeningEvents(client, mutation.project.id, events, auditLimit);
    } else {
      const limit = kind === "review-settings" ? mutation.reviewSettings.auditHistoryLimit : auditLimit;
      await appendManagementEvents(client, events, limit);
      if (limit < auditLimit) await helpers.pruneWorkflowEvents(client, limit);
    }
    const workspace = includeWorkspace
      ? await helpers.readWorkspaceContents(client, mutation.userId, mutation.excludedUserIds)
      : undefined;
    if (includeWorkspace && !workspace.state) throw new ManagementError(401, "Your session is no longer valid. Sign in again.");
    await client.query("COMMIT");
    return { updated: true, workspace };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof ManagementError) return { updated: false, status: error.status, error: error.message };
    if (["23505", "55P03", "40P01", "40001"].includes(error?.code)) {
      return { updated: false, status: 409, error: conflict };
    }
    throw error;
  }
}
