// Zero keeps notifications visible until the user dismisses them.
export const notificationDurationOptions = [3, 5, 8, 12, 0] as const;
export type NotificationDurationSeconds = (typeof notificationDurationOptions)[number];
export const defaultNotificationDurationSeconds: NotificationDurationSeconds = 5;

export function isNotificationDurationSeconds(value: unknown): value is NotificationDurationSeconds {
  return notificationDurationOptions.some(seconds => value === seconds);
}

export function normalizeNotificationDurationSeconds(value: unknown): NotificationDurationSeconds {
  return isNotificationDurationSeconds(value) ? value : defaultNotificationDurationSeconds;
}
