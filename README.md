# Extractor M+

Webapp para extraer las capas de un archivo PSD como PNG (transparencia) o JPG, recortadas al bounding box mínimo, en un ZIP. Para Smart Objects también exporta el asset original embebido (PSD, PSB, AI, JPG…) tal cual.

## Uso

Abre `index.html` en el navegador (o sírvelo con cualquier servidor estático, por ejemplo `python3 -m http.server`). No necesita build ni dependencias instaladas: las librerías se cargan vía CDN.

1. Suelta un PSD en la zona de drop (o haz click para seleccionar).
2. Marca las capas que quieres extraer.
3. Pulsa **EXPORTAR ZIP**.

## Estructura

```
index.html
assets/
  css/styles.css
  js/app.js
  img/cabecera_extractor.svg
  fonts/...
```

## Limitaciones

- Solo PSDs en modo de color **RGB de 8 bits** (CMYK, Lab, Indexado, Multicanal, Duotono y 16/32 bpc no soportados por la librería de parseo).
- **PSB** (Large Document Format) no soportado.
- Capas anidadas en carpetas se exportan **individualmente**, respetando la jerarquía como subcarpetas dentro del ZIP.
- Para Smart Objects, el asset original se exporta tal cual (no se convierte AI→SVG ni PSB→PNG).

## Dependencias

- [ag-psd](https://github.com/Agamnentzor/ag-psd) — parseo de PSD (MIT)
- [JSZip](https://stuk.github.io/jszip/) — generación de ZIP (MIT/GPL)

Ambas vía CDN, no requieren instalación.
