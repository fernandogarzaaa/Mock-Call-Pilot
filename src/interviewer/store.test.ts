import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStorage } from "../storage/fs.ts";
import { parseDefinition } from "./definition.ts";
import { DefinitionRegistry, DefinitionStore } from "./store.ts";

const ID = "test-cafe-sdr";
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "definition-store-"));
  dirs.push(dir);
  const raw = JSON.parse(
    await readFile(new URL(`../harness/fixtures/${ID}.json`, import.meta.url), "utf8"),
  );
  const cafe = parseDefinition(ID, raw);
  const storage = new FsStorage(dir, "secret");
  const store = new DefinitionStore(storage);
  await store.saveDraft(cafe, "first-code", "brief");
  await store.setStatus(ID, "active");
  const clock = { now: 0 };
  const registry = new DefinitionRegistry(new Map(), store, () => clock.now);
  return { cafe, storage, store, clock, registry };
}

describe("the catalogue of clients", () => {
  it("serves the last good copy at once while storage is slow, then picks up the new one", async () => {
    const { cafe, store, clock, registry } = await setup();
    expect((await registry.get(ID))?.definition.maxCallMinutes).toBe(cafe.maxCallMinutes);
    await store.replace({ ...cafe, maxCallMinutes: 7 });

    const real = store.list.bind(store);
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const list = vi.spyOn(store, "list").mockImplementation(async () => {
      await gate;
      return real();
    });
    clock.now = 31_000;
    expect((await registry.get(ID))?.definition.maxCallMinutes).toBe(cafe.maxCallMinutes);
    expect((await registry.get(ID))?.definition.maxCallMinutes).toBe(cafe.maxCallMinutes);
    expect(list).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(async () =>
      expect((await registry.get(ID))?.definition.maxCallMinutes).toBe(7),
    );
  });

  it("waits for a fresh copy when the old one is more than five minutes old", async () => {
    const { store, clock, registry } = await setup();
    expect(await registry.get(ID)).toBeTruthy();
    await store.setStatus(ID, "draft");
    clock.now = 6 * 60_000;
    expect(await registry.get(ID)).toBeFalsy();
  });

  it("keeps the last good copy when storage fails, and fails only when it never had one", async () => {
    const { store, clock, registry } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const list = vi.spyOn(store, "list").mockRejectedValue(new Error("storage down"));
    await expect(registry.active()).rejects.toThrow("storage down");
    list.mockRestore();
    expect(await registry.get(ID)).not.toBeNull();
    vi.spyOn(store, "list").mockRejectedValue(new Error("storage down"));
    clock.now = 31_000;
    expect(await registry.get(ID)).not.toBeNull();
    await new Promise((done) => setTimeout(done, 5));
    expect(await registry.codeOpensAny("first-code")).toBe(true);
  });

  it("shows an edit made here at once, even over a read that started before it", async () => {
    const { store, clock, registry } = await setup();
    await registry.active();
    const old = await store.list();
    let release = () => {};
    vi.spyOn(store, "list").mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = () => done(old);
        }),
    );
    clock.now = 31_000;
    await registry.active();
    const draft = await store.setStatus(ID, "draft");
    if (!draft) throw new Error("not saved");
    registry.edited(draft);
    expect(await registry.get(ID)).toBeNull();
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect(await registry.get(ID)).toBeNull();
  });
});
