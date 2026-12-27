const { randomUUID } = require('node:crypto');
const mysql = require('mysql2/promise');
const log = require('./logger');

const pool = mysql.createPool({
    host: process.env.MYSQL_HOST,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    connectionLimit: 2,
    queueLimit: 16,
    connectTimeout: 2000,
});

const actions = new Set([
    'moderator_added', 'moderator_removed', 'login', 'logout', 'backup', 'restore',
    'telegram_link_requested', 'telegram_connected', 'telegram_disconnected',
    'admin_action', 'backup_requested',
]);
const deferred = [];
let flushing;

async function insertActivity(connection, event) {
    if (!actions.has(event.action) || !['success', 'denied', 'failed'].includes(event.outcome)) {
        throw new Error('Invalid audit event');
    }
    await connection.execute(
        `INSERT INTO pixel_it_admin_activity
         (action, actor, actor_login, target_id, target_login, outcome, legacy_id, operation, event_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))`
            + (event.key ? ' ON DUPLICATE KEY UPDATE id = id' : ''),
        [event.action, event.actor || 'anonymous', event.actorLogin || null,
            event.targetId || null, event.targetLogin || null, event.outcome, event.legacyId || null, event.operation || null,
            event.key || randomUUID(), event.time || null]
    );
}

// A retry uses the original key, even when the first commit acknowledgement was lost.
async function drainDeferred() {
    for (let index = 0; index < 16 && deferred.length; index++) {
        try {
            await insertActivity(pool, deferred[0]);
            deferred.shift();
        } catch {
            break;
        }
    }
}

function flushDeferred() {
    if (!flushing && deferred.length) {
        flushing = drainDeferred().finally(() => {
            flushing = null;
        });
    }
    return flushing;
}

async function recordActivity(event) {
    const entry = { ...event, key: randomUUID(), time: new Date() };
    try {
        await insertActivity(pool, entry);
        void flushDeferred();
        return true;
    } catch {
        // Only non-reversible outcomes (including denied requests) can be replayed.
        const queued = deferred.length < 256;
        if (queued) {
            deferred.push(entry);
        }
        log.error('AdminActivity: write failed for {action}, actor {actor}, outcome {outcome}, queued {queued}.', {
            action: event.action, actor: event.actor || 'anonymous', outcome: event.outcome,
            operation: event.operation, targetId: event.targetId, queued,
        });
        return false;
    }
}

async function requireActivity(event) {
    try {
        await insertActivity(pool, event);
        void flushDeferred();
    } catch {
        log.error('AdminActivity: required write failed for {action}.', { action: event.action });
        throw new Error('Audit unavailable');
    }
}

async function listActivity(before) {
    await flushDeferred();
    const [rows] = await pool.execute(
        `SELECT id, action, actor, actor_login, target_id, target_login, outcome, operation, created_at
         FROM pixel_it_admin_activity
         WHERE id < ?
         ORDER BY id DESC
         LIMIT 50`, [before]
    );
    return rows;
}

async function listFlowAudit(before) {
    const [rows] = await pool.execute(
        `SELECT a.id, a.flow_id, a.decision, a.actor, n.github_login AS actor_login, a.created_at
         FROM pixel_it_flow_audit a
         LEFT JOIN pixel_it_github_names n ON n.actor = a.actor
         WHERE a.id < ?
         ORDER BY a.id DESC
         LIMIT 50`, [before]
    );
    return rows;
}

module.exports = { insertActivity, recordActivity, requireActivity, listActivity, listFlowAudit };
