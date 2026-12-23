// Resume committed PDF cleanup after a crash or restart. File storage also
// schedules a retry on reads with pending work, so it needs no periodic scan.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { schedulePdfDeletionRetry } = await import("./lib/serverStore");
    schedulePdfDeletionRetry();
  }
}
