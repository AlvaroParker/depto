import "server-only";

import { NextResponse } from "next/server";
import { databaseErrorResponse } from "@/lib/api/server";
import { readNotificationSettings } from "@/lib/db/notification-settings";
import type { MemberActor } from "@/lib/types/actor";

/** Answers with what is stored now, or asks to reload when someone else saved first. */
export async function notificationSettingsResponse(actor: MemberActor, saved: boolean) {
	if (!saved) {
		return NextResponse.json(
			{
				code: "STALE_SETTINGS",
				message: "Estos avisos cambiaron en otra pestaña o dispositivo. Carga la versión actual.",
			},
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
