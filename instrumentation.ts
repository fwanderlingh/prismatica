export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Finish migrations before requests or background PDF cleanup use the database.
    const { initializePostgres } = await import("./lib/postgresSchema.mjs");
    await initializePostgres();
    const { schedulePdfDeletionRetry } = await import("./lib/serverStore");
    schedulePdfDeletionRetry();
  }
}
