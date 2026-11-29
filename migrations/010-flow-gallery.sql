CREATE TABLE IF NOT EXISTS pixel_it_flows (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL,
    description VARCHAR(240) NOT NULL,
    author VARCHAR(64) NOT NULL,
    screen JSON NOT NULL,
    duration INT UNSIGNED NOT NULL DEFAULT 0,
    recipe JSON NULL,
    animated BOOLEAN NOT NULL,
    status ENUM('pending', 'published', 'blocked', 'rejected') NOT NULL DEFAULT 'pending',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX flow_status_id (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pixel_it_flow_ratings (
    flow_id INT UNSIGNED NOT NULL,
    voter_uuid BINARY(20) NOT NULL,
    stars TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (flow_id, voter_uuid),
    CHECK (stars BETWEEN 1 AND 5)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pixel_it_flow_reports (
    flow_id INT UNSIGNED NOT NULL PRIMARY KEY,
    reason VARCHAR(1000) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO pixel_it_flows (id, name, description, author, screen, animated, status)
VALUES
    (1, 'Digital clock', 'Display the time using your device settings.', 'PixelIt', '{"clock":{}}', FALSE, 'published'),
    (2, 'Status banner', 'Show green status text above a line.', 'PixelIt', '{"text":{"textString":"READY","hexColor":"#44FF88","centerText":true,"position":{"x":0,"y":0}},"bar":{"hexColor":"#44FF88","position":{"x":0,"y":7,"x2":31,"y2":7}}}', FALSE, 'published'),
    (3, 'Message ticker', 'Scroll a message across the display.', 'PixelIt', '{"text":{"textString":"HELLO PIXELIT!","hexColor":"#FFB45D","scrollText":true,"position":{"x":0,"y":1}}}', TRUE, 'published');

CREATE TABLE IF NOT EXISTS pixel_it_flow_audit (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    flow_id INT UNSIGNED NOT NULL,
    decision ENUM('publish', 'block', 'dismiss', 'reject', 'restore') NOT NULL,
    actor VARCHAR(255) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
