const { fotmobHeaders, loadFotmobValues } = require('../../fotmob-xmas');
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json'
};

const FOTMOB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Referer': 'https://www.fotmob.com/'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  await loadFotmobValues(); // on Netlify: the header values the DO server last fetched

  const { matchId } = event.queryStringParameters || {};
  if (!matchId) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, error: 'matchId required' }) };

  try {
    const url = `https://www.fotmob.com/api/data/matchDetails?matchId=${matchId}`;
    const res = await fetch(url, { headers: fotmobHeaders(url) });
    if (!res.ok) throw new Error(`FotMob returned HTTP ${res.status}`);

    const data = await res.json();
    const lineup = data?.content?.lineup;

    if (!lineup) throw new Error('No lineup data available yet');

    // FotMob lineupType is only a real, announced XI when it's not one of these placeholders:
    // 'predicted' (predicted XI), 'lastStarting11' (last match's XI shown before the predicted
    // one is ready), 'unavailable'/'none'/null. Everything else ('standard', 'confirmed', …)
    // means the actual XI is out.
    const UNCONFIRMED_LINEUP = new Set(['predicted', 'lastStarting11', 'unavailable', 'none', '']);
    // 2026-10-02: a 'standard' lineupType with NO players on either side (seen on Argentine
    // Primera fixtures a day out — Defensa y Justicia v San Lorenzo) is FotMob's empty shell, not
    // an announced XI. Confirmed also needs a full starting XI for both teams.
    const xi = (team) => (team?.starters || team?.players || []).length;
    const lineupConfirmed = !UNCONFIRMED_LINEUP.has(lineup.lineupType || '')
      && xi(lineup.homeTeam) >= 11 && xi(lineup.awayTeam) >= 11;

    const parseTeam = (team) => {
      if (!team) return null;
      const starters = (team.starters || team.players || []).map(p => ({
        id:        p.id,
        name:      p.name?.fullName || p.name,
        shirt:     p.shirt,
        position:  p.pos || p.role,
        isCaptain: p.captain || false,
      }));
      const bench = (team.bench || team.subs || []).map(p => ({
        id:       p.id,
        name:     p.name?.fullName || p.name,
        shirt:    p.shirt,
        position: p.pos || p.role,
      }));
      return { starters, bench };
    };

    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        ok: true,
        matchId,
        confirmed: lineupConfirmed,
        lineupType: lineup.lineupType,
        home: {
          id:     lineup.homeTeam?.id,
          name:   lineup.homeTeam?.name,
          lineup: parseTeam(lineup.homeTeam),
        },
        away: {
          id:     lineup.awayTeam?.id,
          name:   lineup.awayTeam?.name,
          lineup: parseTeam(lineup.awayTeam),
        },
      })
    };

  } catch (err) {
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({ ok: false, error: err.message })
    };
  }
};
