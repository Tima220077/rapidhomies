#!/usr/bin/env python3
"""Build the puzzle shards in pz/ from the lichess puzzle database (CC0, database.lichess.org).
stdin: the decompressed CSV. Output: pz/<theme>/<band>.json, each a list of
[id, fen, moves, rating, themes] (fen is BEFORE the opponent's move; moves[0] is that move).
A fixed seed keeps the sample the same on every run, so ids already shown to a player stay valid."""
import csv, json, os, random, sys

THEMES = ['fork', 'pin', 'skewer', 'hangingPiece', 'discoveredAttack', 'defensiveMove', 'intermezzo', 'mateIn1', 'mateIn2',
          'exposedKing', 'capturingDefender', 'quietMove', 'endgame', 'crushing', 'short', 'advantage']
KEEP = set(THEMES) | {'mateIn3', 'mateIn4', 'mateIn5', 'long', 'veryLong', 'oneMove'}
BANDS = list(range(600, 2900, 100))
PER = int(os.environ.get('PER', '150'))
rnd = random.Random(20261216)
res = {(t, b): [] for t in THEMES for b in BANDS}
seen = {k: 0 for k in res}
rd = csv.reader(sys.stdin)
head = next(rd)
ix = {k: i for i, k in enumerate(head)}
n = 0
for row in rd:
    try:
        rating, rd_, pop, plays = int(row[ix['Rating']]), int(row[ix['RatingDeviation']]), int(row[ix['Popularity']]), int(row[ix['NbPlays']])
    except Exception:
        continue
    if rd_ > 80 or pop < 85 or plays < 300:
        continue
    b = rating // 100 * 100
    if b < BANDS[0] or b > BANDS[-1]:
        continue
    th = row[ix['Themes']].split()
    keep = [t for t in th if t in KEEP]
    item = None
    for t in th:
        k = (t, b)
        if k not in res:
            continue
        if item is None:
            item = [row[ix['PuzzleId']], row[ix['FEN']], row[ix['Moves']], rating, ' '.join(keep)]
        seen[k] += 1
        r = res[k]
        if len(r) < PER:
            r.append(item)
        else:
            j = rnd.randrange(seen[k])
            if j < PER:
                r[j] = item
    n += 1
idx = {}
for (t, b), r in res.items():
    if not r:
        continue
    os.makedirs(f'pz/{t}', exist_ok=True)
    r.sort(key=lambda x: x[0])
    with open(f'pz/{t}/{b}.json', 'w') as f:
        json.dump(r, f, separators=(',', ':'))
    idx.setdefault(t, {})[b] = len(r)
with open('pz/index.json', 'w') as f:
    json.dump({'per': PER, 'source': 'lichess puzzle database (CC0)', 'themes': idx}, f, separators=(',', ':'))
print('kept', n, 'shards', sum(len(v) for v in idx.values()), file=sys.stderr)
