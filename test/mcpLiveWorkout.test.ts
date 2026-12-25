/* eslint-disable @typescript-eslint/no-explicit-any */
import "mocha";
import { expect } from "chai";
import sinon from "sinon";
import { APIGatewayProxyEvent } from "aws-lambda";
import { lb } from "lens-shmens";
import { ApiKeyDao } from "../lambda/dao/apiKeyDao";
import { freeUsersTableNames } from "../lambda/dao/freeUserDao";
import { NodeEncoder_encode } from "../lambda/utils/nodeEncoder";
import { PushSync_register } from "../lambda/utils/pushSync";
import { IAction } from "../src/ducks/reducer";
import { Thunk_sync2 } from "../src/ducks/thunks";
import { Progress_getProgress } from "../src/models/progress";
import { IEnv, IState, updateState } from "../src/models/state";
import { IHistoryRecord } from "../src/types";
import * as encoder from "../src/utils/encoder";
import { MockBridgeLog, MockWorkoutBridge } from "./utils/mockBridges";
import { IMockDI } from "./utils/mockDi";
import { MockFetch } from "./utils/mockFetch";
import { MockReducer } from "./utils/mockReducer";
import {
  SyncTestUtils_completeCurrentProgramRepsActions,
  SyncTestUtils_finishWorkout,
  SyncTestUtils_initTheApp,
  SyncTestUtils_mockDispatch,
  SyncTestUtils_startWorkout,
} from "./utils/syncTestUtils";

const PHONE = "and_phone";

describe("MCP changes to the workout in progress", () => {
  let sandbox: sinon.SinonSandbox;
  let di: IMockDI;
  let mockFetch: MockFetch;
  let phone: MockReducer<IState, IAction, IEnv>;
  let bridgeLog: MockBridgeLog;
  let apiKey: string;

  beforeEach(async () => {
    (global as any).__API_HOST__ = "https://www.liftosaur.com";
    (global as any).__HOST__ = "https://www.liftosaur.com";
    (global as any).__ENV__ = "prod";
    (global as any).__FULL_COMMIT_HASH__ = "abc123";
    (global as any).__COMMIT_HASH__ = "abc123";
    (global as any).Rollbar = { configure: () => undefined };
    let ts = 0;
    sandbox = sinon.createSandbox();
    sandbox.stub(Date, "now").callsFake(() => {
      ts += 1;
      return ts;
    });
    sandbox.stub(encoder, "Encoder_encode").callsFake((...args: [string]) => NodeEncoder_encode(...args));

    const app = await SyncTestUtils_initTheApp(PHONE);
    ({ di, mockFetch, bridgeLog } = app);
    phone = app.mockReducer;
    const userId = phone.state.user!.id;
    await di.dynamo.put({
      tableName: freeUsersTableNames.prod.freeUsers,
      item: { id: userId, key: "sub-key", isClaimed: true, expires: 999999999 },
    });
    apiKey = (await new ApiKeyDao(di).create(userId, "Assistant")).key;
    await PushSync_register(di, userId, { deviceId: PHONE, platform: "android", token: "fcm-token" });
    await phone.run([
      SyncTestUtils_mockDispatch((ds) =>
        updateState(ds, [lb<IState>().p("storage").p("subscription").p("key").record("sub-key")], "Subscribe")
      ),
    ]);
    await SyncTestUtils_startWorkout(phone);
  });

  afterEach(() => {
    sandbox.restore();
  });

  async function callTool(name: string, args: object = {}): Promise<{ isError: boolean; text: string; data: any }> {
    const event = {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      headers: { Authorization: `Bearer ${apiKey}` },
      multiValueHeaders: {},
      httpMethod: "POST",
      isBase64Encoded: false,
      path: "/mcp",
      pathParameters: {},
      queryStringParameters: {},
      multiValueQueryStringParameters: {},
      stageVariables: {},
      requestContext: {},
      resource: "",
    } as unknown as APIGatewayProxyEvent;
    const response = await mockFetch.handler!(event, { getRemainingTimeInMillis: () => 10000 });
    const result = JSON.parse(response.body).result;
    return { isError: !!result.isError, text: result.content[0].text, data: result.structuredContent };
  }

  async function currentWorkout(): Promise<any> {
    return (await callTool("get_current_workout")).data.workout;
  }

  async function edit(...operations: object[]): Promise<any> {
    const { startTime } = await currentWorkout();
    const result = await callTool("edit_current_workout", { startTime, operations });
    expect(result.isError, result.text).to.equal(false);
    return result.data.workout;
  }

  // The FCM data push makes the app run this same thunk (PushSyncClient).
  async function receivePush(): Promise<void> {
    await phone.run([Thunk_sync2({ force: true })]);
  }

  function onPhone(): IHistoryRecord {
    return Progress_getProgress(phone.state)!;
  }

  function summary(progress: IHistoryRecord): string[] {
    return progress.entries.map((e) => `${e.exercise.id}: ${e.sets.map((s) => `${s.reps}x${s.weight?.value}`)}`);
  }

  it("shows an edit on the phone after one push, without touching the program", async () => {
    const programBefore = JSON.stringify(phone.state.storage.programs);
    const workout = await currentWorkout();
    expect(workout.entries.map((e: any) => e.name)).to.deep.equal(["Bent Over Row", "Bench Press", "Squat"]);
    di.sns.published = [];

    await edit(
      { type: "update_set", setId: workout.entries[0].sets[0].setId, reps: 8, weight: "85lb" },
      { type: "remove_set", setId: workout.entries[1].sets[2].setId },
      { type: "add_set", entryId: workout.entries[2].entryId, reps: 12, isAmrap: false },
      { type: "add_exercise", exercise: "Bicep Curl, Dumbbell", sets: [{ reps: 12, weight: "20lb" }], position: 2 }
    );
    expect(di.sns.published.length).to.equal(1);

    await receivePush();
    expect(summary(onPhone())).to.deep.equal([
      "bentOverRow: 8x85,5x95,5x95",
      "bicepCurl: 12x20",
      "benchPress: 5x45,5x45",
      "squat: 5x45,5x45,5x45,12x45",
    ]);
    expect(JSON.stringify(phone.state.storage.programs)).to.equal(programBefore);
  });

  it("keeps a set the lifter logged while offline and applies the edit around it", async () => {
    const workout = await currentWorkout();
    mockFetch.hasConnection = false;
    await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, [[5]]));
    mockFetch.hasConnection = true;

    await edit(
      { type: "update_set", setId: workout.entries[0].sets[1].setId, weight: "85lb" },
      { type: "move_exercise", entryId: workout.entries[0].entryId, position: 3 }
    );
    await receivePush();

    const row = onPhone().entries[2];
    expect(onPhone().entries.map((e) => e.exercise.id)).to.deep.equal(["benchPress", "squat", "bentOverRow"]);
    expect(row.sets.map((s) => [!!s.isCompleted, s.weight?.value])).to.deep.equal([
      [true, 95],
      [false, 85],
      [false, 95],
    ]);
    expect((await currentWorkout()).entries[2].sets[0].completed.reps).to.equal(5);
  });

  it("rebuilds an edit when the phone logs a set between the read and the write", async () => {
    const workout = await currentWorkout();
    const transactWrite = di.dynamo.transactWrite.bind(di.dynamo);
    const stub = sandbox.stub(di.dynamo, "transactWrite");
    stub.onFirstCall().callsFake(async (args) => {
      await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, [[5]]));
      return transactWrite(args);
    });
    stub.callsFake(transactWrite);

    const edited = await edit({ type: "update_set", setId: workout.entries[0].sets[1].setId, reps: 3 });
    expect(stub.callCount).to.equal(2);
    expect(edited.entries[0].sets[0].completed.reps).to.equal(5);
    await receivePush();
    expect(onPhone().entries[0].sets.map((s) => [!!s.isCompleted, s.reps])).to.deep.equal([
      [true, 5],
      [false, 3],
      [false, 5],
    ]);
  });

  it("reports a conflict and saves nothing when every attempt loses the race", async () => {
    const workout = await currentWorkout();
    const stub = sandbox.stub(di.dynamo, "transactWrite").resolves(false);
    const result = await callTool("edit_current_workout", {
      startTime: workout.startTime,
      operations: [{ type: "set_notes", notes: "x" }],
    });
    expect(stub.callCount).to.equal(3);
    expect([result.isError, result.text]).to.deep.equal([
      true,
      "The workout kept changing while this was being saved. Read it again and retry",
    ]);
    expect(await currentWorkout()).to.deep.equal(workout);
  });

  it("logs and unchecks sets that then show as done or open on the phone", async () => {
    const workout = await currentWorkout();
    const [first, second] = workout.entries[0].sets;
    const logged = await callTool("log_workout_sets", {
      sets: [
        { setId: first.setId, completed: {} },
        { setId: second.setId, completed: { reps: 4, weight: "90lb" } },
      ],
    });
    expect(logged.isError, logged.text).to.equal(false);
    await receivePush();
    expect(onPhone().entries[0].sets.map((s) => [!!s.isCompleted, s.completedReps])).to.deep.equal([
      [true, 5],
      [true, 4],
      [false, undefined],
    ]);

    await callTool("log_workout_sets", { sets: [{ setId: second.setId, completed: null }] });
    await receivePush();
    expect(onPhone().entries[0].sets.map((s) => !!s.isCompleted)).to.deep.equal([true, false, false]);
  });

  it("updates the workout notification on the phone, and only when the workout changed", async () => {
    const workout = await currentWorkout();
    const bridge = phone.env.workout as MockWorkoutBridge;
    await receivePush();
    bridge.liveActivityStates = [];
    bridgeLog.reset();

    const measured = await callTool("add_measurement", { key: "weight", value: "180lb" });
    expect(measured.isError, measured.text).to.equal(false);
    await receivePush();
    expect(phone.state.storage.stats.weight.weight?.[0].value.value).to.equal(180);
    expect(bridge.liveActivityStates).to.deep.equal([]);

    await edit({ type: "update_set", setId: workout.entries[0].sets[0].setId, reps: 8 });
    await receivePush();
    // MockReducer runs a thunk that a thunk dispatched twice, so the count says nothing here.
    expect(bridge.liveActivityStates.length).to.be.greaterThan(0);
    expect(bridge.liveActivityStates[0].historyEntryState?.targetReps).to.equal("8");
    expect(bridgeLog.names()).to.not.include("timer.stopTimer");
  });

  it("accepts arguments that a client sent as JSON strings and explains a wrong shape", async () => {
    const { startTime } = await currentWorkout();
    const operations = JSON.stringify([{ type: "set_notes", notes: "From a string" }]);
    const ok = await callTool("edit_current_workout", { startTime: `${startTime}`, operations });
    expect(ok.isError, ok.text).to.equal(false);
    await receivePush();
    expect(onPhone().notes).to.equal("From a string");

    const wrong = await callTool("edit_current_workout", { startTime, operations: "add a set" });
    expect([wrong.isError, wrong.text]).to.deep.equal([true, "'operations' must be an array of objects"]);
    const missing = await callTool("log_workout_sets");
    expect([missing.isError, missing.text]).to.deep.equal([true, "'sets' must be an array of objects"]);
  });

  function exerciseIds(): string[] {
    return onPhone().entries.map((e) => e.exercise.id);
  }

  async function discardOnPhone(): Promise<void> {
    await phone.run([{ type: "DeleteProgress", id: 0 }]);
    expect(phone.state.storage.progress).to.deep.equal([]);
  }

  it("starts the next workout, which then opens on the phone with its notification", async () => {
    await discardOnPhone();
    const bridge = phone.env.workout as MockWorkoutBridge;
    bridge.liveActivityStates = [];
    di.sns.published = [];

    const started = await callTool("start_workout");
    expect(started.isError, started.text).to.equal(false);
    expect(di.sns.published.length).to.equal(1);
    await receivePush();
    expect(onPhone().startTime).to.equal(started.data.workout.startTime);
    expect(exerciseIds()).to.deep.equal(["bentOverRow", "benchPress", "squat"]);
    expect(bridge.liveActivityStates.length).to.be.greaterThan(0);

    await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, [[5]]));
    expect((await currentWorkout()).entries[0].sets[0].completed.reps).to.equal(5);
    const again = await callTool("start_workout");
    expect(again.data.workout.startTime).to.equal(started.data.workout.startTime);
    expect(again.data.workout.entries[0].sets[0].completed.reps).to.equal(5);
  });

  it("starts a chosen day or an empty workout, and refuses while a different one is in progress", async () => {
    const other = { week: "1", dayInWeek: "2" };
    const refused = await callTool("start_workout", other);
    expect([refused.isError, refused.text]).to.deep.equal([true, "A different workout is already in progress"]);

    await discardOnPhone();
    const day2 = await callTool("start_workout", other);
    expect(day2.data.workout.dayData, day2.text).to.deep.equal({ week: 1, dayInWeek: 2, day: 2 });
    await callTool("discard_workout", { startTime: day2.data.workout.startTime });

    const programsBefore = JSON.stringify(phone.state.storage.programs);
    const empty = await callTool("start_workout", { programId: "emptyprogram" });
    expect(empty.data.workout.entries, empty.text).to.deep.equal([]);
    await edit({ type: "add_exercise", exercise: "Bicep Curl, Dumbbell", sets: [{ reps: 12, weight: "20lb" }] });
    await receivePush();
    expect(summary(onPhone())).to.deep.equal(["bicepCurl: 12x20"]);
    const finished = await callTool("finish_workout", { startTime: empty.data.workout.startTime });
    expect(finished.isError, finished.text).to.equal(false);
    await receivePush();
    expect(JSON.stringify(phone.state.storage.programs)).to.equal(programsBefore);
  });

  it("does not replace a workout the phone starts at the same moment", async () => {
    await discardOnPhone();
    const transactWrite = di.dynamo.transactWrite.bind(di.dynamo);
    const stub = sandbox.stub(di.dynamo, "transactWrite");
    stub.onFirstCall().callsFake(async (args) => {
      await SyncTestUtils_startWorkout(phone);
      return transactWrite(args);
    });
    stub.callsFake(transactWrite);

    const started = await callTool("start_workout", { week: 1, dayInWeek: 2 });
    expect([started.isError, started.text]).to.deep.equal([true, "A different workout is already in progress"]);
    expect((await currentWorkout()).startTime).to.equal(onPhone().startTime);
  });

  it("finishes the workout: history, progression and next day reach the phone, and the notification ends", async () => {
    const { startTime, entries } = await currentWorkout();
    await callTool("log_workout_sets", {
      sets: entries.flatMap((e: any) => e.sets.map((s: any) => ({ setId: s.setId, completed: { reps: 5 } }))),
    });
    await receivePush();
    bridgeLog.reset();
    di.sns.published = [];

    const finished = await callTool("finish_workout", { startTime: `${startTime}` });
    expect(finished.isError, finished.text).to.equal(false);
    expect(finished.data.workout.nextDay.day).to.equal(2);
    expect(di.sns.published.length).to.equal(1);
    await receivePush();

    const { storage } = phone.state;
    expect(storage.progress).to.deep.equal([]);
    expect(storage.history.map((h) => [h.id, h.source])).to.deep.equal([[startTime, undefined]]);
    expect(storage.history[0].entries.map((e) => e.sets.map((s) => s.completedReps))).to.deep.equal([
      [5, 5, 5],
      [5, 5, 5],
      [5, 5, 5],
    ]);
    expect(storage.programs[0].nextDay).to.equal(2);
    expect(storage.programs[0].planner?.weeks[0].days[0].exerciseText).to.contain("97.5lb");
    expect(bridgeLog.names()).to.include("workout.discardWorkout");

    const again = await callTool("finish_workout", { startTime });
    expect(again.data.workout).to.deep.equal(finished.data.workout);
    await receivePush();
    expect(phone.state.storage.history.length).to.equal(1);
    expect(phone.state.storage.programs[0].nextDay).to.equal(2);
  });

  it("includes a set the phone logs while the workout is being finished", async () => {
    const { startTime } = await currentWorkout();
    const transactWrite = di.dynamo.transactWrite.bind(di.dynamo);
    const stub = sandbox.stub(di.dynamo, "transactWrite");
    stub.onFirstCall().callsFake(async (args) => {
      await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, [[5]]));
      return transactWrite(args);
    });
    stub.callsFake(transactWrite);

    const finished = await callTool("finish_workout", { startTime });
    expect(finished.isError, finished.text).to.equal(false);
    expect(stub.callCount).to.equal(2);
    await receivePush();
    expect(phone.state.storage.history.map((h) => h.entries[0].sets[0].completedReps)).to.deep.equal([5]);
  });

  describe("sets the phone logged offline, in a workout that MCP then finished", () => {
    const allDone = [
      [5, 5, 5],
      [5, 5, 5],
      [5, 5, 5],
    ];

    async function logOffline(reps: (number | undefined)[][]): Promise<void> {
      mockFetch.hasConnection = false;
      await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, reps));
      mockFetch.hasConnection = true;
    }

    function completedReps(record: IHistoryRecord): (number | undefined)[][] {
      return record.entries.map((e) => e.sets.map((s) => (s.isCompleted ? s.completedReps : undefined)));
    }

    async function serverHistory(): Promise<string> {
      return (await callTool("get_history")).text;
    }

    it("adds them to the finished workout and runs the progression with them", async () => {
      const { startTime, entries } = await currentWorkout();
      const firstRow = entries[0].sets[0].setId;
      await callTool("log_workout_sets", { sets: [{ setId: firstRow, completed: { reps: 5 } }] });
      await logOffline([
        [undefined, 5, 5],
        [5, 5, 5],
        [5, 5, 5],
      ]);
      expect((await callTool("finish_workout", { startTime })).isError).to.equal(false);

      await receivePush();
      const { storage } = phone.state;
      expect(storage.progress).to.deep.equal([]);
      expect(storage.history.length).to.equal(1);
      expect(completedReps(storage.history[0])).to.deep.equal(allDone);
      const day1 = storage.programs[0].planner!.weeks[0].days[0].exerciseText;
      expect(day1).to.contain("97.5lb");
      expect(day1).to.contain("Squat / 2x5, 1x5+ / 50lb");
      expect(storage.programs[0].nextDay).to.equal(2);

      expect(await serverHistory()).to.contain("Squat / 3x5 45lb");
      expect((await callTool("get_program", { id: "current" })).text).to.contain("97.5lb");
    });

    it("adds them after the app was restarted without its sync baseline", async () => {
      const { startTime } = await currentWorkout();
      await logOffline(allDone);
      await callTool("finish_workout", { startTime });
      await phone.run([
        SyncTestUtils_mockDispatch((ds) =>
          updateState(ds, [lb<IState>().p("lastSynced").record(undefined)], "Restart")
        ),
      ]);

      await receivePush();
      expect(completedReps(phone.state.storage.history[0])).to.deep.equal(allDone);
    });

    it("leaves a set open that was unchecked elsewhere after the phone synced it", async () => {
      const { startTime, entries } = await currentWorkout();
      await phone.run(SyncTestUtils_completeCurrentProgramRepsActions(phone.state, [[5]]));
      await callTool("log_workout_sets", { sets: [{ setId: entries[0].sets[0].setId, completed: null }] });
      await logOffline([[undefined, 5]]);
      await callTool("finish_workout", { startTime });

      await receivePush();
      expect(completedReps(phone.state.storage.history[0])[0]).to.deep.equal([undefined, 5, undefined]);
    });

    it("keeps the program as it is when it was edited after the finish", async () => {
      const { startTime } = await currentWorkout();
      await logOffline(allDone);
      await callTool("finish_workout", { startTime });
      const text = "# Week 1\n## Day 1\nSquat / 1x1 200lb";
      const updated = await callTool("update_program", { id: "current", text });
      expect(updated.isError, updated.text).to.equal(false);

      await receivePush();
      expect(completedReps(phone.state.storage.history[0])).to.deep.equal(allDone);
      expect(phone.state.storage.programs[0].planner!.weeks[0].days[0].exerciseText).to.contain("200lb");
    });

    it("adds them when MCP has already started the next workout", async () => {
      const { startTime } = await currentWorkout();
      await logOffline(allDone);
      await callTool("finish_workout", { startTime });
      const next = await callTool("start_workout");

      await receivePush();
      expect(onPhone().startTime).to.equal(next.data.workout.startTime);
      expect(completedReps(phone.state.storage.history[0])).to.deep.equal(allDone);
    });

    it("drops them when the workout was discarded", async () => {
      const { startTime } = await currentWorkout();
      await logOffline(allDone);
      await callTool("discard_workout", { startTime });

      await receivePush();
      expect(phone.state.storage.history).to.deep.equal([]);
      expect(phone.state.storage.progress).to.deep.equal([]);
    });
  });

  it("saves no history when the phone discards the workout while it is being finished", async () => {
    const { startTime } = await currentWorkout();
    const transactWrite = di.dynamo.transactWrite.bind(di.dynamo);
    const stub = sandbox.stub(di.dynamo, "transactWrite");
    stub.onFirstCall().callsFake(async (args) => {
      await discardOnPhone();
      return transactWrite(args);
    });
    stub.callsFake(transactWrite);

    const finished = await callTool("finish_workout", { startTime });
    expect([finished.isError, finished.text]).to.deep.equal([
      true,
      `No workout in progress with startTime ${startTime}`,
    ]);
    await receivePush();
    expect(phone.state.storage.history).to.deep.equal([]);
  });

  it("discards the named workout only, and the phone drops it without a history record", async () => {
    const { startTime } = await currentWorkout();
    const wrong = await callTool("discard_workout", { startTime: startTime + 1 });
    expect(wrong.isError).to.equal(true);
    expect((await currentWorkout()).startTime).to.equal(startTime);
    expect((await callTool("discard_workout")).isError).to.equal(true);

    bridgeLog.reset();
    const discarded = await callTool("discard_workout", { startTime });
    expect(discarded.data, discarded.text).to.deep.equal({ discarded: true });
    await receivePush();
    expect(phone.state.storage.progress).to.deep.equal([]);
    expect(phone.state.storage.history).to.deep.equal([]);
    expect(phone.state.storage.programs[0].nextDay).to.equal(1);
    expect(bridgeLog.names()).to.include("workout.discardWorkout");
  });

  it("refuses an edit meant for a workout that is no longer the current one", async () => {
    const { startTime } = await currentWorkout();
    await SyncTestUtils_finishWorkout(phone);
    const operations = [{ type: "set_notes", notes: "late" }];
    expect((await callTool("get_current_workout")).data).to.deep.equal({ workout: null });
    expect((await callTool("edit_current_workout", { startTime, operations })).text).to.equal(
      "There is no workout in progress"
    );

    await SyncTestUtils_startWorkout(phone);
    const result = await callTool("edit_current_workout", { startTime, operations });
    expect(result.isError).to.equal(true);
    expect(result.text).to.contain("not the one you asked to edit");
    expect((await currentWorkout()).startTime).to.not.equal(startTime);
  });
});
