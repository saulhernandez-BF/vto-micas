"""Integra al catálogo los ajustes medidos en tienda con la herramienta ?ajuste.

Uso (desde tools/catalogo/):
  python3 apply_tunes.py <ajustes.json> [--reset id1,id2,...]

- Modelos marcados "listo": se guarda su ajuste fino (tune, o tunes[talla] si se ajustó por talla)
  y tuneOk=true (la herramienta ?ajuste ya no los pide). Por talla: tunesOk=[tallas aprobadas];
  tuneOk sólo cuando todas las tallas están aprobadas.
- Se puede correr varias veces (una por vuelta en tienda); cada vuelta sólo agrega/actualiza.
- --reset: modelos con problemas → vuelven a valores de fábrica y quedan pendientes para otra vuelta.
- "no-esta": no se toca.
- Los modelos de excluir.txt se ignoran (y se quitan del catálogo).
"""
import json, sys, os
HERE = os.path.dirname(os.path.abspath(__file__))
CAT = os.path.join(HERE, '../../catalog/models.json')

def excluded():
    p = os.path.join(HERE, 'excluir.txt')
    return {l.split('#')[0].strip() for l in open(p, encoding='utf-8')} - {''} if os.path.exists(p) else set()

def main():
    src = sys.argv[1]
    reset = set()
    if '--reset' in sys.argv: reset = {x.strip() for x in sys.argv[sys.argv.index('--reset') + 1].split(',') if x.strip()}
    J = json.load(open(src, encoding='utf-8')); rows = J['models']
    # Ajustes exportados antes de v0.9.26 (sin "persp") traían metida la perspectiva de la tablet; con la perspectiva
    # calculada ya no sirven (ver perspectiva.py). Sólo se aceptan ajustes hechos desde v0.9.26.
    if not J.get('persp'):
        sys.exit('Este archivo es de antes de v0.9.26 (sin perspectiva): sus ajustes ya no aplican. Vuelve a ajustar en tienda.')
    persp = 1
    D = json.load(open(CAT, encoding='utf-8'))
    ex = excluded()
    before = len(D['models'])
    D['models'] = [m for m in D['models'] if m['id'] not in ex]
    by = {m['id']: m for m in D['models']}
    unknown = sorted({r['id'] for r in rows} - set(by) - ex) + sorted(reset - set(by))
    applied, cleared = [], []
    for mid in reset:
        m = by.get(mid)
        if m: [m.pop(k, None) for k in ('tune', 'tunes', 'tuneOk', 'tunesOk')]; cleared.append(mid)
    for r in rows:
        mid, talla = r['id'], r.get('talla') or ''
        m = by.get(mid)
        if not m or mid in reset or r.get('status') != 'listo': continue
        t = {'k': round(r.get('k', 1) / persp, 4), 'dy': r.get('dy', 0), 'dbx': r.get('dbx', 0)}
        nondefault = abs(t['k'] - 1) > 1e-4 or t['dy'] or t['dbx']
        if talla:
            if nondefault: m.setdefault('tunes', {})[talla] = t
            else: m.get('tunes', {}).pop(talla, None)
            ok = m.setdefault('tunesOk', [])
            if talla not in ok: ok.append(talla)
            # el modelo queda aprobado sólo cuando todas sus tallas lo están
            tallas = [z.get('talla') for z in m.get('sizes', [])]
            if tallas and all(z in ok for z in tallas): m['tuneOk'] = True
        else:
            if nondefault: m['tune'] = t
            else: m.pop('tune', None)
            m['tuneOk'] = True
        applied.append(mid + (f'@{talla}' if talla else ''))
    json.dump(D, open(CAT, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print(f'modelos: {before} → {len(D["models"])} (excluidos: {", ".join(sorted(ex)) or "—"})')
    print(f'ajustes aplicados: {len(applied)}  ·  regresados a fábrica: {len(cleared)}')
    if unknown: print('no encontrados en el catálogo:', ', '.join(unknown))

if __name__ == '__main__': main()
