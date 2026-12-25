import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, EventStore, replay } from "../src/index.ts";
import { goal, openBarrier, tempStore } from "./helpers.ts";

const stored = (store: EventStore, runId: string) =>
  (store.db.prepare("SELECT projection_json AS json FROM projections WHERE run_id=?").get(runId) as { json: string }).json;

describe("saved projections", () => {
  it("match a full replay after every append and on reopening", () => {
    const { directory, file, store } = tempStore();
    const id = "run_replay";
    const same = () => expect(stored(store, id)).toBe(canonicalJson(replay(id, store.events(id))));
    store.append({ runId: id, actor: "user", type: "goal_set", idempotencyKey: "goal", payload: { goal: goal(id) } });
    same();
    openBarrier(store, id);
    same();
    store.append({ runId: id, actor: "coordinator", type: "work_claimed", idempotencyKey: "claim",
      payload: { role: "codex", chargeBudget: true, key: "a", attemptId: "1" } });
    same();
    // A saved projection that fell behind is replayed from the events.
    store.db.prepare("UPDATE projections SET seq=0, projection_json='{\"seq\":0}' WHERE run_id=?").run(id);
    store.rebuildProjection(id);
    same();

    const events = store.events(id);
    const copy = structuredClone(events);
    replay(id, events);
    expect(events).toEqual(copy);

    const before = stored(store, id);
    store.close();
    const reopened = new EventStore(file);
    expect(stored(reopened, id)).toBe(before);
    expect((reopened.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n).toBe(0);
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });
});
