import "mocha";
import { expect } from "chai";
import * as v from "valibot";
import {
  IWorkoutEditContext,
  IWorkoutEditOperation,
  VWorkoutEditInput,
  WorkoutEdit_apply,
} from "../lambda/utils/workoutEdit";
import { mcpTools } from "../lambda/mcp/tools";
import { Settings_build } from "../src/models/settings";
import { Weight_build, Weight_buildPct } from "../src/models/weight";
import { IHistoryEntry, IHistoryRecord, ISet } from "../src/types";

function buildSet(id: string, index: number, extra: Partial<ISet> = {}): ISet {
  return {
    vtype: "set",
    id,
    index,
    reps: 5,
    weight: Weight_build(100, "lb"),
    originalWeight: Weight_build(100, "lb"),
    isCompleted: false,
    ...extra,
  };
}

function buildEntry(id: string, index: number, extra: Partial<IHistoryEntry> = {}): IHistoryEntry {
  return {
    vtype: "history_entry",
    id,
    index,
    exercise: { id: "squat", equipment: "barbell" },
    programExerciseId: `${id}_program`,
    sets: [buildSet(`${id}0`, 0), buildSet(`${id}1`, 1), buildSet(`${id}2`, 2)],
    warmupSets: [],
    ...extra,
  };
}

function buildProgress(entries: IHistoryEntry[], extra: Partial<IHistoryRecord> = {}): IHistoryRecord {
  return {
    vtype: "history_record",
    date: "2026-02-28T10:30:00.000Z",
    programId: "emptyprogram",
    programName: "Adhoc",
    day: 1,
    dayName: "Workout",
    entries,
    startTime: 1,
    id: 0,
    ...extra,
  };
}

const ctx: IWorkoutEditContext = { settings: Settings_build(), program: undefined, history: [] };

function apply(progress: IHistoryRecord, ...operations: IWorkoutEditOperation[]): IHistoryRecord {
  const result = WorkoutEdit_apply(progress, operations, ctx);
  if (!result.success) {
    throw new Error(result.error.message);
  }
  return result.data;
}

function errorOf(progress: IHistoryRecord, ...operations: IWorkoutEditOperation[]): { code: string; message: string } {
  const result = WorkoutEdit_apply(progress, operations, ctx);
  if (result.success) {
    throw new Error("Expected the edit to be refused");
  }
  return result.error;
}

function setIds(entry: IHistoryEntry): [string, number][] {
  return entry.sets.map((s) => [s.id, s.index]);
}

describe("WorkoutEdit_apply", () => {
  describe("update_set", () => {
    it("changes only the fields it was given and leaves other sets alone", () => {
      const progress = buildProgress([buildEntry("sq", 0)]);
      const next = apply(progress, { type: "update_set", setId: "sq1", reps: 3, weight: Weight_build(135, "lb") });
      const set = next.entries[0].sets[1];
      expect(set.reps).to.equal(3);
      expect(set.weight).to.deep.equal(Weight_build(135, "lb"));
      expect(set.originalWeight).to.deep.equal(Weight_build(135, "lb"));
      expect(set.id).to.equal("sq1");
      expect(next.entries[0].sets[0]).to.equal(progress.entries[0].sets[0]);
      expect(next.entries[0].sets[2]).to.equal(progress.entries[0].sets[2]);
    });

    it("rounds the weight to what the user can load and keeps the requested one", () => {
      const next = apply(buildProgress([buildEntry("sq", 0)]), {
        type: "update_set",
        setId: "sq0",
        weight: Weight_build(101, "lb"),
      });
      expect(next.entries[0].sets[0].weight).to.deep.equal(Weight_build(100, "lb"));
      expect(next.entries[0].sets[0].originalWeight).to.deep.equal(Weight_build(101, "lb"));
    });

    it("keeps an adjusted weight when only the reps change", () => {
      const adjusted = buildSet("sq0", 0, { weight: Weight_build(90, "lb") });
      const next = apply(buildProgress([buildEntry("sq", 0, { sets: [adjusted] })]), {
        type: "update_set",
        setId: "sq0",
        reps: 8,
      });
      expect(next.entries[0].sets[0].weight).to.deep.equal(Weight_build(90, "lb"));
    });

    it("clears what the lifter typed into the open set for each target that changed", () => {
      const typed = buildSet("sq0", 0, { completedReps: 4, completedWeight: Weight_build(95, "lb") });
      const next = apply(buildProgress([buildEntry("sq", 0, { sets: [typed] })]), {
        type: "update_set",
        setId: "sq0",
        reps: 8,
      });
      expect(next.entries[0].sets[0].completedReps).to.equal(undefined);
      expect(next.entries[0].sets[0].completedWeight).to.deep.equal(Weight_build(95, "lb"));
    });

    it("updates a warmup set", () => {
      const entry = buildEntry("sq", 0, { warmupSets: [buildSet("warm", 0)] });
      const next = apply(buildProgress([entry]), { type: "update_set", setId: "warm", reps: 10 });
      expect(next.entries[0].warmupSets[0].reps).to.equal(10);
    });

    it("sets and clears the rep range, RPE and rest timer", () => {
      const entry = buildEntry("sq", 0, { sets: [buildSet("sq0", 0, { rpe: 8, timer: 90 })] });
      const next = apply(buildProgress([entry]), {
        type: "update_set",
        setId: "sq0",
        reps: 8,
        minReps: 6,
        rpe: null,
        timer: null,
      });
      const set = next.entries[0].sets[0];
      expect([set.minReps, set.reps, set.rpe, set.timer]).to.deep.equal([6, 8, undefined, undefined]);
    });

    it("refuses a rep range that ends below its start", () => {
      const entry = buildEntry("sq", 0, { sets: [buildSet("sq0", 0, { minReps: 4 })] });
      const error = errorOf(buildProgress([entry]), { type: "update_set", setId: "sq0", reps: 3 });
      expect(error.code).to.equal("invalid_input");
      expect(error.message).to.contain("minReps (4) is above reps (3)");
    });

    it("refuses a logged set, an unknown set, and names the failing operation", () => {
      const progress = buildProgress([buildEntry("sq", 0, { sets: [buildSet("sq0", 0, { isCompleted: true })] })]);
      expect(errorOf(progress, { type: "update_set", setId: "sq0", reps: 3 }).code).to.equal("set_completed");
      const error = errorOf(
        progress,
        { type: "set_notes", notes: "ok" },
        { type: "update_set", setId: "nope", reps: 3 }
      );
      expect(error.code).to.equal("set_not_found");
      expect(error.message).to.match(/^operations\[1\] \(update_set\)/);
    });
  });

  describe("add_set and remove_set", () => {
    it("adds a copy of the last set, open and with its own id", () => {
      const last = buildSet("sq0", 0, { isCompleted: true, completedReps: 5 });
      const next = apply(buildProgress([buildEntry("sq", 0, { sets: [last] })]), {
        type: "add_set",
        entryId: "sq",
        reps: 12,
      });
      const added = next.entries[0].sets[1];
      expect(added.id).to.not.equal("sq0");
      expect([added.index, added.reps, !!added.isCompleted, added.completedReps]).to.deep.equal([
        1,
        12,
        false,
        undefined,
      ]);
      expect(added.weight).to.deep.equal(Weight_build(100, "lb"));
    });

    it("removes a set and closes the gap in the indexes", () => {
      const next = apply(buildProgress([buildEntry("sq", 0)]), { type: "remove_set", setId: "sq1" });
      expect(setIds(next.entries[0])).to.deep.equal([
        ["sq0", 0],
        ["sq2", 1],
      ]);
    });

    it("keeps the rest timer on its set when an earlier set goes", () => {
      const sets = [buildSet("a", 0), buildSet("b", 1, { isCompleted: true })];
      const progress = buildProgress([buildEntry("sq", 0, { sets })], {
        timer: 180,
        timerSince: 5,
        timerMode: "workout",
        timerEntryIndex: 0,
        timerSetIndex: 1,
      });
      const next = apply(progress, { type: "remove_set", setId: "a" });
      expect([next.timer, next.timerSetIndex]).to.deep.equal([180, 0]);
    });

    it("does not move a working-set timer when a warmup set goes", () => {
      const progress = buildProgress([buildEntry("sq", 0, { warmupSets: [buildSet("w", 0)] })], {
        timer: 180,
        timerSince: 5,
        timerMode: "workout",
        timerEntryIndex: 0,
        timerSetIndex: 1,
      });
      expect(apply(progress, { type: "remove_set", setId: "w" }).timerSetIndex).to.equal(1);
    });

    it("stops the timers that belong to the removed set and shifts the later ones", () => {
      const progress = buildProgress([buildEntry("sq", 0)], {
        timer: 180,
        timerSince: 5,
        timerMode: "workout",
        timerEntryIndex: 0,
        timerSetIndex: 1,
        amrapModal: { entryIndex: 0, setIndex: 2 },
      });
      const next = apply(progress, { type: "remove_set", setId: "sq1" });
      expect([next.timer, next.timerSince, next.timerSetIndex]).to.deep.equal([undefined, undefined, undefined]);
      expect(next.amrapModal).to.deep.equal({ entryIndex: 0, setIndex: 1 });
    });
  });

  describe("exercises", () => {
    const three = (): IHistoryRecord =>
      buildProgress([buildEntry("a", 0), buildEntry("b", 1), buildEntry("c", 2)], { currentEntryIndex: 1 });

    it("adds an exercise at the end by default", () => {
      const next = apply(three(), {
        type: "add_exercise",
        exercise: "Bench Press, Dumbbell",
        sets: [{ reps: 10, weight: Weight_build(50, "lb") }, { reps: 8 }],
      });
      const added = next.entries[3];
      expect(added.exercise).to.deep.equal({ id: "benchPress", equipment: "dumbbell" });
      expect(added.index).to.equal(3);
      expect(added.programExerciseId).to.equal(undefined);
      expect(added.sets.map((s) => [s.index, s.reps, s.weight?.value])).to.deep.equal([
        [0, 10, 50],
        [1, 8, undefined],
      ]);
      expect(next.currentEntryIndex).to.equal(1);
    });

    it("keeps the lifter on their exercise when one is inserted before it", () => {
      const next = apply(three(), { type: "add_exercise", exercise: "Plank", sets: [{ reps: 1 }], position: 1 });
      expect(next.entries.slice(1).map((e) => e.id)).to.deep.equal(["a", "b", "c"]);
      expect(next.entries.map((e) => e.index)).to.deep.equal([0, 1, 2, 3]);
      expect(next.currentEntryIndex).to.equal(2);
    });

    it("moves an exercise, and a position past the end means last", () => {
      const moved = apply(three(), { type: "move_exercise", entryId: "c", position: 1 });
      expect(moved.entries.map((e) => e.id)).to.deep.equal(["c", "a", "b"]);
      expect(moved.currentEntryIndex).to.equal(2);
      const last = apply(three(), { type: "move_exercise", entryId: "a", position: 99 });
      expect(last.entries.map((e) => e.id)).to.deep.equal(["b", "c", "a"]);
    });

    it("swaps the exercise and keeps the entry and its sets", () => {
      const next = apply(three(), { type: "swap_exercise", entryId: "b", exercise: "Leg Press" });
      const entry = next.entries[1];
      expect(entry.id).to.equal("b");
      expect(entry.exercise.id).to.equal("legPress");
      expect(entry.changed).to.equal(true);
      expect(entry.programExerciseId).to.equal(undefined);
      expect(entry.sets.map((s) => s.reps)).to.deep.equal([5, 5, 5]);
    });

    it("removes an exercise", () => {
      const next = apply(three(), { type: "remove_exercise", entryId: "a" });
      expect(next.entries.map((e) => [e.id, e.index])).to.deep.equal([
        ["b", 0],
        ["c", 1],
      ]);
      expect(next.currentEntryIndex).to.equal(0);
    });

    it("refuses to swap or remove an exercise that has logged sets", () => {
      const progress = buildProgress([buildEntry("a", 0, { sets: [buildSet("a0", 0, { isCompleted: true })] })]);
      expect(errorOf(progress, { type: "remove_exercise", entryId: "a" }).code).to.equal("entry_has_logged_sets");
      expect(errorOf(progress, { type: "swap_exercise", entryId: "a", exercise: "Leg Press" }).code).to.equal(
        "entry_has_logged_sets"
      );
    });

    it("refuses an unknown exercise name, an unknown entry and an entry id that two entries share", () => {
      const progress = buildProgress([buildEntry("a", 0), buildEntry("a", 1)]);
      expect(errorOf(progress, { type: "add_exercise", exercise: "Nope", sets: [{ reps: 1 }] }).code).to.equal(
        "exercise_not_found"
      );
      expect(errorOf(progress, { type: "add_set", entryId: "z" }).code).to.equal("entry_not_found");
      expect(errorOf(progress, { type: "add_set", entryId: "a" }).code).to.equal("ambiguous_entry");
    });
  });

  it("writes notes on an exercise or on the workout", () => {
    const next = apply(
      buildProgress([buildEntry("a", 0)]),
      { type: "set_notes", entryId: "a", notes: "Slow eccentric" },
      { type: "set_notes", notes: "Short on time" }
    );
    expect(next.entries[0].notes).to.equal("Slow eccentric");
    expect(next.notes).to.equal("Short on time");
  });
});

describe("VWorkoutEditInput", () => {
  const parse = (operation: unknown): ReturnType<typeof v.safeParse<typeof VWorkoutEditInput>> =>
    v.safeParse(VWorkoutEditInput, { startTime: 1, operations: [operation] });

  it("reads weights and percentages", () => {
    const absolute = parse({ type: "update_set", setId: "a", weight: "82.5kg" });
    const relative = parse({ type: "update_set", setId: "a", weight: "75%" });
    expect(absolute.success && absolute.output.operations[0]).to.deep.include({ weight: Weight_build(82.5, "kg") });
    expect(relative.success && relative.output.operations[0]).to.deep.include({ weight: Weight_buildPct(75) });
  });

  it("refuses values the workout can't hold", () => {
    const invalid = [
      { type: "update_set", setId: "a", weight: "185" },
      { type: "update_set", setId: "a", weight: ".%" },
      { type: "update_set", setId: "a", reps: -1 },
      { type: "update_set", setId: "a", reps: 2.5 },
      { type: "update_set", setId: "a", reps: null },
      { type: "update_set", setId: "a", rpe: 11 },
      { type: "update_set", setId: "a", completedReps: 5 },
      { type: "add_exercise", exercise: "Squat", sets: [] },
      { type: "add_exercise", exercise: "Squat", sets: [{ weight: "100lb" }] },
      { type: "move_exercise", entryId: "a", position: 0 },
      { type: "finish_workout" },
    ];
    expect(invalid.filter((o) => parse(o).success)).to.deep.equal([]);
  });

  it("is fully described by the edit_current_workout tool", () => {
    const tool = mcpTools.find((t) => t.name === "edit_current_workout")!;
    const item = tool.inputSchema.properties.operations.items!;
    const operations = VWorkoutEditInput.entries.operations.pipe[0].item.options;
    const fields = new Set(operations.flatMap((o) => Object.keys(o.entries)));
    expect(Object.keys(item.properties!)).to.have.members([...fields]);
    expect(item.properties!.type.enum).to.have.members(operations.map((o) => o.entries.type.literal));
    for (const operation of operations) {
      expect(tool.description).to.contain(`- ${operation.entries.type.literal}:`);
    }
  });
});
