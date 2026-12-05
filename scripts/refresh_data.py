#!/usr/bin/env python3
"""Refresh data/injuries_<season>.json from nflverse (stdlib only).

For each regular-season week, every player whose NFL team played that week
gets a status code if he was hurt:
  IR  - on a reserve list (injured reserve, PUP, non-football injury, ...)
  O   - listed Out on the final injury report
  D   - listed Doubtful
  Q   - listed Questionable
Bye weeks are skipped, so a player's count is games missed (or in doubt).
Players are keyed by Sleeper player id (nflverse weekly rosters carry it).
Past seasons are written once; the current season is rewritten each run.
"""
import csv, gzip, io, json, os, sys, urllib.request, datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
REL = "https://github.com/nflverse/nflverse-data/releases/download/"
GAMES_URL = REL + "schedules/games.csv"
ROSTER_URL = REL + "weekly_rosters/roster_weekly_{y}.csv"
INJURY_URL = REL + "injuries/injuries_{y}.csv"
SLEEPER_PLAYERS = "https://api.sleeper.app/v1/players/nfl"
MIN_SEASON = 2020
# Reserve designations that aren't injuries: retired, did not report, left squad, suspended.
NOT_INJURY = {"R02", "R03", "R06", "R23"}
REPORT = {"Out": "O", "Doubtful": "D", "Questionable": "Q"}
RANK = {"Q": 1, "D": 2, "O": 3, "IR": 4}
ALIAS = {"LA": "LAR", "STL": "LAR", "SD": "LAC", "OAK": "LV", "WSH": "WAS"}
norm = lambda t: ALIAS.get(t, t)


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "sleeper-injury-tracker/1.0"})
    for attempt in range(3):
        try:
            return urllib.request.urlopen(req, timeout=120).read()
        except Exception as e:
            if attempt == 2:
                raise
            print(f"retry {attempt + 1} for {url}: {e}", file=sys.stderr)


def csv_rows(url):
    raw = get(url)
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))))


def schedule():
    """{season: {week: set(teams that played)}} for regular-season games."""
    out = {}
    for r in csv_rows(GAMES_URL):
        if r["game_type"] != "REG":
            continue
        weeks = out.setdefault(int(r["season"]), {})
        teams = weeks.setdefault(int(r["week"]), set())
        teams.update((norm(r["away_team"]), norm(r["home_team"])))
    return out


def build_season(season, played, gsis_to_sleeper):
    try:
        roster = csv_rows(ROSTER_URL.format(y=season))
    except Exception as e:
        print(f"rosters {season} unavailable ({e}); skipping")
        return None
    try:
        injuries = csv_rows(INJURY_URL.format(y=season))
    except Exception as e:
        print(f"injury reports {season} unavailable ({e}); using rosters only")
        injuries = []

    players, ids = {}, dict(gsis_to_sleeper)
    for r in roster:
        if r["sleeper_id"] and r["gsis_id"]:
            ids[r["gsis_id"]] = r["sleeper_id"]

    def mark(sid, week, team, code, name, pos):
        if week not in played or team not in played[week]:
            return
        p = players.setdefault(sid, {"n": name, "p": pos, "t": team, "w": {}})
        p["t"] = team
        cur = p["w"].get(str(week))
        if cur is None or RANK[code] > RANK[cur]:
            p["w"][str(week)] = code

    for r in roster:
        if r.get("game_type", "REG") != "REG" or r["status"] != "RES":
            continue
        if r["status_description_abbr"] in NOT_INJURY or not r["sleeper_id"]:
            continue
        mark(r["sleeper_id"], int(r["week"]), norm(r["team"]), "IR", r["full_name"], r["position"])
    for r in injuries:
        code = REPORT.get(r["report_status"])
        sid = ids.get(r["gsis_id"])
        if not code or not sid or r["game_type"] != "REG":
            continue
        mark(sid, int(r["week"]), norm(r["team"]), code, r["full_name"], r["position"])

    report_weeks = sorted({int(r["week"]) for r in injuries if r["game_type"] == "REG"})
    roster_weeks = sorted({int(r["week"]) for r in roster})
    byes = {}
    all_teams = set().union(*played.values()) if played else set()
    for week, teams in played.items():
        for t in all_teams - teams:
            byes.setdefault(t, []).append(week)
    return {
        "season": season,
        "lastWeek": max(report_weeks or roster_weeks or [0]),
        "byes": {t: sorted(w) for t, w in sorted(byes.items())},
        "players": dict(sorted(players.items())),
    }


def write_if_changed(path, obj):
    old = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        old.pop("updated", None)
    if old == obj:
        return False
    obj = {**obj, "updated": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="minutes")}
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"))
    return True


def main():
    os.makedirs(DATA, exist_ok=True)
    sched = schedule()
    cur = max(sched)
    try:
        sp = json.loads(get(SLEEPER_PLAYERS))
        gsis = {p["gsis_id"].strip(): sid for sid, p in sp.items() if p.get("gsis_id")}
    except Exception as e:
        print(f"Sleeper players unavailable ({e})")
        gsis = {}
    changed, seasons = [], []
    for season in sorted(sched):
        if season < MIN_SEASON:
            continue
        path = os.path.join(DATA, f"injuries_{season}.json")
        if os.path.exists(path) and season < cur:
            seasons.append(season)
            continue
        data = build_season(season, sched[season], gsis)
        if data is None:
            continue
        seasons.append(season)
        if write_if_changed(path, data):
            changed.append(season)
    with open(os.path.join(DATA, "seasons.json"), "w", encoding="utf-8") as f:
        json.dump(seasons, f)
    print("changed:", changed or "nothing")


if __name__ == "__main__":
    main()
