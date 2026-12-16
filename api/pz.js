// Short lichess puzzles for the screen shown while a player's games are analysed (lichess puzzle database, CC0).
// The CDN keeps each batch for an hour, so lichess sees about one request per level per hour instead of
// one per player per puzzle, and a player is never stopped by lichess's per-device request limit.
const LEVELS = ['easiest', 'easier', 'normal', 'harder', 'hardest'];

module.exports = async (req, res) => {
  const lv = LEVELS.includes(req.query.d) ? req.query.d : 'normal';
  try {
    const r = await fetch(`https://lichess.org/api/puzzle/batch/short?nb=40&difficulty=${lv}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'rapidhomies.vercel.app chess coach' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error('lichess ' + r.status);
    const j = await r.json();
    const puzzles = (j.puzzles || []).filter(p => p && p.puzzle && p.game && p.game.pgn).map(p => ({
      id: p.puzzle.id, pgn: p.game.pgn, solution: p.puzzle.solution, rating: p.puzzle.rating, themes: p.puzzle.themes,
    }));
    if (!puzzles.length) throw new Error('empty');
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json({ puzzles });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String((e && e.message) || e) });
  }
};
