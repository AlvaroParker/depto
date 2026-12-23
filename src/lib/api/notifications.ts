import { apiRequest, type ApiResult } from "@/lib/api/client";
import type {
	NotificationDefaultsInput,
	NotificationPreferencesInput,
	NotificationSettingsView,
} from "@/lib/types/notifications";

type Saved = Promise<ApiResult<{ settings: NotificationSettingsView }>>;

export function saveNotificationPreferences(input: NotificationPreferencesInput): Saved {
	return apiRequest("/api/household-notifications", {
		body: JSON.stringify(input),
		method: "PUT",
	});
}

export function saveNotificationDefaults(input: NotificationDefaultsInput): Saved {
	return apiRequest("/api/household-notifications/defaults", {
		body: JSON.stringify(input),
		method: "PUT",
	});
}
