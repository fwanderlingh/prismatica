import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { createObjectStorageFromEnv } from "./objectStorage";
import type { Report } from "./prismaData";

export type PdfStorageProvider = "local" | "minio";

export type ReportPdfLocationInput = {
  projectId: string;
  reportId: string;
  checksum: string;
  fileName: string;
};

export type ReportPdfReadInput = {
  report: Pick<Report, "fileName" | "pdfName" | "checksum" | "storagePath">;
  projectId: string;
  reportId: string;
};

export type ReportPdfReadResult = {
  buffer: Buffer;
  storagePath: string;
};

export type ReportPdfWriteMetadata = {
  checksum?: string;
  fileName?: string;
  projectId?: string;
  reportId?: string;
};

export type PdfStorageAdapter = {
  provider: PdfStorageProvider;
  buildStoragePath(input: ReportPdfLocationInput): string;
  writePdf(storagePath: string, buffer: Buffer, metadata?: ReportPdfWriteMetadata): Promise<void>;
  readPdf(input: ReportPdfReadInput): Promise<ReportPdfReadResult | null>;
  deletePdf(input: ReportPdfReadInput): Promise<void>;
};

type PdfStorageOptions = {
  dataFilePath: () => string;
};

function slugify(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function reportPdfStorageDirectory(dataFileResolver: () => string, projectId: string) {
  const safeProjectId = slugify(projectId) || "project";
  return path.join(path.dirname(dataFileResolver()), "pdfs", safeProjectId);
}

function pdfBasename(reportId: string, checksum: string, fileName: string, version?: string) {
  const safeReportId = slugify(reportId) || "report";
  const extension = path.extname(fileName).toLowerCase() || ".pdf";
  return `${safeReportId}-${checksum}${version ? `-${version}` : ""}${extension}`;
}

// A retry for an older attachment must never delete a later upload of the
// same bytes. Only legacy attachments use the checksum alone as their key.
function versionedBasename({ reportId, report }: ReportPdfReadInput) {
  if (!report.storagePath || !report.checksum) return "";
  const name = path.basename(report.storagePath);
  const prefix = `${slugify(reportId) || "report"}-${report.checksum}-`;
  return name.startsWith(prefix) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.pdf$/i.test(name.slice(prefix.length))
    ? name : "";
}

function objectKeys(input: ReportPdfReadInput) {
  const { projectId, reportId, report } = input;
  const directory = `reports/${slugify(projectId) || "project"}/`;
  const keys = new Set<string>();
  if (report.storagePath && !path.isAbsolute(report.storagePath)) {
    if (!report.storagePath.startsWith(`${directory}${slugify(reportId) || "report"}-`)) {
      throw new Error("PDF object key does not belong to this report.");
    }
    keys.add(report.storagePath);
  }
  if (report.checksum) {
    const name = versionedBasename(input) || pdfBasename(reportId, report.checksum, report.fileName || report.pdfName || "report.pdf");
    keys.add(directory + name);
  }
  return keys;
}

function minioLocalFallbackEnabled() {
  const value = process.env.PRISMATICA_PDF_LOCAL_FALLBACK ?? process.env.PRISMATICA_MINIO_LOCAL_FALLBACK ?? "true";
  return value.toLowerCase() !== "false";
}

function resolveLocalStoragePath(dataFileResolver: () => string, input: ReportPdfReadInput) {
  const { report, projectId, reportId } = input;
  const directory = reportPdfStorageDirectory(dataFileResolver, projectId);
  const version = versionedBasename(input);
  if (version) {
    const exactPath = path.join(directory, version);
    return fs.existsSync(/*turbopackIgnore: true*/ exactPath) ? exactPath : "";
  }
  const candidates = [
    report.storagePath && !report.storagePath.startsWith("reports/") ? report.storagePath : "",
    report.checksum
      ? path.join(directory, pdfBasename(reportId, report.checksum, report.fileName || report.pdfName || "report.pdf"))
      : ""
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
        return candidate;
      }
    }
  }

  if (!report.checksum) {
    return "";
  }

  const safeReportId = slugify(reportId) || "report";
  const prefix = `${safeReportId}-${report.checksum}.`;
  if (!fs.existsSync(/*turbopackIgnore: true*/ directory)) {
    return "";
  }

  const matchedFile = fs.readdirSync(/*turbopackIgnore: true*/ directory).find((fileName) => fileName.startsWith(prefix));
  return matchedFile ? path.join(directory, matchedFile) : "";
}

function createLocalPdfStorage(options: PdfStorageOptions): PdfStorageAdapter {
  return {
    provider: "local",
    buildStoragePath(input) {
      return path.join(reportPdfStorageDirectory(options.dataFilePath, input.projectId),
        pdfBasename(input.reportId, input.checksum, input.fileName, randomUUID()));
    },
    async writePdf(storagePath, buffer) {
      fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(storagePath), { recursive: true });
      fs.writeFileSync(/*turbopackIgnore: true*/ storagePath, buffer);
    },
    async readPdf(input) {
      const storagePath = resolveLocalStoragePath(options.dataFilePath, input);
      if (!storagePath) {
        return null;
      }

      return {
        buffer: fs.readFileSync(/*turbopackIgnore: true*/ storagePath),
        storagePath
      };
    },
    async deletePdf(input) {
      const storagePath = resolveLocalStoragePath(options.dataFilePath, input);
      if (!storagePath) return;
      const directory = fs.realpathSync(/*turbopackIgnore: true*/ reportPdfStorageDirectory(options.dataFilePath, input.projectId));
      const relativePath = path.relative(directory, fs.realpathSync(/*turbopackIgnore: true*/ storagePath));
      if (relativePath.startsWith(`..${path.sep}`) || relativePath === ".." || path.isAbsolute(relativePath)) {
        throw new Error("PDF storage path is outside the project directory.");
      }
      fs.unlinkSync(/*turbopackIgnore: true*/ storagePath);
    }
  };
}

function createMinioPdfStorage(options: PdfStorageOptions): PdfStorageAdapter {
  const objectStorage = createObjectStorageFromEnv();
  const localStorage = createLocalPdfStorage(options);
  const localFallback = minioLocalFallbackEnabled() ? localStorage : null;

  return {
    provider: "minio",
    buildStoragePath(input) {
      return `reports/${slugify(input.projectId) || "project"}/${pdfBasename(input.reportId, input.checksum, input.fileName, randomUUID())}`;
    },
    async writePdf(storagePath, buffer, metadata) {
      await objectStorage.putObject({
        key: storagePath,
        body: buffer,
        contentType: "application/pdf",
        checksum: metadata?.checksum,
        metadata: {
          "project-id": metadata?.projectId,
          "report-id": metadata?.reportId
        }
      });
    },
    async deletePdf(input) {
      for (const key of objectKeys(input)) await objectStorage.deleteObject(key);
      // Remove migration copies as well so enabling fallback cannot restore a deleted PDF.
      await localStorage.deletePdf(input);
    },
    async readPdf(input) {
      for (const key of objectKeys(input)) {
        const exists = await objectStorage.hasObject(key);
        if (!exists) {
          continue;
        }
        const bytes = await objectStorage.getObject(key);
        if (!bytes) {
          continue;
        }
        return {
          buffer: Buffer.from(bytes),
          storagePath: key
        };
      }

      if (localFallback) {
        const localPdf = await localFallback.readPdf(input);
        if (localPdf) {
          return {
            buffer: localPdf.buffer,
            storagePath: input.report.storagePath || localPdf.storagePath
          };
        }
      }

      return null;
    }
  };
}

export function createPdfStorageAdapter(options: PdfStorageOptions): PdfStorageAdapter {
  const provider = process.env.PRISMATICA_OBJECT_STORAGE_PROVIDER?.toLowerCase();
  if (provider === "minio") {
    return createMinioPdfStorage(options);
  }
  return createLocalPdfStorage(options);
}
