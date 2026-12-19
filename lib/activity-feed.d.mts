export interface ActivityEvent {
  type: string; by?: string; taskId?: number; refs?: number[]; title?: string;
  to?: string; status?: string; toSession?: string; text?: string;
  file?: string; claim?: string; reason?: string; scope?: string; detail?: string;
}
export function isActivityEvent(event: Pick<ActivityEvent, "type">): boolean;
export function activitySentence(event: ActivityEvent): string;
export function activityEvent<T extends ActivityEvent>(event: T): T & { activityText: string };
