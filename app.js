(() => {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  라후캠 (LahooCam) — 실시간 3D LUT 카메라
   *  LUT 형식: 32×32×32 3D LUT을 1024×32 스트립 PNG로 저장
   *  (x = b*32 + r, y = g, 각 픽셀이 입력 (r/31, g/31, b/31)의 출력색)
   * ------------------------------------------------------------------ */

  const FILTERS = [
    { id: 'none', name: '원본', lut: null, swatch: 'linear-gradient(135deg,#26262e,#8d8b96,#ece9e2)' },
    { id: 'pastel-day', name: '파스텔 데이', lut: './luts/pastel-day.png', swatch: 'linear-gradient(135deg,#24152f,#a66e50,#d3cfa7)' },
    { id: 'warm-brunch', name: '웜 브런치', lut: './luts/warm-brunch.png', swatch: 'linear-gradient(135deg,#69597b,#cf885b,#e0d1ab)' },
    { id: 'fresh-green', name: '프레시 그린', lut: './luts/fresh-green.png', swatch: 'linear-gradient(135deg,#34813f,#e3a180,#fbd5e6)' },
    { id: 'film-97', name: '필름 97', lut: './luts/film-97.png', swatch: 'linear-gradient(135deg,#412355,#b86e45,#c0bd66)' },
  ];

  // 모두 세로(포트레이트) 비율. 기본값은 4:5.
  const RATIOS = [
    { id: '4:5', label: '4:5', w: 4, h: 5 },
    { id: '9:16', label: '9:16', w: 9, h: 16 },
    { id: '1:1', label: '1:1', w: 1, h: 1 },
    { id: '3:4', label: '3:4', w: 3, h: 4 },
  ];

  const MAX_RECENT = 8;
  const MAX_OUTPUT_DIM = 4096;
  const JPEG_QUALITY = 0.95;
  const FILE_PREFIX = 'lahoocam_';

  // 줌: 버튼 배율과 핀치 범위 (기기 하드웨어 줌이 더 넓으면 그 최대치까지 허용)
  const ZOOM_LEVELS = [1, 2, 3];
  const MIN_ZOOM = 1;
  const BASE_MAX_ZOOM = 4;
  const HW_ZOOM_THROTTLE_MS = 80;

  const $ = (id) => document.getElementById(id);

  const els = {
    stage: $('stage'),
    frame: $('frame'),
    video: $('video'),
    view: $('view'),
    badge: $('badge'),
    zoomBadge: $('zoom-badge'),
    zoomBar: $('zoom-bar'),
    flash: $('flash'),
    camError: $('cam-error'),
    errTitle: $('err-title'),
    errDesc: $('err-desc'),
    btnRetry: $('btn-retry'),
    btnAlbum: $('btn-album'),
    btnAlbum2: $('btn-album-2'),
    ratioRow: $('ratio-row'),
    chips: $('chips'),
    intensityRow: $('intensity-row'),
    intensity: $('intensity'),
    intensityValue: $('intensity-value'),
    btnRecent: $('btn-recent'),
    recentImg: $('recent-img'),
    btnShutter: $('btn-shutter'),
    btnFlip: $('btn-flip'),
    btnGalleryCancel: $('btn-gallery-cancel'),
    btnGallerySave: $('btn-gallery-save'),
    fileInput: $('file-input'),
    toast: $('toast'),
    lightbox: $('lightbox'),
    lbMeta: $('lb-meta'),
    lbImg: $('lb-img'),
    lbClose: $('lb-close'),
    lbPrev: $('lb-prev'),
    lbNext: $('lb-next'),
    lbSave: $('lb-save'),
    lbShare: $('lb-share'),
  };

  const state = {
    filterId: 'none',
    intensity: 30,       // %
    ratioIdx: 0,         // 4:5
    zoom: 1,             // 목표 배율 (1x 기준)
    hwZoom: 1,           // 실제 적용된 하드웨어 배율 (1x 기준)
    hwZoomCap: null,     // { min, max, step, base, ratioMax } | null
    mode: 'camera',      // 'camera' | 'gallery'
    facing: 'environment',
    stream: null,
    cameraReady: false,
    galleryImg: null,
    galleryPreview: null,
    galleryUrl: null,
    recent: [],          // [{ url, blob, name, meta }]
    lightboxIdx: -1,
    busy: false,
    lutImages: new Map(),    // id -> HTMLImageElement (loaded)
    lutLoading: new Map(),   // id -> Promise
  };

  let previewGL = null;
  let previewCtx2d = null;
  let captureRenderer = null;
  let previewLoopActive = false;
  let wakeLock = null;
  let toastTimer = 0;
  let pinch = null;
  let hwZoomTimer = 0;
  let hwZoomPending = null;
  let hwZoomInFlight = false;
  let hwZoomLastAt = 0;

  /* ------------------------------------------------------------------ *
   *  WebGL renderer
   * ------------------------------------------------------------------ */

  const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const FRAG_SRC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uLut;
uniform vec2 uSrcScale;
uniform vec2 uSrcOffset;
uniform float uIntensity;
uniform float uUseLut;
uniform float uLetterbox;

// 32x32x32 3D LUT (1024x32 strip): tiles along x = blue slice, in-tile x = r, y = g.
vec3 lutColor(vec3 color) {
  const float N = 32.0;
  vec3 c = clamp(color, 0.0, 1.0);
  float bz = c.b * (N - 1.0);
  float s0 = floor(bz);
  float s1 = min(s0 + 1.0, N - 1.0);
  float fx = c.r * (N - 1.0);
  float gy = c.g * (N - 1.0);
  vec2 uv0 = vec2((s0 * N + fx + 0.5) / (N * N), (gy + 0.5) / N);
  vec2 uv1 = vec2((s1 * N + fx + 0.5) / (N * N), (gy + 0.5) / N);
  vec3 a = texture2D(uLut, uv0).rgb;
  vec3 b = texture2D(uLut, uv1).rgb;
  return mix(a, b, bz - s0);
}

void main() {
  vec2 uv = vUv * uSrcScale + uSrcOffset;
  if (uLetterbox > 0.5 && (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0)) {
    gl_FragColor = vec4(0.043, 0.043, 0.051, 1.0);
    return;
  }
  vec3 col = texture2D(uTex, uv).rgb;
  if (uUseLut > 0.5) {
    col = mix(col, lutColor(col), uIntensity);
  }
  gl_FragColor = vec4(col, 1.0);
}`;

  function createRenderer(canvas, preserveDrawingBuffer) {
    const attrs = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: !!preserveDrawingBuffer,
      powerPreference: 'high-performance',
    };
    let gl = null;
    try {
      gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs) || canvas.getContext('experimental-webgl', attrs);
    } catch (e) {
      gl = null;
    }
    if (!gl) return null;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[lahoocam] shader compile failed:', gl.getShaderInfoLog(sh));
        return null;
      }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.warn('[lahoocam] program link failed:', gl.getProgramInfoLog(prog));
      return null;
    }
    gl.useProgram(prog);

    const loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      uTex: gl.getUniformLocation(prog, 'uTex'),
      uLut: gl.getUniformLocation(prog, 'uLut'),
      uSrcScale: gl.getUniformLocation(prog, 'uSrcScale'),
      uSrcOffset: gl.getUniformLocation(prog, 'uSrcOffset'),
      uIntensity: gl.getUniformLocation(prog, 'uIntensity'),
      uUseLut: gl.getUniformLocation(prog, 'uUseLut'),
      uLetterbox: gl.getUniformLocation(prog, 'uLetterbox'),
    };

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW); // TRIANGLE_STRIP
    gl.enableVertexAttribArray(loc.aPos);
    gl.vertexAttribPointer(loc.aPos, 2, gl.FLOAT, false, 0, 0);

    const makeTex = (unit) => {
      const t = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    };
    const srcTex = makeTex(0);
    const lutTex = makeTex(1);
    gl.uniform1i(loc.uTex, 0);
    gl.uniform1i(loc.uLut, 1);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    let uploadedLut = null;

    function draw({ source, scale, offset, intensity, lut, letterbox }) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(prog);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      gl.uniform2f(loc.uSrcScale, scale[0], scale[1]);
      gl.uniform2f(loc.uSrcOffset, offset[0], offset[1]);
      gl.uniform1f(loc.uIntensity, intensity);

      if (lut) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, lutTex);
        if (uploadedLut !== lut) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, lut);
          uploadedLut = lut;
        }
        gl.uniform1f(loc.uUseLut, 1.0);
      } else {
        gl.uniform1f(loc.uUseLut, 0.0);
      }
      gl.uniform1f(loc.uLetterbox, letterbox ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    return { gl, draw, maxTex, canvas };
  }

  /* ------------------------------------------------------------------ *
   *  geometry mappings
   * ------------------------------------------------------------------ */

  // cover-crop: source sw×sh → frame aspect dw/dh (center crop)
  // zoom > 1 이면 가운데를 기준으로 크롭을 1/zoom 로 줄여 디지털 줌을 만든다
  function coverMapping(sw, sh, dw, dh, zoom) {
    const srcAspect = sw / sh;
    const frameAspect = dw / dh;
    let cw, ch;
    if (srcAspect > frameAspect) {
      ch = sh;
      cw = sh * frameAspect;
    } else {
      cw = sw;
      ch = sw / frameAspect;
    }
    cw = Math.min(cw, sw);
    ch = Math.min(ch, sh);
    const cx0 = (sw - cw) / 2;
    const cy0 = (sh - ch) / 2;
    const z = Math.max(1, Number(zoom) || 1);
    const zw = cw / z;
    const zh = ch / z;
    const cx = cx0 + (cw - zw) / 2;
    const cy = cy0 + (ch - zh) / 2;
    return {
      scale: [zw / sw, zh / sh],
      offset: [cx / sw, cy / sh],
      crop: { x: cx, y: cy, w: zw, h: zh },
    };
  }

  // contain-fit with letterbox: source sw×sh → frame dw×dh
  function containMapping(sw, sh, dw, dh) {
    const srcAspect = sw / sh;
    const frameAspect = dw / dh;
    let fitX = 1;
    let fitY = 1;
    if (srcAspect > frameAspect) fitY = frameAspect / srcAspect;
    else fitX = srcAspect / frameAspect;
    const sx = 1 / fitX;
    const sy = 1 / fitY;
    return { scale: [sx, sy], offset: [0.5 - 0.5 * sx, 0.5 - 0.5 * sy] };
  }

  /* ------------------------------------------------------------------ *
   *  zoom — 하드웨어 줌 우선 + 모자라면 WebGL 디지털 줌(coverMapping)으로 보충
   * ------------------------------------------------------------------ */

  function currentVideoTrack() {
    if (!state.stream) return null;
    const tracks = state.stream.getVideoTracks ? state.stream.getVideoTracks() : [];
    return tracks && tracks[0] ? tracks[0] : null;
  }

  // getCapabilities().zoom → 1x 기준 배율 범위로 환산
  function readZoomCapability(track) {
    if (!track || typeof track.getCapabilities !== 'function') return null;
    try {
      const caps = track.getCapabilities();
      const z = caps && caps.zoom;
      if (!z || typeof z.min !== 'number' || typeof z.max !== 'number') return null;
      if (!(z.max > z.min)) return null;
      // 보통 1~N 배율이지만, 100~800처럼 큰 단위로 보고하는 기기도 있어 min을 1x로 환산
      const base = z.min > 1 ? z.min : 1;
      const ratioMax = z.max / base;
      if (!(ratioMax > 1.01)) return null;
      return {
        min: z.min,
        max: z.max,
        step: typeof z.step === 'number' && z.step > 0 ? z.step : 0,
        base,
        ratioMax,
      };
    } catch (e) {
      return null;
    }
  }

  function getMaxZoom() {
    const hwMax = state.hwZoomCap ? state.hwZoomCap.ratioMax : 1;
    return Math.max(BASE_MAX_ZOOM, hwMax);
  }

  // 화면에 보여야 하는 전체 배율 = 적용된 하드웨어 배율 × 디지털 배율.
  // 하드웨어가 이미 확대해 준 만큼은 디지털 크롭에서 빼야 이중 줌이 되지 않는다.
  function getDigitalZoom() {
    const hw = state.hwZoom > 0 ? state.hwZoom : 1;
    return Math.max(1, state.zoom / hw);
  }

  // 목표 배율 → 하드웨어 줌 값 (스텝 아래로 내림: 요청 배율을 넘겨 과확대되지 않게)
  function hwRatioFor(target) {
    const cap = state.hwZoomCap;
    if (!cap) return 1;
    const r = Math.max(1, Math.min(target, cap.ratioMax));
    let value = cap.base * r;
    if (cap.step > 0) {
      value = cap.min + Math.floor((value - cap.min) / cap.step + 1e-6) * cap.step;
    }
    value = Math.max(cap.min, Math.min(cap.max, value));
    return value / cap.base;
  }

  function requestHardwareZoom(target, opts) {
    const track = currentVideoTrack();
    if (!track || !state.hwZoomCap) return;
    hwZoomPending = hwRatioFor(target);
    const immediate = !!(opts && opts.immediate);
    if (immediate) {
      clearTimeout(hwZoomTimer);
      hwZoomTimer = 0;
      flushHardwareZoom(track);
      return;
    }
    if (hwZoomTimer) return; // 이미 예약됨 — 최신 값은 다음 flush 때 반영
    const wait = Math.max(0, HW_ZOOM_THROTTLE_MS - (performance.now() - hwZoomLastAt));
    hwZoomTimer = setTimeout(() => {
      hwZoomTimer = 0;
      flushHardwareZoom(currentVideoTrack());
    }, wait);
  }

  function flushHardwareZoom(track) {
    if (!track || !state.hwZoomCap || hwZoomPending == null) return;
    if (hwZoomInFlight) return; // 진행 중인 요청이 끝나면 최신 값으로 다시 flush
    const cap = state.hwZoomCap;
    const ratio = hwZoomPending;
    hwZoomPending = null;
    const value = Math.max(cap.min, Math.min(cap.max, cap.base * ratio));
    const streamAtCall = state.stream;
    hwZoomInFlight = true;
    hwZoomLastAt = performance.now();
    try {
      track
        .applyConstraints({ advanced: [{ zoom: value }] })
        .then(() => {
          if (state.stream !== streamAtCall) return;
          let applied = ratio;
          try {
            const settings = track.getSettings ? track.getSettings() : null;
            if (settings && typeof settings.zoom === 'number' && isFinite(settings.zoom)) {
              applied = settings.zoom / cap.base;
            }
          } catch (e) {
            /* 설정을 못 읽으면 요청한 값을 그대로 신뢰 */
          }
          state.hwZoom = Math.max(1, Math.min(cap.ratioMax, applied));
          updateZoomUI();
        })
        .catch(() => {
          // 이 트랙에서 하드웨어 줌을 쓸 수 없으면 디지털 줌만으로 동작
          if (state.stream === streamAtCall) disableHardwareZoom();
        })
        .finally(() => {
          hwZoomInFlight = false;
          if (hwZoomPending != null) {
            // 카메라가 바뀌었을 수 있으니 현재 트랙 기준으로 최신 요청을 반영
            flushHardwareZoom(currentVideoTrack());
          }
        });
    } catch (e) {
      hwZoomInFlight = false;
      disableHardwareZoom();
    }
  }

  function disableHardwareZoom() {
    state.hwZoomCap = null;
    state.hwZoom = 1;
    hwZoomPending = null;
    updateZoomUI();
  }

  function resetZoom() {
    clearTimeout(hwZoomTimer);
    hwZoomTimer = 0;
    hwZoomPending = null;
    pinch = null;
    els.frame.classList.remove('pinching');
    state.zoom = MIN_ZOOM;
    state.hwZoom = 1;
    state.hwZoomCap = null;
    updateZoomUI();
  }

  function formatZoom(z) {
    const r = Math.round(z * 10) / 10;
    return (Math.abs(r - Math.round(r)) < 1e-9 ? String(Math.round(r)) : r.toFixed(1)) + 'x';
  }

  function updateZoomUI() {
    const z = state.zoom;
    if (els.zoomBar) {
      els.zoomBar.querySelectorAll('.zoom-btn').forEach((btn) => {
        const level = Number(btn.dataset.zoom);
        btn.setAttribute('aria-pressed', String(Math.abs(z - level) < 0.06));
      });
      els.zoomBar.setAttribute('aria-label', '줌 배율 · 현재 ' + formatZoom(z));
    }
    const onPreset = ZOOM_LEVELS.some((level) => Math.abs(z - level) < 0.06);
    if (els.zoomBadge) {
      els.zoomBadge.hidden = onPreset;
      els.zoomBadge.textContent = onPreset ? '' : formatZoom(z);
    }
    // WebGL 이 없을 때(2D 폴백)는 video 엘리먼트를 CSS 로 확대해 같은 디지털 줌을 표현
    els.frame.style.setProperty('--video-zoom', getDigitalZoom().toFixed(4));
  }

  function setZoom(target, opts) {
    const max = getMaxZoom();
    const raw = Number(target);
    const clamped = Math.max(MIN_ZOOM, Math.min(max, isFinite(raw) ? raw : MIN_ZOOM));
    state.zoom = Math.round(clamped * 100) / 100;
    if (state.hwZoomCap) requestHardwareZoom(state.zoom, opts);
    updateZoomUI();
  }

  function buildZoomButtons() {
    if (!els.zoomBar) return;
    els.zoomBar.innerHTML = '';
    ZOOM_LEVELS.forEach((level) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'zoom-btn';
      b.dataset.zoom = String(level);
      b.textContent = level + 'x';
      b.setAttribute('aria-label', level + '배율');
      b.setAttribute('aria-pressed', String(Math.abs(state.zoom - level) < 0.06));
      b.addEventListener('click', () => setZoom(level));
      els.zoomBar.appendChild(b);
    });
  }

  function touchDistance(a, b) {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }

  function beginPinch(touches) {
    pinch = {
      dist: Math.max(1, touchDistance(touches[0], touches[1])),
      zoom: state.zoom,
    };
    els.frame.classList.add('pinching');
  }

  function onFrameTouchStart(e) {
    if (state.mode !== 'camera') return;
    if (e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      beginPinch(e.touches);
    }
  }

  function onFrameTouchMove(e) {
    if (state.mode !== 'camera') return;
    if (e.touches.length !== 2) {
      if (e.touches.length < 2) {
        pinch = null;
        els.frame.classList.remove('pinching');
      }
      return;
    }
    if (e.cancelable) e.preventDefault(); // 브라우저 기본 핀치·스크롤 차단
    if (!pinch) {
      beginPinch(e.touches);
      return;
    }
    const dist = touchDistance(e.touches[0], e.touches[1]);
    setZoom(pinch.zoom * (dist / pinch.dist));
  }

  function onFrameTouchEnd(e) {
    if (e.touches.length < 2) {
      pinch = null;
      els.frame.classList.remove('pinching');
      if (state.hwZoomCap) {
        // 제스처가 끝나면 마지막 배율을 바로 반영
        clearTimeout(hwZoomTimer);
        hwZoomTimer = 0;
        flushHardwareZoom(currentVideoTrack());
      }
    }
  }

  /* ------------------------------------------------------------------ *
   *  filters / LUT loading
   * ------------------------------------------------------------------ */

  function currentFilter() {
    return FILTERS.find((f) => f.id === state.filterId) || FILTERS[0];
  }

  function loadLut(id) {
    if (id === 'none') return Promise.resolve(null);
    if (state.lutImages.has(id)) return Promise.resolve(state.lutImages.get(id));
    if (state.lutLoading.has(id)) return state.lutLoading.get(id);
    const filter = FILTERS.find((f) => f.id === id);
    const p = new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        state.lutImages.set(id, img);
        state.lutLoading.delete(id);
        resolve(img);
      };
      img.onerror = () => {
        state.lutLoading.delete(id);
        reject(new Error('LUT load failed: ' + id));
      };
      img.src = filter.lut;
    });
    state.lutLoading.set(id, p);
    return p;
  }

  function preloadLuts() {
    FILTERS.forEach((f) => {
      if (!f.lut) return;
      loadLut(f.id)
        .then(() => {
          if (state.mode === 'gallery') drawGalleryPreview();
        })
        .catch((e) => console.warn(e));
    });
  }

  /* ------------------------------------------------------------------ *
   *  layout
   * ------------------------------------------------------------------ */

  function layout() {
    const stageRect = els.stage.getBoundingClientRect();
    const availW = Math.max(80, Math.floor(stageRect.width));
    const availH = Math.max(80, Math.floor(stageRect.height));
    let w;
    let h;
    if (state.mode === 'gallery') {
      w = availW;
      h = availH;
    } else {
      const r = RATIOS[state.ratioIdx];
      const ar = r.w / r.h;
      w = Math.min(availW, availH * ar);
      h = w / ar;
    }
    els.frame.style.width = Math.round(w) + 'px';
    els.frame.style.height = Math.round(h) + 'px';

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let pw = Math.round(w * dpr);
    let ph = Math.round(h * dpr);
    const cap = previewGL ? Math.min(previewGL.maxTex, 2048) : 2048;
    const k = Math.min(1, cap / Math.max(pw, ph));
    pw = Math.max(2, Math.round(pw * k));
    ph = Math.max(2, Math.round(ph * k));
    if (els.view.width !== pw || els.view.height !== ph) {
      els.view.width = pw;
      els.view.height = ph;
    }
    if (state.mode === 'gallery') drawGalleryPreview();
  }

  /* ------------------------------------------------------------------ *
   *  preview drawing
   * ------------------------------------------------------------------ */

  function drawCameraFrame() {
    if (!previewGL) return;
    const video = els.video;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;
    const m = coverMapping(vw, vh, els.view.width, els.view.height, getDigitalZoom());
    const lut = state.lutImages.get(state.filterId) || null;
    previewGL.draw({
      source: video,
      scale: m.scale,
      offset: m.offset,
      intensity: state.intensity / 100,
      lut,
      letterbox: false,
    });
  }

  function drawGalleryPreview() {
    const img = state.galleryPreview || state.galleryImg;
    if (!img) return;
    const cw = els.view.width;
    const ch = els.view.height;
    const sw = img.naturalWidth || img.videoWidth || img.width;
    const sh = img.naturalHeight || img.videoHeight || img.height;
    if (!sw || !sh) return;
    if (previewGL) {
      const m = containMapping(sw, sh, cw, ch);
      previewGL.draw({
        source: img,
        scale: m.scale,
        offset: m.offset,
        intensity: state.intensity / 100,
        lut: state.lutImages.get(state.filterId) || null,
        letterbox: true,
      });
    } else if (previewCtx2d) {
      previewCtx2d.fillStyle = '#0b0b0d';
      previewCtx2d.fillRect(0, 0, cw, ch);
      const k = Math.min(cw / sw, ch / sh);
      const dw = sw * k;
      const dh = sh * k;
      previewCtx2d.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
  }

  function startPreviewLoop() {
    if (previewLoopActive) return;
    previewLoopActive = true;
    const tick = () => {
      if (state.mode === 'camera' && state.cameraReady && els.video.readyState >= 2) {
        drawCameraFrame();
      }
      if (els.video.requestVideoFrameCallback) {
        els.video.requestVideoFrameCallback(tick);
      } else {
        requestAnimationFrame(tick);
      }
    };
    tick();
  }

  /* ------------------------------------------------------------------ *
   *  camera
   * ------------------------------------------------------------------ */

  function waitForVideoReady(video) {
    return new Promise((resolve) => {
      if (video.videoWidth > 0 && video.readyState >= 2) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        video.removeEventListener('loadedmetadata', check);
        video.removeEventListener('loadeddata', check);
        resolve();
      };
      const check = () => {
        if (video.videoWidth > 0) finish();
      };
      video.addEventListener('loadedmetadata', check);
      video.addEventListener('loadeddata', check);
      setTimeout(finish, 4000);
    });
  }

  function stopCamera() {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }
    els.video.srcObject = null;
    state.cameraReady = false;
  }

  async function startCamera(facing) {
    stopCamera();
    resetZoom(); // 새로 켜거나 전·후면을 바꾸면 항상 1x 로
    els.camError.hidden = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError('unsupported');
      return;
    }
    const want = facing || state.facing;
    const attempts = [
      { audio: false, video: { facingMode: { ideal: want }, width: { ideal: 1920 }, height: { ideal: 1440 }, aspectRatio: { ideal: 4 / 3 } } },
      { audio: false, video: { facingMode: { ideal: want }, width: { ideal: 1920 }, height: { ideal: 1080 } } },
      { audio: false, video: { facingMode: want } },
      { audio: false, video: true },
    ];
    let stream = null;
    let lastErr = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
        const name = err && err.name;
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') break;
      }
    }
    if (!stream) {
      setCameraError(lastErr && lastErr.name, lastErr);
      return;
    }

    state.stream = stream;
    const track = stream.getVideoTracks()[0];
    let settings = {};
    try {
      settings = track && track.getSettings ? track.getSettings() : {};
    } catch (e) {
      settings = {};
    }
    if (settings.facingMode === 'user' || settings.facingMode === 'environment') {
      state.facing = settings.facingMode;
    } else {
      state.facing = want;
    }
    els.frame.classList.toggle('mirror', state.facing === 'user');

    // 하드웨어 줌 지원 여부 확인 — 새 트랙은 1x 로 맞춰 둔다
    state.hwZoomCap = readZoomCapability(track);
    state.hwZoom = 1;
    if (state.hwZoomCap) {
      if (typeof settings.zoom === 'number' && isFinite(settings.zoom)) {
        state.hwZoom = Math.max(1, Math.min(state.hwZoomCap.ratioMax, settings.zoom / state.hwZoomCap.base));
      }
      requestHardwareZoom(MIN_ZOOM, { immediate: true });
    }
    updateZoomUI();

    const video = els.video;
    video.srcObject = stream;
    try {
      await video.play();
    } catch (e) {
      /* autoplay policy — muted + playsinline should normally pass */
    }
    await waitForVideoReady(video);
    if (state.stream !== stream) return; // stopped/changed while waiting

    state.cameraReady = true;
    els.btnShutter.disabled = false;
    els.camError.hidden = true;
    layout();
    startPreviewLoop();
    acquireWakeLock();

    if (track) {
      track.addEventListener('ended', () => {
        if (state.stream === stream) {
          state.cameraReady = false;
          setCameraError('ended');
        }
      });
    }
  }

  function setCameraError(kind) {
    const texts = {
      NotAllowedError: ['카메라 권한이 필요해요', '주소창 옆의 카메라 아이콘에서 “허용”을 누른 뒤 다시 시도해 주세요.'],
      PermissionDeniedError: ['카메라 권한이 필요해요', '주소창 옆의 카메라 아이콘에서 “허용”을 누른 뒤 다시 시도해 주세요.'],
      SecurityError: ['보안 연결이 필요해요', 'https 주소로 접속했는지 확인해 주세요.'],
      NotFoundError: ['카메라를 찾을 수 없어요', '이 기기에서 쓸 수 있는 카메라가 없어요. 앨범의 사진으로도 색감을 입혀 볼 수 있어요.'],
      DevicesNotFoundError: ['카메라를 찾을 수 없어요', '이 기기에서 쓸 수 있는 카메라가 없어요. 앨범의 사진으로도 색감을 입혀 볼 수 있어요.'],
      NotReadableError: ['카메라를 열 수 없어요', '다른 앱이 카메라를 쓰고 있다면 닫고 다시 시도해 주세요.'],
      TrackStartError: ['카메라를 열 수 없어요', '다른 앱이 카메라를 쓰고 있다면 닫고 다시 시도해 주세요.'],
      unsupported: ['카메라를 켤 수 없어요', '이 브라우저는 카메라 미리보기를 지원하지 않아요. 앨범에서 사진을 불러와 색감을 입혀 보세요.'],
      ended: ['카메라가 꺼졌어요', '다시 시도해 주세요.'],
    };
    const pair = texts[kind] || ['카메라를 켜지 못했어요', '권한과 브라우저 설정을 확인한 뒤 다시 시도해 주세요.'];
    els.errTitle.textContent = pair[0];
    els.errDesc.textContent = pair[1];
    els.camError.hidden = false;
    els.btnShutter.disabled = true;
  }

  async function onFlip() {
    if (state.busy) return;
    const next = state.facing === 'user' ? 'environment' : 'user';
    await startCamera(next);
  }

  async function acquireWakeLock() {
    try {
      if (!('wakeLock' in navigator)) return;
      if (document.visibilityState !== 'visible') return;
      if (wakeLock && !wakeLock.released) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } catch (e) {
      /* wake lock is best-effort */
    }
  }

  /* ------------------------------------------------------------------ *
   *  capture / export
   * ------------------------------------------------------------------ */

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function timestampName() {
    const d = new Date();
    return (
      FILE_PREFIX +
      d.getFullYear() +
      pad2(d.getMonth() + 1) +
      pad2(d.getDate()) +
      '_' +
      pad2(d.getHours()) +
      pad2(d.getMinutes()) +
      pad2(d.getSeconds()) +
      '.jpg'
    );
  }

  function getOutputCap() {
    const maxTex = (captureRenderer && captureRenderer.maxTex) || (previewGL && previewGL.maxTex) || 4096;
    return Math.min(MAX_OUTPUT_DIM, maxTex);
  }

  function ensureCaptureRenderer() {
    if (!captureRenderer) {
      const canvas = document.createElement('canvas');
      captureRenderer = createRenderer(canvas, true);
    }
    return captureRenderer;
  }

  function canvasToJpeg(canvas, quality) {
    return new Promise((resolve) => {
      if (canvas.toBlob) {
        canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
      } else {
        try {
          const url = canvas.toDataURL('image/jpeg', quality);
          const bin = atob(url.split(',')[1]);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          resolve(new Blob([bytes], { type: 'image/jpeg' }));
        } catch (e) {
          resolve(null);
        }
      }
    });
  }

  async function renderBlob({ source, srcW, srcH, scale, offset, outW, outH, letterbox }) {
    const filter = currentFilter();
    let lut = null;
    if (filter.id !== 'none') {
      try {
        lut = await loadLut(filter.id);
      } catch (e) {
        lut = null;
      }
    }
    const renderer = ensureCaptureRenderer();
    if (renderer) {
      const canvas = renderer.canvas;
      canvas.width = outW;
      canvas.height = outH;
      renderer.draw({
        source,
        scale,
        offset,
        intensity: state.intensity / 100,
        lut,
        letterbox: !!letterbox,
      });
      return canvasToJpeg(canvas, JPEG_QUALITY);
    }
    // 2D fallback (no WebGL): crop/resize only
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(
      source,
      offset[0] * srcW,
      offset[1] * srcH,
      scale[0] * srcW,
      scale[1] * srcH,
      0,
      0,
      outW,
      outH
    );
    return canvasToJpeg(canvas, JPEG_QUALITY);
  }

  function describeFilter() {
    const f = currentFilter();
    return f.id === 'none' ? '원본' : f.name + ' ' + state.intensity + '%';
  }

  function zoomSuffix() {
    return state.zoom > 1.005 ? ' · ' + formatZoom(state.zoom) : '';
  }

  async function capturePhoto() {
    if (state.busy || !state.cameraReady || state.mode !== 'camera') return;
    const video = els.video;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    state.busy = true;
    els.btnShutter.disabled = true;
    try {
      const ratio = RATIOS[state.ratioIdx];
      // 하드웨어 줌이 이미 적용된 프레임이므로 남은 배율만 디지털 크롭
      const dz = getDigitalZoom();
      const m = coverMapping(vw, vh, ratio.w, ratio.h);
      // integer, ratio-exact crop in the camera's native resolution
      let cw = Math.min(vw, Math.round(m.crop.w / dz));
      let ch = Math.min(vh, Math.round(m.crop.h / dz));
      ch = Math.round(cw * ratio.h / ratio.w);
      if (ch > vh) {
        ch = vh;
        cw = Math.round(ch * ratio.w / ratio.h);
      }
      cw = Math.max(1, Math.min(cw, vw));
      ch = Math.max(1, Math.min(ch, vh));
      const cx = Math.max(0, Math.floor((vw - cw) / 2));
      const cy = Math.max(0, Math.floor((vh - ch) / 2));

      const cap = getOutputCap();
      const k = Math.min(1, cap / Math.max(cw, ch));
      const outW = Math.round(cw * k);
      const outH = Math.round(ch * k);

      const blob = await renderBlob({
        source: video,
        srcW: vw,
        srcH: vh,
        scale: [cw / vw, ch / vh],
        offset: [cx / vw, cy / vh],
        outW,
        outH,
        letterbox: false,
      });
      if (!blob) throw new Error('encode failed');

      const name = timestampName();
      addRecent(blob, name, describeFilter() + zoomSuffix());
      triggerDownload(blob, name);
      flash();
      toast('저장했어요 · ' + name);
    } catch (err) {
      console.warn('[lahoocam] capture failed', err);
      toast('사진 저장에 실패했어요');
    } finally {
      state.busy = false;
      els.btnShutter.disabled = false;
    }
  }

  function triggerDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /* ------------------------------------------------------------------ *
   *  recent shots + lightbox
   * ------------------------------------------------------------------ */

  function addRecent(blob, name, meta) {
    const url = URL.createObjectURL(blob);
    state.recent.unshift({ url, blob, name, meta });
    while (state.recent.length > MAX_RECENT) {
      const old = state.recent.pop();
      URL.revokeObjectURL(old.url);
    }
    els.recentImg.src = url;
    els.recentImg.hidden = false;
    els.btnRecent.setAttribute('aria-label', '최근 찍은 사진 보기: ' + name);
  }

  function openLightbox(idx) {
    if (!state.recent.length) {
      toast('아직 찍은 사진이 없어요');
      return;
    }
    state.lightboxIdx = Math.max(0, Math.min(state.recent.length - 1, idx));
    els.lightbox.hidden = false;
    updateLightbox();
  }

  function closeLightbox() {
    els.lightbox.hidden = true;
    state.lightboxIdx = -1;
  }

  function stepLightbox(delta) {
    if (!state.recent.length) return;
    const n = state.recent.length;
    state.lightboxIdx = (state.lightboxIdx + delta + n) % n;
    updateLightbox();
  }

  function canShareItem(item) {
    try {
      if (!navigator.share || !navigator.canShare) return false;
      const file = new File([item.blob], item.name, { type: 'image/jpeg' });
      return navigator.canShare({ files: [file] });
    } catch (e) {
      return false;
    }
  }

  function updateLightbox() {
    const item = state.recent[state.lightboxIdx];
    if (!item) {
      closeLightbox();
      return;
    }
    els.lbImg.src = item.url;
    els.lbMeta.textContent = item.meta + ' · ' + item.name;
    const multi = state.recent.length > 1;
    els.lbPrev.hidden = !multi;
    els.lbNext.hidden = !multi;
    els.lbShare.hidden = !canShareItem(item);
  }

  async function shareCurrent() {
    const item = state.recent[state.lightboxIdx];
    if (!item) return;
    try {
      const file = new File([item.blob], item.name, { type: 'image/jpeg' });
      await navigator.share({ files: [file], title: '라후캠', text: item.meta });
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('공유를 열지 못했어요');
    }
  }

  /* ------------------------------------------------------------------ *
   *  gallery mode
   * ------------------------------------------------------------------ */

  function openAlbum() {
    if (state.busy) return;
    els.fileInput.value = '';
    els.fileInput.click();
  }

  function onFilePicked(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => enterGallery(img, url);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      toast('사진을 불러오지 못했어요');
    };
    img.src = url;
  }

  // 큰 사진은 미리보기용으로 한 번 줄여서 WebGL 업로드를 가볍게 유지
  function makePreviewSource(img) {
    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    const maxDim = 1600;
    const k = Math.min(1, maxDim / Math.max(sw, sh));
    if (k >= 1) return img;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * k));
    c.height = Math.max(1, Math.round(sh * k));
    const ctx = c.getContext('2d');
    if (!ctx) return img;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  function enterGallery(img, url) {
    if (state.galleryUrl) URL.revokeObjectURL(state.galleryUrl);
    state.galleryImg = img;
    state.galleryPreview = makePreviewSource(img);
    state.galleryUrl = url;
    state.mode = 'gallery';
    document.body.dataset.mode = 'gallery';
    els.camError.hidden = true;
    layout();
    drawGalleryPreview();
    FILTERS.forEach((f) => {
      if (f.lut) loadLut(f.id).then(() => { if (state.mode === 'gallery') drawGalleryPreview(); }).catch(() => {});
    });
    toast('사진을 불러왔어요 · 색감을 골라 보세요', 1800);
  }

  function leaveGallery() {
    if (state.galleryUrl) {
      URL.revokeObjectURL(state.galleryUrl);
      state.galleryUrl = null;
    }
    state.galleryImg = null;
    state.galleryPreview = null;
    if (state.mode !== 'gallery') return;
    state.mode = 'camera';
    document.body.dataset.mode = 'camera';
    layout();
    startPreviewLoop();
    if (!state.cameraReady) {
      startCamera(state.facing);
    } else {
      els.camError.hidden = true;
    }
  }

  async function saveGallery() {
    const img = state.galleryImg;
    if (!img || state.busy) return;
    state.busy = true;
    els.btnGallerySave.disabled = true;
    try {
      const sw = img.naturalWidth || img.width;
      const sh = img.naturalHeight || img.height;
      const cap = getOutputCap();
      const k = Math.min(1, cap / Math.max(sw, sh));
      const outW = Math.max(1, Math.round(sw * k));
      const outH = Math.max(1, Math.round(sh * k));
      const blob = await renderBlob({
        source: img,
        srcW: sw,
        srcH: sh,
        scale: [1, 1],
        offset: [0, 0],
        outW,
        outH,
        letterbox: false,
      });
      if (!blob) throw new Error('encode failed');
      const name = timestampName();
      triggerDownload(blob, name);
      addRecent(blob, name, describeFilter() + ' · 앨범');
      toast('저장했어요 · ' + name);
    } catch (err) {
      console.warn('[lahoocam] gallery save failed', err);
      toast('사진 저장에 실패했어요');
    } finally {
      state.busy = false;
      els.btnGallerySave.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ *
   *  UI
   * ------------------------------------------------------------------ */

  function buildChips() {
    els.chips.innerHTML = '';
    FILTERS.forEach((f) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.dataset.id = f.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(f.id === state.filterId));
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = f.swatch;
      const label = document.createElement('span');
      label.textContent = f.name;
      b.append(dot, label);
      b.addEventListener('click', () => selectFilter(f.id));
      els.chips.appendChild(b);
    });
  }

  function buildRatios() {
    els.ratioRow.innerHTML = '';
    RATIOS.forEach((r, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ratio-btn';
      b.textContent = r.label;
      b.dataset.id = r.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(i === state.ratioIdx));
      b.addEventListener('click', () => selectRatio(i));
      els.ratioRow.appendChild(b);
    });
  }

  function selectRatio(i) {
    if (i === state.ratioIdx) return;
    state.ratioIdx = i;
    els.ratioRow.querySelectorAll('.ratio-btn').forEach((el, k) => el.setAttribute('aria-checked', String(k === i)));
    layout();
  }

  function updateBadge() {
    const f = currentFilter();
    els.badge.hidden = false;
    els.badge.textContent = f.id === 'none' ? '원본' : f.name + ' · ' + state.intensity + '%';
  }

  function selectFilter(id) {
    if (state.filterId === id) return;
    state.filterId = id;
    els.chips.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-checked', String(c.dataset.id === id)));
    const none = id === 'none';
    els.intensityRow.classList.toggle('disabled', none);
    els.intensity.disabled = none;
    updateBadge();
    const chip = els.chips.querySelector('[data-id="' + id + '"]');
    if (chip && chip.scrollIntoView) {
      try {
        chip.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
      } catch (e) {
        /* older browsers */
      }
    }
    if (!none) {
      loadLut(id)
        .then(() => {
          if (state.mode === 'gallery') drawGalleryPreview();
        })
        .catch(() => toast('색감 데이터를 불러오지 못했어요'));
    }
    if (state.mode === 'gallery') drawGalleryPreview();
  }

  function setIntensity(v) {
    state.intensity = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
    els.intensity.value = String(state.intensity);
    els.intensityValue.textContent = state.intensity + '%';
    els.intensity.style.setProperty('--fill', state.intensity + '%');
    updateBadge();
    if (state.mode === 'gallery') drawGalleryPreview();
  }

  function toast(message, ms) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms || 2200);
  }

  function flash() {
    els.flash.classList.add('on');
    setTimeout(() => els.flash.classList.remove('on'), 70);
  }

  /* ------------------------------------------------------------------ *
   *  service worker
   * ------------------------------------------------------------------ */

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!secure) return;
    const register = () => {
      navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('[lahoocam] SW', e));
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register);
  }

  /* ------------------------------------------------------------------ *
   *  init
   * ------------------------------------------------------------------ */

  function bindEvents() {
    els.intensity.addEventListener('input', () => setIntensity(els.intensity.value));
    els.btnShutter.addEventListener('click', capturePhoto);
    els.btnFlip.addEventListener('click', onFlip);
    els.frame.addEventListener('touchstart', onFrameTouchStart, { passive: false });
    els.frame.addEventListener('touchmove', onFrameTouchMove, { passive: false });
    els.frame.addEventListener('touchend', onFrameTouchEnd);
    els.frame.addEventListener('touchcancel', onFrameTouchEnd);
    els.frame.addEventListener('gesturestart', (e) => e.preventDefault());
    els.btnRetry.addEventListener('click', () => startCamera(state.facing));
    els.btnAlbum.addEventListener('click', openAlbum);
    els.btnAlbum2.addEventListener('click', openAlbum);
    els.fileInput.addEventListener('change', onFilePicked);
    els.btnGalleryCancel.addEventListener('click', leaveGallery);
    els.btnGallerySave.addEventListener('click', saveGallery);
    els.btnRecent.addEventListener('click', () => openLightbox(0));
    els.lbClose.addEventListener('click', closeLightbox);
    els.lbPrev.addEventListener('click', () => stepLightbox(-1));
    els.lbNext.addEventListener('click', () => stepLightbox(1));
    els.lbSave.addEventListener('click', () => {
      const item = state.recent[state.lightboxIdx];
      if (!item) return;
      triggerDownload(item.blob, item.name);
      toast('다시 저장했어요');
    });
    els.lbShare.addEventListener('click', shareCurrent);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.lightbox.hidden) closeLightbox();
      if (!els.lightbox.hidden && e.key === 'ArrowLeft') stepLightbox(-1);
      if (!els.lightbox.hidden && e.key === 'ArrowRight') stepLightbox(1);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.mode === 'camera' && state.cameraReady) acquireWakeLock();
    });
    if (window.ResizeObserver) {
      new ResizeObserver(() => layout()).observe(els.stage);
    }
    window.addEventListener('resize', layout);
    window.addEventListener('orientationchange', () => setTimeout(layout, 250));
  }

  function init() {
    buildChips();
    buildRatios();
    buildZoomButtons();
    els.intensityRow.classList.toggle('disabled', state.filterId === 'none');
    els.intensity.disabled = state.filterId === 'none';
    setIntensity(state.intensity);
    updateZoomUI();

    previewGL = createRenderer(els.view, false);
    if (!previewGL) {
      els.frame.classList.add('no-gl');
      try {
        previewCtx2d = els.view.getContext('2d');
      } catch (e) {
        previewCtx2d = null;
      }
    }

    bindEvents();
    layout();
    preloadLuts();
    startCamera(state.facing);
    registerServiceWorker();
  }

  /* ------------------------------------------------------------------ *
   *  diagnostics (read-only hook for debugging)
   * ------------------------------------------------------------------ */

  const diag = { errors: [] };
  window.addEventListener('error', (e) => {
    diag.errors.push(String((e && e.message) || (e && e.error) || e));
  });
  window.addEventListener('unhandledrejection', (e) => {
    diag.errors.push('rejection: ' + String(e && e.reason));
  });
  window.__lahoo = {
    get state() {
      return {
        filterId: state.filterId,
        intensity: state.intensity,
        ratio: RATIOS[state.ratioIdx].id,
        ratios: RATIOS.map((r) => r.label),
        zoom: state.zoom,
        zoomMax: getMaxZoom(),
        digitalZoom: Math.round(getDigitalZoom() * 1000) / 1000,
        hwZoom: state.hwZoom,
        hwZoomSupported: !!state.hwZoomCap,
        filters: FILTERS.map((f) => f.name),
        mode: state.mode,
        facing: state.facing,
        cameraReady: state.cameraReady,
        lutsLoaded: Array.from(state.lutImages.keys()),
        recent: state.recent.length,
        gl: !!previewGL,
        errors: diag.errors.slice(),
      };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
