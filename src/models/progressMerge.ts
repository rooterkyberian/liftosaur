import { IHistoryRecord, ISettings, IStorage, ISubscription } from "../types";
import { Subscriptions_hasSubscription } from "../utils/subscriptions";
import { INativeEffect } from "./nativeEffects";
import { Progress_scheduleTimerNotification } from "./progress";

// currentEntryIndex syncs, but the workout pager only scrolls when the device-local forceUpdateEntryIndex flips.
// Without this a remote exercise switch highlights the thumbnail and leaves the pager on the old exercise.
export function ProgressMerge_scrollToMovedEntry(before: IHistoryRecord | undefined, merged: IStorage): IStorage {
  const after = merged.progress?.[0];
  if (after == null || (before?.currentEntryIndex ?? 0) === (after.currentEntryIndex ?? 0)) {
    return merged;
  }
  return {
    ...merged,
    progress: [{ ...after, ui: { ...after.ui, forceUpdateEntryIndex: !after.ui?.forceUpdateEntryIndex } }],
  };
}

export function ProgressMerge_restTimerEffects(
  before: IHistoryRecord | undefined,
  after: IHistoryRecord | undefined,
  settings: ISettings,
  subscription: ISubscription,
  now: number
): INativeEffect[] {
  const isSameTimer = before?.timer === after?.timer && before?.timerSince === after?.timerSince;
  // The scheduled notification names the next set and its plates, so changed sets need it scheduled again.
  if (isSameTimer && before?.entries === after?.entries) {
    return [];
  }
  const effects: INativeEffect[] = [];
  if (
    after?.timer != null &&
    after.timerSince != null &&
    after.timerEntryIndex != null &&
    after.timerMode != null &&
    Subscriptions_hasSubscription(subscription)
  ) {
    const remaining = after.timer - (now - after.timerSince) / 1000;
    if (remaining > 0) {
      Progress_scheduleTimerNotification(
        effects,
        after,
        after.timerEntryIndex,
        after.timerMode,
        settings,
        remaining,
        after.timerSince,
        after.timer
      );
      return effects;
    }
  }
  return isSameTimer ? [] : [{ type: "stopTimer" }];
}
