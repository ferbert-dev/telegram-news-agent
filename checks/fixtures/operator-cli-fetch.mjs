/**
 * Preloaded into both runtimes of an operator command, so that comparing them
 * can never reach Notion or Telegram: every other address is refused.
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
  throw new Error(`Unexpected request to ${url.hostname}`);
};
