import "server-only";

import { NextResponse } from "next/server";
import { databaseErrorResponse } from "@/lib/api/server";
import { readNotificationSettings } from "@/lib/db/notification-settings";
import type { MemberActor } from "@/lib/types/actor";
import { STALE_NOTIFICATION_SETTINGS } from "@/lib/types/notifications";

/**
 * Answers with what is stored now, or asks to reload when someone else saved first. Another tab may
 * save between the write and this read, so the browser keeps the answer only when it shows its own
 * choices.
 */
export async function notificationSettingsResponse(actor: MemberActor, saved: boolean) {
	if (!saved) {
		return NextResponse.json(
			{ code: "STALE_SETTINGS", message: STALE_NOTIFICATION_SETTINGS },
			{ status: 409 },
		);
	}
	const settings = await readNotificationSettings(actor);
	if (settings.err || !settings.val) return databaseErrorResponse();
	return NextResponse.json(
		{ settings: settings.val },
		{ headers: { "cache-control": "private, no-store" } },
	);
}
