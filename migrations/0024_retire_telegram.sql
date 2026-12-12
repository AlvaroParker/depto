-- Deploy the Worker without account linking before applying this migration.
DROP INDEX idx_app_users_telegram_user_id;

ALTER TABLE app_users DROP COLUMN telegram_user_id;

ALTER TABLE app_users DROP COLUMN telegram_privacy_notice_version;
