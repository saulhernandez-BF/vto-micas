# Métricas del banco: compara cada corrida contra la referencia (misma foto, luz normal, sin movimiento)
# python3 analyze.py <tag> [tag2]  → tabla por luz × movimiento
import json, sys, glob, os
import numpy as np, cv2

W, H = 540, 720
NEG = {'r4', 'x4'}
WARM = 30  # cuadros de cámara iniciales que no cuentan (arranque)

def mask(poly):
    m = np.zeros((H, W), np.uint8)
    cv2.fillPoly(m, [np.round(np.array(poly) * 4).astype(np.int32)], 1, lineType=cv2.LINE_8, shift=2)
    return m

def refmasks(tag, ph):
    d = json.load(open(f'res/{tag}/{ph}_normal_quieta.json'))
    rs = [r for r in d['rec'][len(d['rec']) // 2:] if r.get('polys') and r['tintA'] > 0.5]
    if not rs: return None
    out = []
    for k in range(2):
        acc = sum(mask(r['polys'][k]).astype(np.float32) for r in rs) / len(rs)
        out.append((acc >= 0.5).astype(np.uint8))
    return out

def analyze(tag):
    rows = {}
    refs = {}
    for f in sorted(glob.glob(f'res/{tag}/*.json')):
        if f.endswith('.truth.json'): continue
        d = json.load(open(f))
        ph, L, M = d['ph'], d['L'], d['M']
        if M == 'quieta': continue
        truth = json.load(open(f.replace('.json', '.truth.json')))
        rec = [r for r in d['rec'] if 'i' in r]
        # sólo la segunda vuelta + final de la primera (después del arranque)
        rec = rec[[k for k, r in enumerate(rec)].__len__() and next((k for k, r in enumerate(rec) if r['i'] >= WARM), 0):]
        n = len(rec)
        tint = [r for r in rec if r['tintA'] > 0.5]
        res = {'n': n, 'tinte': len(tint) / max(1, n), 'face': sum(r['face'] for r in rec) / max(1, n)}
        if ph not in NEG:
            if ph not in refs: refs[ph] = refmasks(tag, ph)
            ref = refs[ph]
            ious, good, errs = [], 0, []
            for r in rec:
                if r['tintA'] <= 0.5 or not r.get('polys'): continue
                A = np.array(truth['mats'][r['i']], np.float32)
                iou_l = []
                for k in range(2):
                    t = cv2.warpAffine(ref[k], A, (W, H), flags=cv2.INTER_NEAREST)
                    m = mask(r['polys'][k])
                    u = np.logical_or(t, m).sum()
                    iou_l.append(np.logical_and(t, m).sum() / u if u else 0)
                iou = float(np.mean(iou_l)); ious.append(iou)
                ty, tx = np.nonzero(t); my_, mx_ = np.nonzero(m)
                if len(tx) and len(mx_): errs.append(np.hypot(tx.mean() - mx_.mean(), ty.mean() - my_.mean()) / max(1, r['s']))
                if iou >= 0.75: good += 1
            res['iou'] = float(np.median(ious)) if ious else 0
            res['bien'] = good / max(1, n)
            res['err'] = float(np.median(errs)) if errs else float('nan')   # % del tiempo con mica pintada Y bien puesta
        rows[(ph, L, M)] = res
    return rows

def table(rows, key):
    lights = ['normal', 'tenue', 'oscura', 'calida', 'contraluz', 'cenital', 'lateral', 'fluorescente']
    out = {}
    for M in ['base', 'mano']:
        for L in lights:
            v = [r[key] for (ph, l, m), r in rows.items() if l == L and m == M and ph not in NEG and key in r]
            fp = [r['tinte'] for (ph, l, m), r in rows.items() if l == L and m == M and ph in NEG]
            out[(L, M)] = (np.mean(v) if v else float('nan'), np.mean(fp) if fp else float('nan'))
    return out

if __name__ == '__main__':
    tags = sys.argv[1:]
    R = {t: analyze(t) for t in tags}
    print('luz × movimiento | ' + ' | '.join(f'{t}: bien% · tinte% · IoU · desfase · falso+%' for t in tags))
    for M in ['base', 'mano']:
        for L in ['normal', 'tenue', 'oscura', 'calida', 'contraluz', 'cenital', 'lateral', 'fluorescente']:
            cells = []
            for t in tags:
                b, fp = table(R[t], 'bien')[(L, M)]
                ti, _ = table(R[t], 'tinte')[(L, M)]
                io, _ = table(R[t], 'iou')[(L, M)]
                er, _ = table(R[t], 'err')[(L, M)]
                cells.append(f'{100*b:5.0f} · {100*ti:4.0f} · {io:.2f} · {100*er:4.1f}% · {100*fp:3.0f}')
            print(f'{L:12s} {M:5s} | ' + ' | '.join(cells))
    json.dump({t: {'|'.join(k): v for k, v in R[t].items()} for t in tags}, open('res/summary_' + '_'.join(tags) + '.json', 'w'), indent=1)
