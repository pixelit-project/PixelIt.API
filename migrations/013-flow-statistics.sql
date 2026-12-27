CREATE TABLE IF NOT EXISTS pixel_it_flow_downloads (
    day DATE NOT NULL,
    flow_id INT UNSIGNED NOT NULL,
    request_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (day, flow_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pixel_it_flow_rating_submissions (
    day DATE NOT NULL PRIMARY KEY,
    submission_count BIGINT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;
