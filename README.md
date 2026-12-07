# 🧩 JADRI

Rompecabezas cooperativo multijugador en tiempo real (Node.js + Socket.IO + Canvas).

## Ejecutar

```
npm install
npm start
```

Abre http://localhost:3000, crea una sala y comparte el enlace (o el código de 4 letras).

## Jugar con amigos

- **Misma red (WiFi de casa):** al arrancar, el servidor imprime una dirección tipo `http://192.168.x.x:3000`. Tus amigos la abren en su navegador. Puede que Windows pida permitir Node.js en el firewall.
- **Por internet:** publícalo en Railway (ver abajo).

## Publicar en Railway

El proyecto ya trae `railway.json` (arranque y chequeo de salud) y detecta solo el disco persistente.

1. **Sube el código a GitHub** (repositorio nuevo, puede ser privado).
2. En [railway.com](https://railway.com): **New Project → Deploy from GitHub repo** → elige el repositorio. Railway instala dependencias y arranca con `npm start`. Cada `git push` vuelve a publicar.
3. **Disco para las partidas:** en el servicio, clic derecho → **Attach Volume**, ruta de montaje `/data`. El servidor usa esa carpeta automáticamente (variable `RAILWAY_VOLUME_MOUNT_PATH`). Sin Volume, las partidas se borran en cada despliegue.
4. **Dirección pública:** Settings → Networking → **Generate Domain** (te da algo como `jadri.up.railway.app`).
5. **Dominio propio (opcional):** Settings → Networking → **Custom Domain** → escribe tu dominio (ej. `jadri.com`). Railway te muestra un registro DNS (CNAME) para pegar en tu registrador. El HTTPS es automático.

## Nombre de jugador

A quien entra por primera vez se le pone un apodo al azar (por ejemplo "Ajolote Noble" o "Swift Fox" en inglés). Se puede cambiar escribiendo cualquier otro nombre o pidiendo otro apodo con el botón del dado. El nombre se recuerda en cada navegador.

## Opciones de sala

- **Forma de las piezas:** Cuadrícula, Triángulos, Hexágonos, Rombos o Cristales (mosaico irregular).
- **Bordes:** Pestañas, Ondas o Rectos (sin pistas por la forma).
- **Modo de armado:** Normal, Giradas (girar con clic derecho, tecla R o doble toque), Sin pistas (sin imagen guía ni marco) o Extremo (giradas y sin pistas).

## Herramientas en la partida

Barra a la izquierda (abajo en celulares):

- **Imagen de referencia (I):** ventanita flotante con la imagen; se mueve arrastrando su barra y se agranda por la esquina. Al tocarla se abre ampliada para hacer zoom (rueda, pellizco o doble clic) y moverse. No aparece en los modos sin pistas.
- **Reordenar piezas sueltas:** acomoda en filas alrededor del marco las piezas que no están unidas a nada; las del borde quedan más cerca.
- **Selección múltiple (S):** toca o haz clic en varias piezas, o arrastra un rectángulo, y muévelas juntas. En computadora también funciona Shift + clic / Shift + arrastrar. Esc quita la selección.
- **Bloquear tablero (B):** la vista ya no se mueve ni hace zoom (para no moverla por accidente).
- **Sonido (M):** sonido al encajar piezas y al completar el rompecabezas. Al encajar, las piezas también destellan.

## Idiomas

El sitio está en español e inglés. Se elige solo según el idioma del navegador; se cambia desde el engrane (⚙ → Idioma) o con `?lang=en` / `?lang=es` en la dirección, y la elección se recuerda. Los textos están en `public/i18n.js`: en el HTML se marcan con `data-i18n` (y `data-i18n-title`, `-aria`, `-placeholder`, `-desc`) y en el código se usan con `t('clave')`.

La geometría está en `public/geometry.js` y la usan tanto el servidor como el navegador: con la misma "receta" (forma, bordes, cantidad, semilla) los dos generan exactamente las mismas piezas.

## Prueba de interés: rompecabezas impreso

Al completar un rompecabezas aparece "Llévatelo a casa: ¿lo quieres impreso?". Todavía no se vende nada: solo se pregunta correo, tamaño y cuánto pagarían, para medir si hay demanda.

- Las respuestas (y los clics en el botón, aunque no llenen el formulario) se guardan en `print-interest.jsonl` dentro de la carpeta de datos (en Railway, el Volume).
- Para ver el resumen: define la variable de entorno `ADMIN_KEY` en Railway con una clave larga y abre `https://jadri.io/api/print-interest?key=TU_CLAVE`. Sin `ADMIN_KEY` la página no existe (404).

## Publicar en itch.io

itch.io no puede correr el servidor, así que la página de itch muestra jadri.io dentro de un iframe: todos juegan en el mismo servidor.

1. Comprime `itch/index.html` en un `.zip` (en PowerShell: `Compress-Archive itch\index.html itch\jadri-itch.zip -Force`).
2. En itch.io: Kind of project **HTML**, sube el `.zip` y marca **This file will be played in the browser**.
3. Tamaño de la ventana 1280 × 800, con **Fullscreen button** y **Mobile friendly** activados.

Dentro de itch, el nombre y las partidas recientes se guardan aparte de los de jadri.io (los navegadores separan los datos de las páginas incrustadas).

## Partidas guardadas

- Cada partida se guarda sola en `data/rooms/` (un `.json` con las piezas y un `.img` si se subió una foto).
- Para continuar: entra con el mismo enlace o código, o usa la lista **Continuar partida** de la portada (se guarda en cada navegador).
- El cronómetro solo cuenta el tiempo con alguien en la sala.
- Si el servidor se reinicia, los jugadores conectados vuelven a entrar solos.
- Las partidas que nadie abre en 60 días se borran.
- La carpeta de datos se puede cambiar con la variable de entorno `DATA_DIR` (en Railway se usa sola la del Volume).

## Licencia

JADRI es software libre bajo la licencia **GNU Affero General Public License v3.0** (ver [LICENSE](LICENSE)).
Puedes usarlo, estudiarlo y modificarlo; si publicas una versión modificada (incluso solo como sitio web),
debes compartir su código fuente con la misma licencia.

## Cómo funciona

- `server.js` guarda el estado oficial de cada sala: posición y giro de cada pieza, grupos unidos y quién arrastra qué (bloqueo para que dos personas no muevan lo mismo).
- Al soltar o girar una pieza, el servidor revisa si quedó cerca de una vecina correcta y con el mismo giro, y las une (también encaja en el marco si está derecha).
- `public/geometry.js` genera las formas de las piezas.
- `public/client.js` dibuja la mesa, las piezas y los cursores de los demás jugadores.
