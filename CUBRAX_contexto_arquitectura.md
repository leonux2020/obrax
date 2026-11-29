# CUBRAX — Guía de arquitectura viva

PWA offline-first de cubicación y presupuestos para construcción.

Este documento describe el estado **real** del código y es corto a propósito: ante una duda manda el código.
`tests/ci-workflow.test.js` falla si el documento crece de tamaño o cita rutas que ya no existen.

## 1. Stack real y restricciones

| Área | Realidad |
| --- | --- |
| UI | React 18.3 en JavaScript + JSX (sin TypeScript, sin ESLint) |
| Bundler | Vite 5.4 (`vite.config.js`), `base: './'`, sin sourcemaps, `console` eliminado en producción |
| Estilos | Tailwind 3.4 + PostCSS; OLED negro puro; único color de marca `brand` (`tailwind.config.js`) |
| Storage | IndexedDB nativa (base `obrax`, `src/lib/db.js`) + localStorage para flags (`cp.*.vN`) |
| PDF | jsPDF 4.2, importado bajo demanda (`src/lib/pdf.js`, `src/lib/reportPdf.js`) |
| Google | Identity Services + REST directo de Drive v3 y Sheets v4 (scopes `drive.file` y `spreadsheets`) |
| IA | Gemini desde el navegador con la clave del usuario (BYOK) en la cabecera `x-goog-api-key`, nunca en la URL: `src/lib/gemini.js`, `src/lib/geminiKey.js` |
| Tests | Vitest 2.1 + `fake-indexeddb` + `happy-dom` |

Restricciones que no se negocian:

- **Solo 3 dependencias de producción**: `react`, `react-dom` y `jspdf`.
  - Todo lo demás es código propio o `devDependencies`.
- **Sin backend propio**: no hay funciones serverless ni API.
  - El navegador habla directo con Google, open-meteo, Nominatim y open.er-api.com.
- **Node ≥ 18.17** (`package.json`); el CI usa Node 20.
- **Estética Zero-Stress** (`.cursorrules`): sin bordes ni divisores agresivos, sin gris genérico, sin anillos de foco.
- La CSP y las cabeceras de seguridad tienen fuente única en `security/policy.js`.
  - `vercel.json` las replica y `tests/usability.test.js` comprueba que no divergen.

## 2. Mapa de carpetas

| Ruta | Responsabilidad |
| --- | --- |
| `src/main.jsx`, `src/App.jsx` | Arranque y componente raíz: estado de proyectos, persistencia con debounce, sync y navegación |
| `src/lib/` | Lógica de negocio pura y testeable; solo los `use*.js(x)` dependen de React |
| `src/components/` | UI: `workspace/` = bloques de la obra, `squadra/` = cuadrilla, `AppShell` y `DesktopLayout` = layouts |
| `src/data/baseCatalog.js` | Catálogo base de precios en USD (piso offline), generado por `scripts/gen-base-catalog.mjs` |
| `src/pwa/`, `src/brand/` | Instalación PWA e identidad visual |
| `plugins/` | Plugin Vite `pwa-brand.js`: manifest, iconos, CSP y `sw.js` versionado desde `sw.template.js` |
| `security/policy.js` | Fuente única de CSP y cabeceras |
| `scripts/` | Generadores de catálogo y marca |
| `tests/` | Suite Vitest, con `helpers/` (harness de App, `fakeDrive.js`, dispositivo, Gemini) y `setup/` |
| `.github/workflows/ci.yml` | Verificación en `main` y en pull requests |

Módulos clave de `src/lib/`:

- **Cálculo y precios**
  - `calc.js`, `tasks.js`, `catalog.js`, `pricing.js`, `engine.js`
  - `capsule.js`, `priceBook.js`, `priceRegistry.js`, `machinery.js`
- **Región e idioma**
  - `regions.js`, `fx.js`, `geo.js`, `i18n.jsx`, `dict*.js`
- **Proyecto**
  - `projects.js` (modelo y semáforo de plazos), `draft.js` (borrador y partidas)
  - `ledger.js` (pagos, anticipos, gastos, bitácora), `signature.js`, `schedule.js`, `projectTotals.js`
- **Persistencia y sync**
  - `db.js`, `projectStore.js`, `photoStore.js`, `merge.js`, `tombstones.js`, `backup.js`, `driveSync.js`
- **Google**
  - `auth.js`, `driveToken.js`, `drive.js`, `driveExport.js`, `driveSanitizer.js`, `sheetData.js`, `sheetFormat.js`
- **Colas offline**
  - `receiptQueue.js`, `receiptSync.js`, `exportQueue.js`, `exportSync.js`, `rateGate.js`

## 3. Modelo de datos y persistencia local

- IndexedDB `obrax`, versión 6, migraciones **solo aditivas** (`src/lib/db.js`).
  - Stores: `photos` (legado), `project_photos`, `projects`, `company`, `prices`, `receipt_queue`, `supplier_prices`, `export_queue`.
- Un registro por proyecto en `projects` (`src/lib/projectStore.js`), con la instantánea de empresa y el borrador incluidos.
  - Sin IndexedDB hay fallback en memoria.
- Todo lo que se lee o escribe pasa por los normalizadores (`normalizeProject`, `normalizeDraft`).
  - Los datos externos se consideran no confiables.
- `src/App.jsx` guarda el proyecto abierto con debounce de 250 ms.
  - También fuerza el guardado en `pagehide` y `visibilitychange`.
- Las fotos se guardan como Blob (`src/lib/blobs.js`, `src/lib/photoStore.js`).
  - Las filas antiguas con data URL se siguen leyendo.
- Semáforo de plazos: `trafficLight`, `projectLevel` y `sortProjects` en `src/lib/projects.js`.
  - Colores y textos en `src/components/levelStyle.js`.

## 4. Motor de cubicación

El punto de entrada único es `computeAll` en `src/lib/engine.js`. El flujo es este:

1. **Validación** por partida (`validateDims` en `src/lib/tasks.js`).
   - 12 tipos: losa, albañilería, tabiquería, techo, piso, pintura, excavación, piscina, impermeabilización, demolición, eléctrico y sanitario.
   - Cada campo tiene mínimo, máximo y opciones cerradas.
2. **Cálculo geométrico** en unidades base con las funciones puras `calc*` de `src/lib/calc.js` (constantes congeladas).
3. **Merma**: porcentaje por partida (`effectiveWaste`).
   - Un valor ausente o NaN cae al `defaultWaste` de la tarea, nunca a NaN.
4. **Unidades comerciales** (`src/lib/catalog.js`): cada material tiene `base`, `sale`, `size` y `usd`.
   - `planMaterial` (`src/lib/pricing.js`) redondea a unidades de venta enteras.
   - Soporta un formato mayor (`bulk`, p. ej. tineta de pintura) y empaqueta cortes de perfiles en barras.
5. **Sobrantes**: `leftover` = comprado − necesario con merma, nunca negativo, valorado en `leftoverValue`.
   - Es informativo: no se reutiliza entre partidas.
6. **Compra consolidada** (`planAll`): el mismo material de varias partidas se suma antes de redondear.
7. **Precio** de un material, por prioridad:
   - manual del proyecto, precio guardado del usuario, precio IA en vivo y, al final, catálogo base.
   - La capa base es una **simulación determinista** (`usd × fx × índice regional × cadena × spread × deriva de 15 min`), no datos de mercado.
8. **Cápsula** (`src/lib/capsule.js`): congela precios, alquileres y tasa de impuesto dentro del proyecto.
   - El total es función pura del proyecto y coincide en todos los dispositivos.

## 5. Multi-región, moneda e impuestos

- `src/lib/regions.js` declara 52 países de América y Europa en una tabla posicional (`RAW`).
  - Cada fila: moneda, símbolo, decimales, locale, idioma, fx, índice de precios, impuesto y cadenas de ferretería.
- **Chile**: CLP, 0 decimales, `es-CL`, IVA 19 %.
- **Italia**: EUR, 2 decimales, `it-IT`, IVA 22 %.
- Hay un único impuesto por país.
  - Solo US, CA y BR permiten editar la tasa (`taxRateFor`); en el resto manda la tasa guardada en la cápsula.
- La **moneda sigue al mercado del proyecto**, no al idioma de la interfaz (`moneyLocale` en `src/lib/i18n.jsx`).
- Idiomas: es, en, pt, fr, it y de, con las mismas claves en todos (`tests/i18n-completeness.test.js`); si faltara una, cae al español (`makeI18n`).
- **Packs de país** (`src/lib/countryPacks.js`): datos declarativos de CL e IT (impuestos reducidos, formatos locales, términos de obra).
  - `makeI18n` los expone como `countryPack` (solo lectura) y ninguna pantalla los consume todavía.
  - `getRegion` solo acepta países propios de `REGIONS`; cualquier otro código devuelve `null`.
- Un gasto en otra moneda se convierte **una sola vez** y se congela (`src/lib/fx.js`).
  - Campos: `amountBase`, `exchangeRate`, `fxSource`; `amount` ya es el valor en moneda base.
- Hay un único catálogo de formatos de venta para todos los países.
  - La región solo cambia fx, índice de precios y cadenas.

## 6. Offline-first y sincronización

- **Backup a Drive** (`src/lib/driveSync.js`)
  - Cada cambio marca `markDirty()` y un debounce sube un único `cubrax-backup.json` a la carpeta `CUBRAX - Respaldos Obra`.
  - La bandera de pendiente persiste (`cp.backup.v1`) y las subidas nunca se solapan.
  - Estados: `idle`, `syncing`, `synced` y `pending`, con `reason` `auth`, `offline`, `quota` o `error`.
- **Fusión** (`src/lib/merge.js`, `src/lib/tombstones.js`)
  - Antes de subir se descarga y se fusiona lo que haya en Drive.
  - Es simétrica y por id: en cada registro gana el `updatedAt` más reciente.
  - Las lápidas evitan que un borrado reaparezca.
- **Restauración** (`src/lib/backup.js`)
  - Todo lo que vuelve se valida con los normalizadores locales y se fusiona; nunca se sobrescribe.
- **Boletas** (`src/lib/receiptQueue.js`, `src/lib/receiptSync.js`)
  - La foto sin conexión queda en `receipt_queue` (`pending`, `sending`, `review`, `failed`).
  - Un worker la lee con Gemini en segundo plano: una a una, con backoff exponencial y Web Locks entre pestañas.
  - Un 429 pausa toda la cola sin mostrar error (`src/lib/rateGate.js`).
- **Rendiciones** (`src/lib/exportSync.js`, `src/lib/exportQueue.js`)
  - Se escriben como Google Sheet vivo con valores `RAW`: un texto que empieza por "=" nunca es fórmula.
  - Sin red o ante un fallo de Google, los datos quedan en `export_queue`.
  - Cerrar de nuevo el mismo proyecto reemplaza la fila en cola.
  - Cada paso de red tiene timeout, porque `navigator.onLine` puede mentir.
- **Expediente** (`src/lib/driveExport.js`)
  - Carpeta plana por obra con Sheet, PDFs y fotos.
  - Es idempotente: una foto con mismo nombre y tamaño no se reenvía.
  - Las fotos suben una a una y un fallo no frena las siguientes.
- **Limpieza** (`src/lib/driveSanitizer.js`)
  - Conserva el backup más reciente y ordena las Sheets sueltas.
  - Manda a la papelera (nunca borra) los duplicados y los `.xlsx` heredados.
- **Token** (`src/lib/driveToken.js`)
  - Dura unos 60 minutos y no hay refresh token.
  - Tras una respuesta `interaction_required`, nada automático vuelve a pedirlo; solo un toque del usuario.

## 7. Calidad, CI y despliegue

- **Tests**: `npm test` (`vitest run`) sobre `tests/**/*.test.js`.
  - Pool `threads` y timeout de 20 s; el entorno `happy-dom` se declara por archivo.
  - El Client ID de Google se fuerza a vacío para que no dependan de `.env.local`.
- **CI** (`.github/workflows/ci.yml`)
  - Se ejecuta en push a `main`, en pull requests hacia `main` y manualmente.
  - Node 20 con caché de npm; pasos `npm ci`, `npm test` y `npm run build`.
  - Cancela ejecuciones obsoletas con `concurrency` y no despliega nada.
- **Despliegue**: **Vercel es el único destino** de producción y previews.
  - Usa la integración Git del proyecto y la configuración de `vercel.json` (build de Vite, `dist`, CSP y cabeceras).
- `VITE_GOOGLE_CLIENT_ID` se incrusta en el bundle al construir.
  - Debe existir como variable en Vercel y como variable del repositorio para el build de CI.
- El proyecto no tiene linter, typecheck ni pruebas E2E.

## 8. Deuda técnica conocida

1. `src/App.jsx` (≈1.300 líneas, más de 100 hooks) concentra sync, colas, navegación y escritura de proyectos.
2. i18n fragmentado: `src/lib/dict.js` une `dict2.js` y 11 parches `dict_p*.js`.
   - Hoy los 6 idiomas están completos; el riesgo es mantener tantos archivos.
3. Catálogo y precios son una simulación.
   - Un solo catálogo de formatos y un solo impuesto por país; `countryPacks.js` ya declara lo local de Chile e Italia, pero aún no alimenta el cálculo.
4. Persistencia dividida entre IndexedDB y unas 18 claves de localStorage.
   - El sync depende de renovar un token de una hora sin refresh token y de los relojes de los dispositivos.
5. Nombres inconsistentes: paquete `obrax`, repositorio `cubicador-pro` y producto CUBRAX.
   - Los prefijos de caché y base de datos mezclan `obrax` y `cubicador`.

## 9. CUBRAX Studio y Copiloto

- **Studio**: desde 1024 px (`src/lib/useIsDesktop.js`) `src/components/DesktopLayout.jsx` pone tres columnas: menú, obra y Copiloto de 300 px.
  - Por debajo de ese ancho la app móvil no cambia.
- **Copiloto RAG** (`src/components/AgentChat.jsx`, `src/lib/copilot.js`)
  - `src/lib/copilotContext.js` arma en el dispositivo un bloque con los datos de la obra y lo envía como instrucción de sistema en cada pregunta.
  - Nunca incluye fotos, firmas, datos fiscales, teléfonos, tokens ni la clave.
  - Gemini se llama con la clave del usuario en `x-goog-api-key` (`src/lib/gemini.js`); no hay servidor nuestro de por medio.
  - Un fallo (sin clave, cuota, sin red) es una frase tranquila del panel, no una pantalla de error.
- **Privacidad**: el panel muestra siempre una línea (`studio.chat.privacy` en `src/lib/dict_p11.js`): las consultas envían a Google Gemini nombres de obras, clientes, proveedores y trabajadores.

## 10. Cómo mantener vivo este documento

- Cualquier cambio de stack, de carpetas, del esquema de IndexedDB o del pipeline se refleja aquí en el mismo PR.
- Cita rutas reales y no copies código: describe responsabilidades y reglas.
- Límite duro: 250 líneas y 15 KB. Si algo no cabe, se resume o se elimina.
