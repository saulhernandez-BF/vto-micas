import json, sys, numpy as np
sys.argv += []
tag, name = sys.argv[1], sys.argv[2]
d = json.load(open(f'res/{tag}/{name}.json')); tr = json.load(open(f'res/{tag}/{name}.truth.json'))
ref = json.load(open(f'res/{tag}/{name.split("_")[0]}_normal_quieta.json'))
rr = [r for r in ref['rec'][len(ref['rec'])//2:] if r.get('polys')]
c0 = np.mean([np.mean(np.array(r['polys'][0]),0) for r in rr],0); c1 = np.mean([np.mean(np.array(r['polys'][1]),0) for r in rr],0)
def T(i, c): A = np.array(tr['mats'][i % tr['n']]); return A[:, :2] @ c + A[:, 2]
recs = [r for r in d['rec'] if r.get('polys') and r['i'] >= 30]
s = np.median([r['s'] for r in recs])
for k in range(0, 6):
    e = [np.linalg.norm(np.mean(np.array(r['polys'][0]),0) - T(r['i'] - k, c0)) for r in recs]
    print(f'retraso {k} cuadros: error mediano {np.median(e):.1f}px = {100*np.median(e)/s:.0f}% de s  (s={s:.0f}px)')
