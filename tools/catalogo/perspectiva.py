"""Ajustes de tienda hechos sin perspectiva (hasta v0.9.25): traían metido el efecto de que la mica está ~2.5 cm
más cerca de la cámara que los ojos (a la distancia de la tablet se ve ≈ ×1.105 más grande y más lejos del centro
de la imagen → más baja y más separada). Desde v0.9.26 el probador calcula esa perspectiva para cada persona.
Validado con 69 fotos de B&F con lentes de sol (18 con máscara confiable), coincidencia con la mica real:
con los ajustes de tienda 0.78 · sólo el tamaño propio de cada modelo (k / 1.105) 0.85 · plano sin ajustes 0.89
(el mejor posible moviéndolo a mano: 0.90). Así que se usa el plano sin ajustes. El ajuste original queda en
tuneTienda / tunesTienda (y tuneOk) por si se quiere regresar. Se corre UNA vez.
Uso (desde tools/catalogo/): python3 perspectiva.py"""
import json, os
HERE = os.path.dirname(os.path.abspath(__file__))
CAT = os.path.join(HERE, '../../catalog/models.json')
F = 1.105  # mediana de k de los 113 ajustes de tienda; coincide con la perspectiva a ~33 cm
D = json.load(open(CAT, encoding='utf-8'))
if D.get('tunesPersp'):
    print('ya convertido'); raise SystemExit
n = 0
for m in D['models']:
    if m.get('tune'): m['tuneTienda'] = m.pop('tune'); n += 1
    if m.get('tunes'): m['tunesTienda'] = m.pop('tunes'); n += 1
D['tunesPersp'] = True
json.dump(D, open(CAT, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
print('ajustes convertidos:', n)
