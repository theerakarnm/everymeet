import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mockR2 } from "./test/setup.js";

mockR2();
const { clearSlashCommands } = await import("./interactions.js");

afterEach(() => mock.restoreAll());

/** A client whose command sets are recorded and can be made to fail by owner name. */
function fakeClient(failing: string[]) {
  const cleared: string[] = [];
  const owner = (name: string) => ({
    set: async () => {
      if (failing.includes(name)) throw new Error(`${name} down`);
      cleared.push(name);
      return [];
    },
  });
  const guild = (id: string) => ({ id, name: `Server ${id}`, commands: owner(id) });
  const client = {
    application: { commands: owner("global") },
    guilds: { cache: new Map([["1", guild("1")], ["2", guild("2")]]) },
  };
  return { client, cleared };
}

function captureWarnings(): string[] {
  const lines: string[] = [];
  mock.method(console, "warn", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return lines;
}

test("a failing server is logged and the next server is still cleared", async () => {
  const warnings = captureWarnings();
  const { client, cleared } = fakeClient(["1"]);
  await clearSlashCommands(client);
  assert.deepEqual(cleared, ["global", "2"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /guild 1 \(Server 1\)/);
});

test("a failing global clear is logged and every server is still cleared", async () => {
  const warnings = captureWarnings();
  const { client, cleared } = fakeClient(["global"]);
  await clearSlashCommands(client);
  assert.deepEqual(cleared, ["1", "2"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /global/);
});
