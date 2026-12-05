const API = 'https://api.sleeper.app/v1';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS_NAME = { IR: 'Injured reserve', O: 'Out', D: 'Doubtful', Q: 'Questionable' };

async function getJSON(path) {
    const res = await fetch(API + path);
    if (!res.ok) throw new Error(`Sleeper API ${res.status} for ${path}`);
    return res.json();
}

async function getInjuries(season) {
    const res = await fetch(`data/injuries_${season}.json`);
    if (!res.ok) throw new Error(`No injury data for the ${season} season yet`);
    return res.json();
}

function countedWeeks(league, nflState, injuries) {
    const start = league.settings.start_week || 1;
    let last = league.settings.last_scored_leg || 0;
    if (!last) {
        last = String(nflState.season) === String(league.season) && league.status !== 'complete'
            ? (nflState.week || 1) - 1
            : (league.settings.playoff_week_start || 15) + 2;
    }
    last = Math.min(last, injuries.lastWeek || 18, 18);
    const weeks = [];
    for (let w = start; w <= last; w++) weeks.push(w);
    return weeks;
}

/* Who had each player each week, from the weekly matchup rosters (these include IR slots).
   A roster missing from a week's matchups (e.g. eliminated in playoffs) keeps last week's players. */
function weeklyOwners(matchupsByWeek, rosters) {
    const owners = new Map();
    const starters = new Map();
    let prev = new Map();
    for (const [week, matchups] of matchupsByWeek) {
        const cur = new Map(prev);
        for (const m of matchups) cur.set(m.roster_id, { players: m.players || [], starters: m.starters || [] });
        const byPlayer = new Map();
        for (const r of rosters) {
            const entry = cur.get(r.roster_id);
            if (!entry) continue;
            for (const pid of entry.players) byPlayer.set(pid, r.roster_id);
            for (const pid of entry.starters) {
                if (!starters.has(r.roster_id)) starters.set(r.roster_id, new Set());
                starters.get(r.roster_id).add(pid);
            }
        }
        owners.set(week, byPlayer);
        prev = cur;
    }
    return { owners, starters };
}

function analyze(state) {
    const { weeks, owners, starters, injuries, rosters, opts } = state;
    const isOut = (c) => c === 'IR' || c === 'O' || (c === 'D' && opts.doubtful);
    const teams = new Map(rosters.map((r) => [r.roster_id, {
        total: 0, rostered: 0, afterDrop: 0, q: 0, keyWeeks: 0, droppedHurt: 0,
        players: 0, perWeek: new Map(weeks.map((w) => [w, 0])),
    }]));
    const playerTotals = [];

    for (const [pid, info] of Object.entries(injuries.players)) {
        const byes = new Set(injuries.byes[info.t] || []);
        const cells = new Map();      // rosterId -> [{week, code, kind}]
        const charged = new Map();    // rosterId -> weeks out
        let carry = null;             // team still charged for a player it dropped hurt
        let lastOwner = null;
        const cell = (rid, week, code, kind) => {
            if (!cells.has(rid)) cells.set(rid, new Map());
            cells.get(rid).set(week, { code, kind });
        };
        for (const week of weeks) {
            const owner = owners.get(week)?.get(pid) ?? null;
            const code = info.w[week] || null;
            if (owner != null) {
                carry = null;
                lastOwner = owner;
                const t = teams.get(owner);
                if (!t) continue;
                cell(owner, week, byes.has(week) ? 'BYE' : code, 'rostered');
                if (isOut(code)) {
                    t.rostered++; t.total++; t.perWeek.set(week, t.perWeek.get(week) + 1);
                    if (starters.get(owner)?.has(pid)) t.keyWeeks++;
                    charged.set(owner, (charged.get(owner) || 0) + 1);
                } else if (code === 'Q' || code === 'D') {
                    t.q++;
                }
                continue;
            }
            if (lastOwner != null && carry == null && !byes.has(week)) {
                if (isOut(code)) {
                    carry = lastOwner;
                    teams.get(carry).droppedHurt++;
                }
                lastOwner = null;
            }
            if (carry == null) continue;
            if (byes.has(week)) { cell(carry, week, 'BYE', 'drop'); continue; }
            if (!isOut(code)) { carry = null; continue; }
            cell(carry, week, code, 'drop');
            if (!opts.drops) continue;
            const t = teams.get(carry);
            t.afterDrop++; t.total++; t.perWeek.set(week, t.perWeek.get(week) + 1);
            if (starters.get(carry)?.has(pid)) t.keyWeeks++;
            charged.set(carry, (charged.get(carry) || 0) + 1);
        }
        for (const [rid, map] of cells) {
            const t = teams.get(rid);
            const out = charged.get(rid) || 0;
            const hasDrop = [...map.values()].some((c) => c.kind === 'drop');
            const anyInjury = [...map.values()].some((c) => c.code && c.code !== 'BYE');
            if (!anyInjury) continue;
            if (out) t.players++;
            t.playerRows ||= [];
            t.playerRows.push({ pid, info, cells: map, out, hasDrop, starter: starters.get(rid)?.has(pid) });
        }
        const total = [...charged.values()].reduce((a, b) => a + b, 0);
        if (total) playerTotals.push({ pid, info, total, charged });
    }
    for (const t of teams.values()) {
        t.playerRows = (t.playerRows || []).sort((a, b) => b.out - a.out || a.info.n.localeCompare(b.info.n));
    }
    playerTotals.sort((a, b) => b.total - a.total || a.info.n.localeCompare(b.info.n));
    return { teams, playerTotals };
}

let state = null;

function avatarHTML(user) {
    return user?.avatar
        ? `<img src="https://sleepercdn.com/avatars/thumbs/${esc(user.avatar)}" alt="" loading="lazy">`
        : '<span class="avatar-ph"></span>';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function awardsHTML(rows) {
    if (!rows.length || !rows.some((r) => r.stats.total)) return '';
    const by = (key) => rows.slice().sort((a, b) => b.stats[key] - a.stats[key] || b.stats.total - a.stats.total)[0];
    const fewest = rows.slice().sort((a, b) => a.stats.total - b.stats.total || a.stats.players - b.stats.players)[0];
    const top = state.result.playerTotals[0];
    const card = (title, row, text) => `<div class="card award"><div class="award-title">${title}</div><div class="award-team">${esc(row.displayName)}</div><div class="muted small">${text}</div></div>`;
    const sick = by('total'), wide = by('players'), drop = by('droppedHurt');
    let html = card('Most banged up', sick, `${plural(sick.stats.total, 'week')} out`);
    html += card('Most players hurt', wide, `${plural(wide.stats.players, 'player')} missed time`);
    if (drop.stats.droppedHurt) html += card('Most cut while hurt', drop, `${plural(drop.stats.droppedHurt, 'player')} dropped hurt`);
    html += card('Healthiest roster', fewest, `${plural(fewest.stats.total, 'week')} out`);
    if (top) html += `<div class="card award"><div class="award-title">Most weeks missed</div><div class="award-team">${esc(top.info.n)}</div><div class="muted small">${esc(top.info.p)} · ${plural(top.total, 'week')}</div></div>`;
    return html;
}

function gridHTML(row) {
    const t = row.stats;
    if (!t.playerRows.length) return '<p class="muted small">No injuries. Lucky.</p>';
    const head = state.weeks.map((w) => `<th class="wk">${w}</th>`).join('');
    const body = t.playerRows.map((p) => {
        const cells = state.weeks.map((w) => {
            const c = p.cells.get(w);
            if (!c) return '<td class="wk"><i class="c none"></i></td>';
            const code = c.code || 'ok';
            const cls = `${code}${c.kind === 'drop' ? ' drop' : ''}`;
            const title = `Week ${w}: ${code === 'BYE' ? 'Bye' : STATUS_NAME[code] || 'Healthy'}${c.kind === 'drop' ? ' (after being dropped)' : ''}`;
            return `<td class="wk"><i class="c ${cls}" title="${esc(title)}"></i></td>`;
        }).join('');
        const tags = (p.starter ? '<span class="badge start" title="Started at least one week for this team">starter</span>' : '')
            + (p.hasDrop ? '<span class="badge dropped">dropped hurt</span>' : '');
        return `<tr><td class="pname">${esc(p.info.n)} <span class="muted small">${esc(p.info.p)} ${esc(p.info.t)}</span>${tags}</td>${cells}<td class="num"><b>${p.out}</b></td></tr>`;
    }).join('');
    return `<div class="grid-wrap"><table class="grid"><thead><tr><th>Player</th>${head}<th class="num">Out</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function render() {
    const { rows, weeks, sortKey } = state;
    $('weeks-counted').textContent = weeks.length ? `Weeks ${weeks[0]}–${weeks[weeks.length - 1]} counted` : 'No completed weeks yet';
    for (const th of document.querySelectorAll('th.sortable')) th.classList.toggle('sorted', th.dataset.sort === sortKey);
    $('awards').innerHTML = awardsHTML(rows);
    const max = Math.max(1, ...rows.map((r) => r.stats.total));
    $('team-rows').innerHTML = rows.map((row) => {
        const s = row.stats;
        const pct = (n) => (100 * n / max).toFixed(1);
        const drop = state.opts.drops && s.afterDrop ? ` <span class="muted small" title="Weeks after a hurt player was dropped">(+${s.afterDrop} dropped)</span>` : '';
        return `
        <tr class="team ${row.open ? 'open' : ''}" data-rid="${row.rosterId}">
            <td><div class="team-cell"><span class="caret">▶</span>${avatarHTML(row.user)}<div class="names"><span>${esc(row.displayName)}</span><span class="sub hide-sm">${esc(row.teamName)}</span></div></div></td>
            <td class="num big">${s.total}${drop}</td>
            <td class="bar-col hide-sm"><div class="bar"><span class="seg rostered" style="width:${pct(s.rostered)}%"></span><span class="seg after" style="width:${pct(state.opts.drops ? s.afterDrop : 0)}%"></span></div></td>
            <td class="num">${s.players}</td>
            <td class="num hide-sm">${s.keyWeeks}</td>
            <td class="num hide-sm">${s.droppedHurt}</td>
            <td class="num hide-sm muted">${s.q}</td>
        </tr>
        <tr class="detail ${row.open ? '' : 'hidden'}"><td colspan="7">${row.open ? gridHTML(row) : ''}</td></tr>`;
    }).join('');

    const heatMax = Math.max(1, ...rows.flatMap((r) => [...r.stats.perWeek.values()]));
    $('heat').innerHTML = `<thead><tr><th>Team</th>${weeks.map((w) => `<th class="num wk">${w}</th>`).join('')}</tr></thead><tbody>`
        + rows.map((r) => `<tr><td>${esc(r.displayName)}</td>${weeks.map((w) => {
            const n = r.stats.perWeek.get(w) || 0;
            return `<td class="num wk heat-cell" style="background:rgba(239,68,68,${n ? (0.12 + 0.75 * n / heatMax).toFixed(2) : 0})" title="${esc(r.displayName)}, week ${w}: ${plural(n, 'player')} out">${n || ''}</td>`;
        }).join('')}</tr>`).join('') + '</tbody>';

    $('player-rows').innerHTML = state.result.playerTotals.slice(0, 25).map((p) => {
        const teams = [...p.charged].sort((a, b) => b[1] - a[1]).map(([rid, n]) => `${esc(state.teamName(rid))}${p.charged.size > 1 ? ` <span class="muted">${n}</span>` : ''}`).join(', ');
        return `<tr><td>${esc(p.info.n)} <span class="muted small">${esc(p.info.p)} ${esc(p.info.t)}</span></td><td class="num">${p.total}</td><td>${teams}</td></tr>`;
    }).join('') || '<tr><td colspan="3" class="muted">No injuries yet.</td></tr>';
}

function recompute() {
    state.result = analyze(state);
    for (const row of state.rows) row.stats = state.result.teams.get(row.rosterId);
    const k = state.sortKey;
    state.rows.sort((a, b) => b.stats[k] - a.stats[k] || b.stats.total - a.stats.total || b.stats.players - a.stats.players);
    render();
}

function readOpts() {
    const params = new URLSearchParams(location.search);
    return { drops: params.get('drops') !== '0', doubtful: params.get('doubtful') !== '0' };
}

function updateUrl() {
    const params = new URLSearchParams(location.search);
    const opts = state?.opts || readOpts();
    for (const key of ['drops', 'doubtful']) if (opts[key]) params.delete(key); else params.set(key, '0');
    const leagueId = state?.leagueId;
    if (leagueId) { if (leagueId === CONFIG.defaultLeagueId) params.delete('league'); else params.set('league', leagueId); }
    const qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
}

let nflStatePromise = null;
const getNflState = () => (nflStatePromise ||= getJSON('/state/nfl'));
let loadToken = 0;

async function loadLeague(leagueId, opts) {
    const token = ++loadToken;
    $('error').classList.add('hidden');
    $('results').classList.add('hidden');
    $('loading').classList.remove('hidden');
    $('league-name').textContent = 'Loading league…';
    try {
        const [league, nflState, users, rosters] = await Promise.all([
            getJSON(`/league/${leagueId}`), getNflState(),
            getJSON(`/league/${leagueId}/users`), getJSON(`/league/${leagueId}/rosters`),
        ]);
        if (!league) throw new Error(`League ${leagueId} not found`);
        const injuries = await getInjuries(league.season);
        const weeks = countedWeeks(league, nflState, injuries);
        const matchups = await Promise.all(weeks.map(async (w) => [w, await getJSON(`/league/${leagueId}/matchups/${w}`) || []]));
        if (token !== loadToken) return;

        $('league-name').textContent = `${league.name} · ${league.season}`;
        document.title = `Injury Tracker · ${league.name}`;
        $('data-updated').textContent = injuries.updated ? ` (last update ${new Date(injuries.updated).toLocaleDateString()})` : '';
        const select = $('league-select');
        if ([...select.options].some((o) => o.value === leagueId)) select.value = leagueId;

        const userById = new Map((users || []).map((u) => [u.user_id, u]));
        const rows = (rosters || []).map((r) => {
            const user = userById.get(r.owner_id);
            return {
                rosterId: r.roster_id, user,
                displayName: user?.display_name || `Team ${r.roster_id}`,
                teamName: user?.metadata?.team_name || '',
                stats: null, open: false,
            };
        });
        const { owners, starters } = weeklyOwners(matchups, rosters || []);
        state = {
            leagueId, rows, weeks, owners, starters, injuries, rosters: rosters || [], opts, sortKey: state?.sortKey || 'total',
            teamName: (rid) => rows.find((r) => r.rosterId === rid)?.displayName || `Team ${rid}`,
        };
        updateUrl();
        $('loading').classList.add('hidden');
        $('results').classList.remove('hidden');
        recompute();
    } catch (e) {
        if (token !== loadToken) return;
        $('loading').classList.add('hidden');
        $('league-name').textContent = '';
        $('error').classList.remove('hidden');
        $('error').textContent = `Couldn't load league data: ${e.message}`;
    }
}

async function findLeagues({ quiet = false } = {}) {
    const username = $('username-input').value.trim();
    const status = $('user-status');
    const select = $('league-select');
    if (!username) {
        if (!quiet) status.textContent = 'Enter a Sleeper username.';
        return;
    }
    status.textContent = `Looking up ${username}…`;
    try {
        const user = await getJSON(`/user/${encodeURIComponent(username)}`);
        if (!user?.user_id) throw new Error(`Couldn't find Sleeper user "${username}".`);
        const nflState = await getNflState();
        const season = Number(nflState.league_season || nflState.season);
        const leaguesFor = (y) => getJSON(`/user/${user.user_id}/leagues/nfl/${y}`).then((l) => l || []).catch(() => []);
        const leagues = (await Promise.all([season, season - 1, season - 2].map(leaguesFor))).flat();
        if (!leagues.length) throw new Error(`${user.display_name || username} has no recent NFL leagues.`);
        localStorage.setItem('injuries.username', username);

        select.innerHTML = '<option value="">Pick a league…</option>' + leagues.map((l) =>
            `<option value="${esc(l.league_id)}">${esc(l.season)} · ${esc(l.name)} (${l.total_rosters} teams)</option>`).join('');
        select.classList.remove('hidden');
        const current = state?.leagueId || new URLSearchParams(location.search).get('league') || CONFIG.defaultLeagueId;
        if (leagues.some((l) => l.league_id === current)) select.value = current;
        status.textContent = `${user.display_name || username}: ${leagues.length} league${leagues.length > 1 ? 's' : ''}.`;

        if (!quiet && leagues.length === 1 && leagues[0].league_id !== state?.leagueId) {
            select.value = leagues[0].league_id;
            loadLeague(leagues[0].league_id, state?.opts || readOpts());
        }
    } catch (e) {
        status.textContent = e.message.startsWith('Sleeper API') ? `Couldn't look up "${username}".` : e.message;
    }
}

function main() {
    const leagueId = new URLSearchParams(location.search).get('league') || CONFIG.defaultLeagueId;
    const opts = readOpts();
    $('drops-input').checked = opts.drops;
    $('doubtful-input').checked = opts.doubtful;
    for (const [key, id] of [['drops', 'drops-input'], ['doubtful', 'doubtful-input']]) {
        $(id).addEventListener('change', () => {
            opts[key] = $(id).checked;
            if (state) { state.opts = opts; updateUrl(); recompute(); }
        });
    }
    $('team-rows').addEventListener('click', (ev) => {
        const tr = ev.target.closest('tr.team');
        if (!tr) return;
        const row = state.rows.find((r) => r.rosterId === Number(tr.dataset.rid));
        if (row) { row.open = !row.open; render(); }
    });
    for (const th of document.querySelectorAll('th.sortable')) {
        th.addEventListener('click', () => { if (state) { state.sortKey = th.dataset.sort; recompute(); } });
    }
    $('user-form').addEventListener('submit', (ev) => { ev.preventDefault(); findLeagues(); });
    $('league-select').addEventListener('change', (ev) => { if (ev.target.value) loadLeague(ev.target.value, state?.opts || opts); });

    const saved = localStorage.getItem('injuries.username');
    if (saved) { $('username-input').value = saved; findLeagues({ quiet: true }); }
    loadLeague(leagueId, opts);
}

main();
