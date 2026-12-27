SET @add_activity_key = IF(
    EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pixel_it_admin_activity'
              AND COLUMN_NAME = 'event_key'),
    'SELECT 1',
    'ALTER TABLE pixel_it_admin_activity ADD event_key CHAR(64) CHARACTER SET ascii NULL UNIQUE'
);
PREPARE add_activity_key FROM @add_activity_key;
EXECUTE add_activity_key;
DEALLOCATE PREPARE add_activity_key;

UPDATE pixel_it_admin_activity
SET event_key = UUID()
WHERE event_key IS NULL;
