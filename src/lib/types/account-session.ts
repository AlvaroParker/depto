export interface AccountSession {
	createdAt: string;
	/** The session that made this request. */
	current: boolean;
	deviceLabel: string;
	expiresAt: string;
	id: string;
	lastSeenAt: string;
	remembered: boolean;
}
