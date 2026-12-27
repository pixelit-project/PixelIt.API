'use strict';

const getElement = (id) => document.getElementById(id);
const statusLabels = {
    pending: 'Pending',
    approved: 'Hidden',
    blocked: 'Blocked',
    rejected: 'Rejected',
};
let reports = [];
let reportCounts = {};
let beforeReportId;
let statusFilter = 'pending';
let isLoading = false;
let isSaving = false;
let currentView = 'reports';
let statisticsLoading = false;
let sessionGeneration = 0;
const iconPreviews = new Map();
const previewRequests = new Map();
const queuedPreviews = new Map();
let loadingPreviews = false;

async function loadQueuedPreviews() {
    if (loadingPreviews) {
        return;
    }
    loadingPreviews = true;
    while (queuedPreviews.size) {
        const batch = [...queuedPreviews.entries()].slice(0, 8);
        const ids = batch.map(([id]) => id);
        for (const id of ids) {
            queuedPreviews.delete(id);
        }
        try {
            const icons = await requestAdmin('icons?ids=' + ids.join(','));
            const byId = new Map(icons.map((icon) => [String(icon.id), icon]));
            for (const [id, { resolve }] of batch) {
                const icon = byId.get(String(id)) ?? null;
                if (iconPreviews.size >= 50) {
                    iconPreviews.delete(iconPreviews.keys().next().value);
                }
                iconPreviews.set(id, icon);
                resolve(icon);
            }
        } catch (error) {
            for (const [, { reject }] of batch) {
                reject(error);
            }
        }
    }
    loadingPreviews = false;
}

function loadIconPreview(id) {
    if (!previewRequests.has(id)) {
        const request = new Promise((resolve, reject) => {
            queuedPreviews.set(id, { resolve, reject });
        });
        previewRequests.set(id, request.finally(() => previewRequests.delete(id)));
        queueMicrotask(loadQueuedPreviews);
    }
    return previewRequests.get(id);
}
const previewObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
        if (entry.isIntersecting && entry.target.isConnected) {
            previewObserver.unobserve(entry.target);
            entry.target.click();
        }
    }
});
const animationDrawers = new WeakMap();
const visibleAnimations = new Set();
const animationObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
        if (entry.isIntersecting && entry.target.isConnected) {
            visibleAnimations.add(entry.target);
        } else {
            visibleAnimations.delete(entry.target);
        }
    }
});
setInterval(() => {
    if (document.hidden) {
        return;
    }
    const dialog = getElement('preview-dialog');
    for (const canvas of visibleAnimations) {
        if (!dialog.open || dialog.contains(canvas)) {
            animationDrawers.get(canvas)();
        }
    }
}, 250);

function showMessage(text, error = false) {
    getElement('message').textContent = text;
    getElement('message').hidden = !text;
    getElement('message').classList.toggle('error', error);
}

function showLogin() {
    sessionGeneration++;
    window.location.replace('/admin/');
}

async function requestAdmin(path, body) {
    const response = await fetch('/api/admin/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        ...(body === undefined
            ? {}
            : {
                  body: JSON.stringify(body),
              }),
    });
    if (!response.ok) {
        if (response.status === 401) {
            showLogin();
        }
        const texts = {
            400: 'Invalid input. Please check the GitHub username or request.',
            404: 'GitHub account not found.',
            401: 'Please sign in. Your session may have expired.',
            403: 'You do not have permission for this action, or the request origin is not allowed.',
            409: path.startsWith('moderators')
                ? 'You can add up to 100 moderators.'
                : 'This report has already been processed. Please refresh the page.',
            429: 'Too many requests. Please try again later.',
            503: 'The service is temporarily unavailable. Please try again later.',
        };
        throw new Error(texts[response.status] || 'The request failed. Please try again.');
    }
    return response.status === 204 ? null : response.json();
}

function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) {
        element.className = className;
    }
    if (text !== undefined) {
        element.textContent = text;
    }
    return element;
}

function formatDate(value) {
    if (!value) {
        return '–';
    }
    const parsedDate = new Date(value);
    return Number.isNaN(parsedDate.valueOf())
        ? String(value)
        : new Intl.DateTimeFormat('en-GB', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
          }).format(parsedDate);
}

function createIconCanvas(icon) {
    if (
        !Number.isInteger(icon.sizeX) ||
        !Number.isInteger(icon.sizeY) ||
        icon.sizeX < 1 ||
        icon.sizeY < 1 ||
        icon.sizeX > 256 ||
        icon.sizeY > 256 ||
        typeof icon.pixels !== 'string'
    ) {
        throw new Error('Preview unavailable.');
    }
    const source = icon.pixels.trim().replace(/,$/, '');
    const frames = JSON.parse('[' + source + ']');
    if (
        !frames.length ||
        frames.some((pixels) =>
            !Array.isArray(pixels) ||
            pixels.length !== icon.sizeX * icon.sizeY ||
            pixels.some((value) => !Number.isInteger(value) || value < 0 || value > 65535)
        )
    ) {
        throw new Error('Preview unavailable.');
    }
    const canvasElement = document.createElement('canvas');
    canvasElement.width = icon.sizeX;
    canvasElement.height = icon.sizeY;
    canvasElement.setAttribute('role', 'img');
    canvasElement.setAttribute('aria-label', 'Icon preview');
    const context = canvasElement.getContext('2d');
    const image = context.createImageData(canvasElement.width, canvasElement.height);
    let frameIndex = 0;
    function drawFrame() {
        frames[frameIndex].forEach((value, index) => {
            image.data[index * 4] = Math.round((((value >> 11) & 31) * 255) / 31);
            image.data[index * 4 + 1] = Math.round((((value >> 5) & 63) * 255) / 63);
            image.data[index * 4 + 2] = Math.round(((value & 31) * 255) / 31);
            image.data[index * 4 + 3] = 255;
        });
        context.putImageData(image, 0, 0);
        frameIndex = (frameIndex + 1) % frames.length;
    }
    drawFrame();
    if (icon.animated && frames.length > 1) {
        animationDrawers.set(canvasElement, drawFrame);
        animationObserver.observe(canvasElement);
    }
    return canvasElement;
}

function stopPreviewAnimations(container) {
    for (const canvas of container.querySelectorAll('canvas')) {
        animationObserver.unobserve(canvas);
        visibleAnimations.delete(canvas);
    }
}

getElement('preview-dialog').addEventListener('close', () => {
    const preview = getElement('large-preview');
    stopPreviewAnimations(preview);
    preview.replaceChildren();
});

function confirmAction(report, action) {
    const options = {
        approve: [
            'Hide this icon?',
            '“' +
                (report.name || 'Icon #' + report.icon_id) +
                '” will be hidden from the public gallery. You can restore it later.',
            'Hide',
        ],
        block: [
            'Block this icon?',
            'The icon will become unavailable through the public API.',
            'Block',
        ],
        unblock: [
            'Unblock this icon?',
            'Direct access will be restored. The icon will stay hidden from the gallery.',
            'Unblock',
        ],
        reject: [
            'Reject this report?',
            'The icon will remain visible in the gallery. The report will be marked as rejected.',
            'Reject report',
        ],
        restore: [
            'Restore this icon?',
            'The icon will be visible in the public gallery again.',
            'Restore',
        ],
    };
    return confirmDialog(...options[action]);
}

function confirmDialog(title, text, label) {
    getElement('confirm-title').textContent = title;
    getElement('confirm-text').textContent = text;
    getElement('confirm-action').textContent = label;
    const dialog = getElement('confirm-dialog');
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise((resolve) =>
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), {
            once: true,
        })
    );
}

async function submitDecision(report, action) {
    if (isSaving || !(await confirmAction(report, action)) || isSaving) {
        return;
    }
    isSaving = true;
    renderReports();
    try {
        await requestAdmin('reports/' + report.id + '/' + action, {});
        const decisions = {
            approve: ['approved', 'Icon hidden from the gallery.'],
            reject: ['rejected', 'Report rejected.'],
            restore: ['rejected', 'Icon restored to the gallery.'],
            block: ['blocked', 'Icon blocked from the public API.'],
            unblock: ['approved', 'Icon unblocked. It is still hidden from the gallery.'],
        };
        const [status, message] = decisions[action];
        reportCounts[report.status]--;
        reportCounts[status]++;
        report.status = status;
        report.processed_at = new Date().toISOString();
        showMessage(message);
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        isSaving = false;
        renderReports();
    }
}

function createPreviewButton(icon, report) {
    const button = createElement('button', 'preview-open');
    button.setAttribute('aria-label', 'Large preview for ' + (report.name || report.icon_id));
    button.append(createIconCanvas(icon));
    button.onclick = () => {
        getElement('preview-title').textContent = (report.name || 'Icon') + ' · #' + report.icon_id;
        getElement('large-preview').replaceChildren(createIconCanvas(icon));
        getElement('preview-dialog').showModal();
    };
    return button;
}

function createReportCard(report) {
    const article = createElement('article', 'report');
    const preview = createElement('div', 'preview');
    if (iconPreviews.has(report.icon_id)) {
        try {
            preview.append(createPreviewButton(iconPreviews.get(report.icon_id), report));
        } catch {
            preview.textContent = 'No preview';
        }
    } else if (!report.name) {
        preview.textContent = 'No preview';
    } else {
        const button = createElement('button', 'preview-load', 'Load preview');
        button.onclick = async () => {
            previewObserver.unobserve(button);
            button.disabled = true;
            button.textContent = 'Loading…';
            try {
                const icon = await loadIconPreview(report.icon_id);
                if (preview.isConnected) {
                    if (icon) {
                        preview.replaceChildren(createPreviewButton(icon, report));
                    } else {
                        preview.textContent = 'No preview';
                    }
                }
            } catch (error) {
                button.disabled = false;
                button.textContent = 'Retry preview';
                button.title = error.message;
            }
        };
        preview.append(button);
        previewObserver.observe(button);
    }
    article.append(preview);
    const body = createElement('div', 'report-body');
    body.append(
        createElement('h3', '', report.name || 'Icon unavailable'),
        createElement('p', 'report-id', 'ICON #' + report.icon_id + '  /  REPORT #' + report.id),
        createElement('p', 'reason', report.reason)
    );
    const bottom = createElement('div', 'report-bottom');
    bottom.append(createElement('span', '', 'Received · ' + formatDate(report.created_at)));
    body.append(bottom);
    const details = createElement('details', 'report-details');
    details.append(createElement('summary', '', 'Show details'));
    details.append(
        createElement(
            'p',
            '',
            'Processed: ' +
                formatDate(report.processed_at) +
                '\nIcon ID: ' +
                report.icon_id +
                ' · Report ID: ' +
                report.id
        )
    );
    body.append(details);
    article.append(body);
    const right = createElement('div', 'report-right');
    const badge = createElement('span', 'badge ' + report.status);
    badge.append(
        createElement('i', 'dot ' + report.status),
        document.createTextNode(statusLabels[report.status] || report.status)
    );
    right.append(badge);
    const actions = createElement('div', 'actions');
    const available =
        report.status === 'pending'
            ? [
                  ['reject', 'Reject', 'secondary'],
                  ['approve', 'Hide', 'secondary'],
                  ['block', 'Block', 'danger'],
              ]
            : report.status === 'approved'
            ? [['restore', 'Restore', 'secondary'], ['block', 'Block', 'danger']]
            : report.status === 'blocked'
            ? [['unblock', 'Unblock', 'secondary']]
            : [];
    for (const [action, label, style] of available) {
        const button = createElement('button', style, label);
        button.disabled = isSaving;
        button.onclick = () => submitDecision(report, action);
        actions.append(button);
    }
    right.append(actions);
    article.append(right);
    return article;
}

function renderReports() {
    for (const status of ['all', 'pending', 'approved', 'blocked', 'rejected']) {
        getElement('count-' + status).textContent = reportCounts[status] ?? 0;
    }
    const search = getElement('search').value.trim().toLocaleLowerCase('en');
    const selected = reports
        .filter(
            (report) =>
                (statusFilter === 'all' || report.status === statusFilter) &&
                [report.name, report.icon_id, report.reason, report.id].some((value) =>
                    String(value ?? '')
                        .toLocaleLowerCase('en')
                        .includes(search)
                )
        )
        .sort((leftReport, rightReport) =>
            getElement('sort').value === 'old' ? leftReport.id - rightReport.id : rightReport.id - leftReport.id
        );
    previewObserver.disconnect();
    const container = getElement('reports');
    stopPreviewAnimations(container);
    container.replaceChildren(...selected.map(createReportCard));
    getElement('empty').hidden = selected.length > 0;
    getElement('result-count').textContent = selected.length + ' ' + (selected.length === 1 ? 'Report' : 'Reports');
    for (const button of document.querySelectorAll('[data-filter]')) {
        button.setAttribute('aria-pressed', String(button.dataset.filter === statusFilter));
    }
}

async function loadReports(reset = true) {
    if (isLoading || isSaving) {
        return;
    }
    isLoading = true;
    getElement('refresh').disabled = true;
    getElement('more').disabled = true;
    getElement('reports').setAttribute('aria-busy', 'true');
    try {
        const cursor = !reset && beforeReportId ? '&before=' + beforeReportId : '';
        const { reports: result, counts } = await requestAdmin('reports?includeCounts=1' + cursor);
        reportCounts = counts;
        reports = reset ? result : [...new Map([...reports, ...result].map((report) => [report.id, report])).values()];
        beforeReportId = result.at(-1)?.id;
        getElement('more').hidden = result.length < 50;
        getElement('panel').hidden = false;
        getElement('refresh').hidden = false;
        getElement('reports-tab').disabled = false;
        getElement('statistics-tab').disabled = false;
        showView(currentView);
        showMessage('');
        renderReports();
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        isLoading = false;
        getElement('refresh').disabled = false;
        getElement('more').disabled = false;
        getElement('reports').removeAttribute('aria-busy');
    }
}


async function logout() {
    try {
        await requestAdmin('logout', {});
        showLogin();
        showMessage('You have signed out.');
    } catch (error) {
        showMessage(error.message, true);
    }
}
function clearStatistics() {
    for (const id of ['24h', '7d', '30d', 'total']) {
        getElement('telemetry-' + id).textContent = '–';
    }
    for (const group of ['versions', 'hardware', 'matrices']) {
        getElement('telemetry-' + group).replaceChildren();
    }
    getElement('statistics-updated').textContent = 'Not loaded yet';
}

function renderDistribution(id, entries, total, unit = 'devices') {
    const container = getElement(id);
    container.replaceChildren();
    if (!entries.length) {
        container.append(createElement('p', 'distribution-empty', 'No telemetry data for this period.'));
        return;
    }
    const formatter = new Intl.NumberFormat('en-GB');
    for (const entry of entries) {
        const row = createElement('div', 'distribution-row');
        const heading = createElement('div', 'distribution-heading');
        const count = Number(entry.count);
        const percentage = total > 0 ? Math.min(100, (count / total) * 100) : 0;
        heading.append(
            createElement('span', '', entry.label),
            createElement('strong', '', formatter.format(count) + ' · ' + Math.round(percentage) + ' %')
        );
        const meter = createElement('meter');
        meter.min = 0;
        meter.max = 100;
        meter.value = percentage;
        meter.setAttribute('aria-label', entry.label + ': ' + formatter.format(count) + ' ' + unit);
        row.append(heading, meter);
        container.append(row);
    }
}

let iconDownloadRequest = 0;

function renderDailyTrend(prefix, daily, unit) {
    const formatter = new Intl.NumberFormat('en-GB');
    const peak = Math.max(...daily.map(({ count }) => count));
    const chart = getElement(prefix + '-chart');
    const currentValue = getElement(prefix + '-chart-value');
    let selectedBar;

    function selectDay(bar, label, count) {
        selectedBar?.setAttribute('aria-pressed', 'false');
        bar.setAttribute('aria-pressed', 'true');
        selectedBar = bar;
        const formattedCount = formatter.format(count);
        currentValue.textContent = label + ' · ' + formattedCount + ' ' + unit + (count === 1 ? '' : 's');
    }

    const columns = daily.toReversed().map(({ label, count }) => {
        const column = createElement('button', 'icon-trend-column');
        column.type = 'button';
        column.setAttribute('aria-label', label + ' · ' + formatter.format(count));
        column.setAttribute('aria-pressed', 'false');
        const bar = createElement('span', 'icon-trend-bar');
        bar.style.height = (peak ? count * 100 / peak : 0) + '%';
        column.append(bar);
        column.onclick = () => selectDay(column, label, count);
        return column;
    });
    chart.replaceChildren(...columns);
    getElement(prefix + '-start').textContent = daily.at(-1).label;
    getElement(prefix + '-end').textContent = daily[0].label;
    selectDay(columns.at(-1), daily[0].label, daily[0].count);
}

function fillDailyCounts({ days, through, daily }) {
    const counts = new Map(daily.map(({ day, count }) => [day, count]));
    const today = new Date(through + 'T00:00:00Z');
    return Array.from({ length: days }, (_, index) => {
        const date = new Date(today);
        date.setUTCDate(date.getUTCDate() - index);
        const day = date.toISOString().slice(0, 10);
        return { label: day, count: counts.get(day) ?? 0 };
    });
}

function renderDownloadCounts(containerId, rows) {
    const container = getElement(containerId);
    if (!rows.length) {
        container.replaceChildren(createElement('p', '', 'No downloads recorded.'));
        return;
    }
    const formatter = new Intl.NumberFormat('en-GB');
    const maxCount = Math.max(...rows.map(({ count }) => count));
    container.replaceChildren(...rows.map(({ label, count }) => {
        const row = createElement('div', 'distribution-row');
        const heading = createElement('div', 'distribution-heading');
        heading.append(createElement('span', '', label), createElement('strong', '', formatter.format(count)));
        const meter = createElement('meter');
        meter.max = maxCount || 1;
        meter.value = count;
        meter.setAttribute('aria-label', label + ' · ' + formatter.format(count) + ' downloads');
        row.append(heading, meter);
        return row;
    }));
}

async function loadDownloads(flows = false) {
    getElement('icon-download-heading').textContent = flows ? 'Flow downloads' : 'Icon downloads';
    getElement('download-description').textContent = flows
        ? 'Successful complete flow exports since tracking began · UTC'
        : 'Successful API downloads by icon ID · UTC';
    getElement('download-top-heading').textContent = flows ? 'Top 20 flows' : 'Top 20 icons';
    getElement('icon-download-days').setAttribute('aria-label', flows ? 'Flow download period' : 'Icon download period');
    const request = ++iconDownloadRequest;
    const days = getElement('icon-download-days').value;
    const message = getElement('icon-download-message');
    const results = getElement('icon-download-results');
    message.textContent = flows ? 'Loading flow downloads…' : 'Loading icon downloads…';
    message.hidden = false;
    results.hidden = true;
    try {
        const data = await requestAdmin((flows ? 'statistics/flows?days=' : 'statistics/icons?days=') + days);
        if (request !== iconDownloadRequest) {
            return;
        }
        const daily = fillDailyCounts(data);
        const total = daily.reduce((sum, { count }) => sum + count, 0);
        const peak = daily.reduce((best, day) => day.count > best.count ? day : best);
        const formatter = new Intl.NumberFormat('en-GB');
        getElement('icon-download-total').textContent = formatter.format(total);
        getElement('icon-download-today').textContent = formatter.format(daily[0].count);
        getElement('icon-download-peak').textContent = formatter.format(peak.count);
        getElement('icon-download-peak-date').textContent = peak.count ? peak.label : '';
        renderDailyTrend('icon-download', daily, 'download');
        renderDownloadCounts('icon-download-daily', daily);
        renderDownloadCounts('icon-download-top', data.top.map(({ iconId, flowId, name, count }, index) => ({
            label: (index + 1) + '. ' + (name ? name + ' · #' : '#') + (flowId ?? iconId),
            count,
        })));
        results.hidden = false;
        message.hidden = true;
    } catch (error) {
        if (request === iconDownloadRequest) {
            message.textContent = error.message;
        }
    }
}

let iconRatingRequest = 0;

async function loadRatings(flows = false) {
    getElement('icon-rating-heading').textContent = flows ? 'Flow ratings' : 'Icon ratings';
    getElement('rating-description').textContent = flows
        ? 'Current votes across all flows, including hidden flows.'
        : 'Current votes across all icons, including hidden icons.';
    const request = ++iconRatingRequest;
    const generation = sessionGeneration;
    const message = getElement('icon-rating-message');
    const results = getElement('icon-rating-results');
    message.textContent = flows ? 'Loading flow ratings…' : 'Loading icon ratings…';
    message.hidden = false;
    results.hidden = true;
    try {
        const days = getElement('icon-rating-days').value;
        const data = await requestAdmin((flows ? 'statistics/flow-ratings?days=' : 'statistics/icon-ratings?days=') + days);
        if (request !== iconRatingRequest || generation !== sessionGeneration) {
            return;
        }
        const countFormat = new Intl.NumberFormat('en-GB');
        const ratingFormat = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });
        getElement('icon-rating-total').textContent = countFormat.format(data.total);
        getElement('icon-rating-average').textContent = data.average === null ? '–' : ratingFormat.format(data.average) + ' / 5';
        const daily = fillDailyCounts(data);
        const periodTotal = daily.reduce((sum, { count }) => sum + count, 0);
        getElement('icon-rating-period-total').textContent =
            countFormat.format(periodTotal) + (periodTotal === 1 ? ' submission' : ' submissions') +
            ' in the last ' + countFormat.format(data.days) + ' days';
        renderDailyTrend('icon-rating', daily, 'submission');
        renderDistribution('icon-rating-stars', data.stars.map(({ stars, count }) => ({
            label: stars === 1 ? '1 star' : stars + ' stars',
            count,
        })), data.total, 'votes');
        for (const ranking of ['mostRated', 'bestRated', 'worstRated']) {
            const rows = data[ranking].map(({ iconId, flowId, name, average, count }) => {
                const itemId = flowId ?? iconId;
                const row = createElement('li', '', name ? name + ' · #' + itemId : '#' + itemId);
                row.append(createElement('small', '', ratingFormat.format(average) + ' / 5 · ' +
                    countFormat.format(count) + (count === 1 ? ' vote' : ' votes')));
                return row;
            });
            getElement('icon-rating-' + ranking).replaceChildren(...rows);
        }
        results.hidden = false;
        message.hidden = true;
    } catch (error) {
        if (request === iconRatingRequest && generation === sessionGeneration) {
            message.textContent = error.message;
        }
    }
}

const statisticsTabs = [
    { id: 'devices', load: loadStatistics },
    { id: 'downloads', load: loadDownloads },
    { id: 'ratings', load: loadRatings },
    { id: 'flow-downloads', load: () => loadDownloads(true) },
    { id: 'flow-ratings', load: () => loadRatings(true) },
];
let activeStatisticsTab = statisticsTabs[0];

function selectStatisticsTab(selected, focus = false) {
    activeStatisticsTab = selected;
    const selectedButton = getElement('statistics-' + selected.id + '-tab');
    const selectedPanel = selectedButton.getAttribute('aria-controls');
    getElement(selectedPanel).setAttribute('aria-labelledby', selectedButton.id);
    for (const tab of statisticsTabs) {
        const button = getElement('statistics-' + tab.id + '-tab');
        const active = tab === selected;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
        const panel = button.getAttribute('aria-controls');
        getElement(panel).hidden = panel !== selectedPanel;
        if (active && focus) {
            button.focus();
        }
    }
    selected.load();
}

async function loadStatistics() {
    if (statisticsLoading) {
        return;
    }
    statisticsLoading = true;
    const generation = sessionGeneration;
    clearStatistics();
    getElement('statistics-message').textContent = 'Loading statistics…';
    getElement('statistics-message').hidden = false;
    getElement('statistics-devices').setAttribute('aria-busy', 'true');
    getElement('refresh').disabled = true;
    try {
        const statistics = await requestAdmin('statistics');
        if (generation !== sessionGeneration) {
            return;
        }
        const formatter = new Intl.NumberFormat('en-GB');
        getElement('telemetry-24h').textContent = formatter.format(statistics.active24h);
        getElement('telemetry-7d').textContent = formatter.format(statistics.active7d);
        getElement('telemetry-30d').textContent = formatter.format(statistics.active30d);
        getElement('telemetry-total').textContent = formatter.format(statistics.total);
        renderDistribution('telemetry-versions', statistics.versions, statistics.active30d);
        renderDistribution('telemetry-hardware', statistics.hardware, statistics.active30d);
        renderDistribution('telemetry-matrices', statistics.matrices, statistics.active30d);
        getElement('statistics-updated').textContent =
            'Updated: ' +
            formatDate(statistics.generatedAt) +
            ' · Last device report: ' +
            formatDate(statistics.lastSeen);
        getElement('statistics-message').hidden = true;
    } catch (error) {
        getElement('statistics-message').textContent = error.message;
    } finally {
        statisticsLoading = false;
        getElement('statistics-devices').removeAttribute('aria-busy');
        getElement('refresh').disabled = false;
    }
}

let flowQueueGeneration = 0;
let flowCursor = 0;
let flowQueueHidden = false;

function renderFlowCode(flow) {
    const isYaml = flow.recipe?.platform === 'home-assistant';
    const language = isYaml ? 'yaml' : 'json';
    const source = flow.recipe?.source ?? (isYaml
        ? flow.recipe.yaml
        : JSON.stringify({ screen: flow.screen, duration: flow.duration, ...(flow.recipe ? { recipe: flow.recipe } : {}) }, null, 2));
    const details = createElement('details', 'report-details');
    const summary = createElement('summary', '', isYaml ? 'Show Home Assistant YAML' : 'Show flow JSON');
    details.append(summary);
    details.addEventListener('toggle', () => {
        if (!details.open || details.querySelector('pre')) return;
        const pre = createElement('pre', 'flow-code');
        pre.tabIndex = 0;
        const code = createElement('code', 'language-' + language, source);
        pre.append(code);
        details.append(pre);
        if (window.Prism) window.Prism.highlightElement(code);
    });
    return details;
}

function renderFlowCard(flow) {
    const card = createElement('article', 'report flow-report');
    const body = createElement('div', 'report-body');
    const format = flow.recipe?.platform === 'home-assistant' ? 'Native Home Assistant'
        : flow.recipe ? 'Native Node-RED' : 'Universal screen';
    body.append(
        createElement('h3', '', flow.name),
        createElement('p', 'report-id', 'FLOW #' + flow.id + ' / ' + format),
        createElement('p', 'reason', flow.description),
        createElement('p', 'report-bottom', 'Submitted by ' + flow.author)
    );
    if (flow.reason) {
        const reason = createElement('p', 'reason flow-report-reason');
        reason.append(createElement('strong', '', 'Report reason'), document.createTextNode(flow.reason));
        body.append(reason);
    }
    const incomplete = flow.recipe?.platform === 'home-assistant' && !['automation', 'action', 'complete'].includes(flow.recipe.kind);
    if (incomplete) {
        body.append(createElement('p', 'reason', 'Incomplete automation. Resubmit the full YAML with triggers and actions to publish this flow.'));
    }
    body.append(renderFlowCode(flow));

    const status = {
        pending: { label: 'Pending approval', color: 'pending', actions: [['Publish', 'publish', 'primary'], ['Reject', 'reject', 'danger']] },
        published: { label: 'Reported', color: 'pending', actions: [['Dismiss report', 'dismiss', 'secondary'], ['Hide flow', 'block', 'danger']] },
        blocked: { label: 'Hidden', color: 'approved', actions: [['Restore flow', 'restore', 'secondary']] },
    }[flow.status];
    const right = createElement('div', 'report-right');
    const badge = createElement('span', 'badge ' + status.color);
    badge.append(createElement('i', 'dot ' + status.color), document.createTextNode(status.label));
    const actions = createElement('div', 'actions');
    for (const [label, decision, style] of status.actions) {
        if (incomplete && ['publish', 'restore'].includes(decision)) continue;
        const button = createElement('button', style, label);
        button.onclick = async () => {
            for (const control of actions.children) control.disabled = true;
            showMessage('');
            try {
                await requestAdmin(`flows/${flow.id}/${decision}`, {});
                await loadFlowQueue();
            } catch (error) {
                showMessage(error.message, true);
                for (const control of actions.children) control.disabled = false;
            }
        };
        actions.append(button);
    }
    right.append(badge, actions);
    card.append(body, right);
    return card;
}

async function loadFlowQueue(append = false) {
    const queue = getElement('flow-queue');
    const more = getElement('more-flows');
    const empty = getElement('flow-empty');
    const count = getElement('flow-result-count');
    const generation = ++flowQueueGeneration;
    const oldHasMore = !more.hidden;
    if (!append) {
        flowCursor = 0;
        queue.replaceChildren();
        empty.hidden = true;
    }
    count.textContent = 'Loading flows…';
    queue.setAttribute('aria-busy', 'true');
    more.disabled = true;
    try {
        const { flows, more: hasMore, counts } = await requestAdmin(
            `flows?after=${flowCursor}&hidden=${Number(flowQueueHidden)}` + (append ? '' : '&includeCounts=1')
        );
        if (generation !== flowQueueGeneration) return;
        if (!append) {
            for (const key of ['total', 'pending', 'published', 'blocked', 'rejected', 'reported']) {
                getElement('flow-count-' + key).textContent = counts?.[key]?.toLocaleString('en') ?? '—';
            }
        }
        queue.append(...flows.map(renderFlowCard));
        flowCursor = flows[flows.length - 1]?.id ?? flowCursor;
        count.textContent = queue.children.length + (hasMore ? ' flows loaded · More available' : queue.children.length === 1 ? ' flow' : ' flows');
        more.hidden = !hasMore;
        empty.hidden = queue.children.length !== 0;
        getElement('flow-empty-title').textContent = flowQueueHidden ? 'No hidden flows' : 'No flows need review';
    } catch (error) {
        if (generation !== flowQueueGeneration) return;
        count.textContent = error.message;
        if (!append) {
            for (const key of ['total', 'pending', 'published', 'blocked', 'rejected', 'reported']) {
                getElement('flow-count-' + key).textContent = '—';
            }
        }
        more.hidden = !(append && oldHasMore);
    } finally {
        if (generation === flowQueueGeneration) {
            more.disabled = false;
            queue.removeAttribute('aria-busy');
        }
    }
}

function setFlowQueueFilter(hidden) {
    flowQueueHidden = hidden;
    getElement('hidden-flows').setAttribute('aria-pressed', String(hidden));
    getElement('review-flows').setAttribute('aria-pressed', String(!hidden));
    loadFlowQueue();
}

function showView(view) {
    currentView = view;
    const statisticsVisible = view === 'statistics';
    getElement('flows-view').hidden = view !== 'flows';
    getElement('flows-tab').setAttribute('aria-pressed', String(view === 'flows'));
    getElement('moderation-view').hidden = view !== 'reports';
    getElement('moderators-view').hidden = view !== 'moderators';
    getElement('audit-view').hidden = !['moderation-audit', 'admin-audit'].includes(view);
    getElement('moderation-audit-tab').setAttribute('aria-pressed', String(view === 'moderation-audit'));
    getElement('admin-audit-tab').setAttribute('aria-pressed', String(view === 'admin-audit'));
    getElement('notifications-view').hidden = view !== 'notifications';
    getElement('backup-view').hidden = view !== 'backup';
    getElement('backup-tab').setAttribute('aria-pressed', String(view === 'backup'));
    getElement('refresh').hidden = view === 'backup';
    getElement('notifications-tab').setAttribute('aria-pressed', String(view === 'notifications'));
    getElement('moderators-tab').setAttribute('aria-pressed', String(view === 'moderators'));
    getElement('statistics-view').hidden = !statisticsVisible;
    getElement('reports-tab').setAttribute('aria-pressed', String(view === 'reports'));
    getElement('statistics-tab').setAttribute('aria-pressed', String(statisticsVisible));
    const titles = {
        backup: ['Backup & Restore', 'Export or restore the API database.'],
        flows: ['Flow moderation', 'Review submissions and reports.'],
        reports: ['Icon reports', 'Review reports and manage icons.'],
        statistics: ['Statistics', 'Device activity, gallery downloads and ratings.'],
        moderators: ['Moderators', 'Add moderators and manage access.'],
        'moderation-audit': ['Moderation log', 'Review icon and flow decisions in one timeline.'],
        'admin-audit': ['Admin log', 'Track administrative and security activity.'],
        notifications: ['Notifications', 'Your personal Telegram settings.'],
    };
    getElement('breadcrumb').textContent = titles[view][0];
    getElement('page-title').textContent = titles[view][0];
    getElement('page-subtitle').textContent = titles[view][1];
}

// Bind page controls after all handlers have been defined.
getElement('logout').onclick = logout;
getElement('statistics-logout').onclick = logout;
getElement('refresh').onclick = function refreshCurrentView() {
    const loaders = {
        'moderation-audit': loadAudit,
        'admin-audit': loadAudit,
        notifications: loadTelegramStatus,
        moderators: loadModerators,
        statistics: () => activeStatisticsTab.load(),
        reports: loadReports,
        flows: loadFlowQueue,
    };
    loaders[currentView]?.();
};
getElement('review-flows').onclick = () => setFlowQueueFilter(false);
getElement('hidden-flows').onclick = () => setFlowQueueFilter(true);
getElement('flows-logout').onclick = logout;
getElement('more-flows').onclick = () => loadFlowQueue(true);
getElement('flows-tab').onclick = () => {
    showView('flows');
    loadFlowQueue();
};
getElement('reports-tab').onclick = () => showView('reports');
getElement('statistics-tab').onclick = () => {
    showView('statistics');
    activeStatisticsTab.load();
};
for (const [index, tab] of statisticsTabs.entries()) {
    const button = getElement('statistics-' + tab.id + '-tab');
    button.onclick = () => selectStatisticsTab(tab);
    button.onkeydown = (event) => {
        const last = statisticsTabs.length - 1;
        const targetIndex = {
            ArrowLeft: index === 0 ? last : index - 1,
            ArrowRight: index === last ? 0 : index + 1,
            Home: 0,
            End: last,
        }[event.key];
        if (Number.isInteger(targetIndex)) {
            event.preventDefault();
            selectStatisticsTab(statisticsTabs[targetIndex], true);
        }
    };
}
getElement('icon-rating-days').onchange = () => activeStatisticsTab.load();
getElement('icon-download-days').onchange = () => activeStatisticsTab.load();
getElement('more').onclick = () => loadReports(false);
getElement('search').oninput = renderReports;
getElement('sort').onchange = renderReports;
for (const button of document.querySelectorAll('[data-filter]')) {
    button.onclick = () => {
        statusFilter = button.dataset.filter;
        renderReports();
    };
}

async function loadModerators() {
    try {
        const members = await requestAdmin('moderators');
        const rows = members.map((member) => {
            const row = createElement('article', 'member-row');
            const label = member.github_login ? '@' + member.github_login : 'GitHub-ID ' + member.github_id;
            const avatar = createElement('span', 'avatar', (member.github_login || '?').slice(0, 1).toUpperCase());
            const details = createElement('div', 'member-details');
            details.append(createElement('strong', '', label), createElement('small', '', 'Moderator · Gallery management'));
            row.append(avatar, details);
            const button = createElement('button', 'secondary', 'Remove');
            button.onclick = async () => {
                if (!window.confirm('Remove moderator ' + label + ' and revoke their access?')) {
                    return;
                }
                button.disabled = true;
                try {
                    await requestAdmin('moderators', { githubId: member.github_id, enabled: false });
                    await loadModerators();
                } catch (error) {
                    showMessage(error.message, true);
                    button.disabled = false;
                }
            };
            row.append(button);
            return row;
        });
        getElement('moderator-list').replaceChildren(...rows);
        showMessage(members.length ? '' : 'No moderators have been added yet.');
    } catch (error) {
        showMessage(error.message, true);
    }
}

getElement('moderators-logout').onclick = logout;
getElement('moderators-tab').onclick = () => {
    showView('moderators');
    loadModerators();
};
getElement('moderator-form').onsubmit = async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button');
    button.disabled = true;
    try {
        await requestAdmin('moderators', { githubLogin: getElement('github-login').value.trim(), enabled: true });
        getElement('github-login').value = '';
        await loadModerators();
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        button.disabled = false;
    }
};

let auditCursor;
let auditKind;
let auditScope = 'all';
let auditRequestGeneration = 0;

async function loadAudit(reset = true) {
    const kind = currentView.split('-')[0];
    const generation = ++auditRequestGeneration;
    const cursor = !reset && auditKind === kind ? auditCursor : null;
    const admin = kind === 'admin';
    getElement('audit-heading').textContent = admin ? 'Admin log' : 'Moderation log';
    getElement('audit-filters').hidden = admin;
    getElement('audit-description').textContent = admin
        ? 'Account access, security, backups and Telegram activity. Up to 50 entries per page.'
        : 'Newest decisions first. Up to 50 entries per page.';
    getElement('audit-list').replaceChildren(createElement('p', '', 'Loading audit log…'));
    getElement('audit-more').hidden = true;
    try {
        const query = new URLSearchParams();
        if (!admin) {
            query.set('scope', auditScope);
        }
        if (cursor) {
            query.set('before', cursor);
        }
        const data = await requestAdmin('audit/' + kind + (query.size ? '?' + query : ''));
        const entries = admin ? data : data.entries;
        if (generation !== auditRequestGeneration || currentView !== kind + '-audit') {
            return;
        }
        auditKind = kind;
        auditCursor = admin ? entries.at(-1)?.id : data.next;
        const labels = {
            approve: 'Icon hidden',
            unblock: 'Icon unblocked',
            moderator_added: 'Moderator added',
            moderator_removed: 'Moderator removed',
            login: 'Sign in',
            logout: 'Sign out',
            backup_requested: 'Database export authorized',
            backup: 'Database export completed',
            telegram_link_requested: 'Telegram link requested',
            telegram_connected: 'Telegram connected',
            telegram_disconnected: 'Telegram disconnected',
            admin_action: 'Administrative action',
            reject: 'Report rejected',
            block: 'Icon blocked',
            restore: admin ? 'Database restore' : 'Icon restored',
        };
        const flowLabels = {
            publish: 'Flow published',
            reject: 'Flow rejected',
            block: 'Flow hidden',
            dismiss: 'Flow report dismissed',
            restore: 'Flow restored',
        };
        const rows = entries.map((entry) => {
            const row = createElement('article', 'audit-entry');
            const actor = entry.actor_login ? '@' + entry.actor_login : entry.actor;
            const flow = entry.type === 'flow';
            const actions = flow ? flowLabels : labels;
            let target;
            if (admin) {
                target = entry.target_login ? '@' + entry.target_login : entry.target_id ? 'GitHub-ID ' + entry.target_id : '';
            } else {
                row.append(createElement('span', 'audit-type', flow ? 'Flow' : 'Icon'));
                target = flow ? 'Flow #' + entry.flow_id
                    : 'Report #' + entry.report_id + (entry.icon_id ? ' · Icon #' + entry.icon_id : '');
            }
            row.append(
                createElement('h3', '', actions[entry.action] || entry.action),
                createElement('p', '', [actor, target, entry.operation, entry.outcome].filter(Boolean).join(' · ')),
                createElement('small', '', formatDate(entry.created_at) + ' · Event #' + entry.id)
            );
            return row;
        });
        getElement('audit-list').replaceChildren(...rows);
        if (!entries.length) {
            getElement('audit-list').append(createElement('p', '', 'No more recorded actions.'));
        }
        getElement('audit-more').hidden = admin ? entries.length < 50 : !auditCursor;
        showMessage('');
    } catch (error) {
        if (generation === auditRequestGeneration && currentView === kind + '-audit') {
            getElement('audit-list').replaceChildren(createElement('p', '', error.message));
        }
    }
}

getElement('audit-logout').onclick = logout;
getElement('audit-more').onclick = () => loadAudit(false);
const auditFilters = document.querySelectorAll('[data-audit-scope]');
for (const filter of auditFilters) {
    filter.onclick = () => {
        if (auditScope === filter.dataset.auditScope) {
            return;
        }
        auditScope = filter.dataset.auditScope;
        for (const button of auditFilters) {
            button.setAttribute('aria-pressed', String(button === filter));
        }
        loadAudit();
    };
}
for (const kind of ['moderation', 'admin']) {
    getElement(kind + '-audit-tab').onclick = () => {
        showView(kind + '-audit');
        loadAudit();
    };
}

async function loadTelegramStatus() {
    const status = getElement('telegram-status');
    getElement('telegram-link').hidden = true;
    getElement('telegram-link').removeAttribute('href');
    getElement('telegram-connect').hidden = true;
    getElement('telegram-disconnect').hidden = true;
    try {
        const result = await requestAdmin('telegram');
        status.dataset.state = result.connected ? 'connected' : result.pending ? 'pending' : 'disconnected';
        if (!result.available) {
            status.textContent = 'Telegram is unavailable on this server. You can still remove existing connections.';
        } else if (result.connected) {
            status.textContent = 'Connected · Notifications are enabled.';
        } else if (result.pending) {
            status.textContent = 'Connection pending. Start the bot using your link or create a new link.';
        } else {
            status.textContent = 'Not connected · Notifications are disabled.';
        }
        getElement('telegram-connect').hidden = !result.available;
        getElement('telegram-connect').textContent = result.connected || result.pending ? 'Create a new connection link' : 'Connect Telegram';
        getElement('telegram-disconnect').hidden = !result.connected && !result.pending;
    } catch (error) {
        status.textContent = error.message;
    }
}

getElement('notifications-logout').onclick = logout;
getElement('notifications-tab').onclick = () => {
    showView('notifications');
    loadTelegramStatus();
};
getElement('telegram-connect').onclick = async () => {
    const button = getElement('telegram-connect');
    button.disabled = true;
    try {
        const result = await requestAdmin('telegram/link', {});
        const link = getElement('telegram-link');
        link.href = result.url;
        link.hidden = false;
        getElement('telegram-disconnect').hidden = false;
        getElement('telegram-status').textContent = 'Open the bot using the link and press Start. Then refresh this page.';
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        button.disabled = false;
    }
};
getElement('telegram-disconnect').onclick = async () => {
    const button = getElement('telegram-disconnect');
    button.disabled = true;
    try {
        await requestAdmin('telegram/disconnect', {});
        await loadTelegramStatus();
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        button.disabled = false;
    }
};

getElement('backup-tab').onclick = () => {
    showMessage('');
    showView('backup');
};
getElement('backup-logout').onclick = logout;

function setBackupBusy(busy) {
    getElement('backup-download').toggleAttribute('inert', busy);
    getElement('backup-restore').disabled = busy;
    getElement('backup-file').disabled = busy;
}

async function uploadBackup(file) {
    const response = await fetch('/api/admin/restore', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-PixelIt-Confirm-Restore': 'replace',
        },
        body: file,
    });
    if (response.status === 401) {
        showLogin();
    }
    if (!response.ok) {
        throw new Error(await response.text());
    }
}

getElement('backup-restore-form').onsubmit = async (event) => {
    event.preventDefault();
    const input = getElement('backup-file');
    const file = input.files[0];
    if (!file || !await confirmDialog(
        'Replace the API database?',
        'Restore “' + file.name + '” and replace the current API database contents.',
        'Restore database'
    )) {
        return;
    }
    setBackupBusy(true);
    showMessage('Restoring the backup…');
    try {
        await uploadBackup(file);
        input.value = '';
        iconPreviews.clear();
        await loadReports();
        showMessage('Database restored.');
    } catch (error) {
        showMessage(error.message, true);
    } finally {
        setBackupBusy(false);
    }
};

async function initializeDashboard() {
    try {
        const identity = await requestAdmin('me');
        getElement('notifications-tab').hidden = !identity.id;
        getElement('admin-audit-tab').hidden = identity.role !== 'admin';
        getElement('backup-tab').hidden = identity.role !== 'admin';
        getElement('identity').textContent = identity.login + ' · ' + (identity.role === 'admin' ? 'Admin' : 'Moderator');
        document.querySelector('.sidebar-footer .avatar').textContent = identity.login.slice(0, 1).toUpperCase();
        getElement('moderators-tab').hidden = identity.role !== 'admin' || !identity.id;
        await loadReports();
    } catch (error) {
        showMessage(error.message, true);
    }
}

initializeDashboard();
