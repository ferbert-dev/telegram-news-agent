import { randomUUID } from "node:crypto";

/**
 * Preloaded into both runtimes of an operator command, so that comparing them
 * can never reach Notion, Telegram or an AI provider: every other address is refused.
 */
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname === "api.notion.com") {
    return Response.json({ id: "audit-page", url: "https://notion.test/audit-page" });
  }
  if (url.hostname === "api.telegram.org" && url.pathname.endsWith("/sendMessage")) {
    switch (process.env.FAKE_TELEGRAM) {
      case "accept":
        return Response.json({ ok: true, result: { message_id: 4242, date: 1 } });
      case "reject":
        return Response.json(
          { ok: false, error_code: 400, description: "Bad Request: chat not found" },
          { status: 400 },
        );
      case "drop":
        throw new Error("connection dropped");
    }
  }
  if (url.hostname === "api.openai.com" && process.env.FAKE_TOPIC_RELATION) {
    const relation = process.env.FAKE_TOPIC_RELATION;
    if (relation === "unauthorized") {
      return Response.json(
        { error: { message: "bad key", code: "invalid_api_key" } },
        { status: 401 },
      );
    }
    const text = JSON.stringify({
      assessments: [{ topicCode: "war_conflict", relation }],
    });
    return Response.json({
      id: `operator-${randomUUID()}`,
      object: "response",
      created_at: 1,
      model: "fake-model",
      status: "completed",
      output: [
        {
          id: "message",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    });
  }
  throw new Error(`Unexpected request to ${url.hostname}`);
};
