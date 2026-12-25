import * as v from "valibot";
import { IExerciseType, IHistoryEntry, IHistoryRecord, ISet, ISettings } from "../../src/types";
import { IEvaluatedProgram } from "../../src/models/program";
import { EditProgressEntry_resolveTarget } from "../../src/models/editProgressEntry";
import { Exercise_findByNameAndEquipment, Exercise_getIsUnilateral } from "../../src/models/exercise";
import { History_createCustomEntry } from "../../src/models/history";
import {
  Progress_hasCompletedWork,
  Progress_reindexEntries,
  Progress_stopTimerPure,
  Progress_swapEntryExercise,
} from "../../src/models/progress";
import { Reps_addSet, Reps_newSet } from "../../src/models/set";
import { Weight_buildPct } from "../../src/models/weight";
import { CollectionUtils_removeAt, CollectionUtils_setAt } from "../../src/utils/collection";
import { IApiResult, MAX_NOTES_LENGTH, VWeightString, err, ok } from "./apiv1Common";

const MAX_OPERATIONS = 100;
const MAX_SETS_PER_EXERCISE = 50;
const MAX_REPS = 1000;
const MAX_SECONDS = 24 * 60 * 60;

const VReps = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_REPS));
const VRpe = v.pipe(v.number(), v.minValue(0), v.maxValue(10));
const VSeconds = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_SECONDS));
const VPosition = v.pipe(v.number(), v.integer(), v.minValue(1));
const VId = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const VPercentageString = v.pipe(
  v.string(),
  v.regex(/^\s*\d+(\.\d+)?\s*%\s*$/, 'Invalid percentage, expected a string like "75%"'),
  v.transform((s) => Weight_buildPct(parseFloat(s)))
);
const VTargetWeight = v.union(
  [VWeightString, VPercentageString],
  'Invalid weight, expected a string like "185lb", "80kg", or "75%" of the 1RM'
);

// A field that is absent stays as it is. null clears it.
const targetFields = {
  reps: v.optional(VReps),
  minReps: v.optional(v.nullable(VReps)),
  isAmrap: v.optional(v.boolean()),
  weight: v.optional(VTargetWeight),
  rpe: v.optional(v.nullable(VRpe)),
  logRpe: v.optional(v.boolean()),
  timer: v.optional(v.nullable(VSeconds)),
  setTimer: v.optional(v.nullable(VSeconds)),
};
const VSetTarget = v.strictObject(targetFields);

const VUpdateSet = v.strictObject({ type: v.literal("update_set"), setId: VId, ...targetFields });
const VAddSet = v.strictObject({ type: v.literal("add_set"), entryId: VId, ...targetFields });
const VRemoveSet = v.strictObject({ type: v.literal("remove_set"), setId: VId });
const VAddExercise = v.strictObject({
  type: v.literal("add_exercise"),
  exercise: VId,
  sets: v.pipe(
    v.array(v.strictObject({ ...targetFields, reps: VReps })),
    v.minLength(1),
    v.maxLength(MAX_SETS_PER_EXERCISE)
  ),
  position: v.optional(VPosition),
});
const VSwapExercise = v.strictObject({ type: v.literal("swap_exercise"), entryId: VId, exercise: VId });
const VRemoveExercise = v.strictObject({ type: v.literal("remove_exercise"), entryId: VId });
const VMoveExercise = v.strictObject({ type: v.literal("move_exercise"), entryId: VId, position: VPosition });
const VSetNotes = v.strictObject({
  type: v.literal("set_notes"),
  entryId: v.optional(VId),
  notes: v.pipe(v.string(), v.maxLength(MAX_NOTES_LENGTH)),
});

const VWorkoutEditOperation = v.variant("type", [
  VUpdateSet,
  VAddSet,
  VRemoveSet,
  VAddExercise,
  VSwapExercise,
  VRemoveExercise,
  VMoveExercise,
  VSetNotes,
]);

export const WORKOUT_EDIT_OPERATION_TYPES: string[] = VWorkoutEditOperation.options.map((o) => o.entries.type.literal);

export const VWorkoutEditInput = v.strictObject({
  startTime: v.number(),
  operations: v.pipe(v.array(VWorkoutEditOperation), v.minLength(1), v.maxLength(MAX_OPERATIONS)),
});

type IWorkoutSetTarget = v.InferOutput<typeof VSetTarget>;
export type IWorkoutEditOperation = v.InferOutput<typeof VWorkoutEditOperation>;

export interface IWorkoutEditContext {
  settings: ISettings;
  program: IEvaluatedProgram | undefined;
  history: IHistoryRecord[];
}

type ISetsKey = "warmupSets" | "sets";

interface ISetLocation {
  entryIndex: number;
  setsKey: ISetsKey;
  setIndex: number;
  set: ISet;
}

export function WorkoutEdit_apply(
  progress: IHistoryRecord,
  operations: IWorkoutEditOperation[],
  ctx: IWorkoutEditContext
): IApiResult<IHistoryRecord> {
  let current = progress;
  for (let i = 0; i < operations.length; i += 1) {
    const result = applyOperation(current, operations[i], ctx);
    if (!result.success) {
      const { error } = result;
      return {
        success: false,
        error: { ...error, message: `operations[${i}] (${operations[i].type}): ${error.message}` },
      };
    }
    current = result.data;
  }
  return ok(current);
}

function applyOperation(
  progress: IHistoryRecord,
  operation: IWorkoutEditOperation,
  ctx: IWorkoutEditContext
): IApiResult<IHistoryRecord> {
  switch (operation.type) {
    case "update_set":
      return updateSet(progress, operation, ctx.settings);
    case "add_set":
      return addSet(progress, operation, ctx.settings);
    case "remove_set":
      return removeSet(progress, operation.setId);
    case "add_exercise":
      return addExercise(progress, operation, ctx.settings);
    case "swap_exercise":
      return swapExercise(progress, operation, ctx);
    case "remove_exercise":
      return removeExercise(progress, operation.entryId);
    case "move_exercise":
      return moveExercise(progress, operation);
    case "set_notes":
      return setNotes(progress, operation);
  }
}

function updateSet(
  progress: IHistoryRecord,
  operation: v.InferOutput<typeof VUpdateSet>,
  settings: ISettings
): IApiResult<IHistoryRecord> {
  const location = findOpenSet(progress, operation.setId);
  if (!location.success) {
    return location;
  }
  const { entryIndex, setsKey, setIndex, set } = location.data;
  const entry = progress.entries[entryIndex];
  const updated = withTarget(set, operation, entry.exercise, settings);
  if (!updated.success) {
    return updated;
  }
  return ok(
    withEntry(progress, entryIndex, {
      ...entry,
      [setsKey]: CollectionUtils_setAt(entry[setsKey], setIndex, updated.data),
    })
  );
}

function addSet(
  progress: IHistoryRecord,
  operation: v.InferOutput<typeof VAddSet>,
  settings: ISettings
): IApiResult<IHistoryRecord> {
  const found = findEntryIndex(progress, operation.entryId);
  if (!found.success) {
    return found;
  }
  const entry = progress.entries[found.data];
  const sets = Reps_addSet(entry.sets, Exercise_getIsUnilateral(entry.exercise, settings));
  const added = withTarget(sets[sets.length - 1], operation, entry.exercise, settings);
  if (!added.success) {
    return added;
  }
  return ok(
    withEntry(progress, found.data, { ...entry, sets: CollectionUtils_setAt(sets, sets.length - 1, added.data) })
  );
}

function removeSet(progress: IHistoryRecord, setId: string): IApiResult<IHistoryRecord> {
  const location = findOpenSet(progress, setId);
  if (!location.success) {
    return location;
  }
  const { entryIndex, setsKey, setIndex } = location.data;
  const entry = progress.entries[entryIndex];
  const sets = CollectionUtils_removeAt(entry[setsKey], setIndex).map((s, index) => ({ ...s, index }));
  const withoutSet = withEntry(progress, entryIndex, { ...entry, [setsKey]: sets });
  return ok(shiftSetPointers(withoutSet, entryIndex, setsKey, setIndex));
}

// The rest timer, the set timer and the AMRAP prompt point at a set by its position, so removing an earlier set
// would silently move them to the next one.
function shiftSetPointers(
  progress: IHistoryRecord,
  entryIndex: number,
  setsKey: ISetsKey,
  removedIndex: number
): IHistoryRecord {
  const shift = <T extends { entryIndex: number; setIndex: number }>(pointer: T | undefined): T | undefined => {
    if (pointer == null || pointer.entryIndex !== entryIndex || pointer.setIndex < removedIndex) {
      return pointer;
    }
    return pointer.setIndex === removedIndex ? undefined : { ...pointer, setIndex: pointer.setIndex - 1 };
  };
  const shifted =
    setsKey === "sets"
      ? {
          ...progress,
          setTimer: shift(progress.setTimer),
          setTimerGetReady: shift(progress.setTimerGetReady),
          amrapModal: shift(progress.amrapModal),
        }
      : progress;
  const { timerSetIndex } = shifted;
  const timerSetsKey = shifted.timerMode === "warmup" ? "warmupSets" : "sets";
  if (shifted.timerEntryIndex !== entryIndex || timerSetIndex == null || timerSetsKey !== setsKey) {
    return shifted;
  }
  if (timerSetIndex === removedIndex) {
    return Progress_stopTimerPure(shifted);
  }
  return timerSetIndex > removedIndex ? { ...shifted, timerSetIndex: timerSetIndex - 1 } : shifted;
}

function addExercise(
  progress: IHistoryRecord,
  operation: v.InferOutput<typeof VAddExercise>,
  settings: ISettings
): IApiResult<IHistoryRecord> {
  const exerciseType = findExerciseType(operation.exercise, settings);
  if (!exerciseType.success) {
    return exerciseType;
  }
  const isUnilateral = Exercise_getIsUnilateral(exerciseType.data, settings);
  const sets: ISet[] = [];
  for (const target of operation.sets) {
    const set = withTarget(Reps_newSet(isUnilateral, sets.length), target, exerciseType.data, settings);
    if (!set.success) {
      return set;
    }
    sets.push(set.data);
  }
  const { entries } = progress;
  const index = toEntryIndex(operation.position, entries.length);
  const entry: IHistoryEntry = { ...History_createCustomEntry(exerciseType.data, index), sets };
  return ok(withEntryOrder(progress, [...entries.slice(0, index), entry, ...entries.slice(index)]));
}

function swapExercise(
  progress: IHistoryRecord,
  operation: v.InferOutput<typeof VSwapExercise>,
  ctx: IWorkoutEditContext
): IApiResult<IHistoryRecord> {
  const found = findOpenEntryIndex(progress, operation.entryId);
  if (!found.success) {
    return found;
  }
  const exerciseType = findExerciseType(operation.exercise, ctx.settings);
  if (!exerciseType.success) {
    return exerciseType;
  }
  const entry = Progress_swapEntryExercise(
    progress.entries[found.data],
    ctx.settings,
    ctx.history,
    ctx.program,
    progress.id,
    exerciseType.data,
    !!ctx.settings.workoutSettings.shouldKeepProgramExerciseId
  );
  return ok(withEntry(progress, found.data, entry));
}

function removeExercise(progress: IHistoryRecord, entryId: string): IApiResult<IHistoryRecord> {
  const found = findOpenEntryIndex(progress, entryId);
  if (!found.success) {
    return found;
  }
  return ok(withEntryOrder(progress, CollectionUtils_removeAt(progress.entries, found.data)));
}

function moveExercise(
  progress: IHistoryRecord,
  operation: v.InferOutput<typeof VMoveExercise>
): IApiResult<IHistoryRecord> {
  const found = findEntryIndex(progress, operation.entryId);
  if (!found.success) {
    return found;
  }
  const others = CollectionUtils_removeAt(progress.entries, found.data);
  const index = toEntryIndex(operation.position, others.length);
  return ok(
    withEntryOrder(progress, [...others.slice(0, index), progress.entries[found.data], ...others.slice(index)])
  );
}

function setNotes(progress: IHistoryRecord, operation: v.InferOutput<typeof VSetNotes>): IApiResult<IHistoryRecord> {
  if (operation.entryId == null) {
    return ok({ ...progress, notes: operation.notes });
  }
  const found = findEntryIndex(progress, operation.entryId);
  if (!found.success) {
    return found;
  }
  return ok(withEntry(progress, found.data, { ...progress.entries[found.data], notes: operation.notes }));
}

// The app shows what the lifter typed into an open set over its target, so a changed target clears the typed value.
function withTarget(
  set: ISet,
  target: IWorkoutSetTarget,
  exerciseType: IExerciseType,
  settings: ISettings
): IApiResult<ISet> {
  const merged: ISet = {
    ...set,
    ...(target.reps !== undefined ? { reps: target.reps, completedReps: undefined, completedRepsLeft: undefined } : {}),
    ...(target.minReps !== undefined ? { minReps: target.minReps ?? undefined } : {}),
    ...(target.isAmrap !== undefined ? { isAmrap: target.isAmrap } : {}),
    ...(target.weight !== undefined ? { originalWeight: target.weight, completedWeight: undefined } : {}),
    ...(target.rpe !== undefined ? { rpe: target.rpe ?? undefined, completedRpe: undefined } : {}),
    ...(target.logRpe !== undefined ? { logRpe: target.logRpe } : {}),
    ...(target.timer !== undefined ? { timer: target.timer ?? undefined } : {}),
    ...(target.setTimer !== undefined ? { setTimer: target.setTimer ?? undefined } : {}),
  };
  const resolved = EditProgressEntry_resolveTarget(merged, exerciseType, settings);
  if (resolved.minReps != null && resolved.reps != null && resolved.minReps > resolved.reps) {
    return err(
      400,
      "invalid_input",
      `minReps (${resolved.minReps}) is above reps (${resolved.reps}). Send both, or minReps: null for a fixed number of reps`
    );
  }
  return ok(target.weight !== undefined ? resolved : { ...resolved, weight: set.weight });
}

function withEntry(progress: IHistoryRecord, entryIndex: number, entry: IHistoryEntry): IHistoryRecord {
  return { ...progress, entries: CollectionUtils_setAt(progress.entries, entryIndex, entry) };
}

function withEntryOrder(progress: IHistoryRecord, entries: IHistoryEntry[]): IHistoryRecord {
  return Progress_reindexEntries({ ...progress, currentEntryIndex: progress.currentEntryIndex ?? 0 }, entries);
}

function toEntryIndex(position: number | undefined, length: number): number {
  return position == null ? length : Math.min(position - 1, length);
}

function findOpenSet(progress: IHistoryRecord, setId: string): IApiResult<ISetLocation> {
  for (let entryIndex = 0; entryIndex < progress.entries.length; entryIndex += 1) {
    for (const setsKey of ["warmupSets", "sets"] as const) {
      const sets = progress.entries[entryIndex][setsKey] ?? [];
      const setIndex = sets.findIndex((s) => s.id === setId);
      if (setIndex === -1) {
        continue;
      }
      if (sets[setIndex].isCompleted) {
        return err(
          409,
          "set_completed",
          `Set '${setId}' is already logged. Correct or uncheck it with log_workout_sets first`
        );
      }
      return ok({ entryIndex, setsKey, setIndex, set: sets[setIndex] });
    }
  }
  return err(404, "set_not_found", `No set '${setId}' in the current workout`);
}

// Entry ids of program exercises come from the exercise plus its label, so two entries can share one.
function findEntryIndex(progress: IHistoryRecord, entryId: string): IApiResult<number> {
  const index = progress.entries.findIndex((e) => e.id === entryId);
  if (index === -1) {
    return err(404, "entry_not_found", `No exercise with entryId '${entryId}' in the current workout`);
  }
  if (progress.entries.some((e, i) => i !== index && e.id === entryId)) {
    return err(409, "ambiguous_entry", `'${entryId}' matches more than one exercise in this workout`);
  }
  return ok(index);
}

function findOpenEntryIndex(progress: IHistoryRecord, entryId: string): IApiResult<number> {
  const found = findEntryIndex(progress, entryId);
  if (found.success && Progress_hasCompletedWork(progress.entries[found.data])) {
    return err(
      409,
      "entry_has_logged_sets",
      `'${entryId}' already has logged sets. Uncheck them with log_workout_sets first, or remove only its open sets`
    );
  }
  return found;
}

function findExerciseType(name: string, settings: ISettings): IApiResult<IExerciseType> {
  const exercise = Exercise_findByNameAndEquipment(name, settings.exercises);
  if (exercise == null) {
    return err(
      404,
      "exercise_not_found",
      `No exercise named '${name}'. Use the name with its equipment, like "Bench Press, Dumbbell"`
    );
  }
  return ok({ id: exercise.id, equipment: exercise.equipment });
}
