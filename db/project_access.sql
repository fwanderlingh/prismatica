-- Match project filters for both current rows and older JSON-only records.
CREATE INDEX IF NOT EXISTS review_studies_project_position_idx
  ON review_studies ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_reports_project_position_idx
  ON review_reports ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_decisions_project_position_idx
  ON review_decisions ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS import_batches_project_position_idx
  ON import_batches ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_extraction_templates_project_position_idx
  ON review_extraction_templates ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_extraction_responses_project_position_idx
  ON review_extraction_responses ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_extraction_consensus_project_position_idx
  ON review_extraction_consensus ((COALESCE(project_id, payload->>'projectId')), position);
CREATE INDEX IF NOT EXISTS review_dedup_candidates_project_position_idx
  ON review_dedup_candidates ((COALESCE(payload->>'projectId', payload->'recordA'->>'projectId',
    payload->'recordB'->>'projectId', 'demo-review')), position);
CREATE INDEX IF NOT EXISTS workflow_events_entity_idx ON workflow_events (entity);
