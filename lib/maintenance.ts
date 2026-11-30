export type MaintenanceSettings = {
  enabled: boolean;
  endsAt: string | null;
};

export type MaintenanceStatus = MaintenanceSettings & {
  canBypass: boolean;
};

export function maintenanceRetryAfter(endsAt: string | null) {
  return String(Math.max(60, Math.ceil(((endsAt ? Date.parse(endsAt) : 0) - Date.now()) / 1000)));
}

export function isMaintenanceExemptPath(pathname: string) {
  return pathname.startsWith("/_next/") || [
    "/maintenance", "/sign-in", "/api/maintenance", "/api/auth/config",
    "/api/auth/login", "/api/auth/logout", "/icon.svg", "/favicon.ico"
  ].includes(pathname);
}

export function formatMaintenanceEnd(endsAt: string, timeZone?: string) {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full", timeStyle: "long", ...(timeZone ? { timeZone } : {})
  }).format(new Date(endsAt));
}

export function maintenanceDateInput(endsAt: string) {
  const date = new Date(endsAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${String(date.getFullYear()).padStart(4, "0")} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function parseMaintenanceDateInput(value: string): Date | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [day, month, year, hour, minute] = match.slice(1).map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, 0, 0);
  // Reject calendar rollovers and local times skipped by a daylight-saving change.
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    && date.getHours() === hour && date.getMinutes() === minute ? date : null;
}
