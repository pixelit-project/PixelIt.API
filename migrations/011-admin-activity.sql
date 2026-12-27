CREATE TABLE IF NOT EXISTS pixel_it_admin_activity (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    action VARCHAR(48) NOT NULL,
    actor VARCHAR(64) NOT NULL,
    actor_login VARCHAR(39) NULL,
    target_id VARCHAR(20) NULL,
    target_login VARCHAR(39) NULL,
    operation VARCHAR(48) NULL,
    outcome ENUM('success', 'denied', 'failed') NOT NULL,
    legacy_id BIGINT UNSIGNED NULL UNIQUE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO pixel_it_admin_activity
    (action, actor, actor_login, target_id, target_login, outcome, legacy_id, created_at)
SELECT action, actor, actor_login, target_id, target_login, 'success', id, created_at
FROM pixel_it_admin_audit ORDER BY id;
