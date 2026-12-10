import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';
import { mergeGeometries } from './vendor/BufferGeometryUtils.js';
import { tr, applyStaticI18n, TUNG_CHIPS_EN } from './i18n.js?v=12';

// ============================================================================
// 1. Unified Anatomical Female Warp (shared identically between JS & GLSL)
// ============================================================================
function armWeightJS(x, y) {
  const ax = Math.abs(x);
  const yMask = smoothstep(640, 680, y) * (1.0 - smoothstep(1425, 1475, y));
  if (yMask <= 0.001) return 0.0;
  const shoulderBlend = smoothstep(1250, 1365, y);
  const xLow = 194.0 + (157.0 - 194.0) * smoothstep(820, 1180, y);
  const xStart = xLow - 7.0 + (148.0 - (xLow - 7.0)) * shoulderBlend;
  const xEnd = xLow + 7.0 + (205.0 - (xLow + 7.0)) * shoulderBlend;
  return yMask * smoothstep(xStart, xEnd, ax);
}

function applyArmAbductJS(x, y, z, armRad) {
  if (!armRad || armRad <= 0.0001) return [x, y, z];
  const w = armWeightJS(x, y);
  if (w <= 0.0001) return [x, y, z];
  const sgn = x >= 0 ? 1.0 : -1.0;
  const px = sgn * 176.0;
  const py = 1378.0;
  const ang = sgn * armRad * w;
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const dx = x - px;
  const dy = y - py;
  return [px + dx * c - dy * s, py + dx * s + dy * c, z];
}

function warpFemaleJS(x, y, z, t, withBreast = false) {
  let nx = x, ny = y, nz = z;
  if (t > 0.0001) {
    const ax = Math.abs(x);
    // Narrow shoulders gently (-5.5% around y=1365)
    const shoulder = Math.exp(-Math.pow((y - 1365) / 95, 2));
    // Taper waist on torso only (avoid pinching arms hanging at |x| > 165)
    const torsoMask = 1.0 - smoothstep(140, 185, ax);
    const waist = Math.exp(-Math.pow((y - 1075) / 78, 2)) * torsoMask;
    // Widen hips/pelvis (+6.8% around y=870)
    const hip = Math.exp(-Math.pow((y - 870) / 92, 2));

    const scaleX = 1.0 + t * (-0.055 * shoulder - 0.068 * waist + 0.068 * hip);
    nx = x * scaleX;

    // Subtle female anterior bust contour + realistic female mons pubis / pudendal cleft
    // (skin mesh only; removes male external genitalia protrusion cleanly in female mode)
    if (withBreast) {
      if (z > 45 && y > 1130 && y < 1380 && ax < 185) {
        const bx = ax - 96.0;
        const by = y - 1255.0;
        const r2 = (bx * bx) / (56.0 * 56.0) + (by * by) / (54.0 * 54.0);
        if (r2 < 3.5) {
          const frontMask = smoothstep(55, 95, z);
          const bump = Math.exp(-r2 * 1.15) * frontMask;
          nz += t * 33.0 * bump;
          ny -= t * 9.0 * bump;
          nx += Math.sign(x) * t * 5.0 * bump;
        }
      }
      // Sculpt female mons pubis, labia majora cushion & pudendal cleft (retracting 100% of male penis/scrotum)
      if (ax < 56 && y > 670 && y < 855 && z > -58) {
        const xMask = 1.0 - smoothstep(38.0, 54.0, ax);
        const yBotMask = smoothstep(670.0, 682.0, y);
        const yTopMask = 1.0 - smoothstep(824.0, 852.0, y);
        const zBackMask = smoothstep(-58.0, -34.0, z);
        const gMask = xMask * yBotMask * yTopMask * zBackMask;
        if (gMask > 0.001) {
          let yRef = y;
          if (y < 766) {
            const liftY = 761.0 + Math.max(0, y - 680.0) * 0.05;
            yRef = y + (liftY - y) * gMask;
            ny = y + (liftY - y) * gMask * t;
          }
          const u = Math.max(0, Math.min(1, (yRef - 761.0) / 87.0));
          const zCurve = -16.0 + 94.0 * Math.pow(u, 0.75);
          const cleftY = smoothstep(760, 774, yRef) * (1.0 - smoothstep(812, 832, yRef));
          const labiaBump = 6.5 * Math.exp(-Math.pow((ax - 16.0) / 9.5, 2)) * cleftY;
          const cleftDip = -6.0 * Math.exp(-Math.pow(ax / 6.5, 2)) * cleftY;
          const zTarget = zCurve + labiaBump + cleftDip;
          if (nz > zTarget) {
            nz = nz + (zTarget - nz) * gMask * t;
          }
        }
      }
    }
  }
  if (!withBreast) {
    return applyArmAbductJS(nx, ny, nz, state.armRad);
  }
  return [nx, ny, nz];
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

const WARP_FEMALE_GLSL = `
float calcArmWeight(vec3 p) {
  float ax = abs(p.x);
  float yMask = smoothstep(640.0, 680.0, p.y) * (1.0 - smoothstep(1425.0, 1475.0, p.y));
  if (yMask <= 0.001) return 0.0;
  float shoulderBlend = smoothstep(1250.0, 1365.0, p.y);
  float xLow = mix(194.0, 157.0, smoothstep(820.0, 1180.0, p.y));
  float xStart = mix(xLow - 7.0, 148.0, shoulderBlend);
  float xEnd   = mix(xLow + 7.0, 205.0, shoulderBlend);
  return yMask * smoothstep(xStart, xEnd, ax);
}

vec3 applyArmAbduct(vec3 p, float armRad) {
  if (armRad <= 0.0001) return p;
  float w = calcArmWeight(p);
  if (w <= 0.0001) return p;
  float sgn = p.x >= 0.0 ? 1.0 : -1.0;
  vec2 pivot = vec2(sgn * 176.0, 1378.0);
  float ang = sgn * armRad * w;
  float c = cos(ang);
  float s = sin(ang);
  vec2 d = p.xy - pivot;
  return vec3(pivot.x + d.x * c - d.y * s, pivot.y + d.x * s + d.y * c, p.z);
}

vec3 rotateByArmAngle(vec3 v, vec3 refP, float armRad) {
  if (armRad <= 0.0001) return v;
  float w = calcArmWeight(refP);
  if (w <= 0.0001) return v;
  float sgn = refP.x >= 0.0 ? 1.0 : -1.0;
  float ang = sgn * armRad * w;
  float c = cos(ang);
  float s = sin(ang);
  return vec3(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
}

vec3 applyArmAbductNormal(vec3 n, vec3 p, float armRad) {
  return normalize(rotateByArmAngle(n, p, armRad));
}

vec3 applyFemaleWarp(vec3 p, float fT, float armRad) {
  vec3 q = p;
  if (fT > 0.0001) {
    float ax = abs(p.x);
    float dS = (p.y - 1365.0) / 95.0;
    float shoulder = exp(-dS * dS);
    float torsoMask = 1.0 - smoothstep(140.0, 185.0, ax);
    float dW = (p.y - 1075.0) / 78.0;
    float waist = exp(-dW * dW) * torsoMask;
    float dH = (p.y - 870.0) / 92.0;
    float hip = exp(-dH * dH);
    float scaleX = 1.0 + fT * (-0.055 * shoulder - 0.068 * waist + 0.068 * hip);
    q = vec3(p.x * scaleX, p.y, p.z);
  }
  return applyArmAbduct(q, armRad);
}
`;

// Deterministic hash for subtle organic per-muscle color distinction
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function stripSide(name) {
  return name.replace(/\.(l|r)$/i, '');
}

function t(key, vars = null) {
  return tr(state.lang, key, vars);
}

function isEn() {
  return state.lang === 'en';
}

function getSideLabel(name) {
  if (name.endsWith('.l')) return t('side_L');
  if (name.endsWith('.r')) return t('side_R');
  return t('side_mid');
}

function getSideCodeLabel(side) {
  if (side === 'L') return t('side_L');
  if (side === 'R') return t('side_R');
  return t('side_M');
}

function getDepthLabel(depth) {
  return t(`depth_${depth ?? 0}`);
}

function partPrimaryName(part) {
  return isEn() ? part.base : part.zh;
}

function partSecondaryName(part) {
  return isEn() ? part.zh : part.base;
}

function meridianLabel(code) {
  const m = twDict?.meridians?.[code];
  if (!m) return code;
  return isEn() ? (m.en || m.zh) : m.zh;
}

function meridianShortLabel(code) {
  const m = twDict?.meridians?.[code];
  if (!m) return code;
  return isEn() ? (m.short_en || m.short) : m.short;
}

function meridianClockLabel(code) {
  const m = twDict?.meridians?.[code];
  if (!m) return '';
  return isEn() ? (m.clock_en || m.clock || '') : (m.clock || '');
}

function pointDisplayName(code, fallbackZh = '') {
  const p = twDict?.points?.[code];
  if (!p) return fallbackZh || code;
  return isEn() ? (p.pinyin || code) : (p.zh || fallbackZh || code);
}

function tungDisplayName(tp) {
  return isEn() ? (tp.pinyin || tp.zh) : tp.zh;
}

function tungZoneLabel(tp) {
  return isEn() ? (tp.zone_en || tp.zone_zh) : tp.zone_zh;
}

function tungGroupLabel(tp) {
  return isEn() ? (tp.group_en || tp.group) : tp.group;
}

// ============================================================================
// 2. Application State
// ============================================================================
const state = {
  lang: (typeof localStorage !== 'undefined' && localStorage.getItem('acu361_lang') === 'en') ? 'en' : 'zh',
  gender: 'male',
  femaleT: 0,
  femaleTarget: 0,
  armRad: (22 * Math.PI) / 180,
  skinOpacity: 0.32,
  muscleDepth: { 1: true, 2: true, 3: true, fascia: false },
  showOrganExtra: false,
  showLigamentCapsule: false,
  showVesselArtery: true,
  showVesselVein: true,
  showNervePns: true,
  showNerveCns: true,
  clipAxis: 'off', // 'off' | 'y' | 'x' | 'z'
  clipPos: 1120,
  clipFlip: false,
  activeSymptom: null,
  onlyNeuroBeginner: false,
  layerStatus: {}, // key -> { keyName, count, ready }
  hiddenParts: new Set(), // "layerKey:partId"
  showPoints: true,
  showMeridians: true,
  showBothSides: true,
  showFemaleGuides: false,
  neuroMode: false,
  tungMode: false,
  tungOnly: false,
  prevNerveChecked: false,
  showLabels: true,
  visibleMeridians: new Set(),
  activeRulers: new Set(),
  selected: null, // { type: 'point'|'tung'|'muscle'|'bone'|'organ'|'ligament', ... }
  hovered: null,
  isolated: null, // { layerKey, partId }
  isDragging: false,
  needsRender: true,
  camAnim: null,
};

const MUSCLE_CORE_KEYS = ['muscle_l1', 'muscle_l2', 'muscle_l3'];
const MUSCLE_ALL_KEYS = ['muscle_l1', 'muscle_l2', 'muscle_l3', 'muscle_fascia'];
const ORGAN_KEYS = ['organ_core', 'organ_extra', 'organ_male_repro', 'organ_female_repro'];
const LIGAMENT_KEYS = ['ligament_core', 'ligament_capsule'];
const VESSEL_KEYS = ['vessel_artery', 'vessel_vein'];
const NERVE_KEYS = ['nerve_pns', 'nerve_cns'];
const PICKABLE_KEYS = [
  'muscle_l1', 'muscle_l2', 'muscle_l3', 'muscle_fascia',
  'bone', 'organ_core', 'organ_extra', 'organ_male_repro', 'organ_female_repro',
  'ligament_core', 'ligament_capsule',
  'vessel_artery', 'vessel_vein',
  'nerve_pns', 'nerve_cns',
];

// Loaded Data
let twDict = null;
let proxData = null;
let neuroData = null;
let tungData = null;
let organData = null;
let ligamentData = null;
let vesselData = null;
let nerveData = null;
let symptomData = null;
let tungById = new Map();
let allPoints = [];
let pointById = new Map();
let pointsByMeridian = new Map();
let meridiansRaw = null;
let rulersRaw = null;

// Scene & Batched Anatomy Registries
const loader = new GLTFLoader();
const layers = {}; // key -> { mesh, pickMesh, material, uniforms, parts: [...], nameToId: Map }
const pickingScene = new THREE.Scene();
const pickTarget = new THREE.WebGLRenderTarget(1, 1, {
  minFilter: THREE.NearestFilter,
  magFilter: THREE.NearestFilter,
  type: THREE.UnsignedByteType,
});
const pickPixel = new Uint8Array(4);

// Acupoints, Meridians, Rulers, Female Guides
let pointInstanced = null;
let pointHighlightRing = null;
let meridianGroups = new Map(); // merCode -> THREE.Group
let rulerGroup = new THREE.Group();
let femaleGuideGroup = new THREE.Group();
let neuroGroup = new THREE.Group();
let tungGroup = new THREE.Group();
let tungInstanced = null;
let tungDaomaGroup = new THREE.Group();
let activeNeuroPulses = []; // { mesh, curve, offset }
let activeNeuroPinData = []; // { pos3: [x,y,z], label, color, isSpine, offsetY }
let skinMesh = null;

// Track all custom shader uniforms that need uFemale / uArmRad / uClip updates
const femaleUniforms = [];
const sharedArmUniform = { value: state.armRad };
const sharedClipEnabled = { value: 0.0 };
const sharedClipPlane = { value: new THREE.Vector4(0, 1, 0, 1120) };
const allClipMaterials = [];
let clipFrameGroup = new THREE.Group();

// ============================================================================
// 3. Three.js Renderer, Scene, Camera, Lights
// ============================================================================
const container = document.getElementById('canvas-container');
const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: true,
  powerPreference: 'high-performance',
});
const isMobileViewport = () => window.innerWidth <= 900;
const getIdleDpr = () => Math.min(window.devicePixelRatio || 1, isMobileViewport() ? 1.5 : 2);
const getDragDpr = () => Math.min(window.devicePixelRatio || 1, isMobileViewport() ? 1.0 : 1.25);

function openMobileDrawer() {
  document.getElementById('left-panel').classList.add('mobile-open');
  document.getElementById('drawer-backdrop').classList.remove('hidden');
}

function closeMobileDrawer() {
  document.getElementById('left-panel').classList.remove('mobile-open');
  document.getElementById('drawer-backdrop').classList.add('hidden');
}

function openMobileSheet() {
  if (isMobileViewport()) {
    document.getElementById('right-panel').classList.add('mobile-sheet-open');
  }
}

function closeMobileSheet() {
  document.getElementById('right-panel').classList.remove('mobile-sheet-open');
}

renderer.setPixelRatio(getIdleDpr());
renderer.setSize(container.clientWidth, container.clientHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.outputColorSpace = THREE.SRGBColorSpace;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  38,
  container.clientWidth / container.clientHeight,
  15,
  12000
);
camera.position.set(0, 900, 3020);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 860, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 140;
controls.maxDistance = 5200;
controls.update();

// Studio Medical Lighting
const hemiLight = new THREE.HemisphereLight(0xeef6ff, 0x2a3550, 0.95);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xfffaf2, 1.35);
keyLight.position.set(1400, 2200, 1800);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xa5d8ff, 0.72);
fillLight.position.set(-1600, 1200, 900);
scene.add(fillLight);

const rimLight = new THREE.DirectionalLight(0xffedd5, 0.68);
rimLight.position.set(0, 1500, -1800);
scene.add(rimLight);

scene.add(rulerGroup);
scene.add(femaleGuideGroup);
scene.add(neuroGroup);
scene.add(tungGroup);
tungGroup.add(tungDaomaGroup);
scene.add(clipFrameGroup);

function buildClipFrame() {
  const w = 780, h = 520;
  const fillGeo = new THREE.PlaneGeometry(w, h);
  const fillMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.09,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fillMesh = new THREE.Mesh(fillGeo, fillMat);
  const edges = new THREE.EdgesGeometry(fillGeo);
  const lineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.85 });
  const border = new THREE.LineSegments(edges, lineMat);
  clipFrameGroup.add(fillMesh, border);
  clipFrameGroup.renderOrder = 32;
  clipFrameGroup.visible = false;
}
buildClipFrame();

const CLIP_RANGES = {
  y: { min: 0, max: 1720, def: 1120 },
  x: { min: -260, max: 260, def: 0 },
  z: { min: -160, max: 160, def: 10 },
};

function setClipState(axis, pos = null, flip = null) {
  const prevAxis = state.clipAxis;
  state.clipAxis = axis;
  if (flip !== null) state.clipFlip = flip;
  const range = CLIP_RANGES[axis];
  const slider = document.getElementById('clip-pos');
  const controlsBox = document.getElementById('clip-controls');

  document.querySelectorAll('.clip-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.clipAxis === axis);
  });

  const enabled = axis !== 'off' && Boolean(range);
  if (enabled) {
    slider.min = range.min;
    slider.max = range.max;
    state.clipPos = pos !== null ? pos : (prevAxis !== axis ? range.def : state.clipPos);
    slider.value = state.clipPos;
    document.getElementById('clip-pos-val').textContent = `${state.clipPos} mm`;
    controlsBox?.classList.remove('hidden');

    const sgn = state.clipFlip ? -1 : 1;
    const nx = axis === 'x' ? sgn : 0;
    const ny = axis === 'y' ? sgn : 0;
    const nz = axis === 'z' ? sgn : 0;
    sharedClipPlane.value.set(nx, ny, nz, sgn * state.clipPos);
    sharedClipEnabled.value = 1.0;

    // Position & orient visual slice frame
    clipFrameGroup.visible = true;
    clipFrameGroup.rotation.set(0, 0, 0);
    if (axis === 'y') {
      clipFrameGroup.rotation.x = Math.PI / 2;
      clipFrameGroup.position.set(0, state.clipPos, 0);
    } else if (axis === 'x') {
      clipFrameGroup.rotation.y = Math.PI / 2;
      clipFrameGroup.position.set(state.clipPos, 920, 0);
    } else {
      clipFrameGroup.position.set(0, 920, state.clipPos);
    }
  } else {
    sharedClipEnabled.value = 0.0;
    clipFrameGroup.visible = false;
    controlsBox?.classList.add('hidden');
  }

  for (const mat of allClipMaterials) {
    const targetSide = enabled ? THREE.DoubleSide : THREE.FrontSide;
    if (mat.side !== targetSide) {
      mat.side = targetSide;
      mat.needsUpdate = true;
    }
  }

  const pill = document.getElementById('btn-clip-toggle');
  if (pill) {
    pill.textContent = enabled ? t('btn_clip_on') : t('btn_clip_off');
    pill.classList.toggle('pill-clip-on', enabled);
  }
  updateAcupointInstances();
  updateTungInstances();
  requestRender();
}

// Adaptive DPR for locked 60+ FPS during orbit drags
let dprRestoreTimer = null;
controls.addEventListener('start', () => {
  state.isDragging = true;
  state.camAnim = null;
  hideTooltip();
  if (dprRestoreTimer) clearTimeout(dprRestoreTimer);
  renderer.setPixelRatio(getDragDpr());
  requestRender();
});
controls.addEventListener('change', () => {
  requestRender();
});
controls.addEventListener('end', () => {
  state.isDragging = false;
  dprRestoreTimer = setTimeout(() => {
    renderer.setPixelRatio(getIdleDpr());
    requestRender();
  }, 140);
});

function requestRender() {
  state.needsRender = true;
}

// ============================================================================
// 4. Custom Batched Material + Picking Shader Builders
// ============================================================================
function createHiddenMaskTexture() {
  const data = new Uint8Array(512 * 4);
  const tex = new THREE.DataTexture(data, 512, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return { data, tex };
}

function createBatchedMaterial(options) {
  const hiddenMask = createHiddenMaskTexture();
  const uniforms = {
    uFemale: { value: state.femaleT },
    uArmRad: sharedArmUniform,
    uClipEnabled: sharedClipEnabled,
    uClipPlane: sharedClipPlane,
    uHoverId: { value: -1.0 },
    uSelectId: { value: -1.0 },
    uAux0: { value: -1.0 },
    uAux1: { value: -1.0 },
    uAux2: { value: -1.0 },
    uIsolateId: { value: -1.0 },
    uHiddenTex: { value: hiddenMask.tex },
  };
  femaleUniforms.push(uniforms.uFemale);

  const mat = new THREE.MeshStandardMaterial({
    color: options.color ?? 0xffffff,
    vertexColors: options.vertexColors ?? true,
    roughness: options.roughness ?? 0.52,
    metalness: options.metalness ?? 0.04,
    transparent: options.transparent ?? false,
    opacity: options.opacity ?? 1.0,
    side: state.clipAxis !== 'off' ? THREE.DoubleSide : (options.side ?? THREE.FrontSide),
    depthWrite: options.depthWrite ?? true,
  });
  allClipMaterials.push(mat);

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aPartId;
        varying float vPartId;
        varying vec3 vWorldPos;
        uniform float uFemale;
        uniform float uArmRad;
        ${WARP_FEMALE_GLSL}`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        objectNormal = applyArmAbductNormal(objectNormal, position, uArmRad);`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vPartId = aPartId;
        transformed = applyFemaleWarp(transformed, uFemale, uArmRad);
        vWorldPos = transformed;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying float vPartId;
        varying vec3 vWorldPos;
        uniform float uClipEnabled;
        uniform vec4 uClipPlane;
        uniform float uHoverId;
        uniform float uSelectId;
        uniform float uAux0;
        uniform float uAux1;
        uniform float uAux2;
        uniform float uIsolateId;
        uniform sampler2D uHiddenTex;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (uClipEnabled > 0.5 && dot(vWorldPos, uClipPlane.xyz) > uClipPlane.w) {
          discard;
        }
        if (uIsolateId >= 0.0) {
          if (abs(vPartId - uIsolateId) > 0.5) discard;
        } else if (texture2D(uHiddenTex, vec2((vPartId + 0.5) / 512.0, 0.5)).r > 0.5) {
          discard;
        }
        bool isSel = (uSelectId >= 0.0 && abs(vPartId - uSelectId) < 0.5);
        bool isHov = (uHoverId >= 0.0 && abs(vPartId - uHoverId) < 0.5);
        bool isAux = (uAux0 >= 0.0 && abs(vPartId - uAux0) < 0.5)
                  || (uAux1 >= 0.0 && abs(vPartId - uAux1) < 0.5)
                  || (uAux2 >= 0.0 && abs(vPartId - uAux2) < 0.5);
        if (isHov) {
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.22, 0.92, 1.0), 0.78);
        } else if (isSel) {
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0, 0.78, 0.18), 0.72);
        } else if (isAux) {
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0, 0.55, 0.22), 0.55);
        }`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (uHoverId >= 0.0 && abs(vPartId - uHoverId) < 0.5) {
          totalEmissiveRadiance += vec3(0.18, 0.55, 0.68);
        } else if (uSelectId >= 0.0 && abs(vPartId - uSelectId) < 0.5) {
          totalEmissiveRadiance += vec3(0.42, 0.25, 0.02);
        } else if ((uAux0 >= 0.0 && abs(vPartId - uAux0) < 0.5)
                || (uAux1 >= 0.0 && abs(vPartId - uAux1) < 0.5)
                || (uAux2 >= 0.0 && abs(vPartId - uAux2) < 0.5)) {
          totalEmissiveRadiance += vec3(0.24, 0.10, 0.02);
        }`
      );
  };
  mat.customProgramCacheKey = () => `batched-anatomy-${options.key || 'std'}`;
  return { mat, uniforms, hiddenMask };
}

function createPickingMaterial(layerOffset, isolateUniform, hiddenTexUniform) {
  const uFemale = { value: state.femaleT };
  femaleUniforms.push(uFemale);
  return new THREE.ShaderMaterial({
    uniforms: {
      uFemale,
      uArmRad: sharedArmUniform,
      uClipEnabled: sharedClipEnabled,
      uClipPlane: sharedClipPlane,
      uLayerOffset: { value: layerOffset },
      uIsolateId: isolateUniform,
      uHiddenTex: hiddenTexUniform,
    },
    vertexShader: `
      attribute float aPartId;
      varying float vPartId;
      varying vec3 vWorldPos;
      uniform float uFemale;
      uniform float uArmRad;
      ${WARP_FEMALE_GLSL}
      void main() {
        vPartId = aPartId;
        vec3 p = applyFemaleWarp(position, uFemale, uArmRad);
        vWorldPos = p;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: `
      varying float vPartId;
      varying vec3 vWorldPos;
      uniform float uClipEnabled;
      uniform vec4 uClipPlane;
      uniform float uLayerOffset;
      uniform float uIsolateId;
      uniform sampler2D uHiddenTex;
      void main() {
        if (uClipEnabled > 0.5 && dot(vWorldPos, uClipPlane.xyz) > uClipPlane.w) {
          discard;
        }
        if (uIsolateId >= 0.0) {
          if (abs(vPartId - uIsolateId) > 0.5) discard;
        } else if (texture2D(uHiddenTex, vec2((vPartId + 0.5) / 512.0, 0.5)).r > 0.5) {
          discard;
        }
        float id = floor(vPartId + 0.5) + uLayerOffset;
        float r = mod(id, 256.0) / 255.0;
        float g = mod(floor(id / 256.0), 256.0) / 255.0;
        float b = mod(floor(id / 65536.0), 256.0) / 255.0;
        gl_FragColor = vec4(r, g, b, 1.0);
      }
    `,
  });
}

// ============================================================================
// 5. Load & Batch GLB Layers
// ============================================================================
function prepareGeometryForMerge(rawGeo, matrixWorld, partId, rgb) {
  const g = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo.clone();
  g.applyMatrix4(matrixWorld);
  // Keep strictly position + normal to avoid attribute mismatches across meshes
  for (const attr of Object.keys(g.attributes)) {
    if (attr !== 'position' && attr !== 'normal') {
      g.deleteAttribute(attr);
    }
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  const count = g.attributes.position.count;
  const partIds = new Float32Array(count);
  partIds.fill(partId);
  g.setAttribute('aPartId', new THREE.BufferAttribute(partIds, 1));

  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = rgb[0];
    colors[i * 3 + 1] = rgb[1];
    colors[i * 3 + 2] = rgb[2];
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

async function loadSkinLayer() {
  const gltf = await loader.loadAsync('./data/body/skin.glb');
  gltf.scene.updateMatrixWorld(true);
  let srcGeo = null;
  gltf.scene.traverse((c) => {
    if (c.isMesh && !srcGeo) {
      srcGeo = c.geometry.clone();
      srcGeo.applyMatrix4(c.matrixWorld);
    }
  });
  if (!srcGeo) return;
  if (!srcGeo.attributes.normal) srcGeo.computeVertexNormals();

  // Precompute anatomically smooth Female morph target (with recomputed normals!)
  const posAttr = srcGeo.attributes.position;
  const femalePositions = new Float32Array(posAttr.count * 3);
  for (let i = 0; i < posAttr.count; i++) {
    const [nx, ny, nz] = warpFemaleJS(
      posAttr.getX(i),
      posAttr.getY(i),
      posAttr.getZ(i),
      1.0,
      true
    );
    femalePositions[i * 3] = nx;
    femalePositions[i * 3 + 1] = ny;
    femalePositions[i * 3 + 2] = nz;
  }
  const femaleGeoTmp = srcGeo.clone();
  femaleGeoTmp.setAttribute('position', new THREE.BufferAttribute(femalePositions, 3));
  femaleGeoTmp.computeVertexNormals();

  srcGeo.morphAttributes.position = [new THREE.BufferAttribute(femalePositions, 3)];
  srcGeo.morphAttributes.normal = [femaleGeoTmp.attributes.normal.clone()];
  femaleGeoTmp.dispose();

  const skinMat = new THREE.MeshPhysicalMaterial({
    color: 0xdfb99f,
    roughness: 0.62,
    metalness: 0.0,
    transparent: true,
    opacity: state.skinOpacity,
    depthWrite: false,
    side: THREE.FrontSide,
  });
  skinMat.onBeforeCompile = (shader) => {
    shader.uniforms.uArmRad = sharedArmUniform;
    shader.uniforms.uClipEnabled = sharedClipEnabled;
    shader.uniforms.uClipPlane = sharedClipPlane;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWorldPos;\nuniform float uArmRad;\n${WARP_FEMALE_GLSL}`)
      .replace(
        '#include <morphnormal_vertex>',
        `#include <morphnormal_vertex>\nobjectNormal = applyArmAbductNormal(objectNormal, position, uArmRad);`
      )
      .replace(
        '#include <morphtarget_vertex>',
        `#include <morphtarget_vertex>\ntransformed = applyArmAbduct(transformed, uArmRad);\nvWorldPos = transformed;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWorldPos;\nuniform float uClipEnabled;\nuniform vec4 uClipPlane;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\nif (uClipEnabled > 0.5 && dot(vWorldPos, uClipPlane.xyz) > uClipPlane.w) discard;`);
  };
  skinMat.customProgramCacheKey = () => 'skin-arm-abduct-clip';

  skinMesh = new THREE.Mesh(srcGeo, skinMat);
  skinMesh.renderOrder = 10;
  skinMesh.morphTargetInfluences = [state.femaleT];
  scene.add(skinMesh);
  requestRender();
}

async function loadMuscleLayer() {
  setLayerStatus('muscle', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/muscle.glb');
  gltf.scene.updateMatrixWorld(true);

  const buckets = {
    muscle_l1: { geos: [], parts: [], map: new Map(), offset: 1, roughness: 0.45 },
    muscle_l2: { geos: [], parts: [], map: new Map(), offset: 500, roughness: 0.48 },
    muscle_l3: { geos: [], parts: [], map: new Map(), offset: 1000, roughness: 0.50 },
    muscle_fascia: { geos: [], parts: [], map: new Map(), offset: 1500, roughness: 0.60, transparent: true, opacity: 0.55 },
  };

  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Muscle';
    const base = stripSide(name);
    const meta = twDict.muscles[base] || { zh: base, cat: 'muscle', depth: 1 };
    const h = hashString(base);

    let bucketKey = 'muscle_fascia';
    let depth = meta.depth ?? 0;
    let rgb;

    if (meta.cat === 'muscle' || meta.cat === 'tendon') {
      if (depth === 1) bucketKey = 'muscle_l1';
      else if (depth === 2) bucketKey = 'muscle_l2';
      else { bucketKey = 'muscle_l3'; depth = 3; }

      if (meta.cat === 'tendon') {
        rgb = [0.86, 0.81, 0.72];
      } else if (depth === 1) {
        // Superficial: classic anatomical crimson-rose
        rgb = [0.68 + h * 0.18, 0.22 + ((h * 7) % 1) * 0.12, 0.21 + ((h * 13) % 1) * 0.10];
      } else if (depth === 2) {
        // Intermediate: slightly warmer terracotta-red for instant visual depth separation
        rgb = [0.62 + h * 0.17, 0.26 + ((h * 7) % 1) * 0.12, 0.20 + ((h * 13) % 1) * 0.10];
      } else {
        // Deep: deeper burgundy-mahogany
        rgb = [0.54 + h * 0.16, 0.21 + ((h * 7) % 1) * 0.11, 0.24 + ((h * 13) % 1) * 0.11];
      }
    } else {
      depth = 0;
      rgb = meta.cat === 'bursa' ? [0.58, 0.72, 0.80] : [0.76, 0.74, 0.68];
    }

    const bk = buckets[bucketKey];
    const id = bk.parts.length;
    bk.geos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
    bk.parts.push({ id, name, base, side: getSideLabel(name), zh: meta.zh, cat: meta.cat, depth });
    bk.map.set(name, id);
  });

  let totalCore = 0;
  for (const [key, bk] of Object.entries(buckets)) {
    if (!bk.geos.length) continue;
    const merged = mergeGeometries(bk.geos, false);
    bk.geos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key,
      roughness: bk.roughness,
      metalness: 0.05,
      transparent: bk.transparent || false,
      opacity: bk.opacity ?? 1.0,
    });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);

    const pickMat = createPickingMaterial(bk.offset, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(merged, pickMat);
    pickingScene.add(pickMesh);

    layers[key] = {
      mesh,
      pickMesh,
      uniforms,
      hiddenMask,
      parts: bk.parts,
      nameToId: bk.map,
      layerOffset: bk.offset,
    };
    if (key !== 'muscle_fascia') totalCore += bk.parts.length;
  }

  syncMuscleVisibility();
  setLayerStatus('muscle', 'status_loaded_muscle', totalCore, true);
  updatePerfBadge();
  requestRender();
}

function findMuscleEntry(mName) {
  for (const key of MUSCLE_ALL_KEYS) {
    const lyr = layers[key];
    if (!lyr) continue;
    const id = lyr.nameToId.get(mName);
    if (id !== undefined) return { layerKey: key, id, part: lyr.parts[id] };
  }
  return null;
}

function syncMuscleVisibility() {
  const masterOn = document.getElementById('chk-muscle').checked;
  if (layers.muscle_l1) layers.muscle_l1.mesh.visible = masterOn && state.muscleDepth[1];
  if (layers.muscle_l2) layers.muscle_l2.mesh.visible = masterOn && state.muscleDepth[2];
  if (layers.muscle_l3) layers.muscle_l3.mesh.visible = masterOn && state.muscleDepth[3];
  if (layers.muscle_fascia) layers.muscle_fascia.mesh.visible = masterOn && state.muscleDepth.fascia;

  // Update quick preset highlight & bottom peel pill label
  const d1 = state.muscleDepth[1], d2 = state.muscleDepth[2], d3 = state.muscleDepth[3];
  document.querySelectorAll('.depth-btn').forEach((b) => b.classList.remove('active'));
  let pillLabel = t('btn_peel_custom');
  if (d1 && d2 && d3) {
    document.querySelector('[data-depth-preset="all"]')?.classList.add('active');
    pillLabel = t('btn_peel_all');
  } else if (!d1 && d2 && d3) {
    document.querySelector('[data-depth-preset="peel1"]')?.classList.add('active');
    pillLabel = t('btn_peel_1');
  } else if (!d1 && !d2 && d3) {
    document.querySelector('[data-depth-preset="deep"]')?.classList.add('active');
    pillLabel = t('btn_peel_deep');
  }
  const pill = document.getElementById('btn-peel-cycle');
  if (pill) pill.textContent = pillLabel;

  updatePerfBadge();
  requestRender();
}

function applyMuscleDepthPreset(preset) {
  document.getElementById('chk-muscle').checked = true;
  if (preset === 'all') {
    state.muscleDepth[1] = true;
    state.muscleDepth[2] = true;
    state.muscleDepth[3] = true;
  } else if (preset === 'peel1') {
    state.muscleDepth[1] = false;
    state.muscleDepth[2] = true;
    state.muscleDepth[3] = true;
  } else if (preset === 'deep') {
    state.muscleDepth[1] = false;
    state.muscleDepth[2] = false;
    state.muscleDepth[3] = true;
  }
  document.getElementById('chk-muscle-l1').checked = state.muscleDepth[1];
  document.getElementById('chk-muscle-l2').checked = state.muscleDepth[2];
  document.getElementById('chk-muscle-l3').checked = state.muscleDepth[3];
  syncMuscleVisibility();
}

async function loadBoneLayer() {
  setLayerStatus('bone', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/bone.glb');
  gltf.scene.updateMatrixWorld(true);

  const geos = [], parts = [], nameMap = new Map();
  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Bone';
    const base = stripSide(name);
    const zh = twDict.bones[base] || base;
    const id = parts.length;
    const h = hashString(base);
    const v = 0.84 + h * 0.11;
    const rgb = [v, v * 0.96, v * 0.86];
    geos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
    parts.push({ id, name, base, side: getSideLabel(name), zh, cat: 'bone' });
    nameMap.set(name, id);
  });

  const merged = mergeGeometries(geos, false);
  geos.forEach((g) => g.dispose());
  const { mat, uniforms, hiddenMask } = createBatchedMaterial({
    key: 'bone',
    roughness: 0.56,
    metalness: 0.03,
  });
  const mesh = new THREE.Mesh(merged, mat);
  mesh.visible = document.getElementById('chk-bone').checked;
  scene.add(mesh);

  const pickMat = createPickingMaterial(2000.0, uniforms.uIsolateId, uniforms.uHiddenTex);
  const pickMesh = new THREE.Mesh(merged, pickMat);
  pickMesh.visible = mesh.visible;
  pickingScene.add(pickMesh);

  layers.bone = {
    mesh,
    pickMesh,
    uniforms,
    hiddenMask,
    parts,
    nameToId: nameMap,
    layerOffset: 2000,
  };

  setLayerStatus('bone', 'status_loaded_bone', parts.length, true);
  updatePerfBadge();
  requestRender();
}

const OPTIONAL_COLORS = {
  ligament: [0.78, 0.75, 0.62],
  vessel: [0.78, 0.16, 0.18],
  nerve: [0.92, 0.80, 0.22],
};

function syncOrganVisibility() {
  const masterOn = document.getElementById('chk-organ').checked;
  const isFemale = state.gender === 'female';
  if (layers.organ_core) layers.organ_core.mesh.visible = masterOn;
  if (layers.organ_extra) layers.organ_extra.mesh.visible = masterOn && state.showOrganExtra;
  if (layers.organ_male_repro) layers.organ_male_repro.mesh.visible = masterOn && !isFemale;
  if (layers.organ_female_repro) {
    layers.organ_female_repro.mesh.visible = masterOn && isFemale;
  } else if (masterOn && isFemale) {
    loadFemaleReproLayer();
  }
  updatePerfBadge();
  requestRender();
}

async function loadFemaleReproLayer() {
  if (layers.organ_female_repro) {
    syncOrganVisibility();
    return;
  }
  const gltf = await loader.loadAsync('./data/body/female_repro.glb');
  gltf.scene.updateMatrixWorld(true);

  const geos = [], parts = [], map = new Map();
  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'FemaleOrgan';
    const base = stripSide(name);
    const meta = organData?.organs?.[base] || { zh: base, sys: 'repro_female', sex: 'female' };
    const sysInfo = organData?.systems?.[meta.sys] || { zh: '女性生殖系統', rgb: [0.88, 0.38, 0.56] };
    const h = hashString(base);
    const baseRgb = meta.rgb || sysInfo.rgb;
    const shade = 0.92 + h * 0.16;
    const toLin = (v) => {
      const s = Math.min(1, Math.max(0, v * shade));
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const rgb = [toLin(baseRgb[0]), toLin(baseRgb[1]), toLin(baseRgb[2])];
    const id = parts.length;
    geos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
    parts.push({ id, name, base, side: getSideLabel(name), zh: meta.zh, cat: 'organ', sys: meta.sys, sysZh: sysInfo.zh, sex: 'female' });
    map.set(name, id);
  });

  if (geos.length) {
    const merged = mergeGeometries(geos, false);
    geos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'organ-female-repro',
      roughness: 0.36,
      metalness: 0.04,
    });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(3900.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(merged, pickMat);
    pickingScene.add(pickMesh);
    layers.organ_female_repro = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts, nameToId: map, layerOffset: 3900,
    };
  }
  syncOrganVisibility();
}

async function loadOrganLayer() {
  if (layers.organ_core) {
    if (state.gender === 'female' && !layers.organ_female_repro) {
      await loadFemaleReproLayer();
    }
    syncOrganVisibility();
    return;
  }
  setLayerStatus('organ', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/organ.glb');
  gltf.scene.updateMatrixWorld(true);

  const coreGeos = [], coreParts = [], coreMap = new Map();
  const extGeos = [], extParts = [], extMap = new Map();
  const maleGeos = [], maleParts = [], maleMap = new Map();

  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Organ';
    const base = stripSide(name);
    const meta = organData?.organs?.[base] || { zh: base, sys: 'extra', extra: false };
    const sysInfo = organData?.systems?.[meta.sys] || { zh: '臟器', rgb: [0.72, 0.42, 0.42] };
    const h = hashString(base);
    // Distinct organ-system color + subtle per-subpart variation so adjacent lobes/segments stand apart clearly
    const baseRgb = sysInfo.rgb;
    const shade = 0.90 + h * 0.20;
    const rgb = [
      Math.min(1, baseRgb[0] * shade),
      Math.min(1, baseRgb[1] * shade),
      Math.min(1, baseRgb[2] * shade),
    ];

    if (meta.sex === 'male') {
      const id = maleParts.length;
      maleGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      maleParts.push({ id, name, base, side: getSideLabel(name), zh: meta.zh, cat: 'organ', sys: meta.sys, sysZh: sysInfo.zh, sex: 'male' });
      maleMap.set(name, id);
    } else if (meta.extra) {
      const id = extParts.length;
      extGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      extParts.push({ id, name, base, side: getSideLabel(name), zh: meta.zh, cat: 'organ', sys: meta.sys, sysZh: sysInfo.zh });
      extMap.set(name, id);
    } else {
      const id = coreParts.length;
      coreGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      coreParts.push({ id, name, base, side: getSideLabel(name), zh: meta.zh, cat: 'organ', sys: meta.sys, sysZh: sysInfo.zh });
      coreMap.set(name, id);
    }
  });

  if (coreGeos.length) {
    const mergedCore = mergeGeometries(coreGeos, false);
    coreGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'organ-core',
      roughness: 0.38,
      metalness: 0.04,
    });
    const mesh = new THREE.Mesh(mergedCore, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(2500.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(mergedCore, pickMat);
    pickingScene.add(pickMesh);
    layers.organ_core = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts: coreParts, nameToId: coreMap, layerOffset: 2500,
    };
  }

  if (maleGeos.length) {
    const mergedMale = mergeGeometries(maleGeos, false);
    maleGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'organ-male-repro',
      roughness: 0.38,
      metalness: 0.04,
    });
    const mesh = new THREE.Mesh(mergedMale, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(3800.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(mergedMale, pickMat);
    pickingScene.add(pickMesh);
    layers.organ_male_repro = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts: maleParts, nameToId: maleMap, layerOffset: 3800,
    };
  }

  if (extGeos.length) {
    const mergedExt = mergeGeometries(extGeos, false);
    extGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'organ-extra',
      roughness: 0.55,
      transparent: true,
      opacity: 0.42,
    });
    const mesh = new THREE.Mesh(mergedExt, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(2800.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(mergedExt, pickMat);
    pickingScene.add(pickMesh);
    layers.organ_extra = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts: extParts, nameToId: extMap, layerOffset: 2800,
    };
  }

  if (state.gender === 'female') {
    await loadFemaleReproLayer();
  }
  syncOrganVisibility();
  setLayerStatus('organ', 'status_loaded_organ', coreParts.length + maleParts.length, true);
}

function syncLigamentVisibility() {
  const masterOn = document.getElementById('chk-ligament').checked;
  if (layers.ligament_core) layers.ligament_core.mesh.visible = masterOn;
  if (layers.ligament_capsule) layers.ligament_capsule.mesh.visible = masterOn && state.showLigamentCapsule;
  updatePerfBadge();
  requestRender();
}

async function loadLigamentLayer() {
  if (layers.ligament_core) {
    syncLigamentVisibility();
    return;
  }
  setLayerStatus('ligament', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/ligament.glb');
  gltf.scene.updateMatrixWorld(true);

  const coreGeos = [], coreParts = [], coreMap = new Map();
  const capGeos = [], capParts = [], capMap = new Map();

  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Ligament';
    const base = stripSide(name);
    const meta = ligamentData?.structures?.[base] || { zh: base, cat: 'ligament', capsule: false };
    const catInfo = ligamentData?.categories?.[meta.cat] || { rgb: [0.94, 0.44, 0.08] };
    const h = hashString(base);
    let baseRgb = catInfo.rgb;
    if (base.startsWith('Nucleus pulposus')) {
      baseRgb = [0.16, 0.88, 0.48];
    }
    const shade = 0.86 + h * 0.24;
    const toLin = (v) => {
      const s = Math.min(1, Math.max(0, v * shade));
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const rgb = [toLin(baseRgb[0]), toLin(baseRgb[1]), toLin(baseRgb[2])];

    if (meta.capsule) {
      const id = capParts.length;
      capGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      capParts.push({ id, name, base, zh: meta.zh, cat: meta.cat, isCapsule: true });
      capMap.set(name, id);
    } else {
      const id = coreParts.length;
      coreGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      coreParts.push({ id, name, base, zh: meta.zh, cat: meta.cat, isCapsule: false });
      coreMap.set(name, id);
    }
  });

  if (coreGeos.length) {
    const mergedCore = mergeGeometries(coreGeos, false);
    coreGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'ligament-core',
      roughness: 0.36,
      metalness: 0.05,
    });
    const mesh = new THREE.Mesh(mergedCore, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(3100.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(mergedCore, pickMat);
    pickingScene.add(pickMesh);
    layers.ligament_core = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts: coreParts, nameToId: coreMap, layerOffset: 3100,
    };
  }

  if (capGeos.length) {
    const mergedCap = mergeGeometries(capGeos, false);
    capGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({
      key: 'ligament-capsule',
      roughness: 0.48,
      transparent: true,
      opacity: 0.44,
    });
    const mesh = new THREE.Mesh(mergedCap, mat);
    scene.add(mesh);
    const pickMat = createPickingMaterial(3600.0, uniforms.uIsolateId, uniforms.uHiddenTex);
    const pickMesh = new THREE.Mesh(mergedCap, pickMat);
    pickingScene.add(pickMesh);
    layers.ligament_capsule = {
      mesh, pickMesh, uniforms, hiddenMask,
      parts: capParts, nameToId: capMap, layerOffset: 3600,
    };
  }

  syncLigamentVisibility();
  setLayerStatus('ligament', 'status_loaded_ligament', coreParts.length + capParts.length, true);
}

function syncVesselVisibility() {
  const masterOn = document.getElementById('chk-vessel').checked;
  if (layers.vessel_artery) layers.vessel_artery.mesh.visible = masterOn && state.showVesselArtery;
  if (layers.vessel_vein) layers.vessel_vein.mesh.visible = masterOn && state.showVesselVein;
  updatePerfBadge();
  requestRender();
}

async function loadVesselLayer() {
  if (layers.vessel_artery) {
    syncVesselVisibility();
    return;
  }
  setLayerStatus('vessel', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/vessel.glb');
  gltf.scene.updateMatrixWorld(true);

  const artGeos = [], artParts = [], artMap = new Map();
  const veinGeos = [], veinParts = [], veinMap = new Map();

  const toLin = (v, shade) => {
    const s = Math.min(1, Math.max(0, v * shade));
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };

  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Vessel';
    const base = stripSide(name);
    const meta = vesselData?.structures?.[base] || { zh: base, cat: 'artery', vein: false };
    const catInfo = vesselData?.categories?.[meta.cat] || { rgb: [0.90, 0.14, 0.20] };
    const h = hashString(base);
    const shade = 0.88 + h * 0.22;
    const rgb = [toLin(catInfo.rgb[0], shade), toLin(catInfo.rgb[1], shade), toLin(catInfo.rgb[2], shade)];

    if (meta.vein) {
      const id = veinParts.length;
      veinGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      veinParts.push({ id, name, base, zh: meta.zh, cat: meta.cat });
      veinMap.set(name, id);
    } else {
      const id = artParts.length;
      artGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      artParts.push({ id, name, base, zh: meta.zh, cat: meta.cat });
      artMap.set(name, id);
    }
  });

  if (artGeos.length) {
    const merged = mergeGeometries(artGeos, false);
    artGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({ key: 'vessel-artery', roughness: 0.34, metalness: 0.06 });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);
    const pickMesh = new THREE.Mesh(merged, createPickingMaterial(4000.0, uniforms.uIsolateId, uniforms.uHiddenTex));
    pickingScene.add(pickMesh);
    layers.vessel_artery = { mesh, pickMesh, uniforms, hiddenMask, parts: artParts, nameToId: artMap, layerOffset: 4000 };
  }

  if (veinGeos.length) {
    const merged = mergeGeometries(veinGeos, false);
    veinGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({ key: 'vessel-vein', roughness: 0.36, metalness: 0.06 });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);
    const pickMesh = new THREE.Mesh(merged, createPickingMaterial(4500.0, uniforms.uIsolateId, uniforms.uHiddenTex));
    pickingScene.add(pickMesh);
    layers.vessel_vein = { mesh, pickMesh, uniforms, hiddenMask, parts: veinParts, nameToId: veinMap, layerOffset: 4500 };
  }

  syncVesselVisibility();
  setLayerStatus('vessel', 'status_loaded_vessel', artParts.length + veinParts.length, true);
}

function syncNerveVisibility() {
  const masterOn = document.getElementById('chk-nerve').checked;
  if (layers.nerve_pns) layers.nerve_pns.mesh.visible = masterOn && state.showNervePns;
  if (layers.nerve_cns) layers.nerve_cns.mesh.visible = masterOn && state.showNerveCns;
  updatePerfBadge();
  requestRender();
}

async function loadNerveLayer() {
  if (layers.nerve_pns) {
    syncNerveVisibility();
    return;
  }
  setLayerStatus('nerve', 'status_loading', null, false);
  const gltf = await loader.loadAsync('./data/body/nerve.glb');
  gltf.scene.updateMatrixWorld(true);

  const pnsGeos = [], pnsParts = [], pnsMap = new Map();
  const cnsGeos = [], cnsParts = [], cnsMap = new Map();

  const toLin = (v, shade) => {
    const s = Math.min(1, Math.max(0, v * shade));
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };

  gltf.scene.traverse((c) => {
    if (!c.isMesh) return;
    const name = c.userData?.name || c.parent?.userData?.name || c.name || 'Nerve';
    const base = stripSide(name);
    const meta = nerveData?.structures?.[base] || { zh: base, cat: 'pns', cns: false };
    const catInfo = nerveData?.categories?.[meta.cat] || { rgb: [0.96, 0.78, 0.12] };
    const h = hashString(base);
    const shade = 0.88 + h * 0.22;
    const rgb = [toLin(catInfo.rgb[0], shade), toLin(catInfo.rgb[1], shade), toLin(catInfo.rgb[2], shade)];

    if (meta.cns) {
      const id = cnsParts.length;
      cnsGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      cnsParts.push({ id, name, base, zh: meta.zh, cat: meta.cat });
      cnsMap.set(name, id);
    } else {
      const id = pnsParts.length;
      pnsGeos.push(prepareGeometryForMerge(c.geometry, c.matrixWorld, id, rgb));
      pnsParts.push({ id, name, base, zh: meta.zh, cat: meta.cat });
      pnsMap.set(name, id);
    }
  });

  if (pnsGeos.length) {
    const merged = mergeGeometries(pnsGeos, false);
    pnsGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({ key: 'nerve-pns', roughness: 0.36, metalness: 0.05 });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);
    const pickMesh = new THREE.Mesh(merged, createPickingMaterial(5000.0, uniforms.uIsolateId, uniforms.uHiddenTex));
    pickingScene.add(pickMesh);
    layers.nerve_pns = { mesh, pickMesh, uniforms, hiddenMask, parts: pnsParts, nameToId: pnsMap, layerOffset: 5000 };
  }

  if (cnsGeos.length) {
    const merged = mergeGeometries(cnsGeos, false);
    cnsGeos.forEach((g) => g.dispose());
    const { mat, uniforms, hiddenMask } = createBatchedMaterial({ key: 'nerve-cns', roughness: 0.42, metalness: 0.04 });
    const mesh = new THREE.Mesh(merged, mat);
    scene.add(mesh);
    const pickMesh = new THREE.Mesh(merged, createPickingMaterial(5500.0, uniforms.uIsolateId, uniforms.uHiddenTex));
    pickingScene.add(pickMesh);
    layers.nerve_cns = { mesh, pickMesh, uniforms, hiddenMask, parts: cnsParts, nameToId: cnsMap, layerOffset: 5500 };
  }

  syncNerveVisibility();
  setLayerStatus('nerve', 'status_loaded_nerve', pnsParts.length + cnsParts.length, true);
}

async function loadOptionalLayer(layerKey) {
  if (layerKey === 'organ') return loadOrganLayer();
  if (layerKey === 'ligament') return loadLigamentLayer();
  if (layerKey === 'vessel') return loadVesselLayer();
  if (layerKey === 'nerve') return loadNerveLayer();
}

function setLayerStatus(key, msgKey, count = null, ready = false) {
  state.layerStatus[key] = { msgKey, count, ready };
  const el = document.getElementById(`status-${key}`);
  if (!el) return;
  el.textContent = count !== null ? t(msgKey, { n: count }) : t(msgKey);
  el.classList.toggle('ready', ready);
}

function refreshAllLayerStatuses() {
  for (const [key, info] of Object.entries(state.layerStatus)) {
    setLayerStatus(key, info.msgKey, info.count, info.ready);
  }
}

// ============================================================================
// 6. Build Acupoints (InstancedMesh), 14 Meridians, Rulers & Female Guides
// ============================================================================
const dummyObj = new THREE.Object3D();
const tmpColor = new THREE.Color();

function buildAcupoints() {
  const geo = new THREE.SphereGeometry(4.2, 12, 10);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.28,
    metalness: 0.15,
    emissive: 0x111827,
    emissiveIntensity: 0.35,
  });
  pointInstanced = new THREE.InstancedMesh(geo, mat, allPoints.length);
  pointInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  pointInstanced.renderOrder = 20;
  scene.add(pointInstanced);

  // Selected glowing halo ring
  const haloGeo = new THREE.SphereGeometry(8.2, 18, 14);
  const haloMat = new THREE.MeshBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.45,
    depthTest: true,
  });
  pointHighlightRing = new THREE.Mesh(haloGeo, haloMat);
  pointHighlightRing.visible = false;
  pointHighlightRing.renderOrder = 25;
  scene.add(pointHighlightRing);

  updateAcupointInstances();
}

function isClippedOut(pos3) {
  if (state.clipAxis === 'off') return false;
  const [wx, wy, wz] = warpFemaleJS(pos3[0], pos3[1], pos3[2], state.femaleT, false);
  const cp = sharedClipPlane.value;
  return (wx * cp.x + wy * cp.y + wz * cp.z) > cp.w;
}

function isPointVisible(p) {
  if (!state.showPoints) return false;
  if (!state.visibleMeridians.has(p.meridian)) return false;
  if (!state.showBothSides && p.side === 'R') return false;
  if (isClippedOut(p.pos)) return false;
  return true;
}

function updateAcupointInstances() {
  if (!pointInstanced) return;
  const selId = state.selected?.type === 'point' ? state.selected.point.id : null;
  const hovId = state.hovered?.type === 'point' ? state.hovered.point.id : null;
  let selPos = null;

  for (let i = 0; i < allPoints.length; i++) {
    const p = allPoints[i];
    const vis = isPointVisible(p);
    if (!vis) {
      dummyObj.position.set(0, -99999, 0);
      dummyObj.scale.setScalar(0.0001);
      dummyObj.updateMatrix();
      pointInstanced.setMatrixAt(i, dummyObj.matrix);
      continue;
    }

    const [wx, wy, wz] = warpFemaleJS(p.pos[0], p.pos[1], p.pos[2], state.femaleT, false);
    dummyObj.position.set(wx, wy, wz);
    const isSel = p.id === selId;
    const isHov = p.id === hovId;
    const isFemChest = state.gender === 'female' && twDict.points[p.code]?.female_chest;
    const neuroEv = state.neuroMode && neuroData?.evidence?.[p.code];
    const isSymPt = state.activeSymptom && state.activeSymptom.points.includes(p.id);

    let scale = 1.0;
    if (isSel) scale = 2.0;
    else if (isHov) scale = 1.65;
    else if (isSymPt) scale = 1.85;
    else if (state.neuroMode) {
      scale = neuroEv ? (neuroEv.level === 'strong' ? 1.75 : 1.48) : 0.52;
    } else if (state.activeSymptom) {
      scale = 0.62;
    } else if (p.extra) {
      scale = 1.35;
    }
    dummyObj.scale.setScalar(scale);
    dummyObj.updateMatrix();
    pointInstanced.setMatrixAt(i, dummyObj.matrix);

    if (isSel) {
      tmpColor.setHex(0xfef08a);
      selPos = [wx, wy, wz];
    } else if (isHov) {
      tmpColor.setHex(0xffffff);
    } else if (isSymPt) {
      tmpColor.setHex(0xf472b6);
    } else if (state.neuroMode) {
      if (neuroEv) {
        tmpColor.setHex(neuroEv.level === 'strong' ? 0xe879f9 : 0x38bdf8);
      } else {
        tmpColor.setHex(0x334155);
      }
    } else if (isFemChest) {
      tmpColor.setHex(0xf472b6);
    } else if (p.extra) {
      tmpColor.setHex(0x34d399);
    } else {
      tmpColor.set(twDict.meridians[p.meridian]?.color || '#38bdf8');
    }
    pointInstanced.setColorAt(i, tmpColor);
  }

  pointInstanced.instanceMatrix.needsUpdate = true;
  if (pointInstanced.instanceColor) pointInstanced.instanceColor.needsUpdate = true;

  if (selPos) {
    pointHighlightRing.position.set(selPos[0], selPos[1], selPos[2]);
    pointHighlightRing.visible = true;
  } else {
    pointHighlightRing.visible = false;
  }
  requestRender();
}

function buildMeridians() {
  for (const [code, mData] of Object.entries(meridiansRaw.meridians)) {
    const group = new THREE.Group();
    const color = new THREE.Color(twDict.meridians[code]?.color || '#38bdf8');

    const uFemale = { value: state.femaleT };
    femaleUniforms.push(uFemale);

    const mat = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 0.35,
      roughness: 0.35,
      metalness: 0.05,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uFemale = uFemale;
      shader.uniforms.uArmRad = sharedArmUniform;
      shader.uniforms.uClipEnabled = sharedClipEnabled;
      shader.uniforms.uClipPlane = sharedClipPlane;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\nattribute vec3 aCenter;\nvarying vec3 vWorldPos;\nuniform float uFemale;\nuniform float uArmRad;\n${WARP_FEMALE_GLSL}`)
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>\nobjectNormal = applyArmAbductNormal(objectNormal, aCenter, uArmRad);`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>\nvec3 tubeOff = transformed - aCenter;\ntransformed = applyFemaleWarp(aCenter, uFemale, uArmRad) + rotateByArmAngle(tubeOff, aCenter, uArmRad);\nvWorldPos = transformed;`
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vWorldPos;\nuniform float uClipEnabled;\nuniform vec4 uClipPlane;`)
        .replace('#include <color_fragment>', `#include <color_fragment>\nif (uClipEnabled > 0.5 && dot(vWorldPos, uClipPlane.xyz) > uClipPlane.w) discard;`);
    };
    mat.customProgramCacheKey = () => 'meridian-tube-warped-v3';

    for (const [side, segments] of Object.entries(mData.lines)) {
      const sideGroup = new THREE.Group();
      sideGroup.userData.side = side;
      const geos = [];
      for (const seg of segments) {
        if (!seg.points || seg.points.length < 2) continue;
        // Decimate slightly (every 2nd sample) for sleek ultra-light smooth tubes
        const vecs = [];
        for (let i = 0; i < seg.points.length; i += 2) {
          const pt = seg.points[i];
          vecs.push(new THREE.Vector3(pt[0], pt[1], pt[2]));
        }
        const last = seg.points[seg.points.length - 1];
        if (vecs[vecs.length - 1].distanceToSquared(new THREE.Vector3(last[0], last[1], last[2])) > 0.1) {
          vecs.push(new THREE.Vector3(last[0], last[1], last[2]));
        }
        const curve = new THREE.CatmullRomCurve3(vecs);
        const segCount = Math.max(8, Math.min(220, Math.floor(vecs.length * 1.4)));
        const radialSegs = 6;
        const tube = new THREE.TubeGeometry(curve, segCount, 1.55, radialSegs, false);
        // Attach exact centerline anchor per ring vertex so cross-sections stay rigidly circular (never smear/balloon!)
        const ringStride = radialSegs + 1;
        const centers = new Float32Array(tube.attributes.position.count * 3);
        const tmpC = new THREE.Vector3();
        for (let i = 0; i <= segCount; i++) {
          curve.getPointAt(i / segCount, tmpC);
          for (let j = 0; j < ringStride; j++) {
            const vi = (i * ringStride + j) * 3;
            centers[vi] = tmpC.x;
            centers[vi + 1] = tmpC.y;
            centers[vi + 2] = tmpC.z;
          }
        }
        tube.setAttribute('aCenter', new THREE.BufferAttribute(centers, 3));
        for (const attr of Object.keys(tube.attributes)) {
          if (attr !== 'position' && attr !== 'normal' && attr !== 'aCenter') tube.deleteAttribute(attr);
        }
        geos.push(tube);
      }
      if (geos.length) {
        const merged = mergeGeometries(geos, false);
        geos.forEach((g) => g.dispose());
        const mesh = new THREE.Mesh(merged, mat);
        mesh.renderOrder = 15;
        sideGroup.add(mesh);
      }
      group.add(sideGroup);
    }

    meridianGroups.set(code, group);
    scene.add(group);
  }
  updateMeridianVisibility();
}

function updateMeridianVisibility() {
  for (const [code, group] of meridianGroups.entries()) {
    const showMer = state.showMeridians && state.visibleMeridians.has(code);
    group.visible = showMer;
    if (showMer) {
      for (const child of group.children) {
        child.visible = state.showBothSides || child.userData.side !== 'R';
      }
    }
  }
  requestRender();
}

function buildTungLayer() {
  if (!tungData || !tungData.points.length) return;
  const geo = new THREE.OctahedronGeometry(5.6, 0);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.25,
    metalness: 0.18,
    emissive: 0x064e3b,
    emissiveIntensity: 0.48,
  });
  tungInstanced = new THREE.InstancedMesh(geo, mat, tungData.points.length);
  tungInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  tungInstanced.renderOrder = 22;
  tungGroup.add(tungInstanced);
  tungGroup.visible = state.tungMode;

  updateTungInstances();
  rebuildTungDaomaLines();
}

function isTungVisible(tp) {
  if (!state.tungMode) return false;
  if (!state.showBothSides && tp.side === 'R') return false;
  if (isClippedOut(tp.pos)) return false;
  return true;
}

function updateTungInstances() {
  if (!tungInstanced || !tungData) return;
  const selId = state.selected?.type === 'tung' ? state.selected.point.id : null;
  const hovId = state.hovered?.type === 'tung' ? state.hovered.point.id : null;
  const selGroup = state.selected?.type === 'tung' ? state.selected.point.group : null;
  let selPos = null;

  for (let i = 0; i < tungData.points.length; i++) {
    const tp = tungData.points[i];
    if (!isTungVisible(tp)) {
      dummyObj.position.set(0, -99999, 0);
      dummyObj.scale.setScalar(0.0001);
      dummyObj.updateMatrix();
      tungInstanced.setMatrixAt(i, dummyObj.matrix);
      continue;
    }
    const [wx, wy, wz] = warpFemaleJS(tp.pos[0], tp.pos[1], tp.pos[2], state.femaleT, false);
    dummyObj.position.set(wx, wy, wz);
    const isSel = tp.id === selId;
    const isHov = tp.id === hovId;
    const isSymTung = state.activeSymptom && state.activeSymptom.tung.includes(tp.id);
    const isSameGroup = selGroup && tp.group === selGroup && tp.side === state.selected.point.side;
    const isFinger = tp.zone === '11';
    const baseScale = isFinger ? 0.52 : 1.15;
    const scale = isSel ? (isFinger ? 0.95 : 1.9) : isHov ? (isFinger ? 0.8 : 1.65) : isSymTung ? (isFinger ? 0.9 : 1.8) : isSameGroup ? (isFinger ? 0.68 : 1.45) : baseScale;
    dummyObj.scale.setScalar(scale);
    dummyObj.rotation.set(0, Math.PI / 4, 0);
    dummyObj.updateMatrix();
    tungInstanced.setMatrixAt(i, dummyObj.matrix);

    if (isSel) {
      tmpColor.setHex(0xfef08a);
      selPos = [wx, wy, wz];
    } else if (isHov) {
      tmpColor.setHex(0xffffff);
    } else if (isSymTung) {
      tmpColor.setHex(0x34d399);
    } else if (isSameGroup) {
      tmpColor.setHex(0x6ee7b7);
    } else {
      tmpColor.setHex(0x10b981);
    }
    tungInstanced.setColorAt(i, tmpColor);
  }
  dummyObj.rotation.set(0, 0, 0);
  tungInstanced.instanceMatrix.needsUpdate = true;
  if (tungInstanced.instanceColor) tungInstanced.instanceColor.needsUpdate = true;

  if (selPos) {
    pointHighlightRing.position.set(selPos[0], selPos[1], selPos[2]);
    pointHighlightRing.visible = true;
  }
  requestRender();
}

function rebuildTungDaomaLines() {
  tungDaomaGroup.clear();
  if (!tungData || !state.tungMode) return;
  const mat = new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.85,
  });
  for (const g of tungData.daoma_groups || []) {
    if (!state.showBothSides && g.side === 'R') continue;
    if (!g.points || g.points.length < 2) continue;
    const vecs = g.points.map((p) => {
      const [wx, wy, wz] = warpFemaleJS(p[0], p[1], p[2], state.femaleT, false);
      return new THREE.Vector3(wx, wy, wz);
    });
    const curve = new THREE.CatmullRomCurve3(vecs);
    const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 20, 1.8, 6, false), mat);
    tube.renderOrder = 21;
    tungDaomaGroup.add(tube);
  }
  requestRender();
}

function setTungMode(enabled) {
  state.tungMode = enabled;
  document.getElementById('chk-tung-mode').checked = enabled;
  const pill = document.getElementById('btn-tung-toggle');
  if (pill) {
    pill.textContent = enabled ? t('btn_tung_on') : t('btn_tung_off');
    pill.classList.toggle('pill-tung-on', enabled);
  }
  tungGroup.visible = enabled;
  document.getElementById('tung-banner')?.classList.toggle('hidden', !enabled);
  if (enabled && state.neuroMode) {
    setNeuroMode(false);
  }
  if (enabled) {
    updateTungInstances();
    rebuildTungDaomaLines();
  } else {
    if (state.tungOnly) {
      state.tungOnly = false;
      document.getElementById('chk-tung-only').checked = false;
      state.showPoints = true;
      state.showMeridians = true;
      document.getElementById('chk-points').checked = true;
      document.getElementById('chk-meridians').checked = true;
      updateMeridianVisibility();
      updateAcupointInstances();
    }
    if (state.selected?.type === 'tung') clearSelection();
  }
  updatePerfBadge();
  requestRender();
}

function selectTungPoint(tp, fly = true) {
  if (!state.tungMode) setTungMode(true);
  clearIsolation();
  clearHighlights();
  clearNeuroOverlay();
  state.selected = { type: 'tung', point: tp };

  if (tp.side === 'R' && !state.showBothSides) {
    state.showBothSides = true;
    document.getElementById('chk-side-both').checked = true;
    rebuildTungDaomaLines();
  }

  const nearbyMuscles = tp.nearby_muscles || [];
  const auxSlotUsed = {};
  nearbyMuscles.slice(0, 3).forEach((m, idx) => {
    const entry = findMuscleEntry(m.name);
    if (!entry) return;
    const lyr = layers[entry.layerKey];
    if (idx === 0) {
      lyr.uniforms.uSelectId.value = entry.id;
    } else {
      const slot = auxSlotUsed[entry.layerKey] || 0;
      if (slot === 0) lyr.uniforms.uAux0.value = entry.id;
      else if (slot === 1) lyr.uniforms.uAux1.value = entry.id;
      else if (slot === 2) lyr.uniforms.uAux2.value = entry.id;
      auxSlotUsed[entry.layerKey] = slot + 1;
    }
  });
  if (layers.bone && tp.nearest_bone) {
    const bid = layers.bone.nameToId.get(tp.nearest_bone);
    if (bid !== undefined) layers.bone.uniforms.uAux0.value = bid;
  }

  updateAcupointInstances();
  updateTungInstances();
  renderTungInspector(tp);
  document.getElementById('btn-clear-selection').classList.remove('hidden');

  if (fly) {
    const [wx, wy, wz] = warpFemaleJS(tp.pos[0], tp.pos[1], tp.pos[2], state.femaleT, false);
    const target = new THREE.Vector3(wx, wy, wz);
    const out = new THREE.Vector3(wx * 0.9, 0, wz);
    if (out.lengthSq() < 100) out.set(0, 0, wz >= -15 ? 1 : -1);
    out.normalize();
    const dist = tp.zone === '11' ? 210 : (tp.zone === '22' || tp.zone === '66') ? 360 : 480;
    const camPos = target.clone().add(out.multiplyScalar(dist)).add(new THREE.Vector3(0, 55, 0));
    animateCamera(camPos, target);
  }
  requestRender();
}

function renderTungInspector(tp) {
  const boneBase = tp.nearest_bone ? stripSide(tp.nearest_bone) : '';
  const boneZh = boneBase ? (twDict.bones[boneBase] || boneBase) : t('no_data');
  const bonePrimary = isEn() ? (boneBase || t('no_data')) : boneZh;
  const boneSub = isEn() ? (boneZh !== boneBase ? boneZh : '') : boneBase;
  const boneSide = tp.nearest_bone ? getSideLabel(tp.nearest_bone) : '';
  const siblings = (tungData?.points || []).filter(
    (x) => x.group === tp.group && x.side === tp.side && x.id !== tp.id
  );
  const locText = isEn() ? (tp.loc_en || tp.loc) : tp.loc;
  const useText = isEn() ? (tp.use_en || tp.use) : tp.use;
  const cautionText = isEn() ? (tp.caution_en || tp.caution) : tp.caution;

  let html = `
    <div class="insp-header">
      <div class="insp-badges">
        <span class="tag" style="background:rgba(16,185,129,0.22);color:#6ee7b7">${t('insp_tung_badge')}</span>
        <span class="tag">${tungZoneLabel(tp)}</span>
        <span class="tag">${tp.code}</span>
        <span class="tag">${getSideCodeLabel(tp.side)}</span>
      </div>
      <div class="insp-title">${tungDisplayName(tp)}</div>
      <div class="insp-sub">${isEn() ? tp.zh : tp.pinyin} ・ ${tungGroupLabel(tp)}</div>
      ${siblings.length > 0 ? `
        <div class="insp-actions">
          ${siblings.map((s) => `<button class="act-btn" data-jump-tung="${s.id}">${t('insp_tung_sibling', { name: tungDisplayName(s), code: s.code })}</button>`).join('')}
        </div>
      ` : ''}
    </div>
  `;

  html += `
    <div class="insp-box tung-box">
      <h4>${t('insp_tung_box_title')}</h4>
      <p><b>${t('insp_tung_loc')}</b>${locText}</p>
      <p style="margin-top:6px"><b>${t('insp_tung_use')}</b>${useText}</p>
      <p class="neuro-caveat">${t('insp_tung_caveat')}</p>
    </div>
  `;

  if (cautionText) {
    html += `
      <div class="insp-box warn-box">
        <h4>${t('insp_caution_title')}</h4>
        <p>${cautionText}</p>
      </div>
    `;
  }

  const nearbyMuscles = tp.nearby_muscles || [];
  html += `<div class="insp-box"><h4>${t('insp_muscles_title')}</h4><div class="struct-list">`;
  if (nearbyMuscles.length === 0) {
    html += `<p style="color:var(--text-sub)">${t('insp_muscles_none')}</p>`;
  } else {
    nearbyMuscles.forEach((m, idx) => {
      const mBase = stripSide(m.name);
      const mMeta = twDict.muscles[mBase];
      const mZh = mMeta?.zh || mBase;
      const mPrimary = isEn() ? mBase : mZh;
      const mSub = isEn() ? mZh : mBase;
      const mSide = getSideLabel(m.name);
      const depthTxt = mMeta?.depth ? `・${getDepthLabel(mMeta.depth)}` : '';
      html += `
        <button class="struct-btn" data-jump-muscle="${encodeURIComponent(m.name)}">
          <div>
            <span class="s-name">${mPrimary} (${mSide}) ${idx === 0 ? t('insp_nearest') : ''}</span>
            <span class="s-en">${mSub}${depthTxt}</span>
          </div>
          <span class="s-dist">${m.dist_mm} mm</span>
        </button>
      `;
    });
  }
  html += `</div></div>`;

  html += `
    <div class="insp-box">
      <h4>${t('insp_bone_title')}</h4>
      <div class="struct-list">
        <button class="struct-btn" data-jump-bone="${encodeURIComponent(tp.nearest_bone || '')}">
          <div>
            <span class="s-name">${bonePrimary}${boneSide ? ` (${boneSide})` : ''}</span>
            <span class="s-en">${boneSub}</span>
          </div>
          <span class="s-dist">${tp.bone_distance_mm ?? '-'} mm</span>
        </button>
      </div>
    </div>
  `;

  const box = document.getElementById('inspector-content');
  box.innerHTML = html;
  document.getElementById('inspector-empty').classList.add('hidden');
  box.classList.remove('hidden');
  openMobileSheet();
  closeMobileDrawer();

  box.querySelectorAll('[data-jump-tung]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = tungById.get(btn.dataset.jumpTung);
      if (target) selectTungPoint(target, true);
    });
  });
  box.querySelectorAll('[data-jump-muscle]').forEach((btn) => {
    const mName = decodeURIComponent(btn.dataset.jumpMuscle);
    btn.addEventListener('mouseenter', () => {
      const entry = findMuscleEntry(mName);
      if (entry) setHoverHighlight({ type: 'muscle', layerKey: entry.layerKey, part: entry.part });
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      const entry = findMuscleEntry(mName);
      if (entry) selectAnatomy(entry.layerKey, entry.part, true);
    });
  });
  box.querySelectorAll('[data-jump-bone]').forEach((btn) => {
    const bName = decodeURIComponent(btn.dataset.jumpBone);
    btn.addEventListener('mouseenter', () => {
      const id = layers.bone?.nameToId.get(bName);
      if (id !== undefined) setHoverHighlight({ type: 'bone', layerKey: 'bone', part: layers.bone.parts[id] });
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      const id = layers.bone?.nameToId.get(bName);
      if (id !== undefined) selectAnatomy('bone', layers.bone.parts[id], true);
    });
  });
}

function buildFemaleGuides() {
  femaleGuideGroup.clear();
  const fg = twDict.female_guides;
  if (!fg) return;

  const makeGuide = (pts, colorHex, radius = 1.9, zLift = 5.0) => {
    const vecs = pts.map((p) => {
      const [wx, wy, wz] = warpFemaleJS(p[0], p[1], p[2], state.femaleT, false);
      return new THREE.Vector3(wx, wy, wz + zLift);
    });
    const curve = new THREE.CatmullRomCurve3(vecs);
    const geo = new THREE.TubeGeometry(curve, 48, radius, 8, false);
    const mat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.92,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 30;
    return mesh;
  };

  // Left & right midclavicular lines (鎖骨中線 = 旁開 4 寸) in luminous pink
  femaleGuideGroup.add(makeGuide(fg.midclavicular_L, 0xf472b6, 2.0, 6.0));
  femaleGuideGroup.add(makeGuide(fg.midclavicular_R, 0xf472b6, 2.0, 6.0));
  // 4th intercostal space (膻中 / ST17 / 天池) in luminous cyan
  femaleGuideGroup.add(makeGuide(fg.intercostal_4, 0x22d3ee, 2.1, 6.0));
  // 5th intercostal space (中庭 / 乳根) in softer cyan
  femaleGuideGroup.add(makeGuide(fg.intercostal_5, 0x38bdf8, 1.5, 6.0));

  femaleGuideGroup.visible = state.showFemaleGuides;
}

function rebuildActiveRulers() {
  rulerGroup.clear();
  if (state.activeRulers.size === 0) return;
  const matLine = new THREE.MeshBasicMaterial({ color: 0xfbbf24 });
  const matEnd = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
  const tickMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });

  for (const r of rulersRaw.rulers) {
    if (!state.activeRulers.has(r.id)) continue;
    for (const inst of r.instances) {
      if (!state.showBothSides && inst.side === 'R') continue;
      const a = warpFemaleJS(inst.a[0], inst.a[1], inst.a[2], state.femaleT, false);
      const b = warpFemaleJS(inst.b[0], inst.b[1], inst.b[2], state.femaleT, false);
      const va = new THREE.Vector3(a[0], a[1], a[2]);
      const vb = new THREE.Vector3(b[0], b[1], b[2]);
      // Offset slightly outward from body center X/Z so ruler is easy to read
      const mid = va.clone().add(vb).multiplyScalar(0.5);
      const outDir = new THREE.Vector3(mid.x, 0, mid.z);
      if (outDir.lengthSq() < 1) outDir.set(0, 0, 1);
      outDir.normalize().multiplyScalar(14);
      va.add(outDir);
      vb.add(outDir);

      const lineCurve = new THREE.LineCurve3(va, vb);
      const tube = new THREE.Mesh(new THREE.TubeGeometry(lineCurve, 4, 1.4, 6, false), matLine);
      rulerGroup.add(tube);

      const endA = new THREE.Mesh(new THREE.SphereGeometry(4.2, 10, 8), matEnd);
      endA.position.copy(va);
      const endB = new THREE.Mesh(new THREE.SphereGeometry(4.2, 10, 8), matEnd);
      endB.position.copy(vb);
      rulerGroup.add(endA, endB);

      // Cun division ticks
      const steps = Math.max(2, Math.round(r.cun));
      for (let s = 1; s < steps; s++) {
        const p = va.clone().lerp(vb, s / steps);
        const tick = new THREE.Mesh(new THREE.SphereGeometry(2.3, 8, 6), tickMat);
        tick.position.copy(p);
        rulerGroup.add(tick);
      }
    }
  }
  requestRender();
}

// ============================================================================
// 7. Sub-Millisecond Picking (Screen-Space Points + 1x1 GPU ID Buffer)
// ============================================================================
const projVec = new THREE.Vector3();

function pickAcupointScreen(mx, my, w, h) {
  if (!state.showPoints) return null;
  let best = null;
  const hitR = isMobileViewport() ? 24 : 15;
  let bestDist2 = hitR * hitR;
  let bestZ = Infinity;

  for (let i = 0; i < allPoints.length; i++) {
    const p = allPoints[i];
    if (!isPointVisible(p)) continue;
    const [wx, wy, wz] = warpFemaleJS(p.pos[0], p.pos[1], p.pos[2], state.femaleT, false);
    projVec.set(wx, wy, wz).project(camera);
    if (projVec.z < -1 || projVec.z > 1) continue;
    const sx = (projVec.x * 0.5 + 0.5) * w;
    const sy = (-projVec.y * 0.5 + 0.5) * h;
    const dx = sx - mx;
    const dy = sy - my;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestDist2 && projVec.z < bestZ + 0.015) {
      // Prefer closer to camera if two overlap
      if (!best || projVec.z < bestZ - 0.005 || d2 < bestDist2 * 0.6) {
        best = p;
        bestDist2 = d2;
        bestZ = projVec.z;
      }
    }
  }
  return best;
}

function pickAnatomyGPU(mx, my, w, h) {
  // Sync pickMesh visibility with visible scene meshes
  let anyPickable = false;
  for (const key of PICKABLE_KEYS) {
    const lyr = layers[key];
    if (!lyr) continue;
    lyr.pickMesh.visible = lyr.mesh.visible;
    if (lyr.pickMesh.visible) anyPickable = true;
  }
  if (!anyPickable) return null;

  const prevClearColor = renderer.getClearColor(new THREE.Color());
  const prevClearAlpha = renderer.getClearAlpha();

  camera.setViewOffset(w, h, Math.floor(mx), Math.floor(my), 1, 1);
  renderer.setRenderTarget(pickTarget);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  renderer.render(pickingScene, camera);
  renderer.readRenderTargetPixels(pickTarget, 0, 0, 1, 1, pickPixel);
  renderer.setRenderTarget(null);
  camera.clearViewOffset();
  renderer.setClearColor(prevClearColor, prevClearAlpha);

  const id = pickPixel[0] + (pickPixel[1] << 8) + (pickPixel[2] << 16);
  if (id === 0) return null;
  if (id >= 5500 && layers.nerve_cns) {
    const part = layers.nerve_cns.parts[id - 5500];
    return part ? { type: 'nerve', layerKey: 'nerve_cns', part } : null;
  }
  if (id >= 5000 && layers.nerve_pns) {
    const part = layers.nerve_pns.parts[id - 5000];
    return part ? { type: 'nerve', layerKey: 'nerve_pns', part } : null;
  }
  if (id >= 4500 && layers.vessel_vein) {
    const part = layers.vessel_vein.parts[id - 4500];
    return part ? { type: 'vessel', layerKey: 'vessel_vein', part } : null;
  }
  if (id >= 4000 && layers.vessel_artery) {
    const part = layers.vessel_artery.parts[id - 4000];
    return part ? { type: 'vessel', layerKey: 'vessel_artery', part } : null;
  }
  if (id >= 3900 && layers.organ_female_repro) {
    const part = layers.organ_female_repro.parts[id - 3900];
    return part ? { type: 'organ', layerKey: 'organ_female_repro', part } : null;
  }
  if (id >= 3800 && layers.organ_male_repro) {
    const part = layers.organ_male_repro.parts[id - 3800];
    return part ? { type: 'organ', layerKey: 'organ_male_repro', part } : null;
  }
  if (id >= 3600 && layers.ligament_capsule) {
    const part = layers.ligament_capsule.parts[id - 3600];
    return part ? { type: 'ligament', layerKey: 'ligament_capsule', part } : null;
  }
  if (id >= 3100 && layers.ligament_core) {
    const part = layers.ligament_core.parts[id - 3100];
    return part ? { type: 'ligament', layerKey: 'ligament_core', part } : null;
  }
  if (id >= 2800 && layers.organ_extra) {
    const part = layers.organ_extra.parts[id - 2800];
    return part ? { type: 'organ', layerKey: 'organ_extra', part } : null;
  }
  if (id >= 2500 && layers.organ_core) {
    const part = layers.organ_core.parts[id - 2500];
    return part ? { type: 'organ', layerKey: 'organ_core', part } : null;
  }
  if (id >= 2000 && layers.bone) {
    const part = layers.bone.parts[id - 2000];
    return part ? { type: 'bone', layerKey: 'bone', part } : null;
  }
  if (id >= 1500 && layers.muscle_fascia) {
    const part = layers.muscle_fascia.parts[id - 1500];
    return part ? { type: 'muscle', layerKey: 'muscle_fascia', part } : null;
  }
  if (id >= 1000 && layers.muscle_l3) {
    const part = layers.muscle_l3.parts[id - 1000];
    return part ? { type: 'muscle', layerKey: 'muscle_l3', part } : null;
  }
  if (id >= 500 && layers.muscle_l2) {
    const part = layers.muscle_l2.parts[id - 500];
    return part ? { type: 'muscle', layerKey: 'muscle_l2', part } : null;
  }
  if (id >= 1 && layers.muscle_l1) {
    const part = layers.muscle_l1.parts[id - 1];
    return part ? { type: 'muscle', layerKey: 'muscle_l1', part } : null;
  }
  return null;
}

function pickTungScreen(mx, my, w, h) {
  if (!state.tungMode || !tungData) return null;
  let best = null;
  const hitR = isMobileViewport() ? 26 : 17;
  let bestDist2 = hitR * hitR;
  let bestZ = Infinity;

  for (let i = 0; i < tungData.points.length; i++) {
    const tp = tungData.points[i];
    if (!isTungVisible(tp)) continue;
    const [wx, wy, wz] = warpFemaleJS(tp.pos[0], tp.pos[1], tp.pos[2], state.femaleT, false);
    projVec.set(wx, wy, wz).project(camera);
    if (projVec.z < -1 || projVec.z > 1) continue;
    const sx = (projVec.x * 0.5 + 0.5) * w;
    const sy = (-projVec.y * 0.5 + 0.5) * h;
    const d2 = (sx - mx) * (sx - mx) + (sy - my) * (sy - my);
    if (d2 < bestDist2 && projVec.z < bestZ + 0.015) {
      if (!best || projVec.z < bestZ - 0.005 || d2 < bestDist2 * 0.6) {
        best = tp;
        bestDist2 = d2;
        bestZ = projVec.z;
      }
    }
  }
  return best;
}

function pickAtPointer(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  const mx = clientX - rect.left;
  const my = clientY - rect.top;
  if (mx < 0 || my < 0 || mx > rect.width || my > rect.height) return null;

  const tp = pickTungScreen(mx, my, rect.width, rect.height);
  if (tp) return { type: 'tung', point: tp };

  const pt = pickAcupointScreen(mx, my, rect.width, rect.height);
  if (pt) return { type: 'point', point: pt };

  return pickAnatomyGPU(mx, my, rect.width, rect.height);
}

// ============================================================================
// 8. Selection, Highlighting, Camera Glide & Inspector UI
// ============================================================================
function clearHighlights() {
  for (const key of PICKABLE_KEYS) {
    const lyr = layers[key];
    if (!lyr) continue;
    lyr.uniforms.uSelectId.value = -1;
    lyr.uniforms.uAux0.value = -1;
    lyr.uniforms.uAux1.value = -1;
    lyr.uniforms.uAux2.value = -1;
  }
}

function clearIsolation() {
  state.isolated = null;
  for (const key of PICKABLE_KEYS) {
    const lyr = layers[key];
    if (lyr) lyr.uniforms.uIsolateId.value = -1;
  }
  syncMuscleVisibility();
  syncOrganVisibility();
  syncLigamentVisibility();
  syncVesselVisibility();
  syncNerveVisibility();
  if (layers.bone) layers.bone.mesh.visible = document.getElementById('chk-bone').checked;
}

function setHoverHighlight(hit) {
  state.hovered = hit;
  for (const key of PICKABLE_KEYS) {
    const lyr = layers[key];
    if (!lyr) continue;
    lyr.uniforms.uHoverId.value =
      hit && (hit.type === 'muscle' || hit.type === 'bone' || hit.type === 'organ' || hit.type === 'ligament' || hit.type === 'vessel' || hit.type === 'nerve') && hit.layerKey === key
        ? hit.part.id
        : -1;
  }
  updateAcupointInstances();
  updateTungInstances();
  requestRender();
}

function hideAnatomyPart(layerKey, partId) {
  const lyr = layers[layerKey];
  if (!lyr || !lyr.hiddenMask) return;
  const token = `${layerKey}:${partId}`;
  state.hiddenParts.add(token);
  lyr.hiddenMask.data[partId * 4] = 255;
  lyr.hiddenMask.tex.needsUpdate = true;
  updateHiddenCountUI();
  clearSelection();
}

function restoreAllHiddenParts() {
  state.hiddenParts.clear();
  for (const key of PICKABLE_KEYS) {
    const lyr = layers[key];
    if (lyr?.hiddenMask) {
      lyr.hiddenMask.data.fill(0);
      lyr.hiddenMask.tex.needsUpdate = true;
    }
  }
  updateHiddenCountUI();
  requestRender();
}

function updateHiddenCountUI() {
  const n = state.hiddenParts.size;
  document.getElementById('hidden-count').textContent = n;
  document.getElementById('btn-restore-hidden').classList.toggle('hidden', n === 0);
}

function clearNeuroOverlay() {
  neuroGroup.clear();
  activeNeuroPulses = [];
  activeNeuroPinData = [];
  const pinsEl = document.getElementById('neuro-pins');
  if (pinsEl) pinsEl.innerHTML = '';
  requestRender();
}

function updateNeuroPins() {
  const pinsEl = document.getElementById('neuro-pins');
  if (!pinsEl) return;
  if (!state.neuroMode || !state.showLabels || activeNeuroPinData.length === 0) {
    pinsEl.innerHTML = '';
    return;
  }
  const w = container.clientWidth;
  const h = container.clientHeight;
  if (pinsEl.childElementCount !== activeNeuroPinData.length) {
    pinsEl.innerHTML = '';
    for (const item of activeNeuroPinData) {
      const el = document.createElement('div');
      el.className = `neuro-pin${item.isSpine ? ' spine-pin' : ''}`;
      el.innerHTML = `<span class="np-dot" style="background:${item.color}"></span><span>${item.label}</span>`;
      pinsEl.appendChild(el);
    }
  }
  let brainIdx = 0;
  let headAnchorY = null;
  for (let i = 0; i < activeNeuroPinData.length; i++) {
    const item = activeNeuroPinData[i];
    const el = pinsEl.children[i];
    projVec.set(item.pos3[0], item.pos3[1], item.pos3[2]).project(camera);
    if (projVec.z < -1 || projVec.z > 1) {
      el.style.display = 'none';
      continue;
    }
    const sx = (projVec.x * 0.5 + 0.5) * w;
    let sy = (-projVec.y * 0.5 + 0.5) * h;
    if (!item.isSpine) {
      if (headAnchorY === null) headAnchorY = Math.max(24, sy - 28);
      sy = headAnchorY + brainIdx * 26;
      brainIdx++;
    }
    el.style.display = 'flex';
    el.style.left = `${Math.min(w - 190, Math.max(8, sx + (item.isSpine ? 14 : 26)))}px`;
    el.style.top = `${Math.min(h - 24, Math.max(18, sy))}px`;
  }
}

function frameNeuroPathway(pt) {
  if (!pt || !neuroData) return;
  const ev = neuroData.evidence[pt.code];
  if (!ev) return;
  if (ev.pathway_type === 'supraspinal') {
    const midY = Math.max(920, (pt.pos[1] + 1620) * 0.5);
    animateCamera([520, midY + 80, 2450], [0, midY - 20, 0]);
  } else if (ev.pathway_type === 'cranial') {
    animateCamera([260, 1610, 560], [0, 1590, 0]);
  } else {
    // Segmental: show torso + spine nicely at 3/4 angle
    const y = pt.pos[1];
    const zSign = pt.pos[2] >= 0 ? 1 : -1;
    animateCamera([520, y + 60, zSign * 980], [0, y, 0]);
  }
}

function buildNeuroOverlayForPoint(pt) {
  clearNeuroOverlay();
  if (!state.neuroMode || !neuroData || !pt) return;

  const ev = neuroData.evidence[pt.code];
  const [px, py, pz] = warpFemaleJS(pt.pos[0], pt.pos[1], pt.pos[2], state.femaleT, false);
  const startVec = new THREE.Vector3(px, py, pz);

  // Vivid glowing origin sphere + halo at the acupoint
  const originOrb = new THREE.Mesh(
    new THREE.SphereGeometry(10, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0xe879f9, transparent: true, opacity: 0.95, depthTest: false })
  );
  originOrb.position.copy(startVec);
  originOrb.renderOrder = 36;
  const originHalo = new THREE.Mesh(
    new THREE.SphereGeometry(19, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0xe879f9, transparent: true, opacity: 0.3, depthTest: false })
  );
  originHalo.position.copy(startVec);
  originHalo.renderOrder = 35;
  neuroGroup.add(originOrb, originHalo);

  if (!ev) return;

  const spinePos = ev.spine_anchor ? neuroData.spine_segments[ev.spine_anchor] : null;
  const curves = [];

  if (ev.pathway_type === 'cranial') {
    for (const hubKey of ev.brain_hubs || []) {
      const hub = neuroData.brain_hubs[hubKey];
      if (!hub?.pos) continue;
      const hv = new THREE.Vector3(...hub.pos);
      const mid = startVec.clone().lerp(hv, 0.5);
      curves.push({ curve: new THREE.CatmullRomCurve3([startVec, mid, hv]), color: 0xd946ef });
    }
  } else if (spinePos) {
    const spineVec = new THREE.Vector3(...spinePos);
    const ptsPath = [startVec];
    if (Math.abs(px) > 150 && py > 950) {
      ptsPath.push(new THREE.Vector3(Math.sign(px) * 145, Math.max(py, 1340), 10));
    } else if (py < 820) {
      ptsPath.push(new THREE.Vector3(px * 0.65, (py + spineVec.y) * 0.5, pz * 0.4));
    } else {
      ptsPath.push(new THREE.Vector3(px * 0.45, (py + spineVec.y) * 0.5, (pz + spineVec.z) * 0.5));
    }
    ptsPath.push(spineVec);

    const periphCurve = new THREE.CatmullRomCurve3(ptsPath);
    curves.push({ curve: periphCurve, color: 0x22d3ee });

    // Glowing spinal segment node + floating 3D label!
    const spineOrb = new THREE.Mesh(
      new THREE.SphereGeometry(13, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95, depthTest: false })
    );
    spineOrb.position.copy(spineVec);
    spineOrb.renderOrder = 36;
    const spineHalo = new THREE.Mesh(
      new THREE.SphereGeometry(24, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.3, depthTest: false })
    );
    spineHalo.position.copy(spineVec);
    spineHalo.renderOrder = 35;
    neuroGroup.add(spineOrb, spineHalo);
    activeNeuroPinData.push({
      pos3: [spineVec.x, spineVec.y, spineVec.z],
      label: `${t('spine_pin_prefix')}${ev.segment}`,
      color: '#38bdf8',
      isSpine: true,
      offsetY: 0,
    });

    if (ev.pathway_type === 'supraspinal') {
      const brainstemPos = neuroData.brain_hubs.brainstem_vagus?.pos;
      if (brainstemPos) {
        const bsVec = new THREE.Vector3(...brainstemPos);
        const midCord = new THREE.Vector3(0, (spineVec.y + bsVec.y) * 0.5, -28);
        const cordCurve = new THREE.CatmullRomCurve3([spineVec, midCord, bsVec]);
        curves.push({ curve: cordCurve, color: 0xc084fc });

        for (const hubKey of ev.brain_hubs || []) {
          if (hubKey === 'brainstem_vagus') continue;
          const hub = neuroData.brain_hubs[hubKey];
          if (!hub?.pos) continue;
          const hv = new THREE.Vector3(...hub.pos);
          curves.push({ curve: new THREE.LineCurve3(bsVec, hv), color: 0xe879f9 });
        }
      }
    }
  }

  // Thick, unmistakable glowing neural pathway tubes + animated pulse spheres
  for (const item of curves) {
    const tubeGeo = new THREE.TubeGeometry(item.curve, 40, 4.2, 8, false);
    const tubeMat = new THREE.MeshBasicMaterial({
      color: item.color,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
    });
    const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
    tubeMesh.renderOrder = 34;
    neuroGroup.add(tubeMesh);

    for (let k = 0; k < 3; k++) {
      const pulse = new THREE.Mesh(
        new THREE.SphereGeometry(8.0, 12, 10),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.98, depthTest: false })
      );
      pulse.renderOrder = 38;
      neuroGroup.add(pulse);
      activeNeuroPulses.push({ mesh: pulse, curve: item.curve, offset: k / 3 });
    }
  }

  // Render glowing 3D Brain Hub Orbs + staggered crisp floating labels!
  const hubs = ev.brain_hubs || [];
  hubs.forEach((hubKey, idx) => {
    const hub = neuroData.brain_hubs[hubKey];
    if (!hub) return;
    const positions = hubKey === 'insula' && hub.pos_L && hub.pos_R
      ? [hub.pos_L, hub.pos_R]
      : hub.pos ? [hub.pos] : [];
    const col = new THREE.Color(hub.color || '#c084fc');
    for (const p3 of positions) {
      const core = new THREE.Mesh(
        new THREE.SphereGeometry(13, 16, 12),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.95, depthTest: false })
      );
      core.position.set(p3[0], p3[1], p3[2]);
      core.renderOrder = 37;
      const halo = new THREE.Mesh(
        new THREE.SphereGeometry(25, 16, 12),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.34, depthTest: false })
      );
      halo.position.set(p3[0], p3[1], p3[2]);
      halo.renderOrder = 35;
      neuroGroup.add(core, halo);
    }
    if (hub.pos) {
      // Stagger vertical offset slightly so multiple cranial labels never collide
      const offsetY = (idx - (hubs.length - 1) / 2) * 24;
      activeNeuroPinData.push({
        pos3: hub.pos,
        label: `🧠 ${isEn() ? (hub.en || hub.zh) : hub.zh}`,
        color: hub.color || '#c084fc',
        isSpine: false,
        offsetY,
      });
    }
  });
  updateNeuroPins();
  requestRender();
}

function setNeuroMode(enabled) {
  state.neuroMode = enabled;
  document.getElementById('chk-neuro-mode').checked = enabled;
  const pill = document.getElementById('btn-neuro-toggle');
  if (pill) {
    pill.textContent = enabled ? t('btn_neuro_on') : t('btn_neuro_off');
    pill.classList.toggle('pill-neuro-on', enabled);
  }
  document.getElementById('neuro-banner')?.classList.toggle('hidden', !enabled);

  if (enabled) {
    if (state.tungMode) setTungMode(false);
    // Save user's current layer visibility so turning OFF restores everything cleanly
    state.preNeuroSnapshot = {
      nerve: document.getElementById('chk-nerve').checked,
      muscle: document.getElementById('chk-muscle').checked,
      meridians: state.showMeridians,
      skinOpacity: Math.round(state.skinOpacity * 100),
    };
    // Switch into high-contrast Neuro X-Ray view (bones + golden nerves + ghost skin!)
    document.getElementById('chk-nerve').checked = true;
    loadOptionalLayer('nerve');
    document.getElementById('chk-muscle').checked = false;
    syncMuscleVisibility();
    state.showMeridians = false;
    document.getElementById('chk-meridians').checked = false;
    updateMeridianVisibility();
    document.getElementById('skin-opacity').value = 14;
    document.getElementById('skin-opacity').dispatchEvent(new Event('input'));

    if (state.selected?.type === 'point') {
      buildNeuroOverlayForPoint(state.selected.point);
      renderPointInspector(state.selected.point);
      frameNeuroPathway(state.selected.point);
    }
    updateAcupointInstances();
  } else {
    clearNeuroOverlay();
    const snap = state.preNeuroSnapshot;
    if (snap) {
      document.getElementById('chk-nerve').checked = snap.nerve;
      syncNerveVisibility();
      document.getElementById('chk-muscle').checked = snap.muscle;
      syncMuscleVisibility();
      state.showMeridians = snap.meridians;
      document.getElementById('chk-meridians').checked = snap.meridians;
      updateMeridianVisibility();
      document.getElementById('skin-opacity').value = snap.skinOpacity;
      document.getElementById('skin-opacity').dispatchEvent(new Event('input'));
    }
    if (state.selected?.type === 'point') {
      renderPointInspector(state.selected.point);
    }
    updateAcupointInstances();
  }
  updatePerfBadge();
  requestRender();
}

function selectPoint(pt, fly = true) {
  clearIsolation();
  clearHighlights();
  state.selected = { type: 'point', point: pt };

  // Make sure the point's meridian is visible
  if (!state.visibleMeridians.has(pt.meridian)) {
    state.visibleMeridians.add(pt.meridian);
    syncMeridianCheckboxes();
    updateMeridianVisibility();
  }
  if (pt.side === 'R' && !state.showBothSides) {
    state.showBothSides = true;
    document.getElementById('chk-side-both').checked = true;
    updateMeridianVisibility();
  }

  // Auto-highlight underlying muscles (across all 3 depth layers!) + nearest bone
  const nearbyMuscles = proxData.point_muscles[pt.id] || [];
  const auxSlotUsed = {};
  nearbyMuscles.slice(0, 3).forEach((m, idx) => {
    const entry = findMuscleEntry(m.name);
    if (!entry) return;
    const lyr = layers[entry.layerKey];
    if (idx === 0) {
      lyr.uniforms.uSelectId.value = entry.id;
    } else {
      const slot = auxSlotUsed[entry.layerKey] || 0;
      if (slot === 0) lyr.uniforms.uAux0.value = entry.id;
      else if (slot === 1) lyr.uniforms.uAux1.value = entry.id;
      else if (slot === 2) lyr.uniforms.uAux2.value = entry.id;
      auxSlotUsed[entry.layerKey] = slot + 1;
    }
  });
  if (layers.bone && pt.nearest_bone) {
    const bid = layers.bone.nameToId.get(pt.nearest_bone);
    if (bid !== undefined) layers.bone.uniforms.uAux0.value = bid;
  }

  updateAcupointInstances();
  buildNeuroOverlayForPoint(pt);
  renderPointInspector(pt);
  document.getElementById('btn-clear-selection').classList.remove('hidden');

  if (fly) {
    if (state.neuroMode && neuroData?.evidence?.[pt.code]) {
      frameNeuroPathway(pt);
    } else {
      const [wx, wy, wz] = warpFemaleJS(pt.pos[0], pt.pos[1], pt.pos[2], state.femaleT, false);
      const target = new THREE.Vector3(wx, wy, wz);
      // Compute natural outward viewing direction from body axis
      const out = new THREE.Vector3(wx * 0.9, 0, wz);
      if (out.lengthSq() < 100) out.set(0, 0, wz >= -15 ? 1 : -1);
      out.normalize();
      const camPos = target.clone().add(out.multiplyScalar(480)).add(new THREE.Vector3(0, 65, 0));
      animateCamera(camPos, target);
    }
  }
  requestRender();
}

function selectAnatomy(layerKey, part, fly = false) {
  clearIsolation();
  clearHighlights();
  const type = layerKey === 'bone'
    ? 'bone'
    : layerKey.startsWith('organ')
      ? 'organ'
      : layerKey.startsWith('ligament')
        ? 'ligament'
        : layerKey.startsWith('vessel')
          ? 'vessel'
          : layerKey.startsWith('nerve')
            ? 'nerve'
            : 'muscle';
  state.selected = { type, layerKey, part };

  // Ensure the clicked/searched layer & part are visible
  if (layerKey === 'muscle_l1' || layerKey === 'muscle_l2' || layerKey === 'muscle_l3') {
    const d = Number(layerKey.slice(-1));
    document.getElementById('chk-muscle').checked = true;
    state.muscleDepth[d] = true;
    document.getElementById(`chk-muscle-l${d}`).checked = true;
    syncMuscleVisibility();
  } else if (layerKey === 'muscle_fascia') {
    document.getElementById('chk-muscle').checked = true;
    state.muscleDepth.fascia = true;
    document.getElementById('chk-show-fascia').checked = true;
    syncMuscleVisibility();
  } else if (layerKey === 'organ_core' || layerKey === 'organ_male_repro' || layerKey === 'organ_female_repro') {
    document.getElementById('chk-organ').checked = true;
    if (layerKey === 'organ_female_repro' && state.gender !== 'female') setGender('female');
    if (layerKey === 'organ_male_repro' && state.gender !== 'male') setGender('male');
    syncOrganVisibility();
  } else if (layerKey === 'organ_extra') {
    document.getElementById('chk-organ').checked = true;
    state.showOrganExtra = true;
    document.getElementById('chk-show-organ-extra').checked = true;
    syncOrganVisibility();
  } else if (layerKey === 'ligament_core') {
    document.getElementById('chk-ligament').checked = true;
    syncLigamentVisibility();
  } else if (layerKey === 'ligament_capsule') {
    document.getElementById('chk-ligament').checked = true;
    state.showLigamentCapsule = true;
    document.getElementById('chk-show-ligament-capsule').checked = true;
    syncLigamentVisibility();
  } else if (layerKey === 'vessel_artery' || layerKey === 'vessel_vein') {
    document.getElementById('chk-vessel').checked = true;
    if (layerKey === 'vessel_artery') { state.showVesselArtery = true; document.getElementById('chk-vessel-artery').checked = true; }
    else { state.showVesselVein = true; document.getElementById('chk-vessel-vein').checked = true; }
    syncVesselVisibility();
  } else if (layerKey === 'nerve_pns' || layerKey === 'nerve_cns') {
    document.getElementById('chk-nerve').checked = true;
    if (layerKey === 'nerve_pns') { state.showNervePns = true; document.getElementById('chk-nerve-pns').checked = true; }
    else { state.showNerveCns = true; document.getElementById('chk-nerve-cns').checked = true; }
    syncNerveVisibility();
  } else if (layerKey === 'bone' && !layers.bone.mesh.visible) {
    document.getElementById('chk-bone').checked = true;
    layers.bone.mesh.visible = true;
  }
  // If this specific part was individually hidden, unhide it when explicitly jumped to
  const tok = `${layerKey}:${part.id}`;
  if (state.hiddenParts.has(tok) && layers[layerKey]?.hiddenMask) {
    state.hiddenParts.delete(tok);
    layers[layerKey].hiddenMask.data[part.id * 4] = 0;
    layers[layerKey].hiddenMask.tex.needsUpdate = true;
    updateHiddenCountUI();
  }

  layers[layerKey].uniforms.uSelectId.value = part.id;
  clearNeuroOverlay();
  updateAcupointInstances();
  renderAnatomyInspector(layerKey, part);
  document.getElementById('btn-clear-selection').classList.remove('hidden');

  if (fly) {
    const centers = type === 'bone'
      ? proxData.bone_centers
      : type === 'organ'
        ? (organData?.centers || {})
        : type === 'ligament'
          ? (ligamentData?.centers || {})
          : type === 'vessel'
            ? (vesselData?.centers || {})
            : type === 'nerve'
              ? (nerveData?.centers || {})
              : proxData.muscle_centers;
    const c = centers[part.name];
    if (c) {
      const [wx, wy, wz] = warpFemaleJS(c[0], c[1], c[2], state.femaleT, false);
      const target = new THREE.Vector3(wx, wy, wz);
      const out = type === 'organ'
        ? new THREE.Vector3(wx * 0.45, 0, wz >= -25 ? 1 : -1)
        : new THREE.Vector3(wx * 0.85, 0, wz);
      if (out.lengthSq() < 100) out.set(0, 0, 1);
      out.normalize();
      const dist = (type === 'ligament' || type === 'vessel' || type === 'nerve') ? 440 : type === 'organ' ? 520 : 560;
      const camPos = target.clone().add(out.multiplyScalar(dist)).add(new THREE.Vector3(0, 45, 0));
      animateCamera(camPos, target);
    }
  }
  requestRender();
}

function clearSelection() {
  state.selected = null;
  state.activeSymptom = null;
  document.querySelectorAll('.sym-card.active').forEach((el) => el.classList.remove('active'));
  clearIsolation();
  clearHighlights();
  clearNeuroOverlay();
  updateAcupointInstances();
  updateTungInstances();
  document.getElementById('inspector-empty').classList.remove('hidden');
  document.getElementById('inspector-content').classList.add('hidden');
  document.getElementById('btn-clear-selection').classList.add('hidden');
  document.getElementById('selected-pin').classList.add('hidden');
  closeMobileSheet();
  requestRender();
}

function toggleIsolateSelected() {
  if (!state.selected || state.selected.type === 'point') return;
  const { layerKey, part } = state.selected;
  if (state.isolated && state.isolated.layerKey === layerKey && state.isolated.partId === part.id) {
    clearIsolation();
  } else {
    clearIsolation();
    state.isolated = { layerKey, partId: part.id };
    // Hide sibling muscle/organ layers so the isolated structure truly stands alone!
    if (MUSCLE_ALL_KEYS.includes(layerKey)) {
      for (const k of MUSCLE_ALL_KEYS) {
        if (layers[k]) layers[k].mesh.visible = k === layerKey;
      }
    } else if (ORGAN_KEYS.includes(layerKey)) {
      for (const k of ORGAN_KEYS) {
        if (layers[k]) layers[k].mesh.visible = k === layerKey;
      }
    } else if (LIGAMENT_KEYS.includes(layerKey)) {
      for (const k of LIGAMENT_KEYS) {
        if (layers[k]) layers[k].mesh.visible = k === layerKey;
      }
    } else if (VESSEL_KEYS.includes(layerKey)) {
      for (const k of VESSEL_KEYS) {
        if (layers[k]) layers[k].mesh.visible = k === layerKey;
      }
    } else if (NERVE_KEYS.includes(layerKey)) {
      for (const k of NERVE_KEYS) {
        if (layers[k]) layers[k].mesh.visible = k === layerKey;
      }
    }
    layers[layerKey].uniforms.uIsolateId.value = part.id;
  }
  renderAnatomyInspector(layerKey, part);
  requestRender();
}

function renderPointInspector(pt) {
  const pInfo = twDict.points[pt.code] || { zh: pt.name_zh, pinyin: pt.name_pinyin };
  const mInfo = twDict.meridians[pt.meridian] || { zh: pt.meridian, color: '#38bdf8' };
  const nearbyMuscles = proxData.point_muscles[pt.id] || [];
  const boneBase = pt.nearest_bone ? stripSide(pt.nearest_bone) : '';
  const boneZh = boneBase ? (twDict.bones[boneBase] || boneBase) : t('no_data');
  const bonePrimary = isEn() ? (boneBase || t('no_data')) : boneZh;
  const boneSub = isEn() ? (boneZh !== boneBase ? boneZh : '') : boneBase;
  const boneSide = pt.nearest_bone ? getSideLabel(pt.nearest_bone) : '';

  // Find prev / next along same meridian & side
  const merPts = (pointsByMeridian.get(pt.meridian) || []).filter((x) => x.side === pt.side);
  const curIdx = merPts.findIndex((x) => x.id === pt.id);
  const prevPt = curIdx > 0 ? merPts[curIdx - 1] : null;
  const nextPt = curIdx >= 0 && curIdx < merPts.length - 1 ? merPts[curIdx + 1] : null;

  const isFemale = state.gender === 'female';
  const ptTag = isEn() ? (pInfo.tag_en || pInfo.tag) : pInfo.tag;
  const ptTip = isEn() ? (pInfo.tip_en || pInfo.tip) : pInfo.tip;
  const ptFemaleNote = isEn() ? (pInfo.female_note_en || pInfo.female_note) : pInfo.female_note;

  let html = `
    <div class="insp-header">
      <div class="insp-badges">
        <span class="tag" style="background:${mInfo.color}28;color:${mInfo.color}">${meridianLabel(pt.meridian)}</span>
        <span class="tag">${pt.code}</span>
        <span class="tag">${getSideCodeLabel(pt.side)}</span>
        ${ptTag ? `<span class="tag" style="background:rgba(52,211,153,0.18);color:#6ee7b7">${ptTag}</span>` : ''}
        ${pInfo.extra ? `<span class="tag" style="background:rgba(52,211,153,0.2);color:#6ee7b7">${t('insp_extra_tag')}</span>` : ''}
      </div>
      <div class="insp-title">${isEn() ? `${pInfo.pinyin || pt.code}` : pInfo.zh}</div>
      <div class="insp-sub">${isEn() ? pInfo.zh : pInfo.pinyin} ・ ${meridianClockLabel(pt.meridian)}</div>
      <div class="insp-actions">
        <button class="act-btn primary" id="btn-only-this-mer">${t('insp_only_mer', { name: meridianShortLabel(pt.meridian) })}</button>
        ${prevPt ? `<button class="act-btn" id="btn-prev-pt">← ${pointDisplayName(prevPt.code, prevPt.code)}</button>` : ''}
        ${nextPt ? `<button class="act-btn" id="btn-next-pt">${pointDisplayName(nextPt.code, nextPt.code)} →</button>` : ''}
      </div>
    </div>
  `;

  if (ptTip) {
    html += `
      <div class="insp-box">
        <h4>${t('insp_tip_title')}</h4>
        <p>${ptTip}</p>
      </div>
    `;
  }

  if (ptFemaleNote) {
    html += `
      <div class="insp-box ${pInfo.pregnancy_caution ? 'warn-box' : 'female-box'}">
        <h4>${isFemale ? t('insp_female_title_on') : t('insp_female_title_off')}</h4>
        <p>${ptFemaleNote}</p>
      </div>
    `;
  }

  // Neuroscience Evidence Card (shown when Neuroscience Mode toggle is ON!)
  if (state.neuroMode && neuroData) {
    const ev = neuroData.evidence[pt.code];
    const nearNerves = neuroData.point_nerves[pt.id] || [];
    const fmtNerve = (n) => isEn() ? `${stripSide(n.name)} (${n.dist_mm}mm)` : `${n.zh} (${n.dist_mm}mm)`;
    if (ev) {
      const lvlTxt = ev.level === 'strong' ? t('insp_neuro_strong') : t('insp_neuro_mod');
      const pTitle = isEn() ? (ev.pathway_title_en || ev.pathway_title) : ev.pathway_title;
      const mech = isEn() ? (ev.mechanism_en || ev.mechanism) : ev.mechanism;
      const nerveTxt = isEn() ? (ev.nerve_en || ev.nerve_zh) : ev.nerve_zh;
      const refsList = isEn() ? (ev.refs_en || ev.refs) : ev.refs;
      html += `
        <div class="insp-box neuro-box">
          <h4><span>${t('insp_neuro_title')}</span><span class="neuro-level-tag">${lvlTxt}</span></h4>
          <div class="neuro-pathway-title">⚡ ${pTitle}</div>
          <p>${mech}</p>
          <div class="neuro-meta-row">
            <span class="neuro-seg-pill">${t('insp_neuro_seg', { seg: ev.segment })}</span>
            <span class="neuro-seg-pill">${t('insp_neuro_nerve', { nerve: nerveTxt })}</span>
          </div>
      `;
      if (ev.brain_hubs && ev.brain_hubs.length > 0) {
        html += `<div style="font-size:11px;color:#d8b4fe;margin-top:6px;font-weight:700">${t('insp_neuro_hubs')}</div><div class="brain-hub-list">`;
        for (const hk of ev.brain_hubs) {
          const hb = neuroData.brain_hubs[hk];
          if (!hb) continue;
          const hbName = isEn() ? (hb.en || hb.zh) : hb.zh;
          const hbRole = isEn() ? (hb.role_en || hb.role) : hb.role;
          html += `<button class="brain-hub-btn" data-focus-brain="${hk}" title="${hbRole}"><span class="dot" style="background:${hb.color}"></span>${hbName}</button>`;
        }
        html += `<button class="brain-hub-btn" id="btn-view-full-pathway" style="border-color:#38bdf8;color:#7dd3fc">${t('insp_neuro_full_view')}</button>`;
        html += `</div>`;
      }
      if (nearNerves.length > 0) {
        html += `<div style="font-size:11px;color:#94a3b8;margin-top:8px">${t('insp_neuro_3d_nerve')}${nearNerves.map(fmtNerve).join(isEn() ? ', ' : '、')}</div>`;
      }
      if (refsList && refsList.length > 0) {
        html += `<ul class="neuro-refs">${refsList.map((r) => `<li>${r}</li>`).join('')}</ul>`;
      }
      html += `</div>`;
    } else {
      html += `
        <div class="insp-box neuro-box">
          <h4><span>${t('insp_neuro_prox_title')}</span><span class="neuro-level-tag">${t('insp_neuro_prox_tag')}</span></h4>
          <p>${nearNerves.length > 0
            ? t('insp_neuro_prox_lead') + '<b>' + nearNerves.map(fmtNerve).join(isEn() ? ', ' : '、') + '</b>.'
            : t('insp_neuro_prox_none')}</p>
          <p class="neuro-caveat">${t('insp_neuro_caveat')}</p>
        </div>
      `;
    }
  }

  // Underlying Muscles (hover to highlight, click to focus!)
  html += `<div class="insp-box"><h4>${t('insp_muscles_title')}</h4><div class="struct-list">`;
  if (nearbyMuscles.length === 0) {
    html += `<p style="color:var(--text-sub)">${t('insp_muscles_none')}</p>`;
  } else {
    nearbyMuscles.forEach((m, idx) => {
      const mBase = stripSide(m.name);
      const mMeta = twDict.muscles[mBase];
      const mZh = mMeta?.zh || mBase;
      const mPrimary = isEn() ? mBase : mZh;
      const mSub = isEn() ? mZh : mBase;
      const mSide = getSideLabel(m.name);
      const depthTxt = mMeta?.depth ? `・${getDepthLabel(mMeta.depth)}` : '';
      const badge = idx === 0 ? t('insp_nearest') : '';
      html += `
        <button class="struct-btn" data-jump-muscle="${encodeURIComponent(m.name)}">
          <div>
            <span class="s-name">${mPrimary} (${mSide}) ${badge}</span>
            <span class="s-en">${mSub}${depthTxt}</span>
          </div>
          <span class="s-dist">${m.dist_mm} mm</span>
        </button>
      `;
    });
  }
  html += `</div></div>`;

  // Nearest Bone (clickable!)
  html += `
    <div class="insp-box">
      <h4>${t('insp_bone_title')}</h4>
      <div class="struct-list">
        <button class="struct-btn" data-jump-bone="${encodeURIComponent(pt.nearest_bone || '')}">
          <div>
            <span class="s-name">${bonePrimary}${boneSide ? ` (${boneSide})` : ''}</span>
            <span class="s-en">${boneSub}</span>
          </div>
          <span class="s-dist">${pt.bone_distance_mm ?? '-'} mm</span>
        </button>
      </div>
    </div>
  `;

  html += `
    <div class="insp-box">
      <h4>${t('insp_coords_title')}</h4>
      <div class="coord-grid">
        <div class="coord-cell"><span>${t('insp_coord_x')}</span><strong>${pt.pos[0]}</strong></div>
        <div class="coord-cell"><span>${t('insp_coord_y')}</span><strong>${pt.pos[1]}</strong></div>
        <div class="coord-cell"><span>${t('insp_coord_z')}</span><strong>${pt.pos[2]}</strong></div>
      </div>
    </div>
  `;

  const box = document.getElementById('inspector-content');
  box.innerHTML = html;
  document.getElementById('inspector-empty').classList.add('hidden');
  box.classList.remove('hidden');
  openMobileSheet();
  closeMobileDrawer();

  box.querySelector('#btn-only-this-mer')?.addEventListener('click', () => {
    isolateMeridian(pt.meridian);
  });
  box.querySelector('#btn-prev-pt')?.addEventListener('click', () => selectPoint(prevPt, true));
  box.querySelector('#btn-next-pt')?.addEventListener('click', () => selectPoint(nextPt, true));
  box.querySelector('#btn-view-full-pathway')?.addEventListener('click', () => {
    animateCamera(CAM_PRESETS.full.pos, CAM_PRESETS.full.tgt);
  });
  box.querySelectorAll('[data-focus-brain]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hb = neuroData?.brain_hubs?.[btn.dataset.focusBrain];
      if (!hb?.pos) return;
      const tgt = new THREE.Vector3(...hb.pos);
      const camPos = new THREE.Vector3(240, hb.pos[1] + 40, 420);
      animateCamera(camPos, tgt);
    });
  });
  box.querySelectorAll('[data-jump-muscle]').forEach((btn) => {
    const mName = decodeURIComponent(btn.dataset.jumpMuscle);
    btn.addEventListener('mouseenter', () => {
      const entry = findMuscleEntry(mName);
      if (entry) {
        setHoverHighlight({ type: 'muscle', layerKey: entry.layerKey, part: entry.part });
      }
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      const entry = findMuscleEntry(mName);
      if (entry) selectAnatomy(entry.layerKey, entry.part, true);
    });
  });
  box.querySelectorAll('[data-jump-bone]').forEach((btn) => {
    const bName = decodeURIComponent(btn.dataset.jumpBone);
    btn.addEventListener('mouseenter', () => {
      const id = layers.bone?.nameToId.get(bName);
      if (id !== undefined) {
        setHoverHighlight({ type: 'bone', layerKey: 'bone', part: layers.bone.parts[id] });
      }
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      const id = layers.bone?.nameToId.get(bName);
      if (id !== undefined) selectAnatomy('bone', layers.bone.parts[id], true);
    });
  });
}

function renderAnatomyInspector(layerKey, part) {
  const isBone = layerKey === 'bone';
  const isOrgan = layerKey.startsWith('organ');
  const isLigament = layerKey.startsWith('ligament');
  const isVessel = layerKey.startsWith('vessel');
  const isNerve = layerKey.startsWith('nerve');
  const sysInfo = isOrgan ? organData?.systems?.[part.sys] : null;
  const ligCat = isLigament ? ligamentData?.categories?.[part.cat] : null;
  const ligMeta = isLigament ? ligamentData?.structures?.[part.base] : null;
  const vesCat = isVessel ? vesselData?.categories?.[part.cat] : null;
  const vesMeta = isVessel ? vesselData?.structures?.[part.base] : null;
  const nrvCat = isNerve ? nerveData?.categories?.[part.cat] : null;
  const nrvMeta = isNerve ? nerveData?.structures?.[part.base] : null;
  const sideText = getSideLabel(part.name);

  let catBadge = t('cat_anatomy');
  if (isOrgan) {
    catBadge = isEn() ? (sysInfo?.en || part.sys) : (sysInfo?.zh || t('badge_organ'));
  } else if (isLigament) {
    catBadge = isEn() ? (ligCat?.en || t('badge_ligament')) : (ligCat?.zh || t('badge_ligament'));
  } else if (isVessel) {
    catBadge = isEn() ? (vesCat?.en || t('badge_vessel')) : (vesCat?.zh || t('badge_vessel'));
  } else if (isNerve) {
    catBadge = isEn() ? (nrvCat?.en || t('badge_nerve')) : (nrvCat?.zh || t('badge_nerve'));
  } else {
    const mapKey = {
      muscle: 'cat_muscle',
      tendon: 'cat_tendon',
      fascia: 'cat_fascia',
      bursa: 'cat_bursa',
      sheath: 'cat_sheath',
      bone: 'cat_bone',
    }[part.cat];
    catBadge = mapKey ? t(mapKey) : t('cat_anatomy');
  }

  const isIso = state.isolated && state.isolated.layerKey === layerKey && state.isolated.partId === part.id;
  const nearPts = isBone
    ? allPoints
        .filter((p) => p.nearest_bone === part.name)
        .sort((a, b) => a.bone_distance_mm - b.bone_distance_mm)
        .slice(0, 12)
        .map((p) => ({ id: p.id, code: p.code, dist_mm: p.bone_distance_mm }))
    : isOrgan
      ? (sysInfo?.points || []).map((pid) => ({ id: pid, code: pid.split('_')[0], dist_mm: null }))
      : isLigament
        ? (ligamentData?.ligament_to_points?.[part.name] || [])
        : isVessel
          ? (vesselData?.to_points?.[part.name] || [])
          : isNerve
            ? (nerveData?.to_points?.[part.name] || [])
            : (proxData.muscle_to_points[part.name] || []);

  // Opposite side quick switch
  let oppName = null;
  if (part.name.endsWith('.l')) oppName = part.name.slice(0, -2) + '.r';
  else if (part.name.endsWith('.r')) oppName = part.name.slice(0, -2) + '.l';
  const oppId = oppName ? layers[layerKey]?.nameToId.get(oppName) : undefined;
  const oppLabel = part.name.endsWith('.l') ? t('insp_switch_R') : t('insp_switch_L');

  const tagClass = isBone ? 'tag-bone' : isOrgan ? 'tag-pink' : isLigament ? 'tag-ligament' : isVessel ? 'tag-vessel' : isNerve ? 'tag-nerve' : 'tag-muscle';

  let html = `
    <div class="insp-header">
      <div class="insp-badges">
        <span class="tag ${tagClass}">${catBadge}</span>
        ${!isBone && !isOrgan && !isLigament && !isVessel && !isNerve && part.depth ? `<span class="tag" style="background:rgba(245,158,11,0.18);color:#fde68a">${getDepthLabel(part.depth)}</span>` : ''}
        <span class="tag">${sideText}</span>
      </div>
      <div class="insp-title">${partPrimaryName(part)}</div>
      <div class="insp-sub">${partSecondaryName(part)}</div>
      <div class="insp-actions">
        <button class="act-btn ${isIso ? 'active' : 'primary'}" id="btn-isolate-part">
          ${isIso ? t('insp_iso_restore') : t('insp_iso_part')}
        </button>
        <button class="act-btn" id="btn-hide-part" title="${t('insp_hide_title')}">
          ${t('insp_hide_part')}
        </button>
        ${oppId !== undefined ? `<button class="act-btn" id="btn-opp-part">${oppLabel}</button>` : ''}
        ${sysInfo?.meridian ? `<button class="act-btn" id="btn-organ-meridian">${t('insp_view_meridian', { name: meridianShortLabel(sysInfo.meridian) })}</button>` : ''}
      </div>
    </div>
  `;

  if (isOrgan && (sysInfo?.tcm || sysInfo?.tcm_en)) {
    html += `
      <div class="insp-box">
        <h4>${t('insp_organ_tcm_title')}</h4>
        <p>${isEn() ? (sysInfo.tcm_en || sysInfo.tcm) : sysInfo.tcm}</p>
      </div>
    `;
  }

  if (isLigament) {
    const noteText = isEn()
      ? (ligMeta?.note_en || ligCat?.desc_en || '')
      : (ligMeta?.note_zh || ligCat?.desc_zh || '');
    if (noteText) {
      html += `
        <div class="insp-box">
          <h4>${t('insp_lig_note_title')}</h4>
          <p>${noteText}</p>
        </div>
      `;
    }
  }

  if (isVessel) {
    const noteText = isEn()
      ? (vesMeta?.note_en || vesCat?.desc_en || '')
      : (vesMeta?.note_zh || vesCat?.desc_zh || '');
    if (noteText) {
      html += `
        <div class="insp-box">
          <h4>${t('insp_vessel_note_title')}</h4>
          <p>${noteText}</p>
        </div>
      `;
    }
  }

  if (isNerve) {
    const noteText = isEn()
      ? (nrvMeta?.note_en || nrvCat?.desc_en || '')
      : (nrvMeta?.note_zh || nrvCat?.desc_zh || '');
    if (noteText) {
      html += `
        <div class="insp-box">
          <h4>${t('insp_nerve_note_title')}</h4>
          <p>${noteText}</p>
        </div>
      `;
    }
  }

  html += `
    <div class="insp-box">
      <h4>${isOrgan ? t('insp_organ_pts_title') : t('insp_near_pts_title')}</h4>
      <div class="struct-list">
  `;
  if (nearPts.length === 0) {
    html += `<p style="color:var(--text-sub)">${isOrgan ? t('insp_organ_pts_none') : t('insp_near_pts_none')}</p>`;
  } else {
    for (const item of nearPts) {
      const pObj = pointById.get(item.id);
      if (!pObj) continue;
      const mTw = twDict.meridians[pObj.meridian];
      html += `
        <button class="struct-btn" data-jump-point="${pObj.id}">
          <div>
            <span class="s-name">${pointDisplayName(pObj.code, pObj.name_zh)} (${pObj.code})</span>
            <span class="s-en" style="color:${mTw?.color || '#94a3b8'}">${meridianLabel(pObj.meridian)} ・ ${getSideCodeLabel(pObj.side)}</span>
          </div>
          <span class="s-dist">${item.dist_mm !== null ? item.dist_mm + ' mm' : t('insp_key_point')}</span>
        </button>
      `;
    }
  }
  html += `</div></div>`;

  const box = document.getElementById('inspector-content');
  box.innerHTML = html;
  document.getElementById('inspector-empty').classList.add('hidden');
  box.classList.remove('hidden');
  openMobileSheet();
  closeMobileDrawer();

  box.querySelector('#btn-isolate-part')?.addEventListener('click', toggleIsolateSelected);
  box.querySelector('#btn-hide-part')?.addEventListener('click', () => hideAnatomyPart(layerKey, part.id));
  if (sysInfo?.meridian) {
    box.querySelector('#btn-organ-meridian')?.addEventListener('click', () => isolateMeridian(sysInfo.meridian));
  }
  if (oppId !== undefined) {
    box.querySelector('#btn-opp-part')?.addEventListener('click', () => {
      selectAnatomy(layerKey, layers[layerKey].parts[oppId], true);
    });
  }
  box.querySelectorAll('[data-jump-point]').forEach((btn) => {
    const pt = pointById.get(btn.dataset.jumpPoint);
    btn.addEventListener('mouseenter', () => {
      if (pt) setHoverHighlight({ type: 'point', point: pt });
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      if (pt) selectPoint(pt, true);
    });
  });
}

// ============================================================================
// 9. Camera Presets & Smooth Glide Animation
// ============================================================================
const CAM_PRESETS = {
  full:  { pos: [0, 900, 3020],   tgt: [0, 860, 0] },
  front: { pos: [0, 1080, 1950],  tgt: [0, 1020, 0] },
  back:  { pos: [0, 1080, -1950], tgt: [0, 1020, 0] },
  head:  { pos: [260, 1600, 620], tgt: [0, 1550, 0] },
  chest: { pos: [0, 1180, 920],   tgt: [0, 1130, 30] },
  arm:   { pos: [920, 1140, 760], tgt: [350, 1080, 0] },
  hand:  { pos: [620, 860, 420],  tgt: [480, 850, 35] },
  leg:   { pos: [220, 480, 1280], tgt: [0, 460, 0] },
};

function animateCamera(toPos, toTgt, duration = 420) {
  state.camAnim = {
    startTime: performance.now(),
    duration,
    fromPos: camera.position.clone(),
    toPos: toPos instanceof THREE.Vector3 ? toPos : new THREE.Vector3(...toPos),
    fromTgt: controls.target.clone(),
    toTgt: toTgt instanceof THREE.Vector3 ? toTgt : new THREE.Vector3(...toTgt),
  };
  requestRender();
}

// ============================================================================
// 10. UI Population (Meridians, Beginner 25, Rulers, Unified Search)
// ============================================================================
function renderSymptomList() {
  const listEl = document.getElementById('symptom-list');
  if (!listEl || !symptomData) return;
  listEl.innerHTML = '';
  for (const sym of symptomData.items) {
    const btn = document.createElement('button');
    btn.className = `sym-card${state.activeSymptom?.id === sym.id ? ' active' : ''}`;
    btn.dataset.symId = sym.id;
    const title = isEn() ? sym.en : sym.zh;
    const region = isEn() ? sym.region_en : sym.region_zh;
    const ptLabels = sym.points.slice(0, 4).map((pid) => pointDisplayName(pid.split('_')[0])).join(' · ');
    btn.innerHTML = `
      <div class="sym-top">
        <span class="sym-name">${sym.icon} ${title}</span>
        <span class="sym-region">${region}</span>
      </div>
      <div class="sym-meta">${ptLabels}</div>
    `;
    btn.addEventListener('click', () => selectSymptom(sym, true));
    listEl.appendChild(btn);
  }
}

function selectSymptom(sym, fly = true) {
  clearIsolation();
  clearHighlights();
  clearNeuroOverlay();
  state.activeSymptom = sym;
  state.selected = { type: 'symptom', symptom: sym };

  document.querySelectorAll('.sym-card').forEach((el) => {
    el.classList.toggle('active', el.dataset.symId === sym.id);
  });

  // Ensure muscles & acupoints & relevant meridians are visible
  document.getElementById('chk-muscle').checked = true;
  syncMuscleVisibility();
  state.showPoints = true;
  document.getElementById('chk-points').checked = true;
  for (const pid of sym.points) {
    const pt = pointById.get(pid);
    if (pt) state.visibleMeridians.add(pt.meridian);
  }
  syncMeridianCheckboxes();
  updateMeridianVisibility();

  // Highlight related tight muscles across all 3 depth layers
  const auxSlotUsed = {};
  (sym.muscles || []).slice(0, 4).forEach((mName, idx) => {
    const entry = findMuscleEntry(mName);
    if (!entry) return;
    const lyr = layers[entry.layerKey];
    if (idx === 0) {
      lyr.uniforms.uSelectId.value = entry.id;
    } else {
      const slot = auxSlotUsed[entry.layerKey] || 0;
      if (slot === 0) lyr.uniforms.uAux0.value = entry.id;
      else if (slot === 1) lyr.uniforms.uAux1.value = entry.id;
      else if (slot === 2) lyr.uniforms.uAux2.value = entry.id;
      auxSlotUsed[entry.layerKey] = slot + 1;
    }
  });

  // Show Tung diamonds if this symptom includes Master Tung counterparts
  if (sym.tung && sym.tung.length > 0 && !state.tungMode) {
    tungGroup.visible = true;
    state.tungMode = true;
    document.getElementById('chk-tung-mode').checked = true;
    const pill = document.getElementById('btn-tung-toggle');
    if (pill) {
      pill.textContent = t('btn_tung_on');
      pill.classList.add('pill-tung-on');
    }
    rebuildTungDaomaLines();
  }

  updateAcupointInstances();
  updateTungInstances();
  renderSymptomInspector(sym);
  document.getElementById('btn-clear-selection').classList.remove('hidden');

  if (fly && sym.cam) {
    animateCamera(sym.cam.pos, sym.cam.tgt);
  }
  requestRender();
}

function renderSymptomInspector(sym) {
  const title = isEn() ? sym.en : sym.zh;
  const sub = isEn() ? sym.zh : sym.en;
  const region = isEn() ? sym.region_en : sym.region_zh;
  const summary = isEn() ? sym.summary_en : sym.summary_zh;
  const disclaimer = isEn() ? symptomData.disclaimer_en : symptomData.disclaimer_zh;

  let html = `
    <div class="insp-header">
      <div class="insp-badges">
        <span class="tag tag-pink">${t('insp_sym_badge')}</span>
        <span class="tag">${region}</span>
      </div>
      <div class="insp-title">${sym.icon} ${title}</div>
      <div class="insp-sub">${sub}</div>
      <div class="insp-actions">
        <button class="act-btn primary" id="btn-sym-neuro">${t('insp_sym_open_neuro')}</button>
        <button class="act-btn" id="btn-sym-clear">${t('insp_sym_clear')}</button>
      </div>
    </div>
    <div class="insp-box female-box">
      <p>${summary}</p>
      <p class="neuro-caveat">${disclaimer}</p>
    </div>
  `;

  if (sym.muscles && sym.muscles.length > 0) {
    html += `<div class="insp-box"><h4>${t('insp_sym_muscles')}</h4><div class="struct-list">`;
    for (const mName of sym.muscles) {
      const mBase = stripSide(mName);
      const mMeta = twDict.muscles[mBase];
      const mZh = mMeta?.zh || mBase;
      const depthTxt = mMeta?.depth ? `・${getDepthLabel(mMeta.depth)}` : '';
      html += `
        <button class="struct-btn" data-jump-muscle="${encodeURIComponent(mName)}">
          <div>
            <span class="s-name">${isEn() ? mBase : mZh} (${getSideLabel(mName)})</span>
            <span class="s-en">${isEn() ? mZh : mBase}${depthTxt}</span>
          </div>
          <span class="s-dist">💪</span>
        </button>
      `;
    }
    html += `</div></div>`;
  }

  if (sym.points && sym.points.length > 0) {
    html += `<div class="insp-box"><h4>${t('insp_sym_points')}</h4><div class="struct-list">`;
    for (const pid of sym.points) {
      const pt = pointById.get(pid);
      if (!pt) continue;
      const mTw = twDict.meridians[pt.meridian];
      const hasEv = Boolean(neuroData?.evidence?.[pt.code]);
      html += `
        <button class="struct-btn" data-jump-point="${pt.id}">
          <div>
            <span class="s-name">${pointDisplayName(pt.code, pt.name_zh)} (${pt.code})${hasEv ? ' 🧠' : ''}</span>
            <span class="s-en" style="color:${mTw?.color || '#94a3b8'}">${meridianLabel(pt.meridian)} ・ ${getSideCodeLabel(pt.side)}</span>
          </div>
          <span class="s-dist">${t('insp_key_point')}</span>
        </button>
      `;
    }
    html += `</div></div>`;
  }

  if (sym.tung && sym.tung.length > 0) {
    html += `<div class="insp-box tung-box"><h4>${t('insp_sym_tung')}</h4><div class="struct-list">`;
    for (const tid of sym.tung) {
      const tp = tungById.get(tid);
      if (!tp) continue;
      html += `
        <button class="struct-btn" data-jump-tung="${tp.id}">
          <div>
            <span class="s-name">☯ ${tungDisplayName(tp)} (${tp.code})</span>
            <span class="s-en">${tungZoneLabel(tp)} ・ ${tungGroupLabel(tp)}</span>
          </div>
          <span class="s-dist">☯</span>
        </button>
      `;
    }
    html += `</div></div>`;
  }

  const box = document.getElementById('inspector-content');
  box.innerHTML = html;
  document.getElementById('inspector-empty').classList.add('hidden');
  box.classList.remove('hidden');
  openMobileSheet();
  closeMobileDrawer();

  box.querySelector('#btn-sym-clear')?.addEventListener('click', clearSelection);
  box.querySelector('#btn-sym-neuro')?.addEventListener('click', () => {
    const firstEvPt = sym.points.map((id) => pointById.get(id)).find((p) => p && neuroData?.evidence?.[p.code]);
    setNeuroMode(true);
    if (firstEvPt) selectPoint(firstEvPt, true);
  });
  box.querySelectorAll('[data-jump-muscle]').forEach((btn) => {
    const mName = decodeURIComponent(btn.dataset.jumpMuscle);
    btn.addEventListener('mouseenter', () => {
      const entry = findMuscleEntry(mName);
      if (entry) setHoverHighlight({ type: 'muscle', layerKey: entry.layerKey, part: entry.part });
    });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => {
      const entry = findMuscleEntry(mName);
      if (entry) selectAnatomy(entry.layerKey, entry.part, true);
    });
  });
  box.querySelectorAll('[data-jump-point]').forEach((btn) => {
    const pt = pointById.get(btn.dataset.jumpPoint);
    btn.addEventListener('mouseenter', () => { if (pt) setHoverHighlight({ type: 'point', point: pt }); });
    btn.addEventListener('mouseleave', () => setHoverHighlight(null));
    btn.addEventListener('click', () => { if (pt) selectPoint(pt, true); });
  });
  box.querySelectorAll('[data-jump-tung]').forEach((btn) => {
    const tp = tungById.get(btn.dataset.jumpTung);
    btn.addEventListener('click', () => { if (tp) selectTungPoint(tp, true); });
  });
}

function buildLeftPanels() {
  renderSymptomList();
  // 14 Meridians grouped
  const merList = document.getElementById('meridian-list');
  const groups = ['手三陰', '手三陽', '足三陽', '足三陰', '任督二脈'];
  merList.innerHTML = '';
  for (const grp of groups) {
    const firstInGrp = Object.values(twDict.meridians).find((m) => m.group === grp);
    const h = document.createElement('div');
    h.className = 'mer-group-title';
    h.textContent = isEn() ? (firstInGrp?.group_en || grp) : grp;
    merList.appendChild(h);

    for (const [code, info] of Object.entries(twDict.meridians)) {
      if (info.group !== grp) continue;
      const checked = state.visibleMeridians.has(code) ? 'checked' : '';
      const row = document.createElement('div');
      row.className = 'mer-item';
      row.innerHTML = `
        <label>
          <input type="checkbox" data-mer="${code}" ${checked} />
          <span class="dot" style="background:${info.color}"></span>
          <div>
            <span class="mer-name">${meridianLabel(code)}</span>
            <span class="mer-meta">${code} ・ ${info.count} ${t('mer_pts_suffix')} ・ ${meridianClockLabel(code)}</span>
          </div>
        </label>
        <button class="only-btn" data-only="${code}">${t('mer_only')}</button>
      `;
      row.querySelector('input').addEventListener('change', (e) => {
        if (e.target.checked) state.visibleMeridians.add(code);
        else state.visibleMeridians.delete(code);
        updateMeridianVisibility();
        updateAcupointInstances();
      });
      row.querySelector('[data-only]').addEventListener('click', () => isolateMeridian(code));
      merList.appendChild(row);
    }
  }

  // Beginner & Neuroscience Evidence list + Neuro Quick Banner Chips
  renderBeginnerList(state.onlyNeuroBeginner);

  const quickChipsEl = document.getElementById('neuro-quick-chips');
  if (quickChipsEl && neuroData) {
    const featured = ['ST36', 'ST25', 'LI4', 'PC6', 'LR3', 'SP6', 'GB34', 'BL15', 'BL23', 'GV20'];
    quickChipsEl.innerHTML = '';
    for (const code of featured) {
      const pInfo = twDict.points[code];
      const ev = neuroData.evidence[code];
      if (!pInfo || !ev) continue;
      const chip = document.createElement('button');
      chip.className = 'neuro-chip';
      chip.textContent = `${ev.level === 'strong' ? '🟣' : '🔵'} ${pointDisplayName(code)} ${code}`;
      chip.addEventListener('click', () => {
        const pt = pointById.get(`${code}_L`) || pointById.get(`${code}_M`);
        if (pt) selectPoint(pt, true);
      });
      quickChipsEl.appendChild(chip);
    }
    const allChip = document.createElement('button');
    allChip.className = 'neuro-chip list-chip';
    allChip.textContent = t('neuro_all_27');
    allChip.addEventListener('click', () => {
      document.querySelector('[data-tab="beginner"]')?.click();
      renderBeginnerList(true);
      if (isMobileViewport()) openMobileDrawer();
      else document.getElementById('left-panel')?.classList.remove('collapsed');
    });
    quickChipsEl.appendChild(allChip);
  }

  const tungChipsEl = document.getElementById('tung-quick-chips');
  if (tungChipsEl && tungData) {
    const featuredTung = [
      { code: '11.27-3', label: '五虎一～五' },
      { code: '22.05', label: '靈骨＋大白' },
      { code: '22.01', label: '重子＋重仙' },
      { code: '22.06', label: '中白＋下白' },
      { code: '11.24', label: '婦科／還巢' },
      { code: '33.01', label: '其門三穴' },
      { code: '33.11', label: '肝門／心門' },
      { code: '66.04', label: '火主＋火硬' },
      { code: '77.01', label: '正筋＋正宗' },
      { code: '77.08', label: '四花上中下' },
      { code: '77.17', label: '下三皇' },
      { code: '88.01', label: '通關三穴' },
      { code: '88.09', label: '通腎三穴' },
      { code: '88.12', label: '上三黃' },
      { code: '1010.08', label: '鎮靜' },
    ];
    tungChipsEl.innerHTML = '';
    for (const item of featuredTung) {
      const chip = document.createElement('button');
      chip.className = 'tung-chip';
      chip.textContent = isEn() ? (TUNG_CHIPS_EN[item.code] || item.label) : item.label;
      chip.addEventListener('click', () => {
        const tp = tungById.get(`T${item.code}_L`) || tungById.get(`T${item.code}_M`);
        if (tp) selectTungPoint(tp, true);
      });
      tungChipsEl.appendChild(chip);
    }
  }

  // 27 B-cun Rulers
  const rulerList = document.getElementById('ruler-list');
  rulerList.innerHTML = '';
  const getRulerReg = (r) => isEn()
    ? (r.region ? r.region.replace(/\b\w/g, (c) => c.toUpperCase()) : r.region_zh)
    : (twDict.rulers[r.id]?.region || r.region_zh);
  const regions = [...new Set(rulersRaw.rulers.map(getRulerReg))];
  for (const reg of regions) {
    const h = document.createElement('div');
    h.className = 'mer-group-title';
    h.textContent = reg;
    rulerList.appendChild(h);

    for (const r of rulersRaw.rulers) {
      const rTw = twDict.rulers[r.id];
      if (getRulerReg(r) !== reg) continue;
      const sideSuffix = r.id.endsWith('_L') ? ` (${t('side_L')})` : r.id.endsWith('_R') ? ` (${t('side_R')})` : '';
      const rLabel = isEn() ? (r.label_en || rTw?.label || r.label_zh) : (rTw?.label || r.label_zh);
      const fNote = isEn() ? (rTw?.note_female_en || rTw?.note_female) : rTw?.note_female;
      const checked = state.activeRulers.has(r.id) ? 'checked' : '';
      const div = document.createElement('div');
      div.className = 'ruler-item';
      div.innerHTML = `
        <label>
          <input type="checkbox" data-ruler="${r.id}" ${checked} />
          <span>${rLabel}${sideSuffix}</span>
          <span class="ruler-cun">${r.cun} ${t('cun_unit')}</span>
        </label>
        ${fNote ? `<div class="ruler-note" style="color:#f9a8d4">${fNote}</div>` : ''}
      `;
      div.querySelector('input').addEventListener('change', (e) => {
        if (e.target.checked) state.activeRulers.add(r.id);
        else state.activeRulers.delete(r.id);
        rebuildActiveRulers();
      });
      rulerList.appendChild(div);
    }
  }
}

function renderBeginnerList(onlyNeuro = false) {
  state.onlyNeuroBeginner = onlyNeuro;
  document.getElementById('btn-beg-all')?.classList.toggle('active-filter', !onlyNeuro);
  document.getElementById('btn-beg-neuro')?.classList.toggle('active-filter', onlyNeuro);
  const begList = document.getElementById('beginner-list');
  if (!begList) return;
  begList.innerHTML = '';

  const entries = Object.entries(twDict.points).filter(([code, info]) => {
    const hasEv = Boolean(neuroData?.evidence?.[code]);
    if (onlyNeuro) return hasEv;
    return Boolean(info.tip) || hasEv;
  });
  // Sort strong evidence first when viewing onlyNeuro
  if (onlyNeuro) {
    entries.sort((a, b) => {
      const la = neuroData.evidence[a[0]]?.level === 'strong' ? 0 : 1;
      const lb = neuroData.evidence[b[0]]?.level === 'strong' ? 0 : 1;
      return la - lb;
    });
  }

  for (const [code, info] of entries) {
    const ev = neuroData?.evidence?.[code];
    const btn = document.createElement('button');
    btn.className = 'beg-btn';
    const neuroBadge = ev
      ? `<span class="beg-neuro-tag ${ev.level}">${ev.level === 'strong' ? t('beg_badge_strong') : t('beg_badge_mod')}</span>`
      : '';
    const tagTxt = isEn() ? (info.tag_en || info.tag || (ev ? ev.segment : '')) : (info.tag || (ev ? ev.segment : ''));
    btn.innerHTML = `
      <div class="beg-top">
        <span class="beg-name">${pointDisplayName(code, info.zh)}</span>
        <span class="beg-code">${code}</span>
      </div>
      <div class="beg-tag">${tagTxt}</div>
      ${neuroBadge}
    `;
    btn.addEventListener('click', () => {
      const pt = pointById.get(`${code}_L`) || pointById.get(`${code}_M`);
      if (pt) selectPoint(pt, true);
    });
    begList.appendChild(btn);
  }
}

function syncMeridianCheckboxes() {
  document.querySelectorAll('#meridian-list input[data-mer]').forEach((cb) => {
    cb.checked = state.visibleMeridians.has(cb.dataset.mer);
  });
}

function isolateMeridian(code) {
  state.showMeridians = true;
  state.showPoints = true;
  document.getElementById('chk-meridians').checked = true;
  document.getElementById('chk-points').checked = true;
  state.visibleMeridians.clear();
  state.visibleMeridians.add(code);
  syncMeridianCheckboxes();
  updateMeridianVisibility();
  updateAcupointInstances();
}

function setupSearch() {
  const input = document.getElementById('search-input');
  const clearBtn = document.getElementById('search-clear');
  const resultsEl = document.getElementById('search-results');

  const runSearch = () => {
    const q = input.value.trim().toLowerCase();
    clearBtn.classList.toggle('hidden', !q);
    if (!q) {
      resultsEl.classList.add('hidden');
      return;
    }

    const hits = [];

    // 0. Symptoms / Body Regions
    if (symptomData) {
      for (const sym of symptomData.items) {
        if (
          sym.zh.toLowerCase().includes(q) ||
          sym.en.toLowerCase().includes(q) ||
          sym.region_zh.toLowerCase().includes(q) ||
          sym.region_en.toLowerCase().includes(q) ||
          sym.summary_zh.toLowerCase().includes(q)
        ) {
          hits.push({
            type: 'symptom',
            title: `${sym.icon} ${isEn() ? sym.en : sym.zh}`,
            sub: `${isEn() ? sym.region_en : sym.region_zh} ・ ${sym.points.length} ${t('mer_pts_suffix')}`,
            badge: t('badge_symptom'),
            badgeClass: 'badge-symptom',
            action: () => selectSymptom(sym, true),
          });
        }
      }
    }

    // 1. Meridians
    for (const [code, m] of Object.entries(twDict.meridians)) {
      if (
        m.zh.includes(q) ||
        m.short.includes(q) ||
        (m.en && m.en.toLowerCase().includes(q)) ||
        code.toLowerCase() === q
      ) {
        hits.push({
          type: 'meridian',
          title: meridianLabel(code),
          sub: t('search_mer_sub', { code, count: m.count }),
          badge: t('badge_meridian'),
          badgeClass: 'badge-meridian',
          action: () => isolateMeridian(code),
        });
      }
    }

    // 2. Acupoints
    for (const [code, info] of Object.entries(twDict.points)) {
      if (
        info.zh.toLowerCase().includes(q) ||
        code.toLowerCase().includes(q) ||
        info.pinyin.toLowerCase().includes(q)
      ) {
        const hasEv = Boolean(neuroData?.evidence?.[code]);
        hits.push({
          type: 'point',
          title: `${pointDisplayName(code, info.zh)} (${code})${hasEv ? ' 🧠' : ''}`,
          sub: `${meridianLabel(info.meridian)} ・ ${isEn() ? info.zh : info.pinyin}${hasEv ? t('search_neuro_suffix') : ''}`,
          badge: hasEv ? t('badge_neuro_pt') : t('badge_point'),
          badgeClass: 'badge-point',
          action: () => {
            const pt = pointById.get(`${code}_L`) || pointById.get(`${code}_M`);
            if (pt) selectPoint(pt, true);
          },
        });
      }
    }

    // 2b. Master Tung Acupoints
    if (tungData) {
      const seenT = new Set();
      for (const tp of tungData.points) {
        if (seenT.has(tp.code)) continue;
        if (
          tp.zh.toLowerCase().includes(q) ||
          tp.code.toLowerCase().includes(q) ||
          tp.pinyin.toLowerCase().includes(q) ||
          tp.group.toLowerCase().includes(q) ||
          (tp.group_en && tp.group_en.toLowerCase().includes(q))
        ) {
          seenT.add(tp.code);
          hits.push({
            type: 'tung',
            title: `☯ ${tungDisplayName(tp)} (${tp.code})`,
            sub: `${tungZoneLabel(tp)} ・ ${tungGroupLabel(tp)}`,
            badge: t('badge_tung'),
            badgeClass: 'badge-tung-search',
            action: () => {
              const target = tungById.get(`T${tp.code}_L`) || tungById.get(`T${tp.code}_M`);
              if (target) selectTungPoint(target, true);
            },
          });
        }
      }
    }

    // 3. Muscles (across all 3 depth layers + fascia)
    const seenM = new Set();
    for (const lyrKey of MUSCLE_ALL_KEYS) {
      const lyr = layers[lyrKey];
      if (!lyr) continue;
      for (const p of lyr.parts) {
        if (seenM.has(p.base)) continue;
        if (p.zh.toLowerCase().includes(q) || p.base.toLowerCase().includes(q)) {
          seenM.add(p.base);
          const dLbl = p.depth ? `・${getDepthLabel(p.depth)}` : '';
          hits.push({
            type: 'muscle',
            title: partPrimaryName(p),
            sub: `${partSecondaryName(p)} (${getSideLabel(p.name)}${dLbl})`,
            badge: t('badge_muscle'),
            badgeClass: 'badge-muscle',
            action: () => selectAnatomy(lyrKey, p, true),
          });
        }
      }
    }

    // 4. Bones
    const seenB = new Set();
    if (layers.bone) {
      for (const p of layers.bone.parts) {
        if (seenB.has(p.base)) continue;
        if (p.zh.toLowerCase().includes(q) || p.base.toLowerCase().includes(q)) {
          seenB.add(p.base);
          hits.push({
            type: 'bone',
            title: partPrimaryName(p),
            sub: `${partSecondaryName(p)} (${getSideLabel(p.name)})`,
            badge: t('badge_bone'),
            badgeClass: 'badge-bone',
            action: () => selectAnatomy('bone', p, true),
          });
        }
      }
    }

    // 5. Organs (auto-loads organ layer on click!)
    if (organData) {
      const seenO = new Set();
      for (const [base, info] of Object.entries(organData.organs)) {
        if (info.extra) continue;
        if (seenO.has(base)) continue;
        if (info.zh.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
          seenO.add(base);
          const sys = organData.systems[info.sys];
          const sysLabel = isEn() ? (sys?.en || t('badge_organ')) : (sys?.zh || t('badge_organ'));
          hits.push({
            type: 'organ',
            title: isEn() ? base : info.zh,
            sub: `${isEn() ? info.zh : base} ・ ${sysLabel}`,
            badge: t('badge_organ'),
            badgeClass: 'badge-organ',
            action: async () => {
              if (info.sex === 'female' && state.gender !== 'female') setGender('female');
              if (info.sex === 'male' && state.gender !== 'male') setGender('male');
              document.getElementById('chk-organ').checked = true;
              await loadOrganLayer();
              if (info.sex === 'female') await loadFemaleReproLayer();
              document.getElementById('chk-muscle').checked = false;
              syncMuscleVisibility();
              const targetKey = info.sex === 'female'
                ? 'organ_female_repro'
                : info.sex === 'male'
                  ? 'organ_male_repro'
                  : 'organ_core';
              const match = layers[targetKey]?.parts.find((p) => p.base === base);
              if (match) selectAnatomy(targetKey, match, true);
            },
          });
        }
      }
    }

    // 6. Ligaments & Cartilage (auto-loads ligament layer on click!)
    if (ligamentData) {
      const seenL = new Set();
      for (const [base, info] of Object.entries(ligamentData.structures)) {
        if (seenL.has(base)) continue;
        if (info.zh.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
          seenL.add(base);
          const catObj = ligamentData.categories[info.cat];
          const catLabel = isEn() ? (catObj?.en || t('badge_ligament')) : (catObj?.zh || t('badge_ligament'));
          hits.push({
            type: 'ligament',
            title: isEn() ? base : info.zh,
            sub: `${isEn() ? info.zh : base} ・ ${catLabel}`,
            badge: catLabel,
            badgeClass: 'badge-ligament',
            action: async () => {
              document.getElementById('chk-ligament').checked = true;
              if (info.capsule) {
                state.showLigamentCapsule = true;
                document.getElementById('chk-show-ligament-capsule').checked = true;
              }
              await loadLigamentLayer();
              document.getElementById('chk-muscle').checked = false;
              syncMuscleVisibility();
              const targetKey = info.capsule ? 'ligament_capsule' : 'ligament_core';
              const match = layers[targetKey]?.parts.find((p) => p.base === base);
              if (match) selectAnatomy(targetKey, match, true);
            },
          });
        }
      }
    }

    // 7. Vessels (auto-loads vessel layer on click!)
    if (vesselData) {
      const seenV = new Set();
      for (const [base, info] of Object.entries(vesselData.structures)) {
        if (seenV.has(base)) continue;
        if (info.zh.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
          seenV.add(base);
          const catObj = vesselData.categories[info.cat];
          const catLabel = isEn() ? (catObj?.en || t('badge_vessel')) : (catObj?.zh || t('badge_vessel'));
          hits.push({
            type: 'vessel',
            title: isEn() ? base : info.zh,
            sub: `${isEn() ? info.zh : base} ・ ${catLabel}`,
            badge: catLabel,
            badgeClass: 'badge-vessel',
            action: async () => {
              document.getElementById('chk-vessel').checked = true;
              await loadVesselLayer();
              document.getElementById('chk-muscle').checked = false;
              syncMuscleVisibility();
              const targetKey = info.vein ? 'vessel_vein' : 'vessel_artery';
              const match = layers[targetKey]?.parts.find((p) => p.base === base);
              if (match) selectAnatomy(targetKey, match, true);
            },
          });
        }
      }
    }

    // 8. Nerves & Brain (auto-loads nerve layer on click!)
    if (nerveData) {
      const seenN = new Set();
      for (const [base, info] of Object.entries(nerveData.structures)) {
        if (seenN.has(base)) continue;
        if (info.zh.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
          seenN.add(base);
          const catObj = nerveData.categories[info.cat];
          const catLabel = isEn() ? (catObj?.en || t('badge_nerve')) : (catObj?.zh || t('badge_nerve'));
          hits.push({
            type: 'nerve',
            title: isEn() ? base : info.zh,
            sub: `${isEn() ? info.zh : base} ・ ${catLabel}`,
            badge: catLabel,
            badgeClass: 'badge-nerve',
            action: async () => {
              document.getElementById('chk-nerve').checked = true;
              await loadNerveLayer();
              document.getElementById('chk-muscle').checked = false;
              syncMuscleVisibility();
              const targetKey = info.cns ? 'nerve_cns' : 'nerve_pns';
              const match = layers[targetKey]?.parts.find((p) => p.base === base);
              if (match) selectAnatomy(targetKey, match, true);
            },
          });
        }
      }
    }

    const top = hits.slice(0, 28);
    if (top.length === 0) {
      resultsEl.innerHTML = `<div class="search-item"><span class="search-item-sub">${t('search_empty', { q: input.value })}</span></div>`;
    } else {
      resultsEl.innerHTML = '';
      for (const item of top) {
        const div = document.createElement('div');
        div.className = 'search-item';
        div.innerHTML = `
          <div class="search-item-main">
            <span class="search-item-title">${item.title}</span>
            <span class="search-item-sub">${item.sub}</span>
          </div>
          <span class="search-badge ${item.badgeClass}">${item.badge}</span>
        `;
        div.addEventListener('click', () => {
          item.action();
          resultsEl.classList.add('hidden');
        });
        resultsEl.appendChild(div);
      }
    }
    resultsEl.classList.remove('hidden');
  };

  input.addEventListener('input', runSearch);
  input.addEventListener('focus', () => { if (input.value.trim()) runSearch(); });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    clearBtn.classList.add('hidden');
    resultsEl.classList.add('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-box')) resultsEl.classList.add('hidden');
  });
}

// ============================================================================
// 11. Pointer Hover Tooltip & Click Interaction
// ============================================================================
const tooltipEl = document.getElementById('hover-tooltip');
const pinEl = document.getElementById('selected-pin');

function hideTooltip() {
  tooltipEl.classList.add('hidden');
}

function showTooltip(hit, clientX, clientY) {
  const rect = container.getBoundingClientRect();
  let main = '', sub = '';
  if (hit.type === 'tung') {
    main = `☯ ${tungDisplayName(hit.point)} (${hit.point.code})`;
    sub = `${tungZoneLabel(hit.point)} ・ ${tungGroupLabel(hit.point)}`;
  } else if (hit.type === 'point') {
    main = `${pointDisplayName(hit.point.code, hit.point.name_zh)} (${hit.point.code})`;
    sub = `${meridianLabel(hit.point.meridian)} ・ ${getSideCodeLabel(hit.point.side)}`;
  } else if (hit.type === 'muscle') {
    const dLbl = hit.part.depth ? ` ・ ${getDepthLabel(hit.part.depth)}` : '';
    main = `💪 ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = `${partSecondaryName(hit.part)}${dLbl}`;
  } else if (hit.type === 'organ') {
    const sys = organData?.systems?.[hit.part.sys];
    const sysLbl = isEn() ? (sys?.en || t('badge_organ')) : (sys?.zh || t('badge_organ'));
    main = `🫀 ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = `${partSecondaryName(hit.part)} ・ ${sysLbl}`;
  } else if (hit.type === 'ligament') {
    const cat = ligamentData?.categories?.[hit.part.cat];
    const catLbl = isEn() ? (cat?.en || t('badge_ligament')) : (cat?.zh || t('badge_ligament'));
    main = `🔗 ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = `${partSecondaryName(hit.part)} ・ ${catLbl}`;
  } else if (hit.type === 'vessel') {
    const cat = vesselData?.categories?.[hit.part.cat];
    const catLbl = isEn() ? (cat?.en || t('badge_vessel')) : (cat?.zh || t('badge_vessel'));
    main = `🩸 ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = `${partSecondaryName(hit.part)} ・ ${catLbl}`;
  } else if (hit.type === 'nerve') {
    const cat = nerveData?.categories?.[hit.part.cat];
    const catLbl = isEn() ? (cat?.en || t('badge_nerve')) : (cat?.zh || t('badge_nerve'));
    main = `⚡ ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = `${partSecondaryName(hit.part)} ・ ${catLbl}`;
  } else if (hit.type === 'bone') {
    main = `🦴 ${partPrimaryName(hit.part)} (${getSideLabel(hit.part.name)})`;
    sub = partSecondaryName(hit.part);
  }
  tooltipEl.innerHTML = `<strong>${main}</strong><span class="tt-sub">${sub}</span>`;
  tooltipEl.style.left = `${Math.min(rect.width - 220, clientX - rect.left + 14)}px`;
  tooltipEl.style.top = `${Math.max(10, clientY - rect.top - 12)}px`;
  tooltipEl.classList.remove('hidden');
}

let pointerDownPos = null;
let hoverTimer = null;

renderer.domElement.addEventListener('pointerdown', (e) => {
  pointerDownPos = { x: e.clientX, y: e.clientY };
});

renderer.domElement.addEventListener('pointerup', (e) => {
  if (!pointerDownPos) return;
  const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
  pointerDownPos = null;
  const maxTapMove = e.pointerType === 'touch' ? 12 : 5;
  if (dist > maxTapMove) return; // Was a drag, not a tap/click

  const hit = pickAtPointer(e.clientX, e.clientY);
  if (!hit) return;
  if (hit.type === 'tung') {
    selectTungPoint(hit.point, false);
  } else if (hit.type === 'point') {
    selectPoint(hit.point, false);
  } else {
    selectAnatomy(hit.layerKey, hit.part, false);
  }
});

renderer.domElement.addEventListener('pointermove', (e) => {
  if (state.isDragging || e.pointerType === 'touch') return;
  const cx = e.clientX;
  const cy = e.clientY;
  if (hoverTimer) clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (state.isDragging) return;
    const hit = pickAtPointer(cx, cy);
    setHoverHighlight(hit);
    if (hit) {
      renderer.domElement.style.cursor = 'pointer';
      showTooltip(hit, cx, cy);
    } else {
      renderer.domElement.style.cursor = 'grab';
      hideTooltip();
    }
  }, 30);
});

renderer.domElement.addEventListener('pointerleave', () => {
  if (hoverTimer) clearTimeout(hoverTimer);
  hideTooltip();
  setHoverHighlight(null);
});

function updateSelectedPin() {
  if (!state.showLabels || !state.selected) {
    pinEl.classList.add('hidden');
    return;
  }
  let pos3 = null;
  let text = '';
  if (state.selected.type === 'symptom') {
    pinEl.classList.add('hidden');
    return;
  } else if (state.selected.type === 'tung') {
    const tp = state.selected.point;
    pos3 = warpFemaleJS(tp.pos[0], tp.pos[1], tp.pos[2], state.femaleT, false);
    text = `☯ ${tungDisplayName(tp)} (${tp.code})`;
  } else if (state.selected.type === 'point') {
    const p = state.selected.point;
    pos3 = warpFemaleJS(p.pos[0], p.pos[1], p.pos[2], state.femaleT, false);
    text = `${pointDisplayName(p.code, p.name_zh)} (${p.code})`;
  } else {
    const centers = state.selected.type === 'bone'
      ? proxData.bone_centers
      : state.selected.type === 'organ'
        ? (organData?.centers || {})
        : state.selected.type === 'ligament'
          ? (ligamentData?.centers || {})
          : state.selected.type === 'vessel'
            ? (vesselData?.centers || {})
            : state.selected.type === 'nerve'
              ? (nerveData?.centers || {})
              : proxData.muscle_centers;
    const c = centers[state.selected.part.name];
    if (c) pos3 = warpFemaleJS(c[0], c[1], c[2], state.femaleT, false);
    text = `${partPrimaryName(state.selected.part)} (${getSideLabel(state.selected.part.name)})`;
  }
  if (!pos3) {
    pinEl.classList.add('hidden');
    return;
  }
  projVec.set(pos3[0], pos3[1], pos3[2]).project(camera);
  if (projVec.z < -1 || projVec.z > 1) {
    pinEl.classList.add('hidden');
    return;
  }
  const w = container.clientWidth;
  const h = container.clientHeight;
  pinEl.textContent = text;
  pinEl.style.left = `${(projVec.x * 0.5 + 0.5) * w}px`;
  pinEl.style.top = `${(-projVec.y * 0.5 + 0.5) * h}px`;
  pinEl.classList.remove('hidden');
}

// ============================================================================
// 12. Wire All Controls & Gender Switch
// ============================================================================
function setLanguage(lang) {
  state.lang = lang === 'en' ? 'en' : 'zh';
  try { localStorage.setItem('acu361_lang', state.lang); } catch (_) {}
  document.getElementById('btn-lang-zh')?.classList.toggle('active', state.lang === 'zh');
  document.getElementById('btn-lang-en')?.classList.toggle('active', state.lang === 'en');
  applyStaticI18n(state.lang);

  // Sync dynamic labels & mode pills
  const neuroPill = document.getElementById('btn-neuro-toggle');
  if (neuroPill) neuroPill.textContent = state.neuroMode ? t('btn_neuro_on') : t('btn_neuro_off');
  const tungPill = document.getElementById('btn-tung-toggle');
  if (tungPill) tungPill.textContent = state.tungMode ? t('btn_tung_on') : t('btn_tung_off');
  const clipPill = document.getElementById('btn-clip-toggle');
  if (clipPill) clipPill.textContent = state.clipAxis !== 'off' ? t('btn_clip_on') : t('btn_clip_off');

  refreshAllLayerStatuses();
  syncMuscleVisibility();
  updatePerfBadge();
  if (twDict && rulersRaw) buildLeftPanels();

  if (state.selected) {
    if (state.selected.type === 'point') {
      if (state.neuroMode) buildNeuroOverlayForPoint(state.selected.point);
      renderPointInspector(state.selected.point);
    } else if (state.selected.type === 'tung') {
      renderTungInspector(state.selected.point);
    } else if (state.selected.type === 'symptom') {
      renderSymptomInspector(state.selected.symptom);
    } else {
      renderAnatomyInspector(state.selected.layerKey, state.selected.part);
    }
    updateSelectedPin();
  }
  requestRender();
}

function setGender(gender) {
  state.gender = gender;
  state.femaleTarget = gender === 'female' ? 1.0 : 0.0;
  document.getElementById('btn-gender-male').classList.toggle('active', gender === 'male');
  document.getElementById('btn-gender-female').classList.toggle('active', gender === 'female');
  document.getElementById('female-banner').classList.toggle('hidden', gender !== 'female');

  // Auto-enable female chest guides in female mode
  state.showFemaleGuides = gender === 'female';
  document.getElementById('chk-female-guides').checked = state.showFemaleGuides;
  femaleGuideGroup.visible = state.showFemaleGuides;

  // Swap sex-specific reproductive organs cleanly whenever Organs layer is active
  if (document.getElementById('chk-organ')?.checked) {
    if (gender === 'female' && !layers.organ_female_repro) {
      loadFemaleReproLayer();
    } else {
      syncOrganVisibility();
    }
  }
  // Clear selection if user switched gender away from a sex-specific organ
  if (
    (gender === 'female' && state.selected?.layerKey === 'organ_male_repro') ||
    (gender === 'male' && state.selected?.layerKey === 'organ_female_repro')
  ) {
    clearSelection();
  }

  // Refresh inspector if an acupoint is currently selected (shows female notes prominently!)
  if (state.selected?.type === 'point') {
    renderPointInspector(state.selected.point);
  }
  requestRender();
}

function wireUIEvents() {
  // Left panel collapse (desktop) / slide-over drawer (mobile)
  document.getElementById('btn-toggle-left').addEventListener('click', () => {
    if (isMobileViewport()) {
      const lp = document.getElementById('left-panel');
      if (lp.classList.contains('mobile-open')) closeMobileDrawer();
      else openMobileDrawer();
    } else {
      document.getElementById('left-panel').classList.toggle('collapsed');
      setTimeout(onResize, 220);
    }
  });
  document.getElementById('btn-close-left').addEventListener('click', closeMobileDrawer);
  document.getElementById('drawer-backdrop').addEventListener('click', closeMobileDrawer);
  document.getElementById('btn-close-right').addEventListener('click', closeMobileSheet);

  // Detect LINE in-app browser and show gentle hint
  if (/Line\//i.test(navigator.userAgent)) {
    document.getElementById('line-banner')?.classList.remove('hidden');
  }
  document.getElementById('btn-close-line-banner')?.addEventListener('click', () => {
    document.getElementById('line-banner')?.classList.add('hidden');
  });

  // Language switch
  document.getElementById('btn-lang-zh')?.addEventListener('click', () => setLanguage('zh'));
  document.getElementById('btn-lang-en')?.addEventListener('click', () => setLanguage('en'));

  // Gender switch
  document.getElementById('btn-gender-male').addEventListener('click', () => setGender('male'));
  document.getElementById('btn-gender-female').addEventListener('click', () => setGender('female'));

  // Beginner / Evidence filter buttons
  document.getElementById('btn-beg-all')?.addEventListener('click', () => renderBeginnerList(false));
  document.getElementById('btn-beg-neuro')?.addEventListener('click', () => renderBeginnerList(true));

  // Camera presets
  document.querySelectorAll('.cam-presets .chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.cam === 'hand') {
        const [hx, hy, hz] = warpFemaleJS(305, 795, 45, state.femaleT, false);
        animateCamera([hx + 160, hy + 40, hz + 340], [hx, hy, hz]);
        return;
      }
      const p = CAM_PRESETS[btn.dataset.cam];
      if (p) animateCamera(p.pos, p.tgt);
    });
  });

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // Skin controls
  document.getElementById('chk-skin').addEventListener('change', (e) => {
    if (skinMesh) skinMesh.visible = e.target.checked;
    requestRender();
  });
  document.getElementById('skin-opacity').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.skinOpacity = val / 100;
    document.getElementById('skin-opacity-val').textContent = `${val}%`;
    if (skinMesh) {
      skinMesh.material.opacity = state.skinOpacity;
      skinMesh.material.depthWrite = state.skinOpacity > 0.92;
      skinMesh.visible = val > 0 && document.getElementById('chk-skin').checked;
    }
    requestRender();
  });
  document.getElementById('arm-spread').addEventListener('input', (e) => {
    const deg = Number(e.target.value);
    state.armRad = (deg * Math.PI) / 180;
    sharedArmUniform.value = state.armRad;
    document.getElementById('arm-spread-val').textContent = `${deg}°`;
    updateAcupointInstances();
    updateTungInstances();
    if (state.tungMode) rebuildTungDaomaLines();
    if (state.activeRulers.size > 0) rebuildActiveRulers();
    if (state.neuroMode && state.selected?.type === 'point') {
      buildNeuroOverlayForPoint(state.selected.point);
    }
    requestRender();
  });

  // Muscle master + 3 depth layer toggles + fascia
  document.getElementById('chk-muscle').addEventListener('change', syncMuscleVisibility);
  for (const d of [1, 2, 3]) {
    document.getElementById(`chk-muscle-l${d}`).addEventListener('change', (e) => {
      state.muscleDepth[d] = e.target.checked;
      if (e.target.checked) document.getElementById('chk-muscle').checked = true;
      syncMuscleVisibility();
    });
  }
  document.getElementById('chk-show-fascia').addEventListener('change', (e) => {
    state.muscleDepth.fascia = e.target.checked;
    if (e.target.checked) document.getElementById('chk-muscle').checked = true;
    syncMuscleVisibility();
  });
  document.querySelectorAll('.depth-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyMuscleDepthPreset(btn.dataset.depthPreset));
  });

  // Bone toggle
  document.getElementById('chk-bone').addEventListener('change', (e) => {
    if (layers.bone) layers.bone.mesh.visible = e.target.checked;
    updatePerfBadge();
    requestRender();
  });

  // Organ layer + covering membrane toggle
  document.getElementById('chk-organ').addEventListener('change', (e) => {
    if (e.target.checked) {
      loadOrganLayer();
    } else {
      syncOrganVisibility();
    }
  });
  document.getElementById('chk-show-organ-extra').addEventListener('change', (e) => {
    state.showOrganExtra = e.target.checked;
    if (e.target.checked && !layers.organ_core) {
      document.getElementById('chk-organ').checked = true;
      loadOrganLayer();
    } else {
      syncOrganVisibility();
    }
  });

  // Ligament & Cartilage layer + joint capsule toggle
  document.getElementById('chk-ligament').addEventListener('change', (e) => {
    if (e.target.checked) {
      loadLigamentLayer();
    } else {
      syncLigamentVisibility();
    }
  });
  document.getElementById('chk-show-ligament-capsule').addEventListener('change', (e) => {
    state.showLigamentCapsule = e.target.checked;
    if (e.target.checked && !layers.ligament_core) {
      document.getElementById('chk-ligament').checked = true;
      loadLigamentLayer();
    } else {
      syncLigamentVisibility();
    }
  });

  // Vessel master + artery/vein toggles
  document.getElementById('chk-vessel').addEventListener('change', (e) => {
    if (e.target.checked) loadVesselLayer();
    else syncVesselVisibility();
  });
  document.getElementById('chk-vessel-artery').addEventListener('change', (e) => {
    state.showVesselArtery = e.target.checked;
    if (e.target.checked && !layers.vessel_artery) {
      document.getElementById('chk-vessel').checked = true;
      loadVesselLayer();
    } else syncVesselVisibility();
  });
  document.getElementById('chk-vessel-vein').addEventListener('change', (e) => {
    state.showVesselVein = e.target.checked;
    if (e.target.checked && !layers.vessel_vein) {
      document.getElementById('chk-vessel').checked = true;
      loadVesselLayer();
    } else syncVesselVisibility();
  });

  // Nerve master + PNS/CNS toggles
  document.getElementById('chk-nerve').addEventListener('change', (e) => {
    if (e.target.checked) loadNerveLayer();
    else syncNerveVisibility();
  });
  document.getElementById('chk-nerve-pns').addEventListener('change', (e) => {
    state.showNervePns = e.target.checked;
    if (e.target.checked && !layers.nerve_pns) {
      document.getElementById('chk-nerve').checked = true;
      loadNerveLayer();
    } else syncNerveVisibility();
  });
  document.getElementById('chk-nerve-cns').addEventListener('change', (e) => {
    state.showNerveCns = e.target.checked;
    if (e.target.checked && !layers.nerve_cns) {
      document.getElementById('chk-nerve').checked = true;
      loadNerveLayer();
    } else syncNerveVisibility();
  });

  // 3D Cross-Section Clipping controls
  document.querySelectorAll('.clip-btn').forEach((btn) => {
    btn.addEventListener('click', () => setClipState(btn.dataset.clipAxis));
  });
  document.getElementById('clip-pos')?.addEventListener('input', (e) => {
    setClipState(state.clipAxis, Number(e.target.value));
  });
  document.getElementById('btn-clip-flip')?.addEventListener('click', () => {
    setClipState(state.clipAxis, state.clipPos, !state.clipFlip);
  });
  document.getElementById('btn-clip-toggle')?.addEventListener('click', () => {
    if (state.clipAxis === 'off') setClipState('y', 1140, false);
    else setClipState('off');
  });

  // Overlay toggles
  document.getElementById('chk-points').addEventListener('change', (e) => {
    state.showPoints = e.target.checked;
    updateAcupointInstances();
  });
  document.getElementById('chk-meridians').addEventListener('change', (e) => {
    state.showMeridians = e.target.checked;
    updateMeridianVisibility();
  });
  document.getElementById('chk-side-both').addEventListener('change', (e) => {
    state.showBothSides = e.target.checked;
    updateMeridianVisibility();
    updateAcupointInstances();
    updateTungInstances();
    rebuildTungDaomaLines();
    rebuildActiveRulers();
  });
  document.getElementById('chk-female-guides').addEventListener('change', (e) => {
    state.showFemaleGuides = e.target.checked;
    femaleGuideGroup.visible = state.showFemaleGuides;
    requestRender();
  });
  document.getElementById('chk-neuro-mode').addEventListener('change', (e) => {
    setNeuroMode(e.target.checked);
  });
  document.getElementById('chk-tung-mode').addEventListener('change', (e) => {
    setTungMode(e.target.checked);
  });
  document.getElementById('chk-tung-only').addEventListener('change', (e) => {
    state.tungOnly = e.target.checked;
    state.showPoints = !state.tungOnly;
    state.showMeridians = !state.tungOnly;
    document.getElementById('chk-points').checked = state.showPoints;
    document.getElementById('chk-meridians').checked = state.showMeridians;
    updateMeridianVisibility();
    updateAcupointInstances();
  });
  document.getElementById('chk-labels').addEventListener('change', (e) => {
    state.showLabels = e.target.checked;
    updateSelectedPin();
  });

  // Meridian quick buttons
  document.getElementById('btn-mer-all').addEventListener('click', () => {
    Object.keys(twDict.meridians).forEach((k) => state.visibleMeridians.add(k));
    syncMeridianCheckboxes();
    updateMeridianVisibility();
    updateAcupointInstances();
  });
  document.getElementById('btn-mer-none').addEventListener('click', () => {
    state.visibleMeridians.clear();
    syncMeridianCheckboxes();
    updateMeridianVisibility();
    updateAcupointInstances();
  });
  document.getElementById('btn-mer-rendu').addEventListener('click', () => {
    state.visibleMeridians = new Set(['GV', 'CV']);
    syncMeridianCheckboxes();
    updateMeridianVisibility();
    updateAcupointInstances();
  });

  // Rulers clear
  document.getElementById('btn-rulers-clear').addEventListener('click', () => {
    state.activeRulers.clear();
    document.querySelectorAll('#ruler-list input[type="checkbox"]').forEach((c) => (c.checked = false));
    rebuildActiveRulers();
  });

  // Bottom Quick Modes
  document.getElementById('btn-clear-selection').addEventListener('click', clearSelection);
  document.getElementById('btn-restore-hidden').addEventListener('click', restoreAllHiddenParts);
  document.getElementById('btn-neuro-toggle').addEventListener('click', () => setNeuroMode(!state.neuroMode));
  document.getElementById('btn-tung-toggle').addEventListener('click', () => setTungMode(!state.tungMode));
  document.getElementById('btn-peel-cycle').addEventListener('click', () => {
    if (state.muscleDepth[1]) applyMuscleDepthPreset('peel1');
    else if (state.muscleDepth[2]) applyMuscleDepthPreset('deep');
    else applyMuscleDepthPreset('all');
  });
  document.getElementById('btn-xray-toggle').addEventListener('click', () => {
    document.getElementById('chk-skin').checked = true;
    document.getElementById('skin-opacity').value = 20;
    document.getElementById('skin-opacity').dispatchEvent(new Event('input'));
    document.getElementById('chk-muscle').checked = true;
    document.getElementById('chk-bone').checked = true;
    syncMuscleVisibility();
    if (layers.bone) layers.bone.mesh.visible = true;
    requestRender();
  });
  document.getElementById('btn-muscle-only').addEventListener('click', () => {
    document.getElementById('chk-skin').checked = false;
    if (skinMesh) skinMesh.visible = false;
    document.getElementById('chk-muscle').checked = true;
    state.muscleDepth.fascia = false;
    document.getElementById('chk-show-fascia').checked = false;
    syncMuscleVisibility();
    if (layers.bone) layers.bone.mesh.visible = true;
    document.getElementById('chk-bone').checked = true;
    requestRender();
  });
}

// ============================================================================
// 13. Render Loop & Performance Monitoring
// ============================================================================
function updatePerfBadge() {
  const calls = renderer.info.render.calls;
  const tris = Math.round(renderer.info.render.triangles / 1000);
  document.getElementById('perf-badge').textContent = t('perf_fmt', { calls, tris });
}

function onResize() {
  const w = container.clientWidth;
  const h = container.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  requestRender();
}
window.addEventListener('resize', onResize);

let lastRenderCalls = -1;

function animate(now) {
  requestAnimationFrame(animate);

  // Smooth female morph animation
  if (Math.abs(state.femaleT - state.femaleTarget) > 0.001) {
    state.femaleT += (state.femaleTarget - state.femaleT) * 0.16;
    if (Math.abs(state.femaleT - state.femaleTarget) <= 0.002) {
      state.femaleT = state.femaleTarget;
    }
    for (const u of femaleUniforms) u.value = state.femaleT;
    if (skinMesh && skinMesh.morphTargetInfluences) {
      skinMesh.morphTargetInfluences[0] = state.femaleT;
    }
    updateAcupointInstances();
    updateTungInstances();
    if (state.tungMode) rebuildTungDaomaLines();
    buildFemaleGuides();
    if (state.activeRulers.size > 0) rebuildActiveRulers();
    state.needsRender = true;
  }

  // Smooth camera glide
  if (state.camAnim) {
    const t = Math.min(1, (now - state.camAnim.startTime) / state.camAnim.duration);
    const ease = 1 - Math.pow(1 - t, 3);
    camera.position.lerpVectors(state.camAnim.fromPos, state.camAnim.toPos, ease);
    controls.target.lerpVectors(state.camAnim.fromTgt, state.camAnim.toTgt, ease);
    if (t >= 1) state.camAnim = null;
    state.needsRender = true;
  }

  // Animate neural signal pulses when Neuroscience Mode is active on a point
  if (state.neuroMode && activeNeuroPulses.length > 0) {
    const baseT = (now * 0.00038) % 1.0;
    for (const p of activeNeuroPulses) {
      const u = (baseT + p.offset) % 1.0;
      p.curve.getPointAt(u, p.mesh.position);
    }
    state.needsRender = true;
  }

  if (controls.update()) {
    state.needsRender = true;
  }

  if (state.needsRender) {
    state.needsRender = false;
    renderer.render(scene, camera);
    updateSelectedPin();
    updateNeuroPins();
    if (renderer.info.render.calls !== lastRenderCalls) {
      lastRenderCalls = renderer.info.render.calls;
      updatePerfBadge();
    }
  }
}

// ============================================================================
// 14. Bootstrap
// ============================================================================
async function init() {
  const params = new URLSearchParams(window.location.search);
  const qLang = params.get('lang');
  if (qLang === 'en' || qLang === 'zh') {
    state.lang = qLang;
  }
  document.getElementById('btn-lang-zh')?.classList.toggle('active', state.lang === 'zh');
  document.getElementById('btn-lang-en')?.classList.toggle('active', state.lang === 'en');
  applyStaticI18n(state.lang);

  const loadText = document.getElementById('loading-text');
  try {
    loadText.textContent = t('loading_index');
    const [twRes, proxRes, neuroRes, tungRes, organRes, ligRes, vesRes, nrvRes, symRes, ptsRes, merRes, rulRes] = await Promise.all([
      fetch('./data/tw_dictionary.json').then((r) => r.json()),
      fetch('./data/anatomy_proximity.json').then((r) => r.json()),
      fetch('./data/neuro_evidence.json').then((r) => r.json()),
      fetch('./data/tung_points.json').then((r) => r.json()),
      fetch('./data/organ_dictionary.json').then((r) => r.json()),
      fetch('./data/ligament_dictionary.json').then((r) => r.json()),
      fetch('./data/vessel_dictionary.json').then((r) => r.json()),
      fetch('./data/nerve_dictionary.json').then((r) => r.json()),
      fetch('./data/symptoms.json').then((r) => r.json()),
      fetch('./data/points.json').then((r) => r.json()),
      fetch('./data/meridians.json').then((r) => r.json()),
      fetch('./data/rulers.json').then((r) => r.json()),
    ]);

    twDict = twRes;
    proxData = proxRes;
    neuroData = neuroRes;
    tungData = tungRes;
    organData = organRes;
    ligamentData = ligRes;
    vesselData = vesRes;
    nerveData = nrvRes;
    symptomData = symRes;
    for (const tp of tungData.points) tungById.set(tp.id, tp);
    meridiansRaw = merRes;
    rulersRaw = rulRes;

    // Combine 670 WHO points + EX-HN3 (印堂)
    allPoints = [...ptsRes.points, ...(twDict.extra_points || [])];
    for (const p of allPoints) {
      pointById.set(p.id, p);
      if (!pointsByMeridian.has(p.meridian)) pointsByMeridian.set(p.meridian, []);
      pointsByMeridian.get(p.meridian).push(p);
    }
    Object.keys(twDict.meridians).forEach((k) => state.visibleMeridians.add(k));

    buildLeftPanels();
    setupSearch();
    wireUIEvents();

    loadText.textContent = t('loading_mesh');
    await loadSkinLayer();
    buildAcupoints();
    buildMeridians();
    buildFemaleGuides();
    buildTungLayer();

    // Hide blocking overlay early once skin + points + meridians are visible!
    document.getElementById('loading-overlay').classList.add('hidden');
    requestAnimationFrame(animate);

    // Load Muscle & Bone layers immediately in background (batched into 2 draw calls!)
    await Promise.all([loadMuscleLayer(), loadBoneLayer()]);

    // Optional URL deep-link support (e.g. ?gender=female&point=CV17_M&lang=en&ligament=1)
    if (params.get('gender') === 'female') {
      state.femaleT = 1.0;
      setGender('female');
      for (const u of femaleUniforms) u.value = 1.0;
      if (skinMesh?.morphTargetInfluences) skinMesh.morphTargetInfluences[0] = 1.0;
      updateAcupointInstances();
      buildFemaleGuides();
    }
    const qPeel = params.get('peel');
    if (qPeel) applyMuscleDepthPreset(qPeel);
    if (params.get('neuro') === '1') setNeuroMode(true);
    if (params.get('tung') === '1') setTungMode(true);
    if (params.get('organ') === '1' || params.get('organ') === 'pelvis') {
      document.getElementById('chk-organ').checked = true;
      document.getElementById('chk-muscle').checked = false;
      syncMuscleVisibility();
      await loadOrganLayer();
      if (params.get('organ') === 'pelvis') {
        if (state.gender === 'female') {
          await loadFemaleReproLayer();
          const vag = layers.organ_female_repro?.parts.find((p) => p.base === 'Vagina');
          if (vag) selectAnatomy('organ_female_repro', vag, false);
        }
        animateCamera([240, 825, 360], [0, 825, 5], 10);
      } else {
        animateCamera(CAM_PRESETS.chest.pos, CAM_PRESETS.chest.tgt, 10);
      }
    }
    if (params.get('ligament') === '1' || params.get('ligament') === 'full') {
      document.getElementById('chk-ligament').checked = true;
      document.getElementById('chk-muscle').checked = false;
      syncMuscleVisibility();
      await loadLigamentLayer();
      if (params.get('ligament') === 'full') {
        animateCamera([0, 1080, 1750], [0, 1020, 0], 10);
      } else {
        const acl = layers.ligament_core?.parts.find((p) => p.name === 'Anterior cruciate ligament.l');
        if (acl) {
          selectAnatomy('ligament_core', acl, false);
          animateCamera([230, 480, 310], [72, 435, -35], 10);
        } else {
          animateCamera(CAM_PRESETS.leg.pos, CAM_PRESETS.leg.tgt, 10);
        }
      }
    }
    if (params.get('vessel') === '1') {
      document.getElementById('chk-vessel').checked = true;
      document.getElementById('chk-muscle').checked = false;
      syncMuscleVisibility();
      await loadVesselLayer();
      const aorta = layers.vessel_artery?.parts.find((p) => p.base === 'Abdominal aorta') || layers.vessel_artery?.parts[0];
      if (aorta) selectAnatomy('vessel_artery', aorta, false);
      animateCamera([180, 1140, 1080], [0, 1080, 0], 10);
    }
    if (params.get('nerve') === '1') {
      document.getElementById('chk-nerve').checked = true;
      document.getElementById('chk-muscle').checked = false;
      syncMuscleVisibility();
      await loadNerveLayer();
      const sciatic = layers.nerve_pns?.parts.find((p) => p.base === 'Sciatic nerve');
      if (sciatic) selectAnatomy('nerve_pns', sciatic, false);
      animateCamera([260, 860, -1080], [0, 820, 0], 10);
    }
    const qClip = params.get('clip');
    if (qClip) {
      const [ax, valStr] = qClip.split(':');
      if (['x', 'y', 'z'].includes(ax)) {
        document.getElementById('chk-organ').checked = true;
        await loadOrganLayer();
        setClipState(ax, valStr ? Number(valStr) : null, false);
        if (ax === 'y') animateCamera([260, 1520, 760], [0, Number(valStr || 1140), 0], 10);
        else if (ax === 'x') animateCamera([860, 1120, 420], [0, 1080, 0], 10);
      }
    }
    const qSym = params.get('symptom');
    if (qSym && symptomData) {
      const found = symptomData.items.find((s) => s.id === qSym);
      if (found) {
        document.querySelector('[data-tab="symptoms"]')?.click();
        selectSymptom(found, true);
      }
    }
    const qTung = params.get('tung_point');
    if (qTung && tungById.has(qTung)) {
      selectTungPoint(tungById.get(qTung), true);
    }
    const qPt = params.get('point');
    if (qPt && pointById.has(qPt)) {
      selectPoint(pointById.get(qPt), true);
    }
  } catch (err) {
    console.error(err);
    loadText.textContent = `載入失敗：${err.message}（請確認是透過本機伺服器開啟，而非直接雙擊 file://）`;
  }
}

init();
