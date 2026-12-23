import { createHash, randomUUID } from "crypto";
import path from "path";
import { Pool } from "pg";
import type { PdfStorageAdapter, ReportPdfReadInput } from "./pdfStorage";
import type { Report } from "./prismaData";

export type PdfDeletionJob = ReportPdfReadInput & { id: string; target: string };

// Never replay a queued delete against a different bucket or filesystem.
export function pdfDeletionTarget(storage: PdfStorageAdapter, dataFile: string) {
  const destination = [storage.provider, path.dirname(dataFile)];
  if (storage.provider === "minio") {
    destination.push(process.env.PRISMATICA_S3_ENDPOINT?.trim() ?? "", process.env.PRISMATICA_S3_BUCKET?.trim() ?? "");
  }
  return createHash("sha256").update(JSON.stringify(destination)).digest("hex");
}

export function pdfDeletionJob(report: Report, target: string): PdfDeletionJob | undefined {
  const { projectId, id, storagePath, checksum, fileName, pdfName } = report;
  if (!storagePath && !checksum) return undefined;
  return { id: randomUUID(), target, projectId, reportId: id, report: { storagePath, checksum, fileName, pdfName } };
}

let pool: Pool | undefined;

function cleanupPool() {
  if (!process.env.DATABASE_URL) throw new Error("PostgreSQL PDF cleanup requires DATABASE_URL.");
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL, max: 2, allowExitOnIdle: true,
      connectionTimeoutMillis: 5000, idleTimeoutMillis: 90000, statement_timeout: 5000
    });
    pool.on("error", () => console.warn("PDF cleanup database connection closed."));
  }
  return pool;
}

export async function claimPdfDeletions(target: string, scheduled: boolean) {
  // Claim a bounded batch, releasing all locks before contacting storage.
  // A crash leaves the jobs eligible for another attempt after one minute.
  const result = await cleanupPool().query<{ job: PdfDeletionJob }>(
    `UPDATE pdf_deletion_queue SET last_attempt = NOW()
     WHERE id IN (
       SELECT id FROM pdf_deletion_queue
       WHERE target = $1 AND (NOT $2::boolean OR last_attempt < NOW() - INTERVAL '1 minute')
       ORDER BY last_attempt, id LIMIT 10 FOR UPDATE SKIP LOCKED
     ) RETURNING job`, [target, scheduled]
  );
  return result.rows.map(row => row.job);
}

export async function acknowledgePdfDeletion(job: PdfDeletionJob) {
  await cleanupPool().query("DELETE FROM pdf_deletion_queue WHERE id = $1 AND target = $2", [job.id, job.target]);
}
