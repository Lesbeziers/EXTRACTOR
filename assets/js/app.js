(() => {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const layersPanel = document.getElementById('layersPanel');
  const layersList = document.getElementById('layersList');
  const exportBtn = document.getElementById('exportBtn');
  const statusEl = document.getElementById('status');
  const selectAllBtn = document.getElementById('selectAll');
  const selectNoneBtn = document.getElementById('selectNone');

  let psdItems = [];
  let psdBaseName = 'capas';

  // PSD color mode codes per the spec (offset 24 in file header)
  const COLOR_MODE_NAMES = {
    0: 'Bitmap',
    1: 'Escala de grises',
    2: 'Color indexado',
    3: 'RGB',
    4: 'CMYK',
    7: 'Multicanal',
    8: 'Duotono',
    9: 'Lab',
  };

  // Read the colorMode byte directly from the PSD header so we can reject
  // unsupported modes with a clear message BEFORE ag-psd throws a generic error.
  // PSD header layout: bytes 0-3 = "8BPS", 4-5 = version (1 or 2),
  // 6-11 = reserved, 12-13 = channels, 14-17 = height, 18-21 = width,
  // 22-23 = depth, 24-25 = colorMode (big-endian uint16).
  function detectColorMode(arrayBuffer) {
    if (arrayBuffer.byteLength < 26) return null;
    const view = new DataView(arrayBuffer);
    const sig =
      String.fromCharCode(view.getUint8(0)) +
      String.fromCharCode(view.getUint8(1)) +
      String.fromCharCode(view.getUint8(2)) +
      String.fromCharCode(view.getUint8(3));
    if (sig !== '8BPS') return null;
    return view.getUint16(24, false);
  }

  /* ---------- File input ---------- */

  dropzone.addEventListener('click', () => fileInput.click());

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  fileInput.addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) handleFile(f);
    fileInput.value = '';
  });

  async function handleFile(file) {
    if (!file.name.toLowerCase().endsWith('.psd')) {
      setStatus('El archivo debe ser .psd', true);
      return;
    }
    psdBaseName = file.name.replace(/\.psd$/i, '') || 'capas';
    setStatus('Leyendo PSD…');
    layersPanel.classList.add('hidden');
    layersList.innerHTML = '';

    try {
      const buffer = await file.arrayBuffer();
      const colorMode = detectColorMode(buffer);
      if (colorMode !== null && colorMode !== 3 /* RGB */) {
        const modeName = COLOR_MODE_NAMES[colorMode] || `desconocido (${colorMode})`;
        setStatus(
          `Este PSD está en modo ${modeName}. Solo se soporta RGB. ` +
          `Conviértelo en Photoshop: Imagen → Modo → Color RGB (8 bits) y guarda de nuevo.`,
          true
        );
        return;
      }
      const psd = window.agPsd.readPsd(buffer, {
        skipCompositeImageData: true,
        skipThumbnail: true,
        // Keep linked files so we can extract Smart Object originals (AI/PSD/JPG/...)
        skipLinkedFilesData: false,
        useImageData: true, // raw RGBA bytes per layer (avoids canvas premultiplied-alpha precision loss)
      });
      console.log('[PSD] linkedFiles:', (psd.linkedFiles || []).length);
      console.log('[PSD] doc:', psd.width, 'x', psd.height, 'mode=', psd.colorMode);
      console.log('[PSD] top-level children:');
      (psd.children || []).forEach((c, i) => {
        console.log(`  [${i}] ${c.name}`, {
          hasCanvas: !!c.canvas,
          canvasSize: c.canvas ? `${c.canvas.width}x${c.canvas.height}` : null,
          hasImageData: !!c.imageData,
          hasChildren: !!c.children,
          childrenCount: c.children ? c.children.length : 0,
          bounds: { l: c.left, t: c.top, r: c.right, b: c.bottom },
          hidden: c.hidden,
          opacity: c.opacity,
          adjustment: c.adjustment ? c.adjustment.type : null,
          text: c.text ? (c.text.text || '').slice(0, 40) : null,
          mask: !!c.mask,
          keys: Object.keys(c),
        });
      });
      setStatus('Procesando capas…');
      await nextFrame();
      psdItems = buildItems(psd);
      if (!psdItems.length) {
        setStatus('No se han detectado capas visibles con contenido.', true);
        return;
      }
      renderLayers();
      layersPanel.classList.remove('hidden');
      setStatus(`${psdItems.length} capa(s)/grupo(s) detectados.`);
    } catch (err) {
      console.error(err);
      setStatus('Error al leer el PSD: ' + err.message, true);
    }
  }

  /* ---------- PSD → items ---------- */

  function buildItems(psd) {
    const items = [];
    const linkedById = new Map();
    for (const lf of (psd.linkedFiles || [])) {
      if (lf && lf.id) linkedById.set(lf.id, lf);
    }
    walkLayerTree(psd.children || [], [], items, linkedById);
    return items;
  }

  // Recursively walk the layer tree. Groups (folders) are NOT exported as a
  // single image — instead we descend into them and emit each leaf layer
  // individually. The group name is prefixed onto the leaf name so the user
  // can still tell them apart (e.g. "Logo / Sombra.png").
  //
  // Additionally, for Smart Object layers (layer.placedLayer), we also emit
  // a second item with the embedded original asset (AI/PSD/JPG/...) at its
  // full resolution and original format.
  function walkLayerTree(children, pathParts, items, linkedById) {
    for (const child of children) {
      if (child.hidden) continue;
      if (Array.isArray(child.children) && child.children.length > 0) {
        walkLayerTree(
          child.children,
          [...pathParts, child.name || 'grupo'],
          items,
          linkedById
        );
        continue;
      }
      const childPath = [...pathParts, child.name || 'capa'];

      // 1) Rendered (visible-in-document) version — same pipeline as before
      const renderedItem = processLeaf(child, childPath);
      if (renderedItem) {
        renderedItem.kind = 'render';
        items.push(renderedItem);
      }

      // 2) Smart Object original asset — raw bytes, original format
      const smartItem = buildSmartObjectOriginalItem(child, childPath, linkedById);
      if (smartItem) items.push(smartItem);
    }
  }

  function buildSmartObjectOriginalItem(layer, pathParts, linkedById) {
    const placed = layer.placedLayer || layer.smartObject || null;
    if (!placed) return null;
    const id = placed.id;
    const lf = id ? linkedById.get(id) : null;
    if (!lf || !lf.data || !lf.data.length) {
      if (placed) console.log(`[smart] "${pathParts.join(' / ')}" es smart object pero no hay datos embebidos (¿linked externo?)`);
      return null;
    }
    const ext = getLinkedFileExtension(lf);
    const displayName = pathParts.join(' / ') + ' - Original';
    // Filename: same path but with "_original" suffix on the leaf so it never
    // collides with the rendered export of the same layer.
    const filenameParts = [...pathParts.slice(0, -1), `${pathParts[pathParts.length - 1]}_original`];
    console.log(`[smart] "${displayName}" → ${ext.toUpperCase()} (${lf.data.length} bytes, archivo orig: "${lf.name || '?'}")`);
    return {
      kind: 'original',
      name: displayName,
      pathParts: filenameParts,
      rawData: lf.data,
      ext,
      origFileName: lf.name || '',
      sizeBytes: lf.data.length,
    };
  }

  function getLinkedFileExtension(lf) {
    // Prefer the original filename's extension (preserves "ai" vs the PDF
    // payload, for example).
    if (lf.name) {
      const m = String(lf.name).match(/\.([a-z0-9]+)$/i);
      if (m) return m[1].toLowerCase();
    }
    const type = String(lf.type || '').trim().toLowerCase();
    const map = {
      'jpeg': 'jpg', 'jpg ': 'jpg', 'jpg': 'jpg',
      'png ': 'png', 'png': 'png',
      '8bps': 'psd', 'psd ': 'psd', 'psd': 'psd',
      'pdf ': 'pdf', 'pdf': 'pdf',
      'ai  ': 'ai',  'ai': 'ai',
      'tiff': 'tif', 'tif ': 'tif', 'tif': 'tif',
      'svg ': 'svg', 'svg': 'svg',
      'gif ': 'gif', 'gif': 'gif',
    };
    return map[type] || 'bin';
  }

  // Memoise per layer so we don't rebuild canvas on every drawNode call
  const layerCanvasCache = new WeakMap();

  function getLayerCanvas(layer) {
    if (layerCanvasCache.has(layer)) return layerCanvasCache.get(layer);

    console.log(`[getLayerCanvas] "${layer.name}" imageData=${!!layer.imageData} canvas=${!!layer.canvas}`);

    let canvas = null;
    if (layer.imageData) {
      // Fix the alpha channel of the raw RGBA bytes BEFORE writing to canvas,
      // so the canvas premultiplied storage doesn't crush the RGB precision.
      fixImageDataAlpha(layer.imageData, layer.name);
      const c = document.createElement('canvas');
      c.width = layer.imageData.width;
      c.height = layer.imageData.height;
      c.getContext('2d').putImageData(layer.imageData, 0, 0);
      canvas = c;
    } else if (layer.canvas) {
      // ag-psd ignored useImageData: rebuild from canvas pixels with alpha fix.
      // NOTE: at this point the canvas storage may have already lost RGB precision
      // due to premultiplied alpha. We still try the rescue but the result may
      // be posterized — the real fix is to get imageData from ag-psd directly.
      const srcCtx = layer.canvas.getContext('2d', { willReadFrequently: true });
      const imgData = srcCtx.getImageData(0, 0, layer.canvas.width, layer.canvas.height);
      fixImageDataAlpha(imgData, layer.name);
      const c = document.createElement('canvas');
      c.width = imgData.width;
      c.height = imgData.height;
      c.getContext('2d').putImageData(imgData, 0, 0);
      canvas = c;
    }
    layerCanvasCache.set(layer, canvas);
    return canvas;
  }

  // Some PSDs come back from ag-psd with the layer alpha channel collapsed
  // (e.g. nearly all alpha values = 1 instead of 255). If we trust those values,
  // canvas premultiplied storage corrupts the RGB precision and the export
  // becomes posterized.
  //
  // Decision: look at the AVERAGE alpha of non-transparent pixels. If it's far
  // below 255, the alpha is broken — there's no anti-aliasing to preserve, so
  // force every non-zero alpha to 255 (binary mask). Transparent pixels
  // (alpha = 0) stay transparent. This is lossy for legitimately semi-trans
  // sources, but rescues PSDs ag-psd cannot decode cleanly.
  function fixImageDataAlpha(imageData, name) {
    const data = imageData.data;
    let countNonZero = 0;
    let sumA = 0;
    let maxA = 0;
    for (let i = 3; i < data.length; i += 4) {
      const a = data[i];
      if (a > 0) { countNonZero++; sumA += a; }
      if (a > maxA) maxA = a;
    }
    if (countNonZero === 0) return;
    const avgA = sumA / countNonZero;
    if (name) console.log(`[fix-alpha-stats] "${name}" maxA=${maxA} avgA=${avgA.toFixed(1)} nonZero=${countNonZero}`);

    if (avgA >= 128) return; // alpha looks healthy

    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) data[i] = 255;
    }
    if (name) console.log(`[fix-alpha] "${name}" → alpha binarizado a 255 para todo píxel no-transparente`);
  }

  function processLeaf(node, pathParts) {
    const displayName = pathParts.join(' / ');
    if (node.hidden) return null;
    const bounds = getNodeBounds(node);
    if (!bounds) {
      console.log(`[skip] "${displayName}" → no bounds`);
      return null;
    }
    const w = bounds.right - bounds.left;
    const h = bounds.bottom - bounds.top;
    if (w <= 0 || h <= 0) {
      console.log(`[skip] "${displayName}" → bounds vacíos`, bounds);
      return null;
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.translate(-bounds.left, -bounds.top);
    drawNode(ctx, node);

    const cropped = cropToContent(canvas, displayName);
    if (!cropped) {
      console.log(`[skip] "${displayName}" → tras crop, sin pixels visibles. Bounds:`, bounds);
      return null;
    }
    console.log(`[ok] "${displayName}" → ${cropped.canvas.width}x${cropped.canvas.height} ${cropped.hasTransparency ? 'PNG' : 'JPG'}`);
    return {
      name: displayName,
      pathParts,
      canvas: cropped.canvas,
      hasTransparency: cropped.hasTransparency,
    };
  }

  function getNodeBounds(node) {
    if (node.hidden) return null;
    if (node.children) {
      let b = null;
      for (const child of node.children) {
        const cb = getNodeBounds(child);
        if (!cb) continue;
        if (!b) b = { ...cb };
        else {
          b.left = Math.min(b.left, cb.left);
          b.top = Math.min(b.top, cb.top);
          b.right = Math.max(b.right, cb.right);
          b.bottom = Math.max(b.bottom, cb.bottom);
        }
      }
      return b;
    }
    const layerCanvas = getLayerCanvas(node);
    if (layerCanvas) {
      const left = node.left || 0;
      const top = node.top || 0;
      return {
        left,
        top,
        right: left + layerCanvas.width,
        bottom: top + layerCanvas.height,
      };
    }
    // Layer without raster data (fill/adjustment/shape) — use declared bounds if present
    if (typeof node.left === 'number' && typeof node.right === 'number' &&
        typeof node.top === 'number' && typeof node.bottom === 'number' &&
        node.right > node.left && node.bottom > node.top) {
      return { left: node.left, top: node.top, right: node.right, bottom: node.bottom };
    }
    return null;
  }

  function drawNode(ctx, node) {
    if (node.hidden) return;
    const op = (typeof node.opacity === 'number' ? node.opacity : 1);
    if (node.children) {
      ctx.save();
      ctx.globalAlpha = ctx.globalAlpha * op;
      for (const child of node.children) drawNode(ctx, child);
      ctx.restore();
      return;
    }
    const layerCanvas = getLayerCanvas(node);
    if (layerCanvas) {
      ctx.save();
      ctx.globalAlpha = ctx.globalAlpha * op;
      ctx.drawImage(layerCanvas, node.left || 0, node.top || 0);
      ctx.restore();
      return;
    }
    // Fallback: solid color fill layer
    const fillColor = getSolidFillColor(node);
    if (fillColor && typeof node.left === 'number' && typeof node.right === 'number') {
      ctx.save();
      ctx.globalAlpha = ctx.globalAlpha * op;
      ctx.fillStyle = fillColor;
      ctx.fillRect(node.left, node.top, node.right - node.left, node.bottom - node.top);
      ctx.restore();
    }
  }

  function getSolidFillColor(node) {
    const adj = node.adjustment;
    if (!adj) return null;
    if (adj.type === 'solid color' || adj.type === 'solidColor') {
      const c = adj.color || {};
      const r = Math.round(c.r ?? 0);
      const g = Math.round(c.g ?? 0);
      const b = Math.round(c.b ?? 0);
      return `rgb(${r},${g},${b})`;
    }
    return null;
  }

  /* ---------- Crop + transparency detection ---------- */

  function cropToContent(canvas, name) {
    const { width, height } = canvas;
    if (!width || !height) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const data = ctx.getImageData(0, 0, width, height).data;

    let minX = width, minY = height, maxX = -1, maxY = -1;
    let hasTransparency = false;
    let countOpaque = 0;
    let countSemi = 0;
    let countTransparent = 0;
    let sumR = 0, sumG = 0, sumB = 0, sumA = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const a = data[idx + 3];
        if (a < 255) hasTransparency = true;
        if (a === 0) {
          countTransparent++;
        } else {
          if (a === 255) countOpaque++;
          else countSemi++;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          sumR += data[idx];
          sumG += data[idx + 1];
          sumB += data[idx + 2];
          sumA += a;
        }
      }
    }
    const totalNonTransparent = countOpaque + countSemi;
    if (name) {
      const avgR = totalNonTransparent ? Math.round(sumR / totalNonTransparent) : 0;
      const avgG = totalNonTransparent ? Math.round(sumG / totalNonTransparent) : 0;
      const avgB = totalNonTransparent ? Math.round(sumB / totalNonTransparent) : 0;
      const avgA = totalNonTransparent ? Math.round(sumA / totalNonTransparent) : 0;
      console.log(`[pixels-source] "${name}" opacos=${countOpaque} semi=${countSemi} transp=${countTransparent} | color medio rgba(${avgR},${avgG},${avgB},${avgA})`);
    }
    if (totalNonTransparent === 0) return null;

    const w = maxX - minX + 1;
    const h = maxY - minY + 1;

    // Use getImageData + putImageData (bypasses drawImage quirks with large canvases)
    const cropData = ctx.getImageData(minX, minY, w, h);
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const outCtx = out.getContext('2d');
    outCtx.putImageData(cropData, 0, 0);

    // Verify the data actually made it into the output canvas
    if (name) {
      const verify = outCtx.getImageData(0, 0, w, h).data;
      let vOpaque = 0, vSemi = 0, vTransp = 0;
      for (let i = 3; i < verify.length; i += 4) {
        const a = verify[i];
        if (a === 0) vTransp++;
        else if (a === 255) vOpaque++;
        else vSemi++;
      }
      console.log(`[pixels-OUT]    "${name}" ${w}x${h} opacos=${vOpaque} semi=${vSemi} transp=${vTransp}`);
    }
    return { canvas: out, hasTransparency };
  }

  /* ---------- UI ---------- */

  function renderLayers() {
    layersList.innerHTML = '';
    psdItems.forEach((item, i) => {
      const li = document.createElement('li');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.id = `layer-${i}`;
      cb.checked = true;
      cb.dataset.index = String(i);

      const label = document.createElement('label');
      label.setAttribute('for', cb.id);

      const thumbWrap = document.createElement('span');
      thumbWrap.className = 'thumb-wrap';
      if (item.kind === 'original') {
        thumbWrap.classList.add('thumb-original');
        thumbWrap.appendChild(makeOriginalThumbnail(item, 120));
      } else {
        thumbWrap.appendChild(makeThumbnail(item.canvas, 120));
      }

      const nameSpan = document.createElement('span');
      nameSpan.className = 'layer-name';
      nameSpan.textContent = item.name;
      if (item.kind === 'original') {
        const sub = document.createElement('span');
        sub.className = 'layer-sub';
        const sizeStr = formatBytesEs(item.sizeBytes);
        sub.textContent = `Smart Object - ${sizeStr}` + (item.origFileName ? ` - ${item.origFileName}` : '');
        nameSpan.appendChild(document.createElement('br'));
        nameSpan.appendChild(sub);
      }

      const badge = document.createElement('span');
      if (item.kind === 'original') {
        badge.className = 'badge original';
        badge.textContent = item.ext.toUpperCase();
      } else {
        badge.className = 'badge ' + (item.hasTransparency ? 'png' : 'jpg');
        badge.textContent = item.hasTransparency ? 'PNG' : 'JPG';
      }

      label.appendChild(thumbWrap);
      label.appendChild(nameSpan);
      label.appendChild(badge);

      li.appendChild(cb);
      li.appendChild(label);
      layersList.appendChild(li);
    });
  }

  function makeOriginalThumbnail(item, size) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1a2233';
    ctx.fillRect(0, 0, size, size);
    // Folded-corner page icon
    const pad = size * 0.18;
    const fold = size * 0.22;
    ctx.fillStyle = '#5b8def';
    ctx.beginPath();
    ctx.moveTo(pad, pad);
    ctx.lineTo(size - pad - fold, pad);
    ctx.lineTo(size - pad, pad + fold);
    ctx.lineTo(size - pad, size - pad);
    ctx.lineTo(pad, size - pad);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#88a8ee';
    ctx.beginPath();
    ctx.moveTo(size - pad - fold, pad);
    ctx.lineTo(size - pad - fold, pad + fold);
    ctx.lineTo(size - pad, pad + fold);
    ctx.closePath();
    ctx.fill();
    // Extension text
    ctx.fillStyle = '#fff';
    ctx.font = `bold ${Math.round(size * 0.22)}px -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.ext.toUpperCase(), size / 2, size / 2 + size * 0.06);
    return c;
  }

  function makeThumbnail(canvas, maxSize) {
    const ratio = canvas.width / canvas.height;
    let w, h;
    if (ratio >= 1) { w = maxSize; h = maxSize / ratio; }
    else { h = maxSize; w = maxSize * ratio; }
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const t = document.createElement('canvas');
    t.width = w;
    t.height = h;
    const ctx = t.getContext('2d');
    // Checkerboard background drawn INTO the canvas itself so content of any
    // color (white, black, etc.) is visible against it.
    const tile = 5;
    for (let y = 0; y < h; y += tile) {
      for (let x = 0; x < w; x += tile) {
        const dark = ((Math.floor(x / tile) + Math.floor(y / tile)) % 2) === 0;
        ctx.fillStyle = dark ? '#888' : '#ccc';
        ctx.fillRect(x, y, tile, tile);
      }
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, 0, 0, w, h);
    return t;
  }

  selectAllBtn.addEventListener('click', () => {
    layersList.querySelectorAll('input[type=checkbox]').forEach(cb => cb.checked = true);
  });
  selectNoneBtn.addEventListener('click', () => {
    layersList.querySelectorAll('input[type=checkbox]').forEach(cb => cb.checked = false);
  });

  /* ---------- Export ---------- */

  exportBtn.addEventListener('click', async () => {
    const selected = [...layersList.querySelectorAll('input[type=checkbox]:checked')]
      .map(cb => psdItems[parseInt(cb.dataset.index, 10)]);

    if (!selected.length) {
      setStatus('No has marcado ninguna capa.', true);
      return;
    }

    exportBtn.disabled = true;
    setStatus(`Exportando ${selected.length} capa(s)…`);

    try {
      const zip = new JSZip();
      const usedNames = new Map();

      for (const item of selected) {
        let buffer;
        let ext;
        if (item.kind === 'original') {
          // Smart Object original: just dump the raw embedded bytes as-is.
          // Preserves AI/PSD/PDF/JPG/... exactly as Photoshop stored them.
          buffer = item.rawData;
          ext = item.ext;
          console.log(`[export] "${item.name}" → ${ext.toUpperCase()} (raw embedded, ${buffer.length} bytes)`);
        } else {
          ext = item.hasTransparency ? 'png' : 'jpg';
          const type = item.hasTransparency ? 'image/png' : 'image/jpeg';
          const quality = item.hasTransparency ? undefined : 0.92;
          const blob = await canvasToBlob(item.canvas, type, quality);
          console.log(`[export] "${item.name}" ${item.canvas.width}x${item.canvas.height} → ${ext.toUpperCase()} blob=${blob ? blob.size : 'null'} bytes`);
          if (!blob || blob.size === 0) {
            console.warn('Blob vacío para capa:', item.name);
            continue;
          }
          buffer = await blob.arrayBuffer();
        }

        // Build a path inside the ZIP that mirrors the PSD group hierarchy:
        // a layer "Sombra" inside group "Logo" becomes "Logo/Sombra.png".
        const parts = (item.pathParts || [item.name]).map(sanitizeNamePart);
        const base = parts.join('/');
        const key = `${base}.${ext}`;
        const count = usedNames.get(key) || 0;
        usedNames.set(key, count + 1);
        const fname = count === 0 ? key : `${base}_${count}.${ext}`;
        zip.file(fname, buffer);
      }

      const content = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(content);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${psdBaseName}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      setStatus(`Listo. ${selected.length} archivo(s) exportados en ${psdBaseName}.zip`);
    } catch (err) {
      console.error(err);
      setStatus('Error al exportar: ' + err.message, true);
    } finally {
      exportBtn.disabled = false;
    }
  });

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => blob ? resolve(blob) : reject(new Error('toBlob falló')),
        type,
        quality
      );
    });
  }

  // Sanitize a single path segment (no slashes allowed inside).
  function sanitizeNamePart(name) {
    return name
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 120) || 'capa';
  }

  /* ---------- Helpers ---------- */

  function setStatus(msg, isError = false) {
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', isError);
  }

  function nextFrame() {
    return new Promise(r => requestAnimationFrame(() => r()));
  }

  // Format bytes in Spanish locale (decimal comma): 759_900_000 → "759,9 MB"
  function formatBytesEs(bytes) {
    if (bytes >= 1024 * 1024) {
      return `${(bytes / 1024 / 1024).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB`;
    }
    return `${(bytes / 1024).toLocaleString('es-ES', { maximumFractionDigits: 0 })} KB`;
  }
})();
