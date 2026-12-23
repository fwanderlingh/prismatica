CREATE TABLE IF NOT EXISTS review_projects (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  organization TEXT NOT NULL,
  protocol_id TEXT NOT NULL,
  blind_mode BOOLEAN NOT NULL,
  abstract_required_votes INTEGER NOT NULL,
  full_text_required_votes INTEGER NOT NULL,
  extraction_required_votes INTEGER NOT NULL,
  maybe_policy TEXT NOT NULL,
  require_sequential_phases BOOLEAN NOT NULL,
  reviewers INTEGER NOT NULL,
  last_event TEXT NOT NULL,
  description TEXT NOT NULL,
  search_strategies TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  owner_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  member_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at_text TEXT NOT NULL,
  updated_at_text TEXT NOT NULL,
  due_date TEXT NOT NULL,
  records_total INTEGER NOT NULL,
  records_screened INTEGER NOT NULL,
  conflicts INTEGER NOT NULL,
  studies_included INTEGER NOT NULL,
  payload JSONB
);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_studies (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  import_batch_id TEXT,
  position INTEGER NOT NULL,
  import_item_id INTEGER,
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  authors JSONB NOT NULL DEFAULT '[]'::jsonb,
  journal TEXT NOT NULL,
  year INTEGER NOT NULL,
  doi TEXT NOT NULL,
  source TEXT NOT NULL,
  stage TEXT NOT NULL,
  keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_citation TEXT,
  parser_warnings JSONB,
  payload JSONB
);

CREATE TABLE IF NOT EXISTS review_reports (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  study_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  citation TEXT NOT NULL,
  retrieval_status TEXT NOT NULL,
  pdf_name TEXT,
  file_name TEXT,
  mime_type TEXT,
  size INTEGER,
  checksum TEXT,
  storage_path TEXT,
  uploaded_by_user_id TEXT,
  uploaded_by_user_name TEXT,
  full_text_status TEXT,
  full_text_status_label TEXT,
  full_text_vote_count INTEGER,
  full_text_required_votes INTEGER,
  is_pdf_validated BOOLEAN NOT NULL,
  validation_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes INTEGER NOT NULL,
  payload JSONB
);

CREATE TABLE IF NOT EXISTS review_extraction_templates (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_extraction_responses (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  study_id TEXT,
  report_id TEXT,
  template_id TEXT,
  user_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_extraction_consensus (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  study_id TEXT,
  report_id TEXT,
  template_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  study_id TEXT,
  report_id TEXT,
  user_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_screening_checkouts (
  project_id TEXT PRIMARY KEY,
  payload JSONB NOT NULL
);

-- Independent of the workspace snapshot. Full saves must leave queued
-- cleanup intact, even when the report or its project has been removed.
CREATE TABLE IF NOT EXISTS pdf_deletion_queue (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  job JSONB NOT NULL,
  last_attempt TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workflow_events (
  id TEXT PRIMARY KEY,
  entity TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS review_dedup_candidates (
  id TEXT PRIMARY KEY,
  record_a_id TEXT,
  record_b_id TEXT,
  position INTEGER NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state_store (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  state_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS title TEXT;

ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS organization TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS protocol_id TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS blind_mode BOOLEAN;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS abstract_required_votes INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS full_text_required_votes INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS extraction_required_votes INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS maybe_policy TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS require_sequential_phases BOOLEAN;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS reviewers INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS last_event TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS search_strategies TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS stage TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS owner_id TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS owner_ids JSONB;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS member_ids JSONB;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS created_at_text TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS updated_at_text TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS due_date TEXT;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS records_total INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS records_screened INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS conflicts INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS studies_included INTEGER;
ALTER TABLE review_projects ADD COLUMN IF NOT EXISTS payload JSONB;

ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS import_item_id INTEGER;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS abstract TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS authors JSONB;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS journal TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS year INTEGER;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS doi TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS stage TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS keywords JSONB;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS raw_citation TEXT;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS parser_warnings JSONB;
ALTER TABLE review_studies ADD COLUMN IF NOT EXISTS payload JSONB;

ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS citation TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS retrieval_status TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS pdf_name TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS file_name TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS mime_type TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS size INTEGER;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS checksum TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS storage_path TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS uploaded_by_user_id TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS uploaded_by_user_name TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS full_text_status TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS full_text_status_label TEXT;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS full_text_vote_count INTEGER;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS full_text_required_votes INTEGER;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS is_pdf_validated BOOLEAN;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS validation_notes JSONB;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS notes INTEGER;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS payload JSONB;

CREATE TABLE IF NOT EXISTS website_maintenance (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ends_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (NOT enabled OR ends_at IS NOT NULL)
);
