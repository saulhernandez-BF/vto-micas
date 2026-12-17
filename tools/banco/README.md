# Banco de luz × movimiento (17-dic-2026)

Simula la cámara frontal del iPad mini en tienda y corre el VTO real, cuadro por cuadro, con reloj virtual.

- `gen.py`: video sintético a partir de una foto de QA (`media/test`, solo uso interno). Simula 8 luces (normal, tenue,
  oscura, cálida, contraluz, cenital, lateral, fluorescente), la exposición automática de iOS (hasta 1/30 s y ganancia
  10×), el desenfoque por movimiento, el ruido y la reducción de ruido. Movimientos: `quieta` (referencia), `base`
  (tablet fija) y `mano` (balanceo del brazo, temblor y reacomodos).
- `run.mjs`: Chromium headless con cámara falsa (`canvas.captureStream`). El tiempo que ve la app avanza 33 ms por
  cuadro; el costo de procesar se escala para emular el equipo (`mini4` ≈ A8 en modo ligero, `mini5` ≈ A12) y se
  saltan cuadros como en la tablet.
- `analyze.py`: compara contra la referencia: % del tiempo con mica pintada y bien puesta (IoU ≥ 0.75), % con mica,
  IoU, desfase del centro (% del ancho entre ojos) y falsos positivos en caras sin lentes (r4, x4).

Uso (carpeta de trabajo con `repo/` = copia del sitio servida con `PORT=5173 node serve.mjs`):

    ./matrix.sh <etiqueta> mini4 5173 repo      # matriz completa (~45 min)
    python3 analyze.py <etiqueta_antes> <etiqueta_despues>
