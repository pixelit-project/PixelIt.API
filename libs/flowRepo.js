const mysql = require('mysql2/promise');
const enqueueModerationNotification = require('./moderationNotifications');

const pool = mysql.createPool({
    host: process.env.MYSQL_HOST,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    connectionLimit: 3,
});

const sorts = new Map([
    ['name-asc', 'f.name ASC, f.id DESC'],
    ['name-desc', 'f.name DESC, f.id DESC'],
    ['id-asc', 'f.id ASC'],
    ['rating-asc', 'average ASC, votes ASC, f.id DESC'],
    ['rating-desc', 'average DESC, votes DESC, f.id DESC'],
]);

const typeFilters = new Map([
    ['universal', 'AND f.recipe IS NULL'],
    ['node-red', `AND f.recipe IS NOT NULL AND (JSON_EXTRACT(f.recipe, '$.platform') IS NULL OR JSON_UNQUOTE(JSON_EXTRACT(f.recipe, '$.platform')) = 'node-red')`],
    ['home-assistant', `AND JSON_UNQUOTE(JSON_EXTRACT(f.recipe, '$.platform')) = 'home-assistant'`],
]);

async function list({ search, motion, sort, offset, uuid, type, complete }) {
    const [rows] = await pool.execute(
        `SELECT f.id, f.name, f.description, f.author, f.screen, f.duration, JSON_REMOVE(f.recipe, '$.source') AS recipe, f.animated, f.created_at AS createdAt,
                COALESCE(r.average, 0) AS average, COALESCE(r.votes, 0) AS votes,
                own.stars AS myRating
         FROM pixel_it_flows f
         LEFT JOIN (
             SELECT flow_id, AVG(stars) AS average, COUNT(*) AS votes
             FROM pixel_it_flow_ratings GROUP BY flow_id
         ) r ON r.flow_id = f.id
         LEFT JOIN pixel_it_flow_ratings own ON own.flow_id = f.id AND own.voter_uuid = UNHEX(?)
         WHERE f.status = 'published'
           AND (INSTR(f.name, ?) > 0 OR CAST(f.id AS CHAR) = ? OR ? = '')
           AND (? IS NULL OR f.animated = ?)
           AND (? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(f.recipe, '$.kind')), '') <> 'complete')
           ${typeFilters.get(type) || ''}
         ORDER BY ${sorts.get(sort) || 'f.id DESC'}
         LIMIT 13 OFFSET ?`,
        [uuid, search, search.replace(/^#/, ''), search, motion, motion, Boolean(complete), offset]
    );
    const flows = rows.slice(0, 12).map(row => {
        if (!row.recipe?.previewScreen) return row;
        const { previewScreen, ...recipe } = row.recipe;
        return { ...row, previewScreen, recipe: Object.keys(recipe).length ? recipe : null };
    });
    return { flows, more: rows.length > 12 };
}

async function completeExport(id) {
    const [[row]] = await pool.execute(
        `SELECT recipe FROM pixel_it_flows
         WHERE id = ? AND status = 'published' AND JSON_UNQUOTE(JSON_EXTRACT(recipe, '$.kind')) = 'complete'`,
        [id]
    );
    return row?.recipe ?? null;
}

async function recordFlowDownload(id) {
    await pool.execute(`
        INSERT INTO pixel_it_flow_downloads (day, flow_id, request_count)
        VALUES (UTC_DATE(), ?, 1)
        ON DUPLICATE KEY UPDATE request_count = request_count + 1
    `, [id]);
}

async function submit({ name, description, author, screen, animated, duration, recipe, previewScreen }) {
    const storedRecipe = previewScreen ? { ...recipe, previewScreen } : recipe;
    const [result] = await pool.execute(
        `INSERT INTO pixel_it_flows (name, description, author, screen, animated, duration, recipe, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'published')`,
        [name, description, author, JSON.stringify(screen), animated, duration, storedRecipe ? JSON.stringify(storedRecipe) : null]
    );
    return result.insertId;
}

async function inTransaction(operation) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const result = await operation(connection);
        await connection.commit();
        return result;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

function withPublishedFlow(id, operation) {
    return inTransaction(async connection => {
        const [rows] = await connection.execute(
            "SELECT id FROM pixel_it_flows WHERE id = ? AND status = 'published' FOR UPDATE", [id]
        );
        return rows.length ? operation(connection) : null;
    });
}

async function rate(id, uuid, stars) {
    return withPublishedFlow(id, async connection => {
        await connection.execute(
            `INSERT INTO pixel_it_flow_ratings (flow_id, voter_uuid, stars) VALUES (?, UNHEX(?), ?)
             ON DUPLICATE KEY UPDATE stars = ?`, [id, uuid, stars, stars]
        );
        await connection.execute(`
            INSERT INTO pixel_it_flow_rating_submissions (day, submission_count)
            VALUES (UTC_DATE(), 1)
            ON DUPLICATE KEY UPDATE submission_count = submission_count + 1
        `);
        const [[rating]] = await connection.execute(
            'SELECT AVG(stars) AS average, COUNT(*) AS votes FROM pixel_it_flow_ratings WHERE flow_id = ?', [id]
        );
        return { ...rating, myRating: stars };
    });
}

async function report(id, reason) {
    return withPublishedFlow(id, async connection => {
        const [inserted] = await connection.execute(
            `INSERT INTO pixel_it_flow_reports (flow_id, reason)
             SELECT ?, ? WHERE NOT EXISTS (
                 SELECT 1 FROM pixel_it_flow_reports WHERE flow_id = ?
             )`,
            [id, reason, id]
        );
        if (inserted.affectedRows > 0) await enqueueModerationNotification(connection);
        return true;
    });
}

async function reviewCounts() {
    const [[row]] = await pool.query(`
        SELECT COUNT(*) AS total,
               COALESCE(SUM(status = 'pending'), 0) AS pending,
               COALESCE(SUM(status = 'published'), 0) AS published,
               COALESCE(SUM(status = 'blocked'), 0) AS blocked,
               COALESCE(SUM(status = 'rejected'), 0) AS rejected,
               (SELECT COUNT(*) FROM pixel_it_flow_reports r
                JOIN pixel_it_flows f ON f.id = r.flow_id
                WHERE f.status = 'published') AS reported
        FROM pixel_it_flows
    `);
    return Object.fromEntries(
        ['total', 'pending', 'published', 'blocked', 'rejected', 'reported'].map((key) => [key, Number(row[key])])
    );
}

async function reviewQueue(hidden, after) {
    const [rows] = await pool.execute(
        `SELECT f.id, f.name, f.description, f.author, f.screen, f.duration, f.recipe, f.status, r.reason
         FROM pixel_it_flows f LEFT JOIN pixel_it_flow_reports r ON r.flow_id = f.id
         WHERE f.id > ? AND ((? = 1 AND f.status = 'blocked') OR
            (? = 0 AND (f.status = 'pending' OR r.flow_id IS NOT NULL)))
         ORDER BY f.id LIMIT 51`, [after, hidden, hidden]
    );
    return { flows: rows.slice(0, 50), more: rows.length > 50 };
}

const decisions = new Map([
    ['publish', { from: 'pending', to: 'published' }],
    ['reject', { from: 'pending', to: 'rejected' }],
    ['dismiss', { from: 'published', to: 'published' }],
    ['block', { from: 'published', to: 'blocked' }],
    ['restore', { from: 'blocked', to: 'published' }],
]);

async function review(id, decision, actor) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [rows] = await connection.execute(
            'SELECT status, recipe FROM pixel_it_flows WHERE id = ? FOR UPDATE', [id]
        );
        const status = decisions.get(decision);
        const recipe = rows[0]?.recipe;
        const incomplete = recipe?.platform === 'home-assistant' && !['automation', 'action', 'complete'].includes(recipe.kind);
        if (!status || rows[0]?.status !== status.from || (status.to === 'published' && status.from !== 'published' && incomplete)) {
            await connection.rollback();
            return false;
        }
        const [removed] = await connection.execute('DELETE FROM pixel_it_flow_reports WHERE flow_id = ?', [id]);
        if (['dismiss', 'block'].includes(decision) && !removed.affectedRows) {
            await connection.rollback();
            return false;
        }
        if (status.from !== status.to) {
            await connection.execute('UPDATE pixel_it_flows SET status = ? WHERE id = ?', [status.to, id]);
        }
        await connection.execute(
            'INSERT INTO pixel_it_flow_audit (flow_id, decision, actor) VALUES (?, ?, ?)',
            [id, decision, actor]
        );
        await connection.commit();
        return true;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

module.exports = { list, completeExport, recordFlowDownload, submit, rate, report, reviewCounts, reviewQueue, review };
