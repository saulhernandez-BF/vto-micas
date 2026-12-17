# Genera un video .y4m que simula la cámara frontal de un iPad mini en tienda:
# escena (foto de QA) × iluminación → exposición automática (tiempo de exposición y ganancia) →
# desenfoque por movimiento (velocidad × exposición) → ruido de sensor → reducción de ruido → sRGB.
# Uso: python3 gen.py foto.jpg luz movimiento salida.y4m truth.json [segundos]
import sys, json, math
import numpy as np, cv2

W, H, FPS = 540, 720, 30
rng = np.random.default_rng(7)

def srgb2lin(x): return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
def lin2srgb(x):
    x = np.clip(x, 0, 1); return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)

def compose(path):
    import os
    img = cv2.imread(path)
    fj = json.load(open(os.path.join(os.path.dirname(__file__), 'faces.json')))[os.path.basename(path)[:-4]]
    k = img.shape[1] / fj['W']                     # el VTO escala la foto a 1280 de ancho
    r, l = np.array(fj['r']) * k, np.array(fj['l']) * k
    d = np.hypot(*(l - r)); c = (r + l) / 2
    # comisuras externas ≈ 26 % del ancho del cuadro (cliente a ~45 cm de la tablet), ojos a 40 % de alto
    s = 0.22 * W / d
    M = np.float32([[s, 0, W / 2 - c[0] * s], [0, s, H * 0.40 - c[1] * s]])
    out = cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_AREA, borderMode=cv2.BORDER_REFLECT)
    return srgb2lin(out[..., ::-1].astype(np.float32) / 255), (W / 2, H * 0.40)

# Iluminación: mapa multiplicativo (por canal) + nivel global de la escena (1 = tienda bien iluminada)
def lighting(name, shape, fc):
    yy, xx = np.mgrid[0:shape[0], 0:shape[1]].astype(np.float32)
    one = np.ones(shape[:2], np.float32)
    rgb = np.array([1, 1, 1], np.float32)
    lvl, add = 1.0, None
    m = one
    if name == 'normal': lvl = 1.0
    elif name == 'tenue': lvl = 0.30
    elif name == 'oscura': lvl = 0.04
    elif name == 'calida': lvl = 0.40; rgb = np.array([1.25, 0.95, 0.55], np.float32)   # foco cálido 2700 K
    elif name == 'contraluz':  # ventana / vitrina detrás: fondo muy brillante, cara en sombra
        lvl = 0.35
        d = np.hypot((xx - fc[0]) / (shape[1] * 0.30), (yy - fc[1]) / (shape[0] * 0.33))
        add = np.clip(d - 0.8, 0, 1)[..., None] * 3.0
    elif name == 'cenital':  # spot del techo: frente iluminada, ojos en sombra de las cejas
        lvl = 0.6
        m = np.interp(yy, [0, fc[1] - 60, fc[1], fc[1] + 60, shape[0]], [1.8, 1.6, 0.28, 0.6, 0.7]).astype(np.float32)
    elif name == 'lateral':
        lvl = 0.5; m = np.interp(xx, [fc[0] - 150, fc[0] + 150], [2.0, 0.2]).astype(np.float32)
    elif name == 'fluorescente': lvl = 0.45  # + parpadeo 100/120 Hz que la cámara ve como pulsos
    return lvl, m[..., None] * rgb, add

def trajectory(kind, n):
    t = np.arange(n) / FPS
    if kind == 'quieta':  # referencia: sin movimiento
        z = np.zeros(n); return z, z, z, z + 1
    if kind == 'base':   # tablet fija en base: sólo se mueve la persona, despacio
        tx = 8 * np.sin(2 * np.pi * 0.25 * t); ty = 5 * np.sin(2 * np.pi * 0.17 * t + 1)
        rot = 1.5 * np.sin(2 * np.pi * 0.2 * t); sc = 1 + 0.02 * np.sin(2 * np.pi * 0.13 * t)
    else:                # en mano: balanceo del brazo + temblor + reacomodos bruscos
        tx = 45 * np.sin(2 * np.pi * 0.7 * t) + 3 * np.sin(2 * np.pi * 4.3 * t) + 2 * np.sin(2 * np.pi * 7.1 * t + 2)
        ty = 30 * np.sin(2 * np.pi * 0.55 * t + 1) + 3 * np.sin(2 * np.pi * 5.2 * t + 1)
        jolt = np.zeros(n)
        for t0 in (1.6, 3.4, 5.0):
            jolt += 60 * (1 / (1 + np.exp(-(t - t0) * 9)) - 0.5)
        tx = tx + jolt
        rot = 4 * np.sin(2 * np.pi * 0.45 * t) + 0.6 * np.sin(2 * np.pi * 4.8 * t)
        sc = 1 + 0.07 * np.sin(2 * np.pi * 0.35 * t)
    return tx, ty, rot, sc

def main():
    photo, light, motion, out, truth = sys.argv[1:6]
    secs = float(sys.argv[6]) if len(sys.argv) > 6 else 7
    n = int(secs * FPS)
    base, fc = compose(photo)
    lvl, mp, add = lighting(light, base.shape, fc)
    scene = base * mp * lvl
    if add is not None: scene = scene + add * 0.5
    tx, ty, rot, sc = trajectory(motion, n + 1)
    # Exposición automática (iOS): en tienda bien iluminada ≈ 1/60 s y ganancia 1. Con menos luz alarga la
    # exposición hasta 1/30 s (⇒ más desenfoque por movimiento) y luego sube ganancia hasta 10× (⇒ ruido).
    cen = lambda im: 0.5 * float(im[int(H * .25):int(H * .6), int(W * .3):int(W * .7)].mean()) + 0.5 * float(im.mean())  # medición: cara + cuadro completo
    need = cen(base) / max(cen(scene), 1e-5)
    t_exp = float(min(1 / 30, need / 60))
    gain = float(np.clip(need / (t_exp * 60), 1, 10))
    cw = cen(scene)
    frames, mats = [], []
    import os
    jpg = out.endswith('/')
    if jpg: os.makedirs(out, exist_ok=True); f = None
    else:
        f = open(out, 'wb'); f.write(f'YUV4MPEG2 W{W} H{H} F{FPS}:1 Ip A1:1 C420jpeg\n'.encode())
    for i in range(n):
        c = (W / 2, H * 0.40)
        A = cv2.getRotationMatrix2D(c, rot[i], sc[i]); A[0, 2] += tx[i]; A[1, 2] += ty[i]
        mats.append(A.tolist())
        img = cv2.warpAffine(scene, A, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
        # desenfoque por movimiento: desplazamiento de la cara durante la exposición
        vx = (tx[i + 1] - tx[i]) * FPS; vy = (ty[i + 1] - ty[i]) * FPS
        vr = (rot[i + 1] - rot[i]) * FPS * math.pi / 180 * 120   # rotación → px en el borde de la cara
        L = math.hypot(vx, vy) * t_exp + abs(vr) * t_exp
        if L > 0.7:
            k = int(math.ceil(L)) | 1; ker = np.zeros((k, k), np.float32)
            ang = math.atan2(vy, vx); cxk = k // 2
            for s in np.linspace(-L / 2, L / 2, k * 3):
                ker[int(round(cxk + s * math.sin(ang))), int(round(cxk + s * math.cos(ang)))] += 1
            img = cv2.filter2D(img, -1, ker / ker.sum())
        flick = 1.0
        if light == 'fluorescente': flick = 1 + 0.12 * math.sin(i * 2.1) + 0.05 * rng.standard_normal()
        sens = img * (t_exp * 60) * flick           # señal en el sensor (1 = tienda normal)
        # ruido de sensor: disparo (∝ √señal) + lectura; la ganancia amplifica ambos
        noise = gain * np.sqrt(np.clip(sens, 0, None) * 0.002 + 0.004 ** 2)
        sig = sens * gain + noise * rng.standard_normal(sens.shape).astype(np.float32)
        if gain > 1.5:  # reducción de ruido del ISP: suaviza (y se come detalle fino)
            sd = 0.35 * math.log2(gain)
            sig = cv2.GaussianBlur(sig, (0, 0), sd)
        rgb = (lin2srgb(sig) * 255).astype(np.uint8)
        # código de cuadro (16 bits) en la esquina inferior izquierda
        for b in range(16):
            v = 255 if (i >> b) & 1 else 0
            rgb[H - 8:H, b * 8:(b + 1) * 8] = v
        if jpg: cv2.imwrite(f'{out}{i:04d}.jpg', np.ascontiguousarray(rgb[..., ::-1]), [cv2.IMWRITE_JPEG_QUALITY, 94]); continue
        yuv = cv2.cvtColor(np.ascontiguousarray(rgb[..., ::-1]), cv2.COLOR_BGR2YUV_I420)
        f.write(b'FRAME\n'); f.write(yuv.tobytes())
    if f: f.close()
    json.dump({'mats': mats, 't_exp': t_exp, 'gain': gain, 'faceLvl': float(cw), 'n': n}, open(truth, 'w'))
    print(f'{light}/{motion}: exp 1/{1/t_exp:.0f}s ganancia {gain:.1f}x')

main()
