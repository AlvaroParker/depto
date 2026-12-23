import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { notificationSettingsResponse } from "@/lib/api/notification-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { saveNotificationPreferences } from "@/lib/db/notification-settings";
import { NotificationPreferencesInputSchema } from "@/lib/types/notifications";

/** Saves the signed-in person's own choices in the selected household. Nobody else can. */
export async function PUT(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const input = NotificationPreferencesInputSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!input.success) return validationErrorResponse(input.error);
	const saved = await saveNotificationPreferences(authorization.actor, input.data);
	if (saved.err) return databaseErrorResponse();
	return notificationSettingsResponse(authorization.actor, saved.val);
}
