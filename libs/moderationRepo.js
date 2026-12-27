const mysql = require('mysql2/promise');
const enqueueModerationNotification = require('./moderationNotifications');
const { mysqlToBool } = require('./tools');
const { insertActivity, listActivity } = require('./adminActivity');

const pool = mysql.createPool({
    host: process.env.MYSQL_HOST,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    connectionLimit: 3,
});

async function report(iconId, reason) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        // Lock the icon so concurrent reports cannot create multiple open requests.
        const [icons] = await connection.query(`SELECT b.id
             FROM pixel_it_bitmap b
             WHERE b.id = ? AND NOT EXISTS (
                 SELECT 1 FROM pixel_it_reports r WHERE r.icon_id = b.id AND r.status = 'blocked'
             )
             FOR UPDATE`, [iconId]);
        if (!icons.length) {
            await connection.rollback();
            return false;
        }
        const [inserted] = await connection.execute(
            `INSERT INTO pixel_it_reports (icon_id, reason)
             SELECT ?, ?
             WHERE NOT EXISTS (
                 SELECT 1 FROM pixel_it_reports
                 WHERE icon_id = ? AND status IN ('pending', 'approved', 'blocked')
             )`,
            [iconId, reason, iconId]
        );
        if (inserted.affectedRows > 0) {
            await enqueueModerationNotification(connection);
        }
        await connection.commit();
        return true;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function previews(iconIds) {
    const [icons] = await pool.query(
        `SELECT id, sizex AS sizeX, sizey AS sizeY, animated, rgb565array AS pixels
         FROM pixel_it_bitmap
         WHERE id IN (?) AND OCTET_LENGTH(rgb565array) <= 1048576`,
        [iconIds]
    );
    return icons.map((icon) => ({ ...icon, animated: mysqlToBool(icon.animated) }));
}

async function preview(iconId) {
    const [icon] = await previews([iconId]);
    if (icon) {
        return { sizeX: icon.sizeX, sizeY: icon.sizeY, pixels: icon.pixels, animated: icon.animated };
    }
}

async function list(before) {
    const [reports] = await pool.query(
        `SELECT r.id, r.icon_id, r.reason, r.status,
                r.created_at, r.processed_at, b.name
         FROM pixel_it_reports r
         LEFT JOIN pixel_it_bitmap b ON b.id = r.icon_id
         WHERE r.id < ?
         ORDER BY r.id DESC
         LIMIT 50`,
        [before]
    );
    return reports;
}

async function reportCounts() {
    const [rows] = await pool.query(`
        SELECT status, COUNT(*) AS count
        FROM pixel_it_reports
        GROUP BY status
    `);
    const counts = { all: 0, pending: 0, approved: 0, blocked: 0, rejected: 0 };
    for (const { status, count } of rows) {
        counts[status] = Number(count);
        counts.all += Number(count);
    }
    return counts;
}

async function decide(reportId, action, actor = 'admin', actorLogin = null) {
    const connection = await pool.getConnection();
    const transitions = {
        approve: ['approved', 'pending'],
        reject: ['rejected', 'pending'],
        restore: ['rejected', 'approved'],
        block: ['blocked', 'pending', 'approved'],
        unblock: ['approved', 'blocked'],
    };
    const [status, ...previousStatuses] = transitions[action];
    try {
        await connection.beginTransaction();
        const [result] = await connection.execute(
            `UPDATE pixel_it_reports
             SET status = ?, processed_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status IN (${previousStatuses.map(() => '?').join(', ')})`,
            [status, reportId, ...previousStatuses]
        );
        if (!result.affectedRows) {
            await connection.rollback();
            return false;
        }
        if (actorLogin && actor.startsWith('github:')) {
            await rememberIdentity(actor.slice(7), actorLogin, connection);
        }
        // Persist the decision and its audit event together.
        await connection.execute('INSERT INTO pixel_it_moderation_audit (report_id, action, actor) VALUES (?, ?, ?)', [
            reportId,
            action,
            actor,
        ]);
        await connection.commit();
        return true;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function listModerators() {
    const [rows] = await pool.query(`
        SELECT m.github_id, n.github_login, m.created_by, m.created_at
        FROM pixel_it_moderators m
        LEFT JOIN pixel_it_github_names n ON n.actor = CONCAT('github:', m.github_id)
        ORDER BY m.created_at DESC
        LIMIT 100
    `);
    return rows;
}

async function isModerator(id) {
    const [rows] = await pool.execute(`
        SELECT github_id FROM pixel_it_moderators WHERE github_id = ?
    `, [id]);
    return rows.length > 0;
}

async function rememberIdentity(id, login, connection = pool) {
    await connection.execute(`
        INSERT INTO pixel_it_github_names (actor, github_login)
        VALUES (?, ?)
        ON DUPLICATE KEY UPDATE github_login = VALUES(github_login)
    `, [`github:${id}`, login]);
}

async function setModerator(id, enabled, actor, login = null, actorLogin = null) {
    const connection = await pool.getConnection();
    let locked = false;
    let transaction = false;
    try {
        const [locks] = await connection.query("SELECT GET_LOCK('pixelit_moderators', 5) AS acquired");
        locked = Number(locks[0].acquired) === 1;
        if (!locked) {
            throw new Error('Moderator directory busy');
        }
        await connection.beginTransaction();
        transaction = true;
        const [existing] = await connection.execute(`
            SELECT m.github_id, n.github_login
            FROM pixel_it_moderators m
            LEFT JOIN pixel_it_github_names n ON n.actor = CONCAT('github:', m.github_id)
            WHERE m.github_id = ?
            FOR UPDATE
        `, [id]);
        const changed = enabled ? existing.length === 0 : existing.length > 0;
        if (enabled && changed) {
            const [counts] = await connection.query('SELECT COUNT(*) AS count FROM pixel_it_moderators');
            if (Number(counts[0].count) >= 100) {
                await connection.rollback();
                transaction = false;
                return false;
            }
            await connection.execute(`
                INSERT INTO pixel_it_moderators (github_id, created_by)
                VALUES (?, ?)
            `, [id, actor]);
        } else if (!enabled) {
            await connection.execute(`
                DELETE FROM pixel_it_telegram WHERE github_id = ?
            `, [id]);
            await connection.execute(`
                DELETE FROM pixel_it_moderators WHERE github_id = ?
            `, [id]);
        }
        if (login) {
            await rememberIdentity(id, login, connection);
        }
        if (changed) {
            const [audit] = await connection.execute(`
                INSERT INTO pixel_it_admin_audit (action, actor, actor_login, target_id, target_login)
                VALUES (?, ?, ?, ?, ?)
            `, [enabled ? 'moderator_added' : 'moderator_removed', actor, actorLogin, id, login || existing[0]?.github_login || null]);
            await insertActivity(connection, {
                action: enabled ? 'moderator_added' : 'moderator_removed',
                actor, actorLogin, targetId: id, targetLogin: login || existing[0]?.github_login,
                outcome: 'success', legacyId: audit.insertId,
            });
        }
        await connection.commit();
        transaction = false;
        return true;
    } catch (error) {
        if (transaction) {
            await connection.rollback();
        }
        throw error;
    } finally {
        try {
            if (locked) {
                await connection.query("SELECT RELEASE_LOCK('pixelit_moderators')");
            }
        } finally {
            connection.release();
        }
    }
}

async function listModerationAudit(before) {
    const [rows] = await pool.execute(`
        SELECT a.id, a.report_id, r.icon_id, a.action, a.actor,
               n.github_login AS actor_login, a.created_at
        FROM pixel_it_moderation_audit a
        LEFT JOIN pixel_it_reports r ON r.id = a.report_id
        LEFT JOIN pixel_it_github_names n ON n.actor = a.actor
        WHERE a.id < ?
        ORDER BY a.id DESC
        LIMIT 50
    `, [before]);
    return rows;
}

async function listModerationHistory(scope, cursor) {
    const sources = [];
    const parameters = [];
    // The two tables have independent IDs. For equal seconds, icons precede flows.
    function beforeEvent(type) {
        if (!cursor) {
            return '';
        }
        parameters.push(cursor.seconds);
        if (type !== cursor.type) {
            return type === 'flow' ? 'WHERE a.created_at <= FROM_UNIXTIME(?)'
                : 'WHERE a.created_at < FROM_UNIXTIME(?)';
        }
        parameters.push(cursor.seconds, cursor.id);
        return `WHERE a.created_at < FROM_UNIXTIME(?)
               OR (a.created_at = FROM_UNIXTIME(?) AND a.id < CAST(? AS UNSIGNED))`;
    }

    if (scope !== 'flows') {
        sources.push(`
            SELECT 'icon' AS type, a.id, a.created_at, a.actor, a.action, a.report_id, NULL AS flow_id
            FROM pixel_it_moderation_audit a
            ${beforeEvent('icon')}
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT 51
        `);
    }
    if (scope !== 'icons') {
        sources.push(`
            SELECT 'flow' AS type, a.id, a.created_at, a.actor, a.decision AS action, NULL AS report_id, a.flow_id
            FROM pixel_it_flow_audit a
            ${beforeEvent('flow')}
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT 51
        `);
    }
    const history = sources.length === 1 ? sources[0] : sources.map(sql => '(' + sql + ')').join(' UNION ALL ');
    const [rows] = await pool.execute(`
        SELECT h.type, CAST(h.id AS CHAR) AS id, h.created_at, UNIX_TIMESTAMP(h.created_at) AS seconds,
               h.actor, n.github_login AS actor_login, h.action, h.report_id, r.icon_id, h.flow_id
        FROM (${history}) h
        LEFT JOIN pixel_it_reports r ON r.id = h.report_id
        LEFT JOIN pixel_it_github_names n ON n.actor = h.actor
        ORDER BY h.created_at DESC, h.type DESC, h.id DESC
        LIMIT 51
    `, parameters);
    const last = rows[49];
    const next = rows.length > 50 ? [last.seconds, last.type, last.id].join('.') : null;
    return { entries: rows.slice(0, 50).map(({ seconds, ...entry }) => entry), next };
}

async function listAdminAudit(before) {
    return listActivity(before);
}

module.exports = {
    telegram: require('./telegramRepo')(pool),
    report,
    preview,
    previews,
    list,
    reportCounts,
    decide,
    listModerators,
    isModerator,
    setModerator,
    rememberIdentity,
    listModerationAudit,
    listModerationHistory,
    listAdminAudit,
};
