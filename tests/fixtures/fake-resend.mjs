// Preloaded into the local server by tests (`NODE_OPTIONS=--import`). It answers every request to
// Resend and appends the message to FAKE_RESEND_OUTBOX, so no test can send real mail.
import { appendFileSync } from "node:fs";

const outbox = process.env.FAKE_RESEND_OUTBOX;
if (!outbox) throw new Error("FAKE_RESEND_OUTBOX is required.");

const realFetch = globalThis.fetch;

globalThis.fetch = async function fakeResendFetch(input, init) {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname !== "api.resend.com") return realFetch(input, init);
	const request = new Request(input, init);
	// Expense notices arrive as a batch, account links one at a time.
	for (const message of [await request.json()].flat()) {
		appendFileSync(outbox, `${JSON.stringify(message)}\n`);
	}
	return Response.json({ id: request.headers.get("idempotency-key") });
};
