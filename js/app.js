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

/* Who had and who started each player each week, from the weekly matchup rosters (these include IR slots).
   A roster missing from a week's matchups (e.g. eliminated in playoffs) keeps last week's players. */
function weeklyOwners(matchupsByWeek, rosters) {
    const owners = new Map();
    const starters = new Map();
    let prev = new Map();
    for (const [week, matchups] of matchupsByWeek) {
        const cur = new Map(prev);
        for (const m of matchups) cur.set(m.roster_id, { players: m.players || [], starters: m.starters || [] });
        const byPlayer = new Map();
        const started = new Map();
        for (const r of rosters) {
            const entry = cur.get(r.roster_id);
            if (!entry) continue;
            for (const pid of entry.players) byPlayer.set(pid, r.roster_id);
            for (const pid of entry.starters) started.set(pid, r.roster_id);
        }
        owners.set(week, byPlayer);
        starters.set(week, started);
        prev = cur;
    }
    return { owners, starters };
}

const MIN_SAMPLE = 3;

/* How often each injured player was in a starting lineup in weeks he was healthy and rostered:
   per fantasy team and league-wide. Bye weeks and out weeks are skipped. */
function startRates(season, isOut) {
    const { weeks, owners, starters, injuries } = season;
    const team = new Map();
    const league = new Map();
    const add = (map, key, started) => {
        const v = map.get(key) || [0, 0];
        v[0] += started; v[1]++;
        map.set(key, v);
    };
    for (const week of weeks) {
        const started = starters.get(week);
        for (const [pid, rid] of owners.get(week) || []) {
            const info = injuries.players[pid];
            if (!info) continue;
            if ((injuries.byes[info.t] || []).includes(week) || isOut(info.w[week])) continue;
            const s = started.get(pid) === rid ? 1 : 0;
            add(team, `${rid}:${pid}`, s);
            add(league, pid, s);
        }
    }
    return { team, league };
}

/* Weight for a week out: the team's start rate for the player when healthy, falling back to the
   league-wide rate, then last season's, when the team has too few healthy weeks to judge. */
function rateFinder(rates, prevRates) {
    const memo = new Map();
    return (pid, rid) => {
        const key = `${rid}:${pid}`;
        if (memo.has(key)) return memo.get(key);
        const options = [
            [rates.team.get(key), 'team'],
            [rates.league.get(pid), 'league'],
            [prevRates?.league.get(pid), 'prev'],
        ].filter(([v]) => v && v[1]);
        const [v, basis] = options.find(([v]) => v[1] >= MIN_SAMPLE) || options[0] || [[0, 0], 'none'];
        const r = { rate: v[1] ? v[0] / v[1] : 0, starts: v[0], weeks: v[1], basis };
        memo.set(key, r);
        return r;
    };
}

const newStats = (weeks) => ({
    total: 0, impact: 0, rostered: 0, afterDrop: 0, q: 0, droppedHurt: 0, players: 0,
    perWeek: new Map(weeks.map((w) => [w, 0])), playerRows: [],
});

function analyzeSeason(season, prev, opts) {
    const { weeks, owners, injuries, rosters } = season;
    const isOut = (c) => c === 'IR' || c === 'O' || (c === 'D' && opts.doubtful);
    const rateFor = rateFinder(startRates(season, isOut), prev ? startRates(prev, isOut) : null);
    const teams = new Map(rosters.map((r) => [r.roster_id, newStats(weeks)]));
    const playerTotals = [];

    for (const [pid, info] of Object.entries(injuries.players)) {
        const byes = new Set(injuries.byes[info.t] || []);
        const cells = new Map();      // rosterId -> Map(week -> {code, kind})
        const charged = new Map();    // rosterId -> weeks out
        const impact = new Map();     // rosterId -> weighted weeks out
        let carry = null;             // team still charged for a player it dropped hurt
        let lastOwner = null;
        const cell = (rid, week, code, kind) => {
            if (!cells.has(rid)) cells.set(rid, new Map());
            cells.get(rid).set(week, { code, kind });
        };
        const charge = (rid, week) => {
            const t = teams.get(rid);
            const w = rateFor(pid, rid).rate;
            t.total++; t.impact += w;
            t.perWeek.set(week, t.perWeek.get(week) + 1);
            charged.set(rid, (charged.get(rid) || 0) + 1);
            impact.set(rid, (impact.get(rid) || 0) + w);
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
                if (byes.has(week)) continue;
                if (isOut(code)) { t.rostered++; charge(owner, week); }
                else if (code === 'Q' || code === 'D') t.q++;
                continue;
            }
            if (lastOwner != null && carry == null && !byes.has(week)) {
                if (isOut(code) && teams.has(lastOwner)) {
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
            teams.get(carry).afterDrop++;
            charge(carry, week);
        }
        for (const [rid, map] of cells) {
            if (![...map.values()].some((c) => c.code && c.code !== 'BYE')) continue;
            const t = teams.get(rid);
            const out = charged.get(rid) || 0;
            if (out) t.players++;
            t.playerRows.push({
                pid, info, cells: map, out, impact: impact.get(rid) || 0, start: rateFor(pid, rid),
                hasDrop: [...map.values()].some((c) => c.kind === 'drop'),
            });
        }
        const total = [...charged.values()].reduce((a, b) => a + b, 0);
        const imp = [...impact.values()].reduce((a, b) => a + b, 0);
        if (total) playerTotals.push({ pid, info, total, impact: imp, charged, impactBy: impact, season: season.season });
    }
    for (const t of teams.values()) {
        t.playerRows.sort((a, b) => b.impact - a.impact || b.out - a.out || a.info.n.localeCompare(b.info.n));
    }
    return { teams, playerTotals };
}

let state = null;

function avatarHTML(user) {
    return user?.avatar
        ? `<img src="https://sleepercdn.com/avatars/thumbs/${esc(user.avatar)}" alt="" loading="lazy">`
        : '<span class="avatar-ph"></span>';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const f1 = (n) => (Math.round(n * 10) / 10).toFixed(1);

function awardsHTML(rows, players) {
    if (!rows.length || !rows.some((r) => r.stats.total)) return '';
    const by = (key) => rows.slice().sort((a, b) => b.stats[key] - a.stats[key] || b.stats.total - a.stats.total)[0];
    // All time: least impact per season among managers with 2+ seasons, so a one-year fill-in can't win.
    const k = state.view === 'all' ? 'impactAvg' : 'impact';
    const pool = state.view === 'all' && rows.some((r) => r.stats.bySeason.length > 1) ? rows.filter((r) => r.stats.bySeason.length > 1) : rows;
    const fewest = pool.slice().sort((a, b) => a.stats[k] - b.stats[k] || a.stats.total - b.stats.total)[0];
    const card = (title, name, text) => `<div class="card award"><div class="award-title">${title}</div><div class="award-team">${esc(name)}</div><div class="muted small">${text}</div></div>`;
    const sick = by('total'), hit = by('impact'), wide = by('players'), drop = by('droppedHurt');
    let html = card('Most banged up', sick.displayName, `${plural(sick.stats.total, 'week')} out`);
    html += card('Hardest hit', hit.displayName, `${f1(hit.stats.impact)} starter weeks lost`);
    html += card('Most players hurt', wide.displayName, `${plural(wide.stats.players, 'player')} missed time`);
    if (drop.stats.droppedHurt) html += card('Most cut while hurt', drop.displayName, `${plural(drop.stats.droppedHurt, 'player')} dropped hurt`);
    html += card('Healthiest roster', fewest.displayName, `${f1(fewest.stats[k])} starter weeks lost${k === 'impactAvg' ? ' per season' : ''}`);
    const top = players[0];
    if (top) html += card('Costliest injury', top.info.n, `${esc(top.info.p)}${state.view === 'all' ? ` · ${top.season}` : ''} · ${f1(top.impact)} starter wks`);
    return html;
}

function startTitle(s, season) {
    if (s.basis === 'none') return 'Never healthy on a roster: counted as a stash';
    const where = { team: 'for this team', league: 'across the league', prev: `in ${season - 1}` }[s.basis];
    return `Started ${s.starts} of ${plural(s.weeks, 'healthy week')} ${where}. Each week out counts as ${f1(s.rate)} starter weeks.`;
}

function gridHTML(stats, weeks, season) {
    if (!stats.playerRows.length) return '<p class="muted small">No injuries. Lucky.</p>';
    const head = weeks.map((w) => `<th class="wk">${w}</th>`).join('');
    const body = stats.playerRows.map((p) => {
        const cells = weeks.map((w) => {
            const c = p.cells.get(w);
            if (!c) return '<td class="wk"><i class="c none"></i></td>';
            const code = c.code || 'ok';
            const cls = `${code}${c.kind === 'drop' ? ' drop' : ''}`;
            const title = `Week ${w}: ${code === 'BYE' ? 'Bye' : STATUS_NAME[code] || 'Healthy'}${c.kind === 'drop' ? ' (after being dropped)' : ''}`;
            return `<td class="wk"><i class="c ${cls}" title="${esc(title)}"></i></td>`;
        }).join('');
        const pct = Math.round(100 * p.start.rate);
        const tags = `<span class="badge ${pct >= 50 ? 'start' : 'bench'}" title="${esc(startTitle(p.start, season))}">${p.start.basis === 'none' ? 'stash' : `starts ${pct}%`}${p.start.basis === 'none' || (p.start.basis === 'team' && p.start.weeks >= MIN_SAMPLE) ? '' : '*'}</span>`
            + (p.hasDrop ? '<span class="badge dropped">dropped hurt</span>' : '');
        return `<tr><td class="pname">${esc(p.info.n)} <span class="muted small">${esc(p.info.p)} ${esc(p.info.t)}</span>${tags}</td>${cells}<td class="num"><b>${p.out}</b></td><td class="num">${f1(p.impact)}</td></tr>`;
    }).join('');
    return `<div class="grid-wrap"><table class="grid"><thead><tr><th>Player</th>${head}<th class="num">Out</th><th class="num" title="Starter weeks lost">Impact</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function seasonsHTML(row) {
    const body = row.stats.bySeason.map(({ season, stats, teamName }) => {
        const top = stats.playerRows[0];
        return `<tr><td>${season}</td><td class="hide-sm">${esc(teamName)}</td><td class="num">${stats.total}</td><td class="num">${f1(stats.impact)}</td><td class="num">${stats.players}</td><td class="num hide-sm">${stats.droppedHurt}</td>
            <td class="hide-sm">${top && top.impact ? `${esc(top.info.n)} <span class="muted small">${f1(top.impact)}</span>` : '<span class="muted">—</span>'}</td></tr>`;
    }).join('');
    return `<table class="weeks seasons"><thead><tr><th>Season</th><th class="hide-sm">Team</th><th class="num">Weeks out</th><th class="num">Impact</th><th class="num">Players</th><th class="num hide-sm">Dropped hurt</th><th class="hide-sm">Biggest loss</th></tr></thead><tbody>${body}</tbody></table>
        <p class="muted small">Pick a single season above to see each player week by week.</p>`;
}

function render() {
    const { rows, sortKey, view } = state;
    const all = view === 'all';
    const seasons = state.viewSeasons;
    const current = seasons[0];
    $('weeks-counted').textContent = all
        ? `${plural(seasons.length, 'season')} counted (${seasons[seasons.length - 1].season}–${current.season})`
        : current.weeks.length ? `Weeks ${current.weeks[0]}–${current.weeks[current.weeks.length - 1]} counted` : 'No completed weeks yet';
    document.body.classList.toggle('all-time', all);
    for (const th of document.querySelectorAll('th.sortable')) th.classList.toggle('sorted', th.dataset.sort === sortKey);
    $('awards').innerHTML = awardsHTML(rows, state.players);
    const max = Math.max(1, ...rows.map((r) => r.stats.total));
    $('team-rows').innerHTML = rows.map((row) => {
        const s = row.stats;
        const pct = (n) => (100 * n / max).toFixed(1);
        const drop = state.opts.drops && s.afterDrop ? ` <span class="muted small" title="Weeks after a hurt player was dropped">(+${s.afterDrop} dropped)</span>` : '';
        return `
        <tr class="team ${row.open ? 'open' : ''}" data-key="${esc(row.key)}">
            <td><div class="team-cell"><span class="caret">▶</span>${avatarHTML(row.user)}<div class="names"><span>${esc(row.displayName)}</span><span class="sub hide-sm">${esc(row.teamName)}</span></div></div></td>
            <td class="num big">${s.total}${drop}</td>
            <td class="bar-col hide-sm"><div class="bar"><span class="seg rostered" style="width:${pct(s.rostered)}%"></span><span class="seg after" style="width:${pct(state.opts.drops ? s.afterDrop : 0)}%"></span></div></td>
            <td class="num big">${f1(s.impact)}</td>
            <td class="num">${s.players}</td>
            <td class="num at-only">${f1(s.avg)}</td>
            <td class="num at-only hide-sm">${f1(s.impactAvg)}</td>
            <td class="num hide-sm">${s.droppedHurt}</td>
            <td class="num hide-sm muted">${s.q}</td>
        </tr>
        <tr class="detail ${row.open ? '' : 'hidden'}"><td colspan="9">${row.open ? (all ? seasonsHTML(row) : gridHTML(s, current.weeks, current.season)) : ''}</td></tr>`;
    }).join('');

    const cols = all ? seasons.slice().reverse().map((s) => s.season) : current.weeks;
    const value = (r, c) => all ? (r.stats.bySeason.find((b) => b.season === c)?.stats.total ?? null) : r.stats.perWeek.get(c) || 0;
    const heatMax = Math.max(1, ...rows.flatMap((r) => cols.map((c) => value(r, c) || 0)));
    $('heat-title').textContent = all ? 'Season by season' : 'Week by week';
    $('heat-note').textContent = all ? 'Weeks out per season (blank = not in the league that year).' : 'Players out on each roster that week (including after-drop weeks when counted).';
    $('heat').innerHTML = `<thead><tr><th>Team</th>${cols.map((c) => `<th class="num wk">${c}</th>`).join('')}</tr></thead><tbody>`
        + rows.map((r) => `<tr><td>${esc(r.displayName)}</td>${cols.map((c) => {
            const n = value(r, c);
            const label = all ? `${c}: ${n == null ? 'not in league' : plural(n, 'week') + ' out'}` : `week ${c}: ${plural(n, 'player')} out`;
            return `<td class="num wk heat-cell" style="background:rgba(239,68,68,${n ? (0.12 + 0.75 * n / heatMax).toFixed(2) : 0})" title="${esc(r.displayName)}, ${esc(label)}">${n || ''}</td>`;
        }).join('')}</tr>`).join('') + '</tbody>';

    $('player-rows').innerHTML = state.players.slice(0, 25).map((p) => {
        const names = state.names.get(p.season);
        const teams = [...p.charged].sort((a, b) => b[1] - a[1]).map(([rid, n]) => `${esc(names(rid))}${p.charged.size > 1 ? ` <span class="muted">${n}</span>` : ''}`).join(', ');
        return `<tr><td>${esc(p.info.n)} <span class="muted small">${esc(p.info.p)} ${esc(p.info.t)}</span></td><td class="at-only">${p.season}</td><td class="num">${p.total}</td><td class="num">${f1(p.impact)}</td><td>${teams}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">No injuries yet.</td></tr>';
}

function seasonRows(season, result) {
    const userById = new Map((season.users || []).map((u) => [u.user_id, u]));
    return season.rosters.map((r) => {
        const user = userById.get(r.owner_id);
        return {
            key: r.owner_id || `roster-${season.season}-${r.roster_id}`, rosterId: r.roster_id, user,
            displayName: user?.display_name || `Team ${r.roster_id}`,
            teamName: user?.metadata?.team_name || (user ? '' : `No manager in ${season.season}`),
            stats: result.teams.get(r.roster_id),
        };
    });
}

function recompute() {
    const seasons = state.viewSeasons;
    const results = seasons.map((s) => analyzeSeason(s, state.seasonByYear.get(s.season - 1), state.opts));
    state.names = new Map(seasons.map((s, i) => {
        const rows = seasonRows(s, results[i]);
        return [s.season, (rid) => rows.find((r) => r.rosterId === rid)?.displayName || `Team ${rid}`];
    }));
    const open = new Set((state.rows || []).filter((r) => r.open).map((r) => r.key));
    const byKey = new Map();
    seasons.forEach((s, i) => {
        for (const row of seasonRows(s, results[i])) {
            let agg = byKey.get(row.key);
            if (!agg) {
                agg = { ...row, open: open.has(row.key), stats: { ...newStats([]), perWeek: row.stats.perWeek, playerRows: row.stats.playerRows, bySeason: [] } };
                byKey.set(row.key, agg);
            }
            const a = agg.stats, b = row.stats;
            for (const k of ['total', 'impact', 'rostered', 'afterDrop', 'q', 'droppedHurt', 'players']) a[k] += b[k];
            a.bySeason.push({ season: s.season, stats: b, teamName: row.teamName });
        }
    });
    state.rows = [...byKey.values()];
    for (const r of state.rows) {
        const n = r.stats.bySeason.length;
        r.stats.avg = r.stats.total / n;
        r.stats.impactAvg = r.stats.impact / n;
    }
    state.players = results.flatMap((r) => r.playerTotals).sort((a, b) => b.impact - a.impact || b.total - a.total || a.info.n.localeCompare(b.info.n));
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
    if (state?.leagueId) {
        if (state.leagueId === CONFIG.defaultLeagueId) params.delete('league'); else params.set('league', state.leagueId);
        if (state.view === String(state.chain[0].season)) params.delete('season'); else params.set('season', state.view);
    }
    const qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
}

let nflStatePromise = null;
const getNflState = () => (nflStatePromise ||= getJSON('/state/nfl'));
let loadToken = 0;

const FIRST_DATA_SEASON = 2020;
const leagueCache = new Map();
const getLeague = (id) => (leagueCache.has(id) ? leagueCache.get(id) : leagueCache.set(id, getJSON(`/league/${id}`)).get(id));

/* The league and its earlier seasons (Sleeper links renewed leagues via previous_league_id), newest first. */
async function leagueChain(leagueId) {
    const chain = [];
    let id = leagueId;
    while (id && id !== '0' && chain.length < 20) {
        const league = await getLeague(id).catch(() => null);
        if (!league) break;
        if (Number(league.season) >= FIRST_DATA_SEASON) chain.push(league);
        id = league.previous_league_id;
    }
    return chain;
}

const seasonCache = new Map();
function loadSeason(league) {
    if (seasonCache.has(league.league_id)) return seasonCache.get(league.league_id);
    const promise = (async () => {
        const id = league.league_id;
        const [nflState, users, rosters, injuries] = await Promise.all([
            getNflState(), getJSON(`/league/${id}/users`), getJSON(`/league/${id}/rosters`), getInjuries(league.season),
        ]);
        const weeks = countedWeeks(league, nflState, injuries);
        const matchups = await Promise.all(weeks.map(async (w) => [w, await getJSON(`/league/${id}/matchups/${w}`) || []]));
        const { owners, starters } = weeklyOwners(matchups, rosters || []);
        return { season: Number(league.season), league, users: users || [], rosters: rosters || [], injuries, weeks, owners, starters };
    })();
    promise.catch(() => seasonCache.delete(league.league_id));
    seasonCache.set(league.league_id, promise);
    return promise;
}

function fillSeasonSelect(chain, view) {
    const select = $('season-select');
    const span = chain.length > 1 ? ` (${chain[chain.length - 1].season}–${chain[0].season})` : '';
    select.innerHTML = chain.map((l) => `<option value="${esc(l.season)}">${esc(l.season)}</option>`).join('')
        + (chain.length > 1 ? `<option value="all">All time${span}</option>` : '');
    select.value = view;
}

async function showView(view) {
    const token = ++loadToken;
    const { chain } = state;
    if (view !== 'all' && !chain.some((l) => String(l.season) === view)) view = String(chain[0].season);
    $('error').classList.add('hidden');
    $('loading').classList.remove('hidden');
    try {
        const idx = view === 'all' ? -1 : chain.findIndex((l) => String(l.season) === view);
        // A single season also loads the season before it, as a start-rate fallback.
        const wanted = view === 'all' ? chain : chain.slice(idx, idx + 2);
        const loaded = await Promise.all(wanted.map((l, i) => loadSeason(l).catch((e) => {
            if (view !== 'all' && i === 0) throw e;
            return null;
        })));
        if (token !== loadToken) return;
        const seasons = loaded.filter(Boolean);
        state.view = view;
        state.seasonByYear = new Map(seasons.map((s) => [s.season, s]));
        state.viewSeasons = view === 'all' ? seasons.filter((s) => s.weeks.length) : [seasons[0]];
        if (!state.viewSeasons.length) throw new Error('No completed weeks yet');
        $('season-select').value = view;
        $('league-name').textContent = `${chain[0].name} · ${view === 'all' ? 'All time' : view}`;
        const upd = state.viewSeasons[0].injuries.updated;
        $('data-updated').textContent = upd ? ` (last update ${new Date(upd).toLocaleDateString()})` : '';
        updateUrl();
        $('loading').classList.add('hidden');
        $('results').classList.remove('hidden');
        recompute();
    } catch (e) {
        if (token !== loadToken) return;
        $('loading').classList.add('hidden');
        $('results').classList.add('hidden');
        $('error').classList.remove('hidden');
        $('error').textContent = `Couldn't load league data: ${e.message}`;
    }
}

async function loadLeague(leagueId, opts, view) {
    const token = ++loadToken;
    $('error').classList.add('hidden');
    $('results').classList.add('hidden');
    $('loading').classList.remove('hidden');
    $('league-name').textContent = 'Loading league…';
    try {
        const chain = await leagueChain(leagueId);
        if (token !== loadToken) return;
        if (!chain.length) throw new Error(`League ${leagueId} not found, or it's from before ${FIRST_DATA_SEASON}`);
        document.title = `Injury Tracker · ${chain[0].name}`;
        const select = $('league-select');
        if ([...select.options].some((o) => o.value === leagueId)) select.value = leagueId;
        view = view && (view === 'all' || chain.some((l) => String(l.season) === view)) ? view : String(chain[0].season);
        state = { leagueId, chain, opts, view, sortKey: state?.sortKey || 'total', rows: [] };
        fillSeasonSelect(chain, view);
        await showView(view);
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
            loadLeague(leagues[0].league_id, state?.opts || readOpts(), state?.view === 'all' ? 'all' : null);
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
        const row = state.rows.find((r) => r.key === tr.dataset.key);
        if (row) { row.open = !row.open; render(); }
    });
    for (const th of document.querySelectorAll('th.sortable')) {
        th.addEventListener('click', () => { if (state) { state.sortKey = th.dataset.sort; recompute(); } });
    }
    $('user-form').addEventListener('submit', (ev) => { ev.preventDefault(); findLeagues(); });
    $('league-select').addEventListener('change', (ev) => { if (ev.target.value) loadLeague(ev.target.value, state?.opts || opts, state?.view === 'all' ? 'all' : null); });
    $('season-select').addEventListener('change', (ev) => { if (state) showView(ev.target.value); });

    const saved = localStorage.getItem('injuries.username');
    if (saved) { $('username-input').value = saved; findLeagues({ quiet: true }); }
    loadLeague(leagueId, opts, new URLSearchParams(location.search).get('season'));
}

main();
