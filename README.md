# Sleeper Injury Tracker

Static single-page app that answers: **who in the league has had the worst injury luck?**

For each completed week it checks every player on every roster (IR slots included) against that week's NFL injury report and reserve lists:

- **Weeks out**: weeks a rostered player was on IR/PUP/NFI, listed Out, or listed Doubtful (toggle). Bye weeks don't count.
- **After a drop**: a player dropped while hurt (often a season-ending injury) keeps counting against the team that dropped him until he's healthy or another team picks him up. Toggle it off to count only rostered weeks.
- **Players**: how many different players missed time for the team.
- **Impact** (starter weeks lost): each week out weighted by how often that team started the player in weeks he was healthy. A full-time starter counts 1 per week out, a part-time flex ~0.3, a pure stash 0. With fewer than 3 healthy weeks on that team it falls back to how often the whole league started him that season, then the previous season.
- **Dropped hurt**: players cut while hurt.
- **Q wks**: weeks a rostered player was listed Questionable (not counted as out).

Pick a season or **All time**: all time follows the league back through its renewals (`previous_league_id`, 2020 on), groups by manager, and adds **Avg / season** and **Impact / season**.

Click a team for a week-by-week grid of each injured player (or a per-season breakdown in All time). Below the table: a heatmap (team × week, or team × season) and the costliest injuries.

Rosters come from each week's Sleeper matchups, so players picked up, dropped and traded are charged to whoever had them that week. Enter a Sleeper username to pick any of your leagues (kept in the URL as `?league=<id>`, `?season=all`; toggles as `?drops=0` / `?doubtful=0`).

## Data

`data/injuries_<season>.json` is built by `scripts/refresh_data.py` (stdlib Python) from [nflverse](https://nflverse.com) weekly rosters (reserve status, Sleeper ids) and injury reports. A nightly GitHub Action (`refresh-data.yml`) rebuilds the current season and commits changes. Seasons from 2020 on are available.

## Run locally

```bash
python3 -m http.server 8000   # then open http://localhost:8000
```

Deploys as-is on GitHub Pages (branch root).
