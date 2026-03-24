import { afterEach, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { RalphPlugin } from "../plugins/ralph.js";

const cleanup = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((file) => rm(file, { force: true })));
});

test("Ralph mode toggles, updates title, and auto-continues on idle", async () => {
  const sessionID = `ralph-test-${Date.now()}`;
  const stateFile = join(
    homedir(),
    ".config",
    "opencode",
    "ralph-mode",
    "sessions",
    `${sessionID}.json`,
  );
  cleanup.push(stateFile);

  const calls = {
    update: [],
    promptAsync: [],
    toast: [],
  };

  let sessionTitle = "Demo Session";

  const client = {
    session: {
      async get() {
        return { data: { id: sessionID, title: sessionTitle } };
      },
      async update(input) {
        calls.update.push(input);
        sessionTitle = input.body?.title ?? sessionTitle;
        return { data: { id: sessionID, title: sessionTitle } };
      },
      async promptAsync(input) {
        calls.promptAsync.push(input);
        return { data: undefined };
      },
    },
    tui: {
      async showToast(input) {
        calls.toast.push(input);
        return { data: true };
      },
    },
  };

  const hooks = await RalphPlugin({ client });
  const resultOn = await hooks.tool.ralph_mode.execute(
    { action: "on" },
    { sessionID },
  );

  expect(resultOn).toContain("enabled");
  expect(sessionTitle).toBe("[Ralph] Demo Session");

  await hooks.event({
    event: {
      type: "session.idle",
      properties: { sessionID },
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 500));

  expect(calls.promptAsync).toHaveLength(1);
  expect(calls.promptAsync[0].body.parts[0].text).toBe("continue");

  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  expect(saved.enabled).toBe(true);
  expect(saved.autoContinueCount).toBe(1);

  const resultOff = await hooks.tool.ralph_mode.execute(
    { action: "off" },
    { sessionID },
  );

  expect(resultOff).toContain("disabled");
  expect(sessionTitle).toBe("Demo Session");
});
