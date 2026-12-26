import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { notificationSettingsResponse } from "@/lib/api/notification-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { saveNotificationDefaults } from "@/lib/db/notification-settings";
import { NotificationDefaultsInputSchema } from "@/lib/types/notifications";

/** Saves what members receive when they follow the household. It turns mail on for nobody. */
export async function PUT(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const input = NotificationDefaultsInputSchema.safeParse(await request.json().catch(() => null));
	if (!input.success) return validationErrorResponse(input.error);
	const saved = await saveNotificationDefaults(authorization.actor, input.data);
	if (saved.err) return databaseErrorResponse();
	return notificationSettingsResponse(authorization.actor, saved.val);
}
