import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/config.js";
import { AppDatabase, buildDiscordDeeplink } from "../src/server/database.js";
import { MessageEventHub } from "../src/server/messageEvents.js";
import {
  OpenAITranslationClient,
  createTranslationService,
  type TranslationClient
} from "../src/server/translation.js";
import type { DiscordMessageRecord } from "../src/shared/types.js";

function message(overrides: Partial<DiscordMessageRecord> = {}): DiscordMessageRecord {
  const base: DiscordMessageRecord = {
    guildId: "guild-1",
    channelId: "channel-1",
    channelName: "general",
    parentChannelId: null,
    threadId: null,
    messageId: "message-1",
    authorId: "author-1",
    authorName: "Lena",
    authorAvatarUrl: null,
    contentOriginal: "The warning is hard to read.",
    attachments: [],
    translationKo: null,
    translationStatus: "pending",
    translationError: null,
    translatedAt: null,
    deeplink: buildDiscordDeeplink("guild-1", "channel-1", null, "message-1"),
    status: "active",
    detectedLanguage: null,
    replyState: "unread",
    createdAt: "2026-07-08T07:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    receivedAt: "2026-07-08T07:00:00.000Z"
  };
  return { ...base, ...overrides };
}

describe("translation service", () => {
  it("translates pending non-Korean messages with an injected client", async () => {
    const db = new AppDatabase(":memory:");
    const events = new MessageEventHub();
    const payloads: string[] = [];
    events.subscribe((payload) => payloads.push(payload.message.messageId));
    const client: TranslationClient = {
      async translateToKorean() {
        return { detectedLanguage: "en", translationKo: "경고가 읽기 어렵습니다." };
      }
    };
    const service = createTranslationService(config(), db, events, client);
    const change = db.upsertMessage(message());

    service.handleMessageChange(change);
    await eventually(() => {
      expect(db.getMessage("message-1")).toMatchObject({
        translationKo: "경고가 읽기 어렵습니다.",
        translationStatus: "translated",
        detectedLanguage: "en"
      });
    });
    expect(payloads).toContain("message-1");
    service.stop();
    db.close();
  });

  it("sends a Responses API request and stores the translation", async () => {
    const db = new AppDatabase(":memory:");
    const events = new MessageEventHub();
    const payloads: string[] = [];
    events.subscribe((payload) => payloads.push(payload.message.messageId));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, completed("경고가 읽기 어렵습니다."));
    }) as unknown as typeof fetch;
    const client = new OpenAITranslationClient("sk-test-key", "gpt-test-model", fakeFetch);
    const service = createTranslationService(config(), db, events, client);

    service.handleMessageChange(db.upsertMessage(message()));
    await eventually(() => {
      expect(db.getMessage("message-1")).toMatchObject({
        translationKo: "경고가 읽기 어렵습니다.",
        translationStatus: "translated"
      });
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer sk-test-key");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      model: "gpt-test-model",
      store: false,
      max_output_tokens: 8000,
      reasoning: { effort: "low" }
    });
    expect(body.input).toContain("The warning is hard to read.");
    expect(payloads).toContain("message-1");
    await service.stop();
    db.close();
  });

  it.each([
    ["HTTP 429", 429, { error: { message: "Rate limit reached" } }, "429"],
    ["incomplete status", 200, { status: "incomplete", output_text: "" }, "incomplete"]
  ])("keeps the message pending when OpenAI returns %s", async (_label, status, payload, expectedText) => {
    const db = new AppDatabase(":memory:");
    const events = new MessageEventHub();
    const fakeFetch = (async () => jsonResponse(status, payload)) as unknown as typeof fetch;
    const client = new OpenAITranslationClient("sk-secret-value", "gpt-test-model", fakeFetch);
    const service = createTranslationService(config(), db, events, client);

    service.handleMessageChange(db.upsertMessage(message()));
    await eventually(() => {
      const stored = db.getMessage("message-1");
      expect(stored?.translationStatus).toBe("pending");
      expect(stored?.translationError).toContain(expectedText);
    });

    const stored = db.getMessage("message-1");
    expect(stored?.translationError).not.toContain("sk-secret-value");
    if (status === 429) expect(stored?.translationError).toContain("Rate limit reached");
    await service.stop();
    db.close();
  });

  it("translates live pending messages left in the database on start and ignores deleted ones", async () => {
    const db = new AppDatabase(":memory:");
    const events = new MessageEventHub();
    db.upsertMessage(message());
    db.upsertMessage(message({ messageId: "message-2", contentOriginal: "Another old message." }));
    db.markDeleted({
      guildId: "guild-1",
      channelId: "channel-1",
      threadId: null,
      messageId: "message-2",
      deletedAt: "2026-07-08T08:00:00.000Z"
    });
    const translatedIds: string[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      translatedIds.push(JSON.parse(JSON.parse(String(init.body)).input).messageId);
      return jsonResponse(200, completed("번역문"));
    }) as unknown as typeof fetch;
    const service = createTranslationService(config(), db, events, new OpenAITranslationClient("sk-test", "m", fakeFetch));

    service.start();
    await eventually(() => {
      expect(db.getMessage("message-1")?.translationStatus).toBe("translated");
    });

    expect(translatedIds).toEqual(["message-1"]);
    expect(db.getMessage("message-2")?.translationStatus).toBe("pending");
    await service.stop();
    db.close();
  });

  it("skips Korean messages without calling OpenAI", async () => {
    const db = new AppDatabase(":memory:");
    const events = new MessageEventHub();
    let calls = 0;
    const client: TranslationClient = {
      async translateToKorean() {
        calls += 1;
        return { detectedLanguage: "en", translationKo: "should not happen" };
      }
    };
    const service = createTranslationService(config(), db, events, client);
    const change = db.upsertMessage(message({ contentOriginal: "이미 한국어입니다." }));

    service.handleMessageChange(change);
    await eventually(() => {
      expect(db.getMessage("message-1")).toMatchObject({
        translationKo: null,
        translationStatus: "skipped",
        detectedLanguage: "ko"
      });
    });
    expect(calls).toBe(0);
    service.stop();
    db.close();
  });
});

function config(): AppConfig {
  return {
    port: 4318,
    appBaseUrl: "http://127.0.0.1:4318",
    databasePath: ":memory:",
    dashboardTitle: "암행 서소영",
    discordToken: null,
    discordClientId: null,
    discordMockMode: true,
    guildAllowlist: [],
    channelAllowlist: [],
    authConfigErrors: [],
    slack: {
      clientId: null,
      clientSecret: null,
      redirectUri: "http://127.0.0.1:4318/auth/slack/callback",
      teamId: null,
      allowedUserIds: [],
      allowWorkspace: false,
      sessionSecret: null,
      corksheetSsoStartUrl: null,
      corksheetHandoffSecret: null,
      sessionCookieName: "undercover_session",
      stateCookieName: "undercover_oauth_state"
    },
    translation: {
      apiKey: "sk-test-key",
      model: "gpt-test-model",
      configErrors: []
    },
    slackRelay: {
      enabled: false,
      channelId: null,
      botUserId: null,
      botToken: null,
      attachmentMaxBytes: 20 * 1024 * 1024,
      configErrors: []
    },
    configErrors: []
  };
}

function completed(text: string): Record<string, unknown> {
  return { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

async function eventually(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let index = 0; index < 20; index += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}
