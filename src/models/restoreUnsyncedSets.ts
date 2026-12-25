import {
  IExerciseData,
  IHistoryEntry,
  IHistoryRecord,
  IProgram,
  ISet,
  IStorage,
  STORAGE_VERSION_TYPES,
} from "../types";
import { ObjectUtils_isEqual, ObjectUtils_keys } from "../utils/object";
import { Exercise_toKey } from "./exercise";
import { History_finishProgramDay } from "./history";
import { Program_evaluate, Program_runAllFinishDayScripts } from "./program";
import { VersionTracker } from "./versionTracker";
import { IVersionValue, isCollectionVersions, isFieldVersion } from "./versionTracker/types";
import { Weight_eq } from "./weight";

// Another device finished the workout without the sets this device logged offline. A sync keeps the finished record as
// it is, so those sets are added here. Returns undefined when there is nothing to add.
export function RestoreUnsyncedSets_apply(
  before: IStorage,
  merged: IStorage,
  syncedVersions: IStorage["_versions"],
  deviceId: string,
  now: number
): IStorage | undefined {
  const local = before.progress?.[0];
  if (local == null || merged.progress?.[0]?.startTime === local.startTime) {
    return undefined;
  }
  const finished = merged.history.find((record) => record.id === local.startTime);
  if (finished == null) {
    return undefined;
  }
  const entries = addLoggedSets(finished.entries, unsyncedEntries(before, syncedVersions, deviceId));
  if (entries === finished.entries) {
    return undefined;
  }

  const progression = redoProgression(before, merged, local, finished, entries);
  const progress = asProgress(local, finished, entries);
  const evaluatedProgram = progression != null ? Program_evaluate(progression.before, before.settings) : undefined;
  const restored: IHistoryRecord = {
    ...History_finishProgramDay(
      progress,
      before.settings,
      progress.day,
      evaluatedProgram,
      before.stats,
      finished.endTime
    ),
    intervals: finished.intervals,
    updatedAt: now,
  };
  const history = merged.history.map((record) => (record.id === restored.id ? restored : record));
  if (progression == null) {
    return { ...merged, history };
  }
  return {
    ...merged,
    history,
    programs: merged.programs.map((program) => (program.id === progression.after.id ? progression.after : program)),
    settings: {
      ...merged.settings,
      exerciseData: withOneRepMaxes(merged.settings.exerciseData, progression.exerciseData),
    },
  };
}

function unsyncedEntries(before: IStorage, syncedVersions: IStorage["_versions"], deviceId: string): IHistoryEntry[] {
  const { startTime, entries } = before.progress[0];
  const syncedProgress = syncedVersions?.progress;
  const isBaselineOfWorkout = isCollectionVersions(syncedProgress) && syncedProgress.items?.[startTime] != null;
  // A baseline fetched after the workout ended no longer lists its sets, so every local set counts as unsynced.
  const baseline = isBaselineOfWorkout ? syncedVersions : { ...syncedVersions, progress: undefined };
  const versionTracker = new VersionTracker(STORAGE_VERSION_TYPES, { deviceId });
  const unsynced = versionTracker.diffVersions(baseline, before._versions ?? {});
  const pick = (entry: IHistoryEntry, field: "sets" | "warmupSets"): ISet[] =>
    entry[field].filter(
      (set) => set.isCompleted && hasVersion(unsynced, ["progress", `${startTime}`, "entries", entry.id, field, set.id])
    );
  return entries
    .map((entry) => ({ ...entry, sets: pick(entry, "sets"), warmupSets: pick(entry, "warmupSets") }))
    .filter((entry) => entry.sets.length > 0 || entry.warmupSets.length > 0);
}

function hasVersion(versions: IVersionValue | undefined, path: string[]): boolean {
  if (versions == null || path.length === 0 || isFieldVersion(versions)) {
    return versions != null;
  }
  const [key, ...rest] = path;
  return hasVersion(isCollectionVersions(versions) ? versions.items?.[key] : versions[key], rest);
}

function addLoggedSets(finished: IHistoryEntry[], unsynced: IHistoryEntry[]): IHistoryEntry[] {
  return unsynced.reduce((entries, local) => {
    const index = entries.findIndex(
      (entry) => entry.id === local.id && Exercise_toKey(entry.exercise) === Exercise_toKey(local.exercise)
    );
    if (index === -1) {
      return [...entries, { ...local, index: entries.length }];
    }
    const entry = entries[index];
    const sets = mergeSets(entry.sets, local.sets);
    const warmupSets = mergeSets(entry.warmupSets, local.warmupSets);
    return sets === entry.sets && warmupSets === entry.warmupSets
      ? entries
      : entries.map((e, i) => (i === index ? { ...entry, sets, warmupSets } : e));
  }, finished);
}

function mergeSets(finished: ISet[], unsynced: ISet[]): ISet[] {
  return unsynced.reduce((sets, local) => {
    const index = sets.findIndex((set) => set.id === local.id);
    if (index === -1) {
      return [...sets, { ...local, index: sets.length }];
    }
    return sets[index].isCompleted ? sets : sets.map((s, i) => (i === index ? { ...local, index: s.index } : s));
  }, finished);
}

function asProgress(local: IHistoryRecord, finished: IHistoryRecord, entries: IHistoryEntry[]): IHistoryRecord {
  const localEntries = new Map(local.entries.map((entry) => [entry.id, entry]));
  return {
    ...finished,
    vtype: "progress",
    id: 0,
    endTime: undefined,
    deletedProgramExercises: local.deletedProgramExercises,
    entries: entries.map((entry) => {
      const localEntry = localEntries.get(entry.id);
      return localEntry != null ? { ...entry, state: localEntry.state, vars: localEntry.vars } : entry;
    }),
  };
}

interface IProgression {
  before: IProgram;
  after: IProgram;
  exerciseData: IExerciseData;
}

// The finish already ran the progress scripts without these sets. Running them again is only right on the program as it
// was before that finish, so this first checks that the local copy gives the result the other device stored.
function redoProgression(
  before: IStorage,
  merged: IStorage,
  local: IHistoryRecord,
  finished: IHistoryRecord,
  entries: IHistoryEntry[]
): IProgression | undefined {
  const program = before.programs.find((p) => p.id === finished.programId);
  const stored = merged.programs.find((p) => p.id === finished.programId);
  if (program?.planner == null || stored?.planner == null) {
    return undefined;
  }
  const run = (withEntries: IHistoryEntry[]): ReturnType<typeof Program_runAllFinishDayScripts> | undefined => {
    const errors: string[] = [];
    const progress = asProgress(local, finished, withEntries);
    const result = Program_runAllFinishDayScripts(program, progress, before.stats, before.settings, (e) =>
      errors.push(e)
    );
    return errors.length === 0 ? result : undefined;
  };
  const replayed = run(finished.entries);
  if (
    replayed?.program.planner == null ||
    replayed.program.nextDay !== stored.nextDay ||
    !ObjectUtils_isEqual(replayed.program.planner, stored.planner) ||
    !hasOneRepMaxes(merged.settings.exerciseData, replayed.exerciseData)
  ) {
    return undefined;
  }
  const result = run(entries);
  return result != null
    ? {
        before: program,
        after: { ...stored, planner: result.program.planner, nextDay: result.program.nextDay },
        exerciseData: result.exerciseData,
      }
    : undefined;
}

function hasOneRepMaxes(stored: IExerciseData, expected: IExerciseData): boolean {
  return ObjectUtils_keys(expected).every((key) => {
    const expectedRm1 = expected[key]?.rm1;
    const storedRm1 = stored[key]?.rm1;
    return expectedRm1 == null || (storedRm1 != null && Weight_eq(storedRm1, expectedRm1));
  });
}

function withOneRepMaxes(stored: IExerciseData, changed: IExerciseData): IExerciseData {
  return ObjectUtils_keys(changed).reduce<IExerciseData>(
    (memo, key) => ({ ...memo, [key]: { ...memo[key], ...changed[key] } }),
    stored
  );
}
