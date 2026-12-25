import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

/**
 * Preloaded into both runtimes of an operator command, so that comparing them
 * can never reach Notion, Telegram or an AI provider: every other address is refused.
 */
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname === "api.notion.com") {
    return Response.json({ id: "audit-page", url: "https://notion.test/audit-page" });
  }
  if (url.hostname === process.env.FAKE_NEWS_HOST) return newsResponse(url);
  // The other registered sources answer, and have nothing new.
  if (process.env.FAKE_NEWS_HOST && url.hostname === "api.gdeltproject.org") {
    return Response.json({ articles: [] });
  }
  if (process.env.FAKE_NEWS_HOST && !url.hostname.startsWith("api.")) return feed("");
  if (url.hostname === "api.telegram.org" && url.pathname.endsWith("/getMe")) {
    if (process.env.FAKE_TELEGRAM === "unauthorized") {
      return Response.json(
        { ok: false, error_code: 401, description: "Unauthorized" },
        { status: 401 },
      );
    }
    return Response.json({ ok: true, result: { id: 1, username: "operator_bot" } });
  }
  if (url.hostname === "api.telegram.org" && url.pathname.endsWith("/getChat")) {
    const { chat_id: chatId } = JSON.parse(init.body);
    return Response.json({
      ok: true,
      result:
        chatId === "-100"
          ? { id: -100, title: "Private channel" }
          : { id: -1, title: "Public channel", username: chatId.slice(1) },
    });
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
  if (url.hostname === "api.openai.com" && process.env.FAKE_NEWS_HOST) {
    return newsAiResponse(JSON.parse(init.body));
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
    return openAiText(text);
  }
  throw new Error(`Unexpected request to ${url.hostname}`);
};

function openAiText(text) {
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

function feed(items) {
  return new Response(
    `<?xml version="1.0"?><rss version="2.0"><channel><title>Wire</title>${items}</channel></rss>`,
    { headers: { "content-type": "application/rss+xml" } },
  );
}

const HEADLINE = "Observatory confirms a new measurement of the expansion rate";

function newsResponse(url) {
  if (url.pathname === "/broken.xml") return new Response("gone", { status: 404 });
  if (url.pathname === "/feed.xml") {
    return feed(
      `<item><title>${HEADLINE}</title><link>https://${url.hostname}/story</link>
       <pubDate>${new Date(Date.now() - 3_600_000).toUTCString()}</pubDate>
       <description>Researchers published a peer-reviewed measurement.</description></item>`,
    );
  }
  return new Response(
    `<html><body><article>${"<p>An independent group reported the result under review conditions.</p>".repeat(20)}</article></body></html>`,
    { headers: { "content-type": "text/html" } },
  );
}

/**
 * Lets the news through the topic check, writes the draft and refuses every other AI
 * call; both runtimes go on without those.
 */
function newsAiResponse({ input, text }) {
  const { excludedTopics, evidence } = JSON.parse(input.at(-1).content);
  if (/excluded_topic/.test(text.format.name)) {
    return openAiText(
      JSON.stringify({
        assessments: excludedTopics.map(({ code }) => ({
          topicCode: code,
          relation:
            (/^final_/.test(text.format.name) && process.env.FAKE_TOPIC_RELATION) ||
            "unrelated",
        })),
      }),
    );
  }
  if (!/draft/i.test(text.format.name)) {
    return Response.json({ error: { message: "not faked" } }, { status: 400 });
  }
  const sourceUrl = evidence[0].url;
  const claim = "An independent group reported the result under review conditions.";
  return openAiText(
    JSON.stringify({
      headline: HEADLINE,
      telegramText: `${HEADLINE}\n\n${claim}\n\nSource:\n${sourceUrl}`,
      claims: [HEADLINE, claim].map((value) => ({ text: value, sourceUrl })),
      sourceUrls: [sourceUrl],
      caveat: "The result awaits independent replication.",
      topicTags: [],
    }),
  );
}

// The typed runtime reads feeds and articles through node:http(s), after its
// own DNS lookup. Both go to the same fake, so neither can reach the network.
dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
http.request = https.request = (url, _options, onResponse) => {
  const request = new EventEmitter();
  request.end = () => {
    globalThis.fetch(url).then(
      (response) =>
        onResponse(
          Object.assign(Readable.fromWeb(response.body), {
            statusCode: response.status,
            statusMessage: response.statusText,
            headers: Object.fromEntries(response.headers),
          }),
        ),
      (error) => request.emit("error", error),
    );
  };
  return request;
};
syncBuiltinESMExports();
