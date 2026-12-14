import { describe, expect, it } from "vitest";
import { makeEnv } from "./helpers.ts";
import { get, run } from "../src/db.ts";

describe("public board", () => {
  it("returns compact task state, hides holder IDs and notes, and excludes expired leases", async () => {
    const env = makeEnv();
    await env.signIn(41, "board-holder");
    run(env.ctx.db, "UPDATE tasks SET slots = 1 WHERE id = 'TASK-000001'");
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('lease-secret-id', 'TASK-000001', 1, 41, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
      env.clock.now().toISOString(), env.clock.now().toISOString(), new Date(env.clock.now().getTime() + 1000).toISOString(), new Date(env.clock.now().getTime() + 60_000).toISOString(), env.clock.now().toISOString());
    const response = await env.req("GET", "/api/v1/board");
    const body = await response.json() as { schema: string; generated_at: string; tasks: Array<Record<string, unknown>> };
    const task = body.tasks.find((entry) => entry.id === "TASK-000001")!;
    expect(body.schema).toBe("shrincs-board/1");
    expect(new Date(body.generated_at).toISOString()).toBe(body.generated_at);
    expect(task).toEqual({ id: "TASK-000001", state: "full", slots: 1, active: 1, fulfilled: 0, holders: ["board-holder"] });
    expect(JSON.stringify(body)).not.toContain("lease-secret-id");
    expect(Object.keys(task).sort()).toEqual(["active", "fulfilled", "holders", "id", "slots", "state"]);
    expect(response.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(1001);
    expect((await env.req("GET", "/api/v1/board")).headers.get("cache-control")).toBe("public, max-age=13");
    env.clock.advance(15_000);
    const expired = await (await env.req("GET", "/api/v1/board")).json() as typeof body;
    const expiredTask = expired.tasks.find((entry) => entry.id === "TASK-000001")!;
    expect(expiredTask).toMatchObject({ state: "open", active: 0, holders: [] });
    run(env.ctx.db, "UPDATE leases SET state = 'fulfilled' WHERE task = 'TASK-000001'");
    env.clock.advance(15_000);
    const fulfilled = await (await env.req("GET", "/api/v1/board")).json() as typeof body;
    expect(fulfilled.tasks.find((t) => t.id === "TASK-000001")).toMatchObject({ state: "awaiting-outcome", active: 0, fulfilled: 1, holders: [] });
    expect(fulfilled.tasks.find((t) => t.id === "unsolicited-finding")).toMatchObject({ state: "open", slots: 0 });
  });

  it.each([
    { name: "before either deadline", expiresIn: 60_000, hardDeadlineIn: 120_000, stored: "active", state: "full", active: 1, fulfilled: 0 },
    { name: "at the lease expiry", expiresIn: 0, hardDeadlineIn: 60_000, stored: "active", state: "open", active: 0, fulfilled: 0 },
    { name: "at the hard deadline", expiresIn: 60_000, hardDeadlineIn: 0, stored: "active", state: "open", active: 0, fulfilled: 0 },
    { name: "for a fulfilled lease after both deadlines", expiresIn: -2, hardDeadlineIn: -1, stored: "fulfilled", state: "awaiting-outcome", active: 0, fulfilled: 1 },
  ])("$name, agrees across the board, task detail, and open list", async (fixture) => {
    const env = makeEnv();
    const taskId = "TASK-000001";
    const leaseId = "lease-deadline-fixture";
    const login = "board-holder";
    await env.signIn(41, login);
    run(env.ctx.db, "UPDATE tasks SET slots = 1 WHERE id = ?", taskId);
    const now = env.clock.now();
    const issued = now.toISOString();
    const expiresAt = new Date(now.getTime() + fixture.expiresIn).toISOString();
    const hardDeadline = new Date(now.getTime() + fixture.hardDeadlineIn).toISOString();
    run(env.ctx.db, "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES (?, ?, 1, 41, 'review', '{}', ?, ?, ?, ?, ?, ?)",
      leaseId, taskId, issued, issued, expiresAt, hardDeadline, fixture.stored, issued);

    const boardResponse = await env.req("GET", "/api/v1/board");
    const detailResponse = await env.req("GET", "/api/v1/tasks/" + taskId);
    const openResponse = await env.req("GET", "/api/v1/tasks?state=open");
    expect([boardResponse.status, detailResponse.status, openResponse.status]).toEqual([200, 200, 200]);

    const board = await boardResponse.json() as { tasks: { id: string }[] };
    const detail = await detailResponse.json() as { holders: { login: string }[] };
    const open = await openResponse.json() as { tasks: { id: string }[] };
    const occupancy = { id: taskId, state: fixture.state, active: fixture.active, fulfilled: fixture.fulfilled, slots: 1 };
    const holders = fixture.active ? [login] : [];
    expect(board.tasks.find((task) => task.id === taskId)).toMatchObject({ ...occupancy, holders });
    expect(detail).toMatchObject(occupancy);
    expect(detail.holders.map((holder) => holder.login)).toEqual(holders);
    const openTask = open.tasks.find((task) => task.id === taskId);
    if (fixture.state === "open") {
      expect(openTask).toMatchObject({ ...occupancy, holders: [] });
    } else {
      expect(openTask).toBeUndefined();
    }
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE id = ?", leaseId)?.state).toBe(fixture.stored);
  });
});
