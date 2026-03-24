import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { tool } from "@opencode-ai/plugin";

const STATE_DIR = join(
  homedir(),
  ".config",
  "opencode",
  "ralph-mode",
  "sessions",
);
const TITLE_PREFIX = "[Ralph] ";
const CONTINUE_TEXT = "continue";
const AUTO_CONTINUE_DELAY_MS = 250;
const IN_FLIGHT_FALLBACK_MS = 2000;

const stateCache = new Map();
const blockedSessions = new Set();
const inFlightSessions = new Set();
const scheduledContinues = new Map();

function statePath(sessionID) {
  return join(STATE_DIR, `${sessionID}.json`);
}

async function ensureStateDir() {
  await mkdir(STATE_DIR, { recursive: true });
}

function createDefaultState(sessionID) {
  return {
    sessionID,
    enabled: false,
    originalTitle: null,
    autoContinueCount: 0,
    lastAutoContinueAt: null,
    updatedAt: new Date().toISOString(),
  };
}

async function loadState(sessionID) {
  if (stateCache.has(sessionID)) {
    return { ...stateCache.get(sessionID) };
  }

  await ensureStateDir();

  try {
    const raw = await readFile(statePath(sessionID), "utf8");
    const parsed = JSON.parse(raw);
    const state = {
      ...createDefaultState(sessionID),
      ...parsed,
      sessionID,
    };
    stateCache.set(sessionID, state);
    return { ...state };
  } catch {
    const state = createDefaultState(sessionID);
    stateCache.set(sessionID, state);
    return { ...state };
  }
}

async function saveState(sessionID, state) {
  const next = {
    ...createDefaultState(sessionID),
    ...state,
    sessionID,
    updatedAt: new Date().toISOString(),
  };

  stateCache.set(sessionID, next);
  await ensureStateDir();
  await writeFile(statePath(sessionID), `${JSON.stringify(next, null, 2)}\n`);
  return { ...next };
}

async function deleteState(sessionID) {
  stateCache.delete(sessionID);
  blockedSessions.delete(sessionID);
  inFlightSessions.delete(sessionID);
  clearScheduledContinue(sessionID);
  await ensureStateDir();
  await rm(statePath(sessionID), { force: true });
}

function clearScheduledContinue(sessionID) {
  const handle = scheduledContinues.get(sessionID);
  if (!handle) return;
  clearTimeout(handle);
  scheduledContinues.delete(sessionID);
}

function stripPrefix(title) {
  if (!title) return "";
  return title.startsWith(TITLE_PREFIX)
    ? title.slice(TITLE_PREFIX.length)
    : title;
}

async function getSessionInfo(client, sessionID) {
  const response = await client.session.get({
    path: { id: sessionID },
  });

  return response?.data ?? null;
}

async function setSessionTitle(client, sessionID, title) {
  await client.session.update({
    path: { id: sessionID },
    body: { title },
  });
}

async function applyIndicator(client, sessionID, state) {
  try {
    const session = await getSessionInfo(client, sessionID);
    const currentTitle =
      session?.title?.trim() || `Session ${sessionID.slice(0, 8)}`;

    if (currentTitle.startsWith(TITLE_PREFIX)) {
      if (!state.originalTitle) {
        state.originalTitle =
          stripPrefix(currentTitle) || `Session ${sessionID.slice(0, 8)}`;
        await saveState(sessionID, state);
      }
      return;
    }

    state.originalTitle = currentTitle;
    await saveState(sessionID, state);
    await setSessionTitle(client, sessionID, `${TITLE_PREFIX}${currentTitle}`);
  } catch {
    // Non-fatal: Ralph mode still works without the visual indicator.
  }
}

async function removeIndicator(client, sessionID, state) {
  try {
    const session = await getSessionInfo(client, sessionID);
    const currentTitle = session?.title?.trim() || "";
    const restoredTitle = state.originalTitle || stripPrefix(currentTitle);

    if (currentTitle.startsWith(TITLE_PREFIX) && restoredTitle) {
      await setSessionTitle(client, sessionID, restoredTitle);
    }
  } catch {
    // Non-fatal: disabling Ralph mode should still succeed.
  }

  state.originalTitle = null;
  await saveState(sessionID, state);
}

async function showToast(client, message, variant = "info") {
  try {
    await client.tui.showToast({
      body: {
        title: "Ralph mode",
        message,
        variant,
      },
    });
  } catch {
    // TUI feedback is best-effort only.
  }
}

function formatStatus(state) {
  if (!state.enabled) {
    return "Ralph mode is off for this session.";
  }

  const autoCount =
    state.autoContinueCount === 1
      ? "1 continue"
      : `${state.autoContinueCount} continues`;
  const lastTriggered = state.lastAutoContinueAt
    ? ` Last auto-continue: ${state.lastAutoContinueAt}.`
    : "";

  return `Ralph mode is on for this session. It has auto-sent ${autoCount}.${lastTriggered}`;
}

async function maybeAutoContinue(client, sessionID) {
  const state = await loadState(sessionID);
  if (!state.enabled) return;
  if (blockedSessions.has(sessionID)) return;
  if (inFlightSessions.has(sessionID)) return;

  inFlightSessions.add(sessionID);
  clearScheduledContinue(sessionID);

  const handle = setTimeout(async () => {
    scheduledContinues.delete(sessionID);

    try {
      const freshState = await loadState(sessionID);
      if (!freshState.enabled) return;
      if (blockedSessions.has(sessionID)) return;

      freshState.autoContinueCount += 1;
      freshState.lastAutoContinueAt = new Date().toISOString();
      await saveState(sessionID, freshState);

      await client.session.promptAsync({
        path: { id: sessionID },
        body: {
          parts: [
            {
              type: "text",
              text: CONTINUE_TEXT,
            },
          ],
        },
      });
    } catch (error) {
      inFlightSessions.delete(sessionID);
      await showToast(
        client,
        error instanceof Error
          ? `Auto-continue failed: ${error.message}`
          : "Auto-continue failed",
        "warning",
      );
      return;
    }

    setTimeout(() => {
      inFlightSessions.delete(sessionID);
    }, IN_FLIGHT_FALLBACK_MS);
  }, AUTO_CONTINUE_DELAY_MS);

  scheduledContinues.set(sessionID, handle);
}

export const RalphPlugin = async ({ client }) => {
  await ensureStateDir();

  return {
    tool: {
      ralph_mode: tool({
        description:
          "Toggle Ralph mode for the current session. When enabled, OpenCode automatically sends 'continue' whenever the session becomes idle. Use action on, off, toggle, or status.",
        args: {
          action: tool.schema
            .enum(["toggle", "on", "off", "status"])
            .optional(),
        },
        async execute(args, context) {
          const sessionID = context.sessionID;
          if (!sessionID) {
            throw new Error("Ralph mode requires an active session.");
          }

          const state = await loadState(sessionID);
          const action = args.action ?? "toggle";

          if (action === "status") {
            return formatStatus(state);
          }

          const nextEnabled =
            action === "toggle" ? !state.enabled : action === "on";

          if (nextEnabled === state.enabled) {
            return formatStatus(state);
          }

          state.enabled = nextEnabled;

          if (nextEnabled) {
            blockedSessions.delete(sessionID);
            await saveState(sessionID, state);
            await applyIndicator(client, sessionID, state);
            await showToast(client, "Enabled for this session.", "success");
            return "Ralph mode enabled. This session will auto-send `continue` whenever it goes idle, and the session title is prefixed with `[Ralph]` while active.";
          }

          clearScheduledContinue(sessionID);
          blockedSessions.delete(sessionID);
          inFlightSessions.delete(sessionID);
          await saveState(sessionID, state);
          await removeIndicator(client, sessionID, state);
          await showToast(client, "Disabled for this session.", "info");
          return "Ralph mode disabled. Auto-continue is off for this session and the `[Ralph]` title indicator has been removed.";
        },
      }),
    },

    event: async ({ event }) => {
      if (event.type === "session.idle") {
        const sessionID = event.properties?.sessionID;
        if (sessionID) {
          await maybeAutoContinue(client, sessionID);
        }
        return;
      }

      if (event.type === "session.status") {
        const sessionID = event.properties?.sessionID;
        const status = event.properties?.status?.type;
        if (!sessionID) return;

        if (status === "busy" || status === "retry") {
          clearScheduledContinue(sessionID);
          inFlightSessions.delete(sessionID);
        }
        return;
      }

      if (event.type === "session.updated") {
        const sessionID = event.properties?.info?.id;
        const title = event.properties?.info?.title ?? "";
        if (!sessionID) return;

        const state = await loadState(sessionID);
        if (!state.enabled) return;
        if (title.startsWith(TITLE_PREFIX)) return;

        state.originalTitle =
          title || state.originalTitle || `Session ${sessionID.slice(0, 8)}`;
        await saveState(sessionID, state);
        await applyIndicator(client, sessionID, state);
        return;
      }

      if (event.type === "permission.updated") {
        const sessionID = event.properties?.sessionID;
        if (sessionID) blockedSessions.add(sessionID);
        return;
      }

      if (event.type === "permission.replied") {
        const sessionID = event.properties?.sessionID;
        if (sessionID) blockedSessions.delete(sessionID);
        return;
      }

      if (event.type === "session.deleted") {
        const sessionID = event.properties?.info?.id;
        if (sessionID) {
          await deleteState(sessionID);
        }
        return;
      }

      if (event.type === "session.error") {
        const sessionID = event.properties?.sessionID;
        if (!sessionID) return;
        clearScheduledContinue(sessionID);
        inFlightSessions.delete(sessionID);
      }
    },

    "tool.execute.before": async (input) => {
      if (input.tool === "question") {
        blockedSessions.add(input.sessionID);
      }
    },

    "chat.message": async (input) => {
      blockedSessions.delete(input.sessionID);
      clearScheduledContinue(input.sessionID);
      inFlightSessions.delete(input.sessionID);
    },
  };
};

export default RalphPlugin;
