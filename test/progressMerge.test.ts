import "mocha";
import { expect } from "chai";
import {
  ProgressMerge_nativeEffects,
  ProgressMerge_scrollToMovedEntry,
  ProgressMerge_showsNotification,
} from "../src/models/progressMerge";
import { Settings_build } from "../src/models/settings";
import { Storage_getDefault } from "../src/models/storage";
import { IHistoryEntry, IHistoryRecord, ISet, IStorage, ISubscription } from "../src/types";

function buildSet(id: string, index: number, isCompleted: boolean): ISet {
  return { vtype: "set", id, index, reps: 5, isCompleted };
}

function buildEntry(id: string, index: number): IHistoryEntry {
  return {
    vtype: "history_entry",
    id,
    index,
    exercise: { id: "squat", equipment: "barbell" },
    sets: [buildSet(`${id}0`, 0, true), buildSet(`${id}1`, 1, false)],
    warmupSets: [],
  };
}

function buildProgress(extra: Partial<IHistoryRecord> = {}): IHistoryRecord {
  return {
    vtype: "history_record",
    date: "2026-02-28T10:30:00.000Z",
    programId: "emptyprogram",
    programName: "Adhoc",
    day: 1,
    dayName: "Workout",
    entries: [buildEntry("a", 0), buildEntry("b", 1)],
    startTime: 1,
    id: 0,
    ...extra,
  };
}

function storageWith(progress: IHistoryRecord | undefined): IStorage {
  return { ...Storage_getDefault(), progress: progress != null ? [progress] : [] };
}

const settings = Settings_build();
const subscribed: ISubscription = { apple: [], google: [], key: "test" };
const unsubscribed: ISubscription = { apple: [], google: [] };
const now = 1_000_000;
const resting = {
  timer: 180,
  timerSince: now - 60_000,
  timerMode: "workout",
  timerEntryIndex: 0,
  timerSetIndex: 0,
} as const;

describe("ProgressMerge_scrollToMovedEntry", () => {
  it("flips the pager flag when the merge moved the selected exercise", () => {
    const merged = storageWith(buildProgress({ currentEntryIndex: 1 }));
    const result = ProgressMerge_scrollToMovedEntry(buildProgress({ currentEntryIndex: 0 }), merged);
    expect(result.progress?.[0]?.ui?.forceUpdateEntryIndex).to.equal(true);
    const again = ProgressMerge_scrollToMovedEntry(buildProgress({ currentEntryIndex: 0 }), result);
    expect(again.progress?.[0]?.ui?.forceUpdateEntryIndex).to.equal(false);
  });

  it("returns the merged storage untouched when the selection stayed or there is no workout", () => {
    const same = storageWith(buildProgress({ currentEntryIndex: 0 }));
    expect(ProgressMerge_scrollToMovedEntry(buildProgress(), same)).to.equal(same);
    const none = storageWith(undefined);
    expect(ProgressMerge_scrollToMovedEntry(buildProgress({ currentEntryIndex: 1 }), none)).to.equal(none);
  });
});

describe("ProgressMerge_nativeEffects", () => {
  it("does nothing when neither the timer nor the sets changed", () => {
    const before = buildProgress(resting);
    expect(ProgressMerge_nativeEffects(before, { ...before, notes: "x" }, settings, subscribed, now)).to.eql([]);
  });

  it("schedules the notification again when the sets change during a rest", () => {
    const before = buildProgress(resting);
    const after = { ...before, entries: [...before.entries] };
    const effects = ProgressMerge_nativeEffects(before, after, settings, subscribed, now);
    expect(effects.map((e) => e.type)).to.eql(["startTimer"]);
  });

  it("leaves the timer alone when the sets change and nobody is resting", () => {
    const before = buildProgress();
    const after = { ...before, entries: [...before.entries] };
    expect(ProgressMerge_nativeEffects(before, after, settings, subscribed, now)).to.eql([]);
  });

  it("schedules a timer that another device started, with the time that is left", () => {
    const effects = ProgressMerge_nativeEffects(buildProgress(), buildProgress(resting), settings, subscribed, now);
    expect(effects.map((e) => e.type)).to.eql(["startTimer"]);
  });

  it("stops the timer when another device stopped it, when it ran out, or without a subscription", () => {
    const stop = [{ type: "stopTimer" }];
    const before = buildProgress(resting);
    const expired = buildProgress({ ...resting, timerSince: now - 200_000 });
    expect(ProgressMerge_nativeEffects(before, buildProgress(), settings, subscribed, now)).to.eql(stop);
    expect(ProgressMerge_nativeEffects(buildProgress(), expired, settings, subscribed, now)).to.eql(stop);
    expect(ProgressMerge_nativeEffects(buildProgress(), before, settings, unsubscribed, now)).to.eql(stop);
  });

  it("ends the workout on this device when it was finished or discarded elsewhere", () => {
    const ended = [{ type: "discardWorkout" }];
    expect(ProgressMerge_nativeEffects(buildProgress(resting), undefined, settings, subscribed, now)).to.eql(ended);
    expect(ProgressMerge_nativeEffects(buildProgress(), undefined, settings, unsubscribed, now)).to.eql(ended);
    expect(ProgressMerge_nativeEffects(undefined, undefined, settings, subscribed, now)).to.eql([]);
  });
});

describe("ProgressMerge_showsNotification", () => {
  it("shows a workout that changed, and a new one only when MCP started it", () => {
    const before = buildProgress();
    expect(ProgressMerge_showsNotification(before, buildProgress())).to.equal(true);
    expect(ProgressMerge_showsNotification(undefined, buildProgress({ source: "mcp" }))).to.equal(true);
    expect(ProgressMerge_showsNotification(undefined, buildProgress({ source: "my-watch/1.0" }))).to.equal(false);
    expect(ProgressMerge_showsNotification(undefined, buildProgress())).to.equal(false);
  });

  it("shows nothing when the workout stayed the same or ended", () => {
    const before = buildProgress({ source: "mcp" });
    expect(ProgressMerge_showsNotification(before, before)).to.equal(false);
    expect(ProgressMerge_showsNotification(before, undefined)).to.equal(false);
  });
});
