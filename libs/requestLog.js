const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const log = require('./logger');
const { getIPFromRequest } = require('./tools');

function requestContext(req) {
    // Use Express route templates to avoid logging URL parameters or query data.
    const route = req.route?.path;
    return {
        requestId: req.requestId,
        method: req.method,
        route: Array.isArray(route) ? route.join(' | ') : route ?? '(unmatched)',
        sourceIP: getIPFromRequest(req),
    };
}

function logRequest(req, res, next) {
    const started = performance.now();
    req.requestId = randomUUID();
    res.setHeader('X-Request-ID', req.requestId);
    res.once('close', () => {
        const completed = res.writableFinished;
        const status = res.headersSent ? res.statusCode : null;
        const contentLength = res.headersSent ? res.getHeader('Content-Length') : undefined;
        const properties = {
            ...requestContext(req),
            status,
            durationMs: Math.round(performance.now() - started),
            outcome: completed ? 'completed' : 'aborted',
            contentLengthBytes: contentLength === undefined ? null : Number(contentLength),
        };
        const message = 'HTTP {method} {route}: {outcome}, status {status}, {durationMs} ms, content-length {contentLengthBytes} bytes, request {requestId}';
        if (completed && status < 400) {
            log.info(message, properties);
        } else {
            log.warn(message, properties);
        }
    });
    next();
}

function logRequestError(error, req, status) {
    const errorCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
        ? error.code
        : 'UNKNOWN';
    log.error('HTTP {method} {route}: error {errorCode}, status {status}, request {requestId}', {
        ...requestContext(req),
        status,
        errorCode,
    });
}

module.exports = { logRequest, logRequestError };
