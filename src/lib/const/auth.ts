export const LOGIN_ATTEMPT_LIMIT = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
export const PBKDF2_ITERATIONS = 100_000;
export const PBKDF2_KEY_BYTES = 32;
export const PBKDF2_SALT_BYTES = 16;

/** An ordinary session also ends this long after sign-in, however active it is. */
export const SESSION_ABSOLUTE_MAX_MS = 24 * 60 * 60 * 1000;
/** Activity is recorded at most this often, so ordinary browsing does not write on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const SESSION_IDLE_HOURS = { default: 8, max: 24, min: 1 } as const;
export const SESSION_REMEMBERED_DAYS = { default: 30, max: 90, min: 1 } as const;

export const ACCOUNT_LINK_TTL_MS = {
	reset_password: 30 * 60 * 1000,
	verify_email: 24 * 60 * 60 * 1000,
} as const;
/** Links one account can be sent per purpose and hour. */
export const ACCOUNT_LINK_HOURLY_LIMIT = 5;
export const RECOVERY_WINDOW_MS = 60 * 60 * 1000;
export const RECOVERY_ADDRESS_LIMIT = 20;
export const RECOVERY_IDENTIFIER_LIMIT = 5;
