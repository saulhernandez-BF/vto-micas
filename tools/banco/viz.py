# Cuadros comparativos: misma escena en mano, contorno de la versión actual (rojo) vs corregida (verde) vs real (blanco)
import json, sys, subprocess, numpy as np, cv2
ph, L = sys.argv[1], sys.argv[2]
name = f'{ph}_{L}_mano'
out = f'/home/claude/bench/viz_{name}.png'
subprocess.run(['python3', 'gen.py', f'repo/media/test/{ph}.jpg', L, 'mano', '/tmp/vizf/', '/tmp/viz.json', '5'], check=True, capture_output=True)
tr = json.load(open('/tmp/viz.json'))
def ref(tag):
    d = json.load(open(f'res/{tag}/{ph}_normal_quieta.json'))
    rs = [r for r in d['rec'][len(d['rec']) // 2:] if r.get('polys')]
    return [np.mean([np.array(r['polys'][k]) for r in rs if len(r['polys'][k]) == len(rs[0]['polys'][k])], 0) for k in range(2)]
R = ref('final4')
A = {t: {r['i']: r for r in json.load(open(f'res/{t}/{name}.json'))['rec'] if r.get('polys')} for t in ['base4', 'final4']}
# cuadros con más movimiento procesados por ambas versiones
common = sorted(set(A['base4']) & set(A['final4']))
vel = lambda i: np.hypot(*(np.array(tr['mats'][min(i + 1, tr['n'] - 1)])[:, 2] - np.array(tr['mats'][i])[:, 2]))
pick = sorted([i for i in common if i > 30], key=vel)[-12::3][:4]
tiles = []
for i in sorted(pick):
    im = cv2.imread(f'/tmp/vizf/{i:04d}.jpg')
    M = np.array(tr['mats'][i])
    for k in range(2):
        t = (R[k] @ M[:, :2].T + M[:, 2]).astype(np.int32)
        cv2.polylines(im, [t], True, (255, 255, 255), 2, cv2.LINE_AA)
    for tag, col in [('base4', (60, 60, 235)), ('final4', (80, 200, 60))]:
        r = A[tag][i]
        if r['tintA'] <= 0.5: continue
        for k in range(2):
            cv2.polylines(im, [np.array(r['polys'][k]).astype(np.int32)], True, col, 2, cv2.LINE_AA)
    c = np.array(tr['mats'][i])[:, :2] @ np.array([270, 288]) + np.array(tr['mats'][i])[:, 2]
    x0, y0 = int(np.clip(c[0] - 150, 0, 240)), int(np.clip(c[1] - 90, 0, 540))
    tiles.append(cv2.resize(im[y0:y0 + 180, x0:x0 + 300], (600, 360)))
cv2.imwrite(out, np.vstack([np.hstack(tiles[:2]), np.hstack(tiles[2:4])]))
print(out, pick)
