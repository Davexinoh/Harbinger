import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { isLeader, _internal } from "../src/engine/leader.js";

function fakePool(lockOk) {
  const handlers = {};
  const client = {
    query: async () => ({ rows: [{ ok: lockOk }] }),
    on: (ev, fn) => { handlers[ev] = fn; },
    release: () => {},
  };
  return { pool: { connect: async () => client }, handlers };
}

beforeEach(() => _internal.reset());

test("becomes leader when the advisory lock is free", async () => {
  await _internal.tryAcquire(() => fakePool(true).pool);
  assert.equal(isLeader(), true);
});

test("stays follower when another instance holds the lock", async () => {
  await _internal.tryAcquire(() => fakePool(false).pool);
  assert.equal(isLeader(), false);
});

test("steps down when the lock connection errors", async () => {
  const f = fakePool(true);
  await _internal.tryAcquire(() => f.pool);
  f.handlers.error(new Error("connection terminated"));
  assert.equal(isLeader(), false);
});

test("a failing connect leaves it follower", async () => {
  await _internal.tryAcquire(() => ({ connect: async () => { throw new Error("no db"); } }));
  assert.equal(isLeader(), false);
});
