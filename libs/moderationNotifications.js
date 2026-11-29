function enqueueModerationNotification(connection) {
    return connection.execute(`
        UPDATE pixel_it_telegram
        SET pending_count = LEAST(pending_count + 1, 1000000)
        WHERE chat_id IS NOT NULL
    `);
}

module.exports = enqueueModerationNotification;
