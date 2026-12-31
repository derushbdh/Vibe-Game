import './style.css';
import {
  ENEMY_SPEED_SCALE,
  ENEMY_SPAWN_INTERVAL,
  ENEMY_MIN_SPAWN_INTERVAL,
  ENEMY_BASE_COUNT,
  ENEMY_MAX_CAP,
  ENEMY_MAX_CAP_PHASE1,
  ENEMY_MAX_CAP_PHASE2,
  ENEMY_MAX_CAP_PHASE3,
  ENEMY_MAX_CAP_PHASE4,
  ENEMY_ACCELERATION_PER_SEC,
  PHASE2_TRIGGER_MODE,
  PHASE2_KILLS_THRESHOLD,
  PHASE2_TIME_THRESHOLD_SEC,
  PHASE2_HARDCORE_KILLS,
  PHASE2_BOSS_HP_SCALE,
  PHASE2_BOSS_SPEED_SCALE,
  PHASE2_BOSS_ENRAGE_HP_RATIO,
  PHASE2_ALERT_DURATION_SEC,
  PHASE3_ENEMY_SPEED_SCALE,
  PHASE3_SPAWN_INTERVAL,
  PHASE3_ELITE_SPAWN_CHANCE,
  PHASE3_ELITE_HP_MULT,
  PHASE3_ELITE_XP_MULT,
  PHASE3_ELITE_CR_DROP,
  PHASE3_EVENT_INTERVAL_SEC,
  PHASE3_OVERCLOCK_UNLOCKED,
  PHASE4_TRIGGER_MODE,
  PHASE4_KILLS_FROM_PHASE3,
  PHASE4_TIME_FROM_PHASE3_SEC,
  PHASE4_ENEMY_MAX_CAP,
  PHASE4_BOSS_HP_MULT,
  PHASE4_SECOND_BOSS_DELAY_SEC,
  PHASE4_ARENA_BORDER_PADDING,
  PHASE4_BORDER_DPS,
  PHASE4_EXTRACTION_RADIUS,
  PHASE4_EXTRACTION_TIME_SEC,
  PHASE4_VICTORY_CR_BONUS,
  ENEMY_BASE_CONTACT_DAMAGE,
  PLAYER_IFRAMES_DURATION_SEC,
  START_GRACE_SEC,
  BOSS_ATTACK_RANGE,
  BOSS_CATCHUP_DIST,
  ENEMY_REPOSITION_DIST,
  CROWD_CRUSH_EXTRA_DAMAGE_MULT,
  ENEMY_DAMAGE_PHASE_SCALE,
  ENEMY_HP_PHASE_SCALE,
  MEDKIT_DROP_CHANCE,
  MEDKIT_PITY_BONUS,
  MEDKIT_HEAL_VALUE,
  PLAYER_XP_GAIN_MULT,
  PLAYER_CR_GAIN_MULT,
  MAX_PARTICLES,
  MAX_FLOAT_TEXTS,
  MAX_GEMS,
  ENABLE_DEV_AND_BOREDOM_UI,
} from './game/constants';
import { startNewAttempt, track } from './analytics';

// --- ВСПОМОГАТЕЛЬНЫЕ ХУКИ ТЕЛЕМЕТРИИ ---
let hasTrackedGameOver = false;
const trackedPhases = new Set<number>();
let crCarry = 0;

/**
 * Начисляет кредиты CR с учётом PLAYER_CR_GAIN_MULT.
 * Дробный остаток копится в crCarry, чтобы мелкие враги (1 CR) давали ровно 25% без потерь.
 */
function awardCredits(rawAmount: number): number {
  const scaled = rawAmount * PLAYER_CR_GAIN_MULT + crCarry;
  const whole = Math.floor(scaled);
  crCarry = scaled - whole;
  if (whole > 0) {
    player.runGold += whole;
    save.gold += whole;
  }
  return whole;
}

function trackPhaseReached(phase: 2 | 3 | 4): void {
  if (trackedPhases.has(phase)) return;
  trackedPhases.add(phase);
  track(`phase_${phase}_reached`, {
    score: player.kills,
    elapsed_sec: Math.round(elapsed),
    level_reached: player.lvl,
  });
}

function trackGameOver(outcome: 'defeat' | 'victory' | 'surrender'): void {
  if (hasTrackedGameOver) return;
  hasTrackedGameOver = true;
  track('game_over', {
    score: player.kills,
    phase: getCurrentPhaseNumber(),
    duration_sec: Math.round(elapsed),
    outcome,
    level_reached: player.lvl,
  });
}

// --- ИНТЕРФЕЙСЫ И ТИПЫ ДЛЯ TYPESCRIPT STRICT ---
interface HeroClass {
  id: 'guardian' | 'phantom' | 'technomancer';
  name: string;
  desc: string;
  price: number;
  hp: number;
  speed: number;
  startSkill: string;
  color: string;
}

interface MetaUpgrade {
  key: 'hp' | 'dmg' | 'magnet';
  name: string;
  desc: string;
  cost: number;
  max: number;
}

interface SkillInfo {
  name: string;
  desc: string;
  max: number;
  type: 'weapon' | 'passive';
  color: string;
  icon: string;
}

// --- АУДИО-СИСТЕМА (СЭМПЛЫ ELEVENLABS + МЯГКИЙ КОМПРЕССОР И АНТИ-СПАМ) ---
type SoundType =
  | 'levelup'
  | 'upgrade'
  | 'blaster'
  | 'lightning'
  | 'nova'
  | 'chakram'
  | 'enemy_shoot'
  | 'player_hit'
  | 'heal'
  | 'explosion'
  | 'boss_spawn'
  | 'game_over';

interface SfxSettings {
  volume: number;
  cooldownMs: number;
  pitchJitter: number;
}

const SFX_MASTER_VOLUME = 0.92;
const SFX_WARM_LOWPASS_HZ = 5200;
const BGM_VOLUME_NORMAL = 0.22;
const BGM_VOLUME_PAUSED = 0.09;

const SFX_CONFIG: Record<SoundType, SfxSettings> = {
  blaster: { volume: 0.34, cooldownMs: 90, pitchJitter: 0.07 },
  enemy_shoot: { volume: 0.24, cooldownMs: 135, pitchJitter: 0.07 },
  lightning: { volume: 0.36, cooldownMs: 125, pitchJitter: 0.05 },
  nova: { volume: 0.52, cooldownMs: 190, pitchJitter: 0.04 },
  chakram: { volume: 0.36, cooldownMs: 115, pitchJitter: 0.06 },
  explosion: { volume: 0.48, cooldownMs: 115, pitchJitter: 0.07 },
  player_hit: { volume: 0.55, cooldownMs: 150, pitchJitter: 0.04 },
  heal: { volume: 0.34, cooldownMs: 180, pitchJitter: 0.03 },
  upgrade: { volume: 0.44, cooldownMs: 70, pitchJitter: 0.02 },
  levelup: { volume: 0.50, cooldownMs: 280, pitchJitter: 0 },
  boss_spawn: { volume: 0.68, cooldownMs: 500, pitchJitter: 0 },
  game_over: { volume: 0.64, cooldownMs: 500, pitchJitter: 0 },
};

let isMuted = false;
let isMusicMuted = false;
let audioCtx: AudioContext | null = null;
let sfxMasterOut: AudioNode | null = null;
let bgmAudio: HTMLAudioElement | null = null;
let bgmUnlocked = false;
const sfxRawCache = new Map<SoundType, ArrayBuffer>();
const sfxBuffers = new Map<SoundType, AudioBuffer>();
const sfxDecoding = new Set<SoundType>();
const sfxLastPlayedAt = new Map<SoundType, number>();
let sfxPrefetchStarted = false;

function ensureBgmAudio(): HTMLAudioElement {
  if (!bgmAudio) {
    bgmAudio = new Audio('./sfx/bgm.mp3');
    bgmAudio.loop = true;
    bgmAudio.preload = 'auto';
    bgmAudio.volume = BGM_VOLUME_NORMAL;
  }
  return bgmAudio;
}

function syncBgmPlayback(): void {
  if (!bgmUnlocked && !bgmAudio) return;
  const bgm = ensureBgmAudio();
  if (isMusicMuted) {
    if (!bgm.paused) bgm.pause();
    return;
  }
  bgm.volume = state === 'PAUSED' ? BGM_VOLUME_PAUSED : BGM_VOLUME_NORMAL;
  if (bgm.paused && bgmUnlocked) {
    void bgm.play().catch(() => {
      // Политика автоплея браузера — запустится на следующем клике
    });
  }
}

function ensureAudioContext(): AudioContext | null {
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
      // Тёплый low-pass фильтр убирает резкие высокочастотные пики, чтобы звуки не били по ушам
      const warmFilter = audioCtx.createBiquadFilter();
      warmFilter.type = 'lowpass';
      warmFilter.frequency.value = SFX_WARM_LOWPASS_HZ;
      warmFilter.Q.value = 0.5;

      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -20;
      compressor.knee.value = 22;
      compressor.ratio.value = 5;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.16;

      const masterGain = audioCtx.createGain();
      masterGain.gain.value = SFX_MASTER_VOLUME;
      warmFilter.connect(compressor);
      compressor.connect(masterGain);
      masterGain.connect(audioCtx.destination);
      sfxMasterOut = warmFilter;
    }
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume();
    }
    return audioCtx;
  } catch {
    return null;
  }
}

function decodeSfxBuffer(type: SoundType, ctx: AudioContext): void {
  if (sfxBuffers.has(type) || sfxDecoding.has(type)) return;
  const raw = sfxRawCache.get(type);
  if (!raw) return;
  sfxDecoding.add(type);
  ctx
    .decodeAudioData(raw.slice(0))
    .then((decoded) => {
      sfxBuffers.set(type, decoded);
    })
    .catch(() => {
      // Игнорируем ошибку декодирования, сработает мягкий fallback
    })
    .finally(() => {
      sfxDecoding.delete(type);
    });
}

function preloadSfxFiles(): void {
  if (sfxPrefetchStarted) return;
  sfxPrefetchStarted = true;
  const soundTypes = Object.keys(SFX_CONFIG) as SoundType[];
  for (const type of soundTypes) {
    fetch(`./sfx/${type}.mp3`)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((buf) => {
        if (!buf) return;
        sfxRawCache.set(type, buf);
        if (audioCtx) {
          decodeSfxBuffer(type, audioCtx);
        }
      })
      .catch(() => {
        // Офлайн или ошибка загрузки — игра продолжит работать без ошибок
      });
  }
}

function warmUpAudioOnGesture(): void {
  bgmUnlocked = true;
  const ctx = ensureAudioContext();
  if (ctx) {
    for (const type of sfxRawCache.keys()) {
      decodeSfxBuffer(type, ctx);
    }
  }
  syncBgmPlayback();
}

preloadSfxFiles();
window.addEventListener('pointerdown', warmUpAudioOnGesture, { once: true });
window.addEventListener('keydown', warmUpAudioOnGesture, { once: true });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (bgmAudio && !bgmAudio.paused) bgmAudio.pause();
    if (state === 'PLAYING') togglePause(true);
  } else {
    syncBgmPlayback();
  }
});

function playSoftFallback(type: SoundType, ctx: AudioContext, out: AudioNode): void {
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  const freqMap: Record<SoundType, [number, number, number]> = {
    blaster: [360, 180, 0.06],
    enemy_shoot: [240, 140, 0.06],
    lightning: [480, 260, 0.08],
    nova: [170, 55, 0.22],
    chakram: [440, 620, 0.08],
    explosion: [130, 45, 0.18],
    player_hit: [150, 65, 0.12],
    heal: [520, 740, 0.16],
    upgrade: [640, 880, 0.11],
    levelup: [523, 784, 0.24],
    boss_spawn: [120, 220, 0.35],
    game_over: [260, 110, 0.32],
  };
  const [fStart, fEnd, dur] = freqMap[type];
  osc.frequency.setValueAtTime(fStart, now);
  osc.frequency.exponentialRampToValueAtTime(fEnd, now + dur);
  gain.gain.setValueAtTime(0.08, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(now);
  osc.stop(now + dur + 0.01);
}

function playSound(type: SoundType): void {
  if (isMuted) return;
  const cfg = SFX_CONFIG[type];
  const nowMs = performance.now();
  const lastMs = sfxLastPlayedAt.get(type) ?? 0;
  if (nowMs - lastMs < cfg.cooldownMs) return;
  sfxLastPlayedAt.set(type, nowMs);

  const ctx = ensureAudioContext();
  if (!ctx || !sfxMasterOut) return;

  try {
    const buffer = sfxBuffers.get(type);
    if (buffer) {
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = buffer;
      if (cfg.pitchJitter > 0) {
        src.playbackRate.value = 1 + (Math.random() * 2 - 1) * cfg.pitchJitter;
      }
      gain.gain.value = cfg.volume;
      src.connect(gain);
      gain.connect(sfxMasterOut);
      src.start();
    } else {
      decodeSfxBuffer(type, ctx);
      playSoftFallback(type, ctx, sfxMasterOut);
    }
  } catch {
    // Безопасный fallback, если аудио заблокировано политикой браузера
  }
}

interface RunRecord {
  survivalSec: number;
  lvl: number;
  kills: number;
  hero: string;
  phaseReached?: number;
  isVictory?: boolean;
  overclockedModules?: string[];
}

interface TelemetryData {
  totalRuns: number;
  bestSurvivalSec: number;
  maxLevelReached: number;
  totalKills: number;
  classPicks: Record<string, number>;
  skillPickCounts: Record<string, number>;
  runsHistory: RunRecord[];
}

interface SaveData {
  gold: number;
  unlockedClasses: boolean[];
  selectedClass: number;
  meta: {
    hp: number;
    dmg: number;
    speed?: number;
    magnet: number;
  };
  telemetry: TelemetryData;
  isMuted?: boolean;
  isMusicMuted?: boolean;
}

interface Player {
  x: number;
  y: number;
  r: number;
  angle: number;
  skinId: 'guardian' | 'phantom' | 'technomancer';
  isMoving: boolean;
  color: string;
  hp: number;
  maxHp: number;
  speed: number;
  dmgMult: number;
  magnetR: number;
  lvl: number;
  xp: number;
  nextXp: number;
  kills: number;
  runGold: number;
  skills: Record<string, number>;
  timers: {
    blaster: number;
    lightning: number;
    nova: number;
    chakram: number;
    bladeAngle: number;
    drone: number;
    regen?: number;
  };
  invuln: number;
}

interface Enemy {
  type: 'normal' | 'runner' | 'tank' | 'boss' | 'shooter' | 'kamikaze';
  bossType?: 'dreadnought' | 'archon' | 'singularity';
  bossName?: string;
  x: number;
  y: number;
  r: number;
  hp: number;
  maxHp: number;
  speed: number;
  dmg: number;
  color: string;
  sides: number;
  xp: number;
  gold: number;
  pushX: number;
  pushY: number;
  hitFlash?: number;
  bladeCd?: number;
  shootCooldown?: number;
  bossTimer?: number;
  dashTime?: number;
  specialTimer?: number;
  fieldRadius?: number;
  fieldZapTimer?: number;
  burstCount?: number;
  burstTimer?: number;
  spinAngle?: number;
  isElite?: boolean;
  isConvoy?: boolean;
  isSwarm?: boolean;
  targetVx?: number;
  targetVy?: number;
  slowTimer?: number;
}

interface CompanionDrone {
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  recoil: number;
  bobPhase: number;
}

interface Bullet {
  type: 'blaster' | 'chakram' | 'drone';
  x: number;
  y: number;
  vx: number;
  vy: number;
  dmg: number;
  r: number;
  color: string;
  life: number;
  bounces: number;
  lastHit: Enemy | null;
  pierce?: number;
  isMiniChakram?: boolean;
}

interface ElectricPuddle {
  x: number;
  y: number;
  r: number;
  life: number;
  dps: number;
}

interface FireRing {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  dps: number;
}

interface PlasmaTrail {
  x: number;
  y: number;
  r: number;
  life: number;
  dps: number;
  color: string;
}

interface EnemyBullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  dmg: number;
  r: number;
  color: string;
  life: number;
  isExplosive?: boolean;
  blastRadius?: number;
}

interface MedKit {
  x: number;
  y: number;
  heal: number;
}

interface Gem {
  x: number;
  y: number;
  xp: number;
  isBoss: boolean;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  color: string;
}

interface FloatText {
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  life: number;
}

interface NovaWave {
  x: number;
  y: number;
  r: number;
  maxR: number;
}

interface LightningArc {
  points: { x: number; y: number }[];
  life: number;
}

// --- DOM ЭЛЕМЕНТЫ ---
const canvas = document.getElementById('c') as HTMLCanvasElement;
const ctx = canvas.getContext('2d', { alpha: false })!;

let W = (canvas.width = window.innerWidth);
let H = (canvas.height = window.innerHeight);

window.addEventListener('resize', () => {
  W = canvas.width = window.innerWidth;
  H = canvas.height = window.innerHeight;
});

// --- СОХРАНЕНИЕ И ТЕЛЕМЕТРИЯ ---
const defaultSave: SaveData = {
  gold: 0,
  unlockedClasses: [true, false, false],
  selectedClass: 0,
  meta: { hp: 0, dmg: 0, magnet: 0 },
  telemetry: {
    totalRuns: 0,
    bestSurvivalSec: 0,
    maxLevelReached: 1,
    totalKills: 0,
    classPicks: { Страж: 0, Фантом: 0, Техномант: 0 },
    skillPickCounts: {},
    runsHistory: [],
  },
  isMuted: false,
};

let save: SaveData = defaultSave;
try {
  const loaded = localStorage.getItem('cyber_survivors_save');
  if (loaded) {
    save = { ...defaultSave, ...JSON.parse(loaded) };
  }
} catch {
  save = defaultSave;
}
isMuted = !!save.isMuted;
isMusicMuted = !!save.isMusicMuted;

function saveGame(): void {
  localStorage.setItem('cyber_survivors_save', JSON.stringify(save));
}

function updateMuteButtons(): void {
  const muteHudBtn = document.getElementById('muteHudBtn');
  if (muteHudBtn) {
    muteHudBtn.innerHTML = isMuted ? '🔇' : '🔊';
    muteHudBtn.title = isMuted ? 'Включить звуковые эффекты (M)' : 'Отключить звуковые эффекты (M)';
    muteHudBtn.classList.toggle('muted', isMuted);
  }

  const musicHudBtn = document.getElementById('musicHudBtn');
  if (musicHudBtn) {
    musicHudBtn.innerHTML = isMusicMuted ? '🎵✕' : '🎵';
    musicHudBtn.title = isMusicMuted ? 'Включить музыку (N)' : 'Отключить музыку (N)';
    musicHudBtn.classList.toggle('muted', isMusicMuted);
    musicHudBtn.style.borderColor = isMusicMuted ? 'rgba(239, 68, 68, 0.45)' : 'rgba(168, 85, 247, 0.45)';
    musicHudBtn.style.color = isMusicMuted ? '#f87171' : '#c084fc';
  }

  const muteMenuBtn = document.getElementById('muteMenuBtn');
  if (muteMenuBtn) {
    muteMenuBtn.innerHTML = isMuted ? '🔇 ЗВУКИ: ВЫКЛ' : '🔊 ЗВУКИ: ВКЛ';
    muteMenuBtn.style.borderColor = isMuted ? '#ef4444' : '#38bdf8';
    muteMenuBtn.style.color = isMuted ? '#f87171' : '#38bdf8';
  }

  const musicMenuBtn = document.getElementById('musicMenuBtn');
  if (musicMenuBtn) {
    musicMenuBtn.innerHTML = isMusicMuted ? '🔇 МУЗЫКА: ВЫКЛ' : '🎵 МУЗЫКА: ВКЛ';
    musicMenuBtn.style.borderColor = isMusicMuted ? '#ef4444' : '#a855f7';
    musicMenuBtn.style.color = isMusicMuted ? '#f87171' : '#c084fc';
  }

  const mutePauseBtn = document.getElementById('mutePauseBtn');
  if (mutePauseBtn) {
    mutePauseBtn.innerHTML = isMuted ? '🔇 ЗВУКИ: ВЫКЛ' : '🔊 ЗВУКИ: ВКЛ';
    mutePauseBtn.style.borderColor = isMuted ? '#ef4444' : '#38bdf8';
    mutePauseBtn.style.color = isMuted ? '#f87171' : '#38bdf8';
  }

  const musicPauseBtn = document.getElementById('musicPauseBtn');
  if (musicPauseBtn) {
    musicPauseBtn.innerHTML = isMusicMuted ? '🔇 МУЗЫКА: ВЫКЛ' : '🎵 МУЗЫКА: ВКЛ';
    musicPauseBtn.style.borderColor = isMusicMuted ? '#ef4444' : '#a855f7';
    musicPauseBtn.style.color = isMusicMuted ? '#f87171' : '#c084fc';
  }
}

function toggleMute(): void {
  isMuted = !isMuted;
  save.isMuted = isMuted;
  saveGame();
  if (audioCtx) {
    if (isMuted && audioCtx.state === 'running') {
      audioCtx.suspend();
    } else if (!isMuted && audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
  }
  updateMuteButtons();
  if (!isMuted) {
    playSound('upgrade');
  }
}

function toggleMusicMute(): void {
  isMusicMuted = !isMusicMuted;
  save.isMusicMuted = isMusicMuted;
  saveGame();
  bgmUnlocked = true;
  syncBgmPlayback();
  updateMuteButtons();
}

// --- КЛАССЫ ГЕРОЕВ СО СКИНОМ ---
const CLASSES: HeroClass[] = [
  {
    id: 'guardian',
    name: 'Страж',
    desc: 'Тяжелый перехватчик с мощной броней. Старт: Авто-бластер',
    price: 0,
    hp: 110,
    speed: 3.1,
    startSkill: 'blaster',
    color: '#00ffcc',
  },
  {
    id: 'phantom',
    name: 'Фантом',
    desc: 'Скоростной стреловидный стелс-дрон. Старт: Кибер-клинки',
    price: 150,
    hp: 80,
    speed: 3.6,
    startSkill: 'blades',
    color: '#ff2a85',
  },
  {
    id: 'technomancer',
    name: 'Техномант',
    desc: 'Сингулярный тесла-крейсер. Старт: Цепная молния Теслы',
    price: 320,
    hp: 90,
    speed: 3.2,
    startSkill: 'lightning',
    color: '#b829ff',
  },
];

// --- ПОСТОЯННЫЕ АПГРЕЙДЫ В АНГАРЕ ---
const META_LIST: MetaUpgrade[] = [
  { key: 'hp', name: 'Титановая броня', desc: '+10 к макс. здоровью на старте', cost: 55, max: 5 },
  { key: 'dmg', name: 'Ядро перегрузки', desc: '+15% ко всему урону навсегда', cost: 70, max: 5 },
  { key: 'magnet', name: 'Грави-сборщик', desc: '+30% к радиусу сбора кристаллов', cost: 45, max: 5 },
];

// --- СПОСОБНОСТИ И ОРУЖИЕ ---
const SKILLS: Record<string, SkillInfo> = {
  blaster: {
    name: 'Авто-бластер',
    desc: 'Стреляет скоростным веером импульсов в ближайших врагов',
    max: 5,
    type: 'weapon',
    color: '#00ffcc',
    icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="6"/><line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/><line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>',
  },
  blades: {
    name: 'Кибер-клинки',
    desc: 'Вокруг героя вращаются смертоносные лезвия, разрезая врагов и уничтожая вражеские снаряды',
    max: 5,
    type: 'weapon',
    color: '#ff2a85',
    icon: '⚔',
  },
  lightning: {
    name: 'Цепная молния',
    desc: 'Бьет мощным дуговым разрядом Теслы сразу по группе врагов',
    max: 5,
    type: 'weapon',
    color: '#b829ff',
    icon: '⚡',
  },
  nova: {
    name: 'Сверхновая',
    desc: 'Взрывная волна: наносит колоссальный урон и отбрасывает толпу',
    max: 5,
    type: 'weapon',
    color: '#ff6600',
    icon: '💥',
  },
  chakram: {
    name: 'Рикошет-диск',
    desc: 'Запускает бумеранг-чакрам, многократно отскакивающий от целей',
    max: 5,
    type: 'weapon',
    color: '#ffd700',
    icon: '◆',
  },
  speed: {
    name: 'Турбо-тяга',
    desc: '+18% к скорости передвижения и мгновенный хил +25 HP',
    max: 4,
    type: 'passive',
    color: '#38bdf8',
    icon: '▲',
  },
  overclock: {
    name: 'Ядро урона',
    desc: '+25% к урону всех имеющихся орудий',
    max: 5,
    type: 'passive',
    color: '#ef4444',
    icon: '🔥',
  },
  magnet: {
    name: 'Супер-магнит',
    desc: '+45% к радиусу сбора кристаллов и +30 HP',
    max: 4,
    type: 'passive',
    color: '#a855f7',
    icon: '🧲',
  },
  drone: {
    name: 'Дрон-спутник',
    desc: 'Боевой автономный дрон летает рядом с кораблем и бегло расстреливает цели',
    max: 5,
    type: 'weapon',
    color: '#00e5ff',
    icon: '🛸',
  },
  regen: {
    name: 'Нано-регенерация',
    desc: 'Постепенно восстанавливает здоровье корабля (+1.5 HP/сек за уровень)',
    max: 5,
    type: 'passive',
    color: '#10b981',
    icon: '💚',
  },
};

// --- ЭВОЛЮЦИИ ОРУЖИЯ (ОВЕРКЛОК В ФАЗЕ 3 И 4) ---
interface OverclockInfo {
  title: string;
  desc: string;
  color: string;
  icon: string;
}

const OVERCLOCK_SKILLS: Record<string, OverclockInfo> = {
  blaster: {
    title: 'Сдвоенный плазмомет',
    desc: 'Стреляет сдвоенными лучами с бронебойным пробитием 2 целей насквозь',
    color: '#00ffcc',
    icon: '⚡',
  },
  blades: {
    title: 'Клинковый вихрь',
    desc: 'Удваивает число клинков и радиус их вихря, уничтожает вражеские снаряды и каждые 4 сек испускает отталкивающую волну',
    color: '#ff2a85',
    icon: '🌀',
  },
  lightning: {
    title: 'Буря Теслы',
    desc: 'Каждый разряд оставляет на земле электрические лужи с длительным уроном',
    color: '#b829ff',
    icon: '⚡',
  },
  nova: {
    title: 'Сингулярная вспышка',
    desc: 'Замораживает пораженных врагов на 1.5 сек и оставляет огненное кольцо',
    color: '#ff6600',
    icon: '💥',
  },
  chakram: {
    title: 'Осколочный диск',
    desc: 'При ударе о цель порождает 2 рикошетящих мини-диска',
    color: '#ffd700',
    icon: '◆',
  },
  speed: {
    title: 'Плазменный шлейф',
    desc: 'При маневрах оставляет за кораблем огненный след, сжигающий преследователей',
    color: '#38bdf8',
    icon: '▲',
  },
  overclock: {
    title: 'Критическая матрица',
    desc: '+20% шанс нанести критический удар x2.0 всеми видами вооружения',
    color: '#ef4444',
    icon: '🎯',
  },
  magnet: {
    title: 'Гравитационный импульс',
    desc: 'Каждые 20 сек стягивает все кристаллы карты к герою и дает +8 HP',
    color: '#a855f7',
    icon: '🧲',
  },
  drone: {
    title: 'Фотонный перехватчик',
    desc: 'Дрон стреляет гипер-зарядами и перемещается на 50% быстрее',
    color: '#00e5ff',
    icon: '🛸',
  },
  regen: {
    title: 'Био-наниты Бессмертия',
    desc: 'Удваивает регенерацию и дает щит при получении критического урона',
    color: '#10b981',
    icon: '💚',
  },
};

// --- ОТРИСОВКА СКИНОВ КОСМИЧЕСКИХ ДРОНОВ ---
function drawShip(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  angle: number,
  skinId: 'guardian' | 'phantom' | 'technomancer',
  color: string,
  engineThrust = false
): void {
  c.save();
  c.translate(x, y);
  c.rotate(angle);

  if (skinId === 'guardian') {
    // Двигатели (двойное сопло)
    if (engineThrust) {
      c.fillStyle = '#00ffcc';
      c.shadowColor = '#00ffcc';
      c.shadowBlur = 10;
      c.beginPath();
      c.moveTo(-r, -5);
      c.lineTo(-r - 9 - Math.random() * 5, -5);
      c.lineTo(-r + 1, -2);
      c.moveTo(-r, 2);
      c.lineTo(-r - 9 - Math.random() * 5, 5);
      c.lineTo(-r + 1, 5);
      c.fill();
    }

    // Корпус тяжелого истребителя
    c.fillStyle = '#10162a';
    c.strokeStyle = color;
    c.lineWidth = 2.4;
    c.shadowColor = color;
    c.shadowBlur = 14;

    c.beginPath();
    c.moveTo(r + 5, 0); // нос
    c.lineTo(r - 3, -7);
    c.lineTo(-3, -17); // левое крыло
    c.lineTo(-3, -12);
    c.lineTo(-r, -9); // корма лево
    c.lineTo(-r + 4, 0); // корма вырез
    c.lineTo(-r, 9); // корма право
    c.lineTo(-3, 12);
    c.lineTo(-3, 17); // правое крыло
    c.lineTo(r - 3, 7);
    c.closePath();
    c.fill();
    c.stroke();

    // Бластерные пушки на крыльях
    c.fillStyle = color;
    c.fillRect(0, -16, 7, 2.5);
    c.fillRect(0, 13.5, 7, 2.5);

    // Кабина пилота
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.ellipse(1, 0, 5, 3, 0, 0, Math.PI * 2);
    c.fill();
  } else if (skinId === 'phantom') {
    // Двигатели (розовое сопло)
    if (engineThrust) {
      c.fillStyle = '#ff2a85';
      c.shadowColor = '#ff2a85';
      c.shadowBlur = 12;
      c.beginPath();
      c.moveTo(-r, 0);
      c.lineTo(-r - 12 - Math.random() * 6, 0);
      c.lineTo(-r + 3, 3);
      c.lineTo(-r + 3, -3);
      c.closePath();
      c.fill();
    }

    // Острый стелс-перехватчик (форма Кинжал / Наконечник)
    c.fillStyle = '#180f26';
    c.strokeStyle = color;
    c.lineWidth = 2.2;
    c.shadowColor = color;
    c.shadowBlur = 16;

    c.beginPath();
    c.moveTo(r + 8, 0); // длинный острый нос
    c.lineTo(2, -6);
    c.lineTo(-r + 2, -18); // стреловидное левое крыло
    c.lineTo(-5, -3);
    c.lineTo(-r, 0); // хвост
    c.lineTo(-5, 3);
    c.lineTo(-r + 2, 18); // стреловидное правое крыло
    c.lineTo(2, 6);
    c.closePath();
    c.fill();
    c.stroke();

    // Неоновые линии лезвий
    c.strokeStyle = '#ffffff';
    c.lineWidth = 1.4;
    c.beginPath();
    c.moveTo(r + 4, 0);
    c.lineTo(-3, 0);
    c.stroke();

    // Ядро
    c.fillStyle = color;
    c.beginPath();
    c.arc(-1, 0, 3, 0, Math.PI * 2);
    c.fill();
  } else {
    // technomancer (Тесла-крейсер)
    if (engineThrust) {
      c.strokeStyle = '#b829ff';
      c.shadowColor = '#00ffcc';
      c.shadowBlur = 8;
      c.lineWidth = 1.8;
      c.beginPath();
      c.arc(-r - 5, 0, 5 + Math.random() * 3, 0, Math.PI * 2);
      c.stroke();
    }

    c.fillStyle = '#120d28';
    c.strokeStyle = color;
    c.lineWidth = 2.4;
    c.shadowColor = color;
    c.shadowBlur = 16;

    // Ромб-монолит
    c.beginPath();
    c.moveTo(r + 6, 0); // нос
    c.lineTo(0, -11); // левый угол
    c.lineTo(-r, 0); // хвост
    c.lineTo(0, 11); // правый угол
    c.closePath();
    c.fill();
    c.stroke();

    // Парящие тесла-пилоны
    c.fillStyle = '#00ffcc';
    c.shadowColor = '#00ffcc';
    c.beginPath();
    c.arc(2, -15, 3.5, 0, Math.PI * 2);
    c.arc(2, 15, 3.5, 0, Math.PI * 2);
    c.fill();

    // Дуги энергии
    c.strokeStyle = 'rgba(0, 255, 204, 0.7)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, -7);
    c.lineTo(2, -15);
    c.moveTo(0, 7);
    c.lineTo(2, 15);
    c.stroke();

    // Ядро сингулярности
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.arc(1, 0, 4, 0, Math.PI * 2);
    c.fill();
  }

  c.restore();
}

// --- МЕНЮ И ИНТЕРФЕЙС АНГАРА ---
let lastRunSummaryHtml: string | null = null;

function getRunSummaryBanner(title: string, mode: 'defeat' | 'surrender' | 'victory'): string {
  const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const secs = String(Math.floor(elapsed % 60)).padStart(2, '0');
  const modeBadge = isHardcore ? ' <span style="color:#ff3377;font-weight:800;">[ХАРДКОР x2 CR]</span>' : '';
  const cardClass = mode === 'defeat' ? 'last-run-card defeat' : mode === 'victory' ? 'last-run-card victory' : 'last-run-card surrender';
  return `
    <div class="${cardClass}">
      <div class="last-run-badge">${title}${modeBadge}</div>
      <div class="last-run-info">
        <span>⏱️ Время: <b>${mins}:${secs}</b></span>
        <span>•</span>
        <span>⚡ Уровень: <b>${player.lvl}</b></span>
        <span>•</span>
        <span>💀 Убийств: <b>${player.kills}</b></span>
        <span>•</span>
        <span class="highlight-gold"><span class="coin">C</span> +${player.runGold} CR</span>
      </div>
    </div>
  `;
}

let hangarExpanded = false;

function syncHangarVisibility(): void {
  const sec = document.getElementById('hangarSection');
  const btn = document.getElementById('toggleHangarBtn');
  if (sec) sec.style.display = hangarExpanded ? 'block' : 'none';
  if (btn) {
    btn.innerHTML = `${hangarExpanded ? '▲ СКРЫТЬ АНГАР' : '🛠 АНГАР'} (<span id="bankEl"><span class="coin">C</span> ${save.gold} CR</span>)`;
  }
}

function renderMenu(banner: string | null = null): void {
  const lastRunBanner = document.getElementById('lastRunBanner')!;
  if (banner !== null) {
    lastRunSummaryHtml = banner;
  }
  if (lastRunSummaryHtml) {
    lastRunBanner.style.display = 'block';
    lastRunBanner.innerHTML = lastRunSummaryHtml;
  } else {
    lastRunBanner.style.display = 'none';
    lastRunBanner.innerHTML = '';
  }
  if (save.gold > 0) hangarExpanded = true;
  syncHangarVisibility();

  const cGrid = document.getElementById('classGrid')!;
  cGrid.innerHTML = '';
  CLASSES.forEach((c, i) => {
    const unlocked = save.unlockedClasses[i];
    const sel = save.selectedClass === i;
    const d = document.createElement('div');
    d.className = `card ${sel ? 'selected' : ''}`;
    d.innerHTML = `
      <div>
        <h3 style="color:${c.color}">${c.name}</h3>
        <div class="ship-preview-box">
          <canvas id="preview_${c.id}" width="90" height="55"></canvas>
        </div>
        <p>${c.desc}</p>
      </div>
      <div class="cost">${unlocked ? (sel ? '✓ ВЫБРАН' : 'ВЫБРАТЬ') : `<span>КУПИТЬ:</span> <span class="coin">C</span> <span>${c.price} CR</span>`}</div>
    `;
    d.onclick = () => {
      if (unlocked) {
        save.selectedClass = i;
        saveGame();
        renderMenu();
      } else if (save.gold >= c.price) {
        save.gold -= c.price;
        save.unlockedClasses[i] = true;
        save.selectedClass = i;
        saveGame();
        renderMenu();
      }
    };
    cGrid.appendChild(d);

    // Отрисовка превью скина корабля
    const previewCanvas = document.getElementById(`preview_${c.id}`) as HTMLCanvasElement;
    if (previewCanvas) {
      const pCtx = previewCanvas.getContext('2d');
      if (pCtx) {
        drawShip(pCtx, 45, 27, 13, 0, c.id, c.color, true);
      }
    }
  });

  const mGrid = document.getElementById('metaGrid')!;
  mGrid.innerHTML = '';
  META_LIST.forEach((m) => {
    const lvl = save.meta[m.key] || 0;
    const price = Math.round(m.cost * Math.pow(1.75, lvl));
    const isMax = lvl >= m.max;
    const d = document.createElement('div');
    d.className = 'card';
    d.innerHTML = `
      <div>
        <h3>${m.name} <span>${lvl}/${m.max}</span></h3>
        <p>${m.desc}</p>
      </div>
      <div class="cost">${isMax ? 'МАКСИМУМ' : `<span>УЛУЧШИТЬ:</span> <span class="coin">C</span> <span>${price} CR</span>`}</div>
    `;
    d.onclick = () => {
      if (!isMax && save.gold >= price) {
        save.gold -= price;
        save.meta[m.key] = lvl + 1;
        saveGame();
        renderMenu();
      }
    };
    mGrid.appendChild(d);
  });

  // Кнопка переключения Хардкор-режима
  const hardcoreBtn = document.getElementById('hardcoreBtn');
  if (hardcoreBtn) {
    const maxLvl = save.telemetry.maxLevelReached || 1;
    if (maxLvl < 15) {
      hardcoreBtn.className = 'btn-hardcore locked';
      hardcoreBtn.innerHTML = `🔒 ХАРДКОР (НУЖЕН 15 УР, ТЕКУЩИЙ: ${maxLvl})`;
      hardcoreBtn.onclick = () => {
        const lastRunBanner = document.getElementById('lastRunBanner')!;
        lastRunBanner.innerHTML = `<span style="color:#ff4444;font-weight:700">Хардкор откроется при достижении 15 уровня в любом забеге! (Ваш максимум: ${maxLvl} ур.)</span>`;
      };
    } else {
      if (isHardcore) {
        hardcoreBtn.className = 'btn-hardcore active';
        hardcoreBtn.innerHTML = '☠ ХАРДКОР: ВКЛ (x2 CR)';
      } else {
        hardcoreBtn.className = 'btn-hardcore unlocked';
        hardcoreBtn.innerHTML = '☠ ВКЛЮЧИТЬ ХАРДКОР (x2 CR)';
      }
      hardcoreBtn.onclick = () => {
        isHardcore = !isHardcore;
        playSound('upgrade');
        renderMenu();
      };
    }
  }
}

// --- ПЕРЕМЕННЫЕ ИГРОВОГО МИРА И ФАЗ ---
type GamePhase = 'PHASE_1' | 'PHASE_2_BOSS' | 'PHASE_3_ESCALATION' | 'PHASE_4_DUAL_BOSS' | 'PHASE_4_EXTRACTION' | 'VICTORY';
let state: 'MENU' | 'PLAYING' | 'LEVEL_UP' | 'PAUSED' | 'GAME_OVER' = 'MENU';
let currentPhase: GamePhase = 'PHASE_1';
let isHardcore = false;
let lastTime = performance.now();
let elapsed = 0;
let spawnTimer = 0;
let bossSpawnCount = 0;
let bossWarningTimer = 0;
let bossWarningText = '';
let bossWarningSub = '';
let bossWarningColor = '#ff0055';

let spawnedBossTypes: ('dreadnought' | 'archon' | 'singularity')[] = [];
let phase3StartTime = 0;
let phase3StartKills = 0;
let phase3NonSwarmKills = 0;
let phase3EventTimer = 0;
let isOverclockUnlocked = false;
let secondBossTimer = 0;
let secondBossSpawned = false;
let queuedSecondBossKind: 'dreadnought' | 'archon' | 'singularity' = 'archon';
let extractionTimer = PHASE4_EXTRACTION_TIME_SEC;
let overclockedSkills: Set<string> = new Set();
let activeBeacon: { x: number; y: number; r: number; life: number } | null = null;
let globalMagnetTimer = 20.0;
let bladePulseTimer = 4.0;
let laserDamageTimer = 0;
let phase4ArenaCenter = { x: 0, y: 0 };
let phase4ArenaGraceTimer = 0;
let startGraceTimer = 0;

let player!: Player;
let bullets: Bullet[] = [];
let enemyBullets: EnemyBullet[] = [];
let enemies: Enemy[] = [];
let gems: Gem[] = [];
let medkits: MedKit[] = [];
let floatTexts: FloatText[] = [];
let particles: Particle[] = [];
let lightningArcs: LightningArc[] = [];
let novaWaves: NovaWave[] = [];
let companionDrones: CompanionDrone[] = [];
let electricPuddles: ElectricPuddle[] = [];
let fireRings: FireRing[] = [];
let plasmaTrails: PlasmaTrail[] = [];

// Игровые параметры сложности и баланса вынесены в src/game/constants.ts
let nextBossThreshold: number = PHASE2_KILLS_THRESHOLD;
let currentMedkitDropChance: number = MEDKIT_DROP_CHANCE;

const keys: Record<string, boolean> = {};
const joy = { active: false, startX: 0, startY: 0, curX: 0, curY: 0, dx: 0, dy: 0 };

function togglePause(paused: boolean): void {
  const pauseModal = document.getElementById('pauseModal');
  if (paused && state === 'PLAYING') {
    state = 'PAUSED';
    syncBgmPlayback();
    joy.active = false;
    joy.dx = joy.dy = 0;
    pauseBoredom();
    if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
    if (boredomModal) boredomModal.style.pointerEvents = 'none';
    if (pauseModal) pauseModal.style.display = 'flex';
  } else if (!paused && state === 'PAUSED') {
    state = 'PLAYING';
    syncBgmPlayback();
    lastTime = performance.now();
    resumeBoredom();
    if (boredomBtn) boredomBtn.style.pointerEvents = 'auto';
    if (boredomModal) boredomModal.style.pointerEvents = 'auto';
    if (pauseModal) pauseModal.style.display = 'none';
  }
}

let rulesOpenedFromPlaying = false;
function openRules(): void {
  const rulesModal = document.getElementById('rulesModal');
  if (!rulesModal) return;
  rulesOpenedFromPlaying = (state === 'PLAYING');
  if (state === 'PLAYING') {
    togglePause(true);
  }
  const closeBtn = document.getElementById('closeRulesBtn');
  if (closeBtn) {
    closeBtn.textContent = rulesOpenedFromPlaying ? 'ПРОДОЛЖИТЬ БОЙ (ESC)' : 'ПОНЯТНО, В БОЙ!';
  }
  rulesModal.style.display = 'flex';
}

function closeRules(): void {
  const rulesModal = document.getElementById('rulesModal');
  if (!rulesModal) return;
  rulesModal.style.display = 'none';
  if (rulesOpenedFromPlaying) {
    rulesOpenedFromPlaying = false;
    togglePause(false);
  }
}

function getCurrentPhaseNumber(): number {
  if (currentPhase === 'PHASE_1') return 1;
  if (currentPhase === 'PHASE_2_BOSS') return 2;
  if (currentPhase === 'PHASE_3_ESCALATION') return 3;
  return 4;
}

function advancePhaseTest(): void {
  if (state !== 'PLAYING') return;
  if (currentPhase === 'PHASE_1') {
    if (PHASE2_TRIGGER_MODE === 'kills') {
      player.kills = isHardcore ? PHASE2_HARDCORE_KILLS : PHASE2_KILLS_THRESHOLD;
    } else {
      elapsed = isHardcore ? Math.round(PHASE2_TIME_THRESHOLD_SEC * 0.65) : PHASE2_TIME_THRESHOLD_SEC;
    }
    addFloatText(player.x, player.y - 30, 'DEBUG: ПЕРЕХОД В ФАЗУ 2', '#ffea00', 18);
  } else if (currentPhase === 'PHASE_2_BOSS') {
    const boss = enemies.find((e) => e.type === 'boss');
    if (boss) boss.hp = 0;
    addFloatText(player.x, player.y - 30, 'DEBUG: БОСС УНИЧТОЖЕН -> ФАЗА 3', '#b829ff', 18);
  } else if (currentPhase === 'PHASE_3_ESCALATION') {
    if (PHASE4_TRIGGER_MODE === 'kills') {
      phase3NonSwarmKills = PHASE4_KILLS_FROM_PHASE3;
      player.kills = phase3StartKills + PHASE4_KILLS_FROM_PHASE3;
    } else {
      elapsed = phase3StartTime + PHASE4_TIME_FROM_PHASE3_SEC;
    }
    addFloatText(player.x, player.y - 30, 'DEBUG: ПЕРЕХОД В ФАЗУ 4', '#ff0033', 18);
  } else if (currentPhase === 'PHASE_4_DUAL_BOSS') {
    for (const e of enemies) {
      if (e.type === 'boss') e.hp = 0;
    }
    secondBossSpawned = true;
    addFloatText(player.x, player.y - 30, 'DEBUG: ФИНАЛЬНЫЕ БОССЫ -> ЭВАКУАЦИЯ', '#00ffcc', 18);
  } else if (currentPhase === 'PHASE_4_EXTRACTION') {
    extractionTimer = 2.0;
    addFloatText(player.x, player.y - 30, 'DEBUG: ЭВАКУАЦИЯ ЗАВЕРШАЕТСЯ', '#ffd700', 18);
  }
}

function triggerPlayerDeath(): void {
  if (state === 'PAUSED') {
    const pauseModal = document.getElementById('pauseModal');
    if (pauseModal) pauseModal.style.display = 'none';
    state = 'PLAYING';
  }
  if (player && (state === 'PLAYING' || state === 'LEVEL_UP')) {
    player.invuln = 0;
    damagePlayer(player.hp + 9999);
  }
}

function surrenderRun(): void {
  const pauseModal = document.getElementById('pauseModal');
  if (pauseModal) pauseModal.style.display = 'none';
  const gameOverModal = document.getElementById('gameOverModal');
  if (gameOverModal) gameOverModal.style.display = 'none';
  const victoryModal = document.getElementById('victoryModal');
  if (victoryModal) victoryModal.style.display = 'none';
  closeBoredom();
  if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
  if (boredomModal) boredomModal.style.pointerEvents = 'none';
  state = 'MENU';
  save.telemetry.bestSurvivalSec = Math.max(save.telemetry.bestSurvivalSec, Math.round(elapsed));
  save.telemetry.maxLevelReached = Math.max(save.telemetry.maxLevelReached, player.lvl);
  save.telemetry.totalKills += player.kills;
  save.telemetry.runsHistory.push({
    survivalSec: Math.round(elapsed),
    lvl: player.lvl,
    kills: player.kills,
    hero: CLASSES[save.selectedClass].name,
    phaseReached: getCurrentPhaseNumber(),
    isVictory: false,
    overclockedModules: Array.from(overclockedSkills).map((k) => SKILLS[k]?.name || k),
  });
  saveGame();
  trackGameOver('surrender');
  renderMenu(getRunSummaryBanner('🏳️ ЗАБЕГ ЗАВЕРШЕН (СДАЛИСЬ)', 'surrender'));
  document.getElementById('menuModal')!.style.display = 'flex';
}

window.addEventListener('keydown', (e) => {
  keys[e.code] = true;
  if (e.code === 'Escape') {
    const codexModal = document.getElementById('codexModal');
    if (codexModal && codexModal.style.display === 'flex') {
      closeCodex();
      return;
    }
    const rulesModal = document.getElementById('rulesModal');
    if (rulesModal && rulesModal.style.display === 'flex') {
      closeRules();
      return;
    }
    const telemetryModal = document.getElementById('telemetryModal');
    if (telemetryModal && telemetryModal.style.display === 'flex') {
      telemetryModal.style.display = 'none';
      return;
    }
    if (state === 'PLAYING') {
      togglePause(true);
    } else if (state === 'PAUSED') {
      togglePause(false);
    }
  } else if (e.code === 'KeyL') {
    const codexModal = document.getElementById('codexModal');
    if (codexModal && codexModal.style.display === 'flex') {
      closeCodex();
    } else {
      openCodex();
    }
  } else if (ENABLE_DEV_AND_BOREDOM_UI && e.code === 'KeyK' && state === 'PLAYING') {
    triggerPlayerDeath();
  } else if (e.code === 'KeyM') {
    toggleMute();
  } else if (e.code === 'KeyN') {
    toggleMusicMute();
  } else if (e.code === 'KeyP' && e.shiftKey && state === 'PLAYING') {
    advancePhaseTest();
  } else if (e.code === 'KeyU' && e.shiftKey && state === 'PLAYING') {
    player.lvl++;
    player.nextXp = Math.floor(player.nextXp * 1.22 + 3);
    openLevelUp();
  }
});
window.addEventListener('keyup', (e) => (keys[e.code] = false));

window.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.modal')) return;
  joy.active = true;
  joy.startX = joy.curX = e.clientX;
  joy.startY = joy.curY = e.clientY;
  joy.dx = joy.dy = 0;
});

window.addEventListener('pointermove', (e) => {
  if (!joy.active) return;
  joy.curX = e.clientX;
  joy.curY = e.clientY;
  const vx = joy.curX - joy.startX;
  const vy = joy.curY - joy.startY;
  const dist = Math.hypot(vx, vy);
  if (dist > 6) {
    joy.dx = vx / dist;
    joy.dy = vy / dist;
  } else {
    joy.dx = joy.dy = 0;
  }
});

window.addEventListener('pointerup', () => {
  joy.active = false;
  joy.dx = joy.dy = 0;
});

function startGame(isRetry = false): void {
  startNewAttempt();
  hasTrackedGameOver = false;
  trackedPhases.clear();
  crCarry = 0;
  document.getElementById('menuModal')!.style.display = 'none';
  const gameOverModal = document.getElementById('gameOverModal');
  if (gameOverModal) gameOverModal.style.display = 'none';
  const victoryModal = document.getElementById('victoryModal');
  if (victoryModal) victoryModal.style.display = 'none';
  const rulesModal = document.getElementById('rulesModal');
  if (rulesModal) rulesModal.style.display = 'none';
  const telemetryModal = document.getElementById('telemetryModal');
  if (telemetryModal) telemetryModal.style.display = 'none';
  if (boredomBtn) boredomBtn.style.pointerEvents = 'auto';
  if (boredomModal) boredomModal.style.pointerEvents = 'auto';
  const cls = CLASSES[save.selectedClass];
  const maxHp = cls.hp + (save.meta.hp || 0) * 10;

  player = {
    x: 0,
    y: 0,
    r: 16,
    angle: 0,
    skinId: cls.id,
    isMoving: false,
    color: cls.color,
    hp: maxHp,
    maxHp,
    speed: cls.speed,
    dmgMult: 1 + (save.meta.dmg || 0) * 0.15,
    magnetR: 120 * (1 + (save.meta.magnet || 0) * 0.3),
    lvl: 1,
    xp: 0,
    nextXp: 5,
    kills: 0,
    runGold: 0,
    skills: { [cls.startSkill]: 1 },
    timers: { blaster: 0, lightning: 0, nova: 0, chakram: 0, bladeAngle: 0, drone: 0, regen: 0 },
    invuln: 0,
  };

  const pauseModal = document.getElementById('pauseModal');
  if (pauseModal) pauseModal.style.display = 'none';

  bullets = [];
  enemyBullets = [];
  enemies = [];
  gems = [];
  medkits = [];
  floatTexts = [];
  particles = [];
  lightningArcs = [];
  novaWaves = [];
  companionDrones = [];
  electricPuddles = [];
  fireRings = [];
  plasmaTrails = [];

  currentPhase = 'PHASE_1';
  spawnedBossTypes = [];
  phase3StartTime = 0;
  phase3StartKills = 0;
  phase3NonSwarmKills = 0;
  phase3EventTimer = 0;
  isOverclockUnlocked = false;
  secondBossTimer = 0;
  secondBossSpawned = false;
  extractionTimer = PHASE4_EXTRACTION_TIME_SEC;
  overclockedSkills.clear();
  activeBeacon = null;
  globalMagnetTimer = 20.0;
  bladePulseTimer = 4.0;
  laserDamageTimer = 0;
  phase4ArenaCenter = { x: 0, y: 0 };
  phase4ArenaGraceTimer = 0;
  startGraceTimer = START_GRACE_SEC;
  player.invuln = Math.round(START_GRACE_SEC * 60);
  bgmUnlocked = true;
  syncBgmPlayback();

  elapsed = 0;
  spawnTimer = ENEMY_SPAWN_INTERVAL / 1000;
  nextBossThreshold = isHardcore
    ? PHASE2_HARDCORE_KILLS
    : (PHASE2_TRIGGER_MODE === 'kills' ? PHASE2_KILLS_THRESHOLD : PHASE2_TIME_THRESHOLD_SEC);
  bossSpawnCount = 0;
  bossWarningTimer = 0;
  currentMedkitDropChance = MEDKIT_DROP_CHANCE;
  // Стартовая группа врагов для активного старта (ENEMY_BASE_COUNT = 16)
  for (let k = 0; k < ENEMY_BASE_COUNT; k++) {
    spawnEnemy('normal');
  }

  state = 'PLAYING';
  lastTime = performance.now();

  const hcPill = document.getElementById('hardcorePill');
  if (hcPill) hcPill.style.display = isHardcore ? 'inline-block' : 'none';

  save.telemetry.totalRuns++;
  save.telemetry.classPicks[cls.name] = (save.telemetry.classPicks[cls.name] || 0) + 1;
  saveGame();
  track('game_start', {
    hero_id: cls.id,
    is_hardcore: isHardcore,
    is_retry: isRetry,
  });
  if (isRetry) {
    track('game_retry', {
      hero_id: cls.id,
      is_hardcore: isHardcore,
    });
  }
  updateHud();
}

function addFloatText(x: number, y: number, text: string, color = '#fff', size = 14): void {
  if (floatTexts.length >= MAX_FLOAT_TEXTS) {
    floatTexts.shift();
  }
  floatTexts.push({
    x: x + (Math.random() - 0.5) * 14,
    y: y - 10,
    text,
    color,
    size,
    life: 1,
  });
}

function addParticles(x: number, y: number, color: string, count = 10, speed = 3.5): void {
  const freeSlots = MAX_PARTICLES - particles.length;
  if (freeSlots <= 0) return;
  const spawnCount = Math.min(count, freeSlots);
  for (let i = 0; i < spawnCount; i++) {
    const a = Math.random() * Math.PI * 2;
    const s = Math.random() * speed + 0.8;
    particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, color });
  }
}

function spawnGem(x: number, y: number, xp: number, isBoss = false): void {
  if (!isBoss && gems.length >= MAX_GEMS) {
    // Сливаем XP в существующий обычный кристалл, чтобы не терять опыт и не перегружать рендер
    const target = gems[gems.length - 1];
    if (target && !target.isBoss) {
      target.xp += xp;
      return;
    }
  }
  gems.push({ x, y, xp, isBoss });
}

function openLevelUp(): void {
  state = 'LEVEL_UP';
  joy.active = false;
  joy.dx = joy.dy = 0;
  pauseBoredom();
  if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
  if (boredomModal) boredomModal.style.pointerEvents = 'none';
  playSound('levelup');

  // Полное восстановление HP до максимума при повышении уровня
  const healedAmount = Math.max(0, player.maxHp - player.hp);
  player.hp = player.maxHp;
  if (healedAmount > 0) {
    addFloatText(player.x, player.y - 25, `ПОЛНЫЙ ХИЛ! +${Math.round(healedAmount)} HP`, '#00ffcc', 18);
    addParticles(player.x, player.y, '#00ffcc', 12, 3);
    playSound('heal');
  }
  updateHud();

  const box = document.getElementById('upgradeChoices')!;
  box.innerHTML = '';

  // 1. Обычные доступные навыки
  const normalPicks = Object.keys(SKILLS)
    .filter((k) => (player.skills[k] || 0) < SKILLS[k].max)
    .map((k) => ({ kind: 'normal' as const, key: k }));

  // 2. Оверклок эволюции (только если Фаза 2 пройдена и открыт Overclock)
  const overclockPicks = isOverclockUnlocked
    ? Object.keys(OVERCLOCK_SKILLS)
        .filter((k) => (player.skills[k] || 0) >= (SKILLS[k]?.max || 5) && !overclockedSkills.has(k))
        .map((k) => ({ kind: 'overclock' as const, key: k }))
    : [];

  const allAvailable = [...normalPicks, ...overclockPicks];

  if (allAvailable.length === 0) {
    player.hp = player.maxHp;
    const bonusCr = awardCredits(25);
    addFloatText(player.x, player.y - 20, `МАКС УРОВЕНЬ! ПОЛНЫЙ ХИЛ / +${bonusCr} CR`, '#ffd700', 16);
    playSound('heal');
    state = 'PLAYING';
    lastTime = performance.now();
    if (boredomBtn) boredomBtn.style.pointerEvents = 'auto';
    if (boredomModal) boredomModal.style.pointerEvents = 'auto';
    updateHud();
    return;
  }

  const picks = allAvailable.sort(() => Math.random() - 0.5).slice(0, 3);

  picks.forEach((pick) => {
    const k = pick.key;
    if (pick.kind === 'overclock') {
      const oc = OVERCLOCK_SKILLS[k];
      const div = document.createElement('div');
      div.className = 'card lvl-card overclock';
      div.style.setProperty('--accent', oc.color);
      div.style.setProperty('--accent-glow', `${oc.color}66`);

      div.innerHTML = `
        <div>
          <div class="lvl-card-top">
            <div class="skill-icon-wrap" style="color:${oc.color}">${oc.icon}</div>
            <span class="lvl-card-badge overclock">★ [ОВЕРКЛОК] ЭВОЛЮЦИЯ</span>
          </div>
          <h3 style="color:${oc.color}">${oc.title}</h3>
          <p>${oc.desc}</p>
        </div>
        <div class="lvl-stars-row">
          <span style="font-size:12px; font-weight:800; color:#ffd700; text-shadow:0 0 8px rgba(255,215,0,0.5);">
            ⚡ ФИНАЛЬНАЯ ЭВОЛЮЦИЯ МОДУЛЯ
          </span>
        </div>
      `;

      div.onclick = () => {
        playSound('upgrade');
        overclockedSkills.add(k);
        addFloatText(player.x, player.y - 25, `ЭВОЛЮЦИЯ: ${oc.title}!`, oc.color, 18);
        save.telemetry.skillPickCounts[oc.title] = (save.telemetry.skillPickCounts[oc.title] || 0) + 1;
        saveGame();
        track('upgrade_selected', {
          upgrade_id: k,
          new_level: 'overclock',
          phase: getCurrentPhaseNumber(),
        });

        document.getElementById('levelModal')!.style.display = 'none';

        if (player.xp >= player.nextXp) {
          player.xp -= player.nextXp;
          player.lvl++;
          player.nextXp = Math.floor(player.nextXp * 1.22 + 3);
          openLevelUp();
        } else {
          state = 'PLAYING';
          lastTime = performance.now();
          resumeBoredom();
          if (boredomBtn) boredomBtn.style.pointerEvents = 'auto';
          if (boredomModal) boredomModal.style.pointerEvents = 'auto';
          updateHud();
        }
      };

      box.appendChild(div);
    } else {
      const curLvl = player.skills[k] || 0;
      const nextLvl = curLvl + 1;
      const sk = SKILLS[k];
      const isNew = curLvl === 0;

      let starsHtml = '';
      for (let s = 1; s <= sk.max; s++) {
        if (s <= curLvl) {
          starsHtml += `<span class="star active">★</span>`;
        } else if (s === nextLvl) {
          starsHtml += `<span class="star next">★</span>`;
        } else {
          starsHtml += `<span class="star">☆</span>`;
        }
      }

      const div = document.createElement('div');
      div.className = 'card lvl-card';
      div.style.setProperty('--accent', sk.color);
      div.style.setProperty('--accent-glow', `${sk.color}66`);

      div.innerHTML = `
        <div>
          <div class="lvl-card-top">
            <div class="skill-icon-wrap" style="color:${sk.color}">${sk.icon}</div>
            <span class="lvl-card-badge ${isNew ? 'new' : 'upgrade'}">
              ${isNew ? '★ НОВОЕ' : `УРОВЕНЬ ${nextLvl}`}
            </span>
          </div>
          <h3 style="color:${sk.color}">${sk.name}</h3>
          <p>${sk.desc}</p>
        </div>
        <div class="lvl-stars-row">
          ${starsHtml}
          <span style="font-size:11px; font-weight:700; color:#94a3b8; margin-left:auto;">
            УР ${nextLvl}/${sk.max}
          </span>
        </div>
      `;

      div.onclick = () => {
        playSound('upgrade');
        player.skills[k] = nextLvl;
        if (k === 'speed') {
          player.speed *= 1.18;
          player.hp = Math.min(player.maxHp, player.hp + 25);
        }
        if (k === 'overclock') {
          player.dmgMult *= 1.25;
        }
        if (k === 'magnet') {
          player.magnetR *= 1.45;
          player.hp = Math.min(player.maxHp, player.hp + 30);
        }
        if (k === 'regen') {
          player.hp = Math.min(player.maxHp, player.hp + 12);
          addFloatText(player.x, player.y - 15, '+12 HP', '#10b981', 16);
        }

        save.telemetry.skillPickCounts[sk.name] = (save.telemetry.skillPickCounts[sk.name] || 0) + 1;
        saveGame();
        track('upgrade_selected', {
          upgrade_id: k,
          new_level: nextLvl,
          phase: getCurrentPhaseNumber(),
        });

        document.getElementById('levelModal')!.style.display = 'none';

        if (player.xp >= player.nextXp) {
          player.xp -= player.nextXp;
          player.lvl++;
          player.nextXp = Math.floor(player.nextXp * 1.22 + 3);
          openLevelUp();
        } else {
          state = 'PLAYING';
          lastTime = performance.now();
          resumeBoredom();
          if (boredomBtn) boredomBtn.style.pointerEvents = 'auto';
          if (boredomModal) boredomModal.style.pointerEvents = 'auto';
          updateHud();
        }
      };
      box.appendChild(div);
    }
  });

  document.getElementById('levelModal')!.style.display = 'flex';
}

function spawnEnemy(
  type: 'normal' | 'runner' | 'tank' | 'boss' | 'shooter' | 'kamikaze' = 'normal',
  bossKind?: 'dreadnought' | 'archon' | 'singularity'
): void {
  const angle = Math.random() * Math.PI * 2;
  const dist = Math.max(W, H) * 0.58 + 60;
  const x = player.x + Math.cos(angle) * dist;
  const y = player.y + Math.sin(angle) * dist;

  const hcHpMult = isHardcore ? 1.45 : 1.0;
  const hcSpeedMult = isHardcore ? 1.25 : 1.0;
  const phaseBossHpMult = currentPhase === 'PHASE_4_DUAL_BOSS' ? PHASE4_BOSS_HP_MULT : 1.0;
  const extractionHpMult = currentPhase === 'PHASE_4_EXTRACTION' ? 0.75 : 1.0;

  if (type === 'boss') {
    const kind = bossKind || 'dreadnought';
    if (kind === 'archon') {
      const hp = Math.round((1650 + elapsed * 18) * hcHpMult * PHASE2_BOSS_HP_SCALE * phaseBossHpMult);
      enemies.push({
        type: 'boss',
        bossType: 'archon',
        bossName: 'ШТОРМ-АРХОНТ ТЕСЛЫ',
        x,
        y,
        r: 36,
        hp,
        maxHp: hp,
        speed: 1.25 * hcSpeedMult * PHASE2_BOSS_SPEED_SCALE,
        dmg: 28,
        color: '#b829ff',
        sides: 8,
        xp: 35,
        gold: 35,
        pushX: 0,
        pushY: 0,
        bossTimer: 75,
        specialTimer: 140,
        dashTime: 0,
        fieldRadius: 195,
        fieldZapTimer: 25,
        burstCount: 0,
        burstTimer: 0,
        spinAngle: 0,
      });
    } else if (kind === 'singularity') {
      const hp = Math.round((2200 + elapsed * 22) * hcHpMult * PHASE2_BOSS_HP_SCALE * phaseBossHpMult);
      enemies.push({
        type: 'boss',
        bossType: 'singularity',
        bossName: 'СИНГУЛЯРНОСТЬ БЕЗДНЫ',
        x,
        y,
        r: 38,
        hp,
        maxHp: hp,
        speed: 1.2 * hcSpeedMult * PHASE2_BOSS_SPEED_SCALE,
        dmg: 30,
        color: '#ff6600',
        sides: 10,
        xp: 45,
        gold: 50,
        pushX: 0,
        pushY: 0,
        bossTimer: 35,
        specialTimer: 180,
        dashTime: 0,
      });
    } else {
      const hp = Math.round((1100 + elapsed * 14) * hcHpMult * PHASE2_BOSS_HP_SCALE * phaseBossHpMult);
      enemies.push({
        type: 'boss',
        bossType: 'dreadnought',
        bossName: 'КИБЕР-ДРЕДНОУТ',
        x,
        y,
        r: 34,
        hp,
        maxHp: hp,
        speed: 1.35 * hcSpeedMult * PHASE2_BOSS_SPEED_SCALE,
        dmg: 26,
        color: '#ff0055',
        sides: 6,
        xp: 30,
        gold: 30,
        pushX: 0,
        pushY: 0,
        bossTimer: 70,
        specialTimer: 120,
        dashTime: 0,
      });
    }
  } else {
    const canBeElite = currentPhase === 'PHASE_3_ESCALATION' || currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION';
    const isElite = canBeElite && Math.random() < PHASE3_ELITE_SPAWN_CHANCE;

    const currentPhaseIndex = Math.min(3, Math.max(0, getCurrentPhaseNumber() - 1));
    const hpPhaseMult = ENEMY_HP_PHASE_SCALE[currentPhaseIndex];
    const timeHpMult = 1 + (elapsed / 60) * 0.18;
    const commonHpMult = hpPhaseMult * timeHpMult * (isHardcore ? 1.35 : 1.0) * extractionHpMult;

    if (type === 'tank') {
      let hp = Math.round(42 * commonHpMult);
      let r = 20;
      let xp = 6;
      let gold = 3;
      let color = '#ff8800';
      if (isElite) {
        hp = Math.round(hp * PHASE3_ELITE_HP_MULT);
        r = Math.round(r * 1.4);
        xp = Math.round(xp * PHASE3_ELITE_XP_MULT);
        gold += PHASE3_ELITE_CR_DROP;
        color = '#e040fb';
      }
      enemies.push({
        type: 'tank',
        x,
        y,
        r,
        hp,
        maxHp: hp,
        speed: 0.95 * hcSpeedMult,
        dmg: 14,
        color,
        sides: 5,
        xp,
        gold,
        pushX: 0,
        pushY: 0,
        isElite,
      });
    } else if (type === 'shooter') {
      let hp = Math.round(20 * commonHpMult);
      let r = 15;
      let xp = 4;
      let gold = 2;
      let color = '#ff3366';
      if (isElite) {
        hp = Math.round(hp * PHASE3_ELITE_HP_MULT);
        r = Math.round(r * 1.4);
        xp = Math.round(xp * PHASE3_ELITE_XP_MULT);
        gold += PHASE3_ELITE_CR_DROP;
        color = '#e040fb';
      }
      enemies.push({
        type: 'shooter',
        x,
        y,
        r,
        hp,
        maxHp: hp,
        speed: 1.15 * hcSpeedMult,
        dmg: 8,
        color,
        sides: 8,
        xp,
        gold,
        pushX: 0,
        pushY: 0,
        shootCooldown: 40 + Math.random() * 50,
        isElite,
      });
    } else if (type === 'kamikaze') {
      let hp = Math.round(10 * commonHpMult);
      let r = 11;
      let xp = 3;
      let gold = 2;
      let color = '#ff3b00';
      if (isElite) {
        hp = Math.round(hp * PHASE3_ELITE_HP_MULT);
        r = Math.round(r * 1.4);
        xp = Math.round(xp * PHASE3_ELITE_XP_MULT);
        gold += PHASE3_ELITE_CR_DROP;
        color = '#e040fb';
      }
      enemies.push({
        type: 'kamikaze',
        x,
        y,
        r,
        hp,
        maxHp: hp,
        speed: 3.35 * hcSpeedMult,
        dmg: 14,
        color,
        sides: 3,
        xp,
        gold,
        pushX: 0,
        pushY: 0,
        isElite,
      });
    } else if (type === 'runner') {
      let hp = Math.round(13 * commonHpMult);
      let r = 12;
      let xp = 2;
      let gold = 1;
      let color = '#ff2a85';
      if (isElite) {
        hp = Math.round(hp * PHASE3_ELITE_HP_MULT);
        r = Math.round(r * 1.4);
        xp = Math.round(xp * PHASE3_ELITE_XP_MULT);
        gold += PHASE3_ELITE_CR_DROP;
        color = '#e040fb';
      }
      enemies.push({
        type: 'runner',
        x,
        y,
        r,
        hp,
        maxHp: hp,
        speed: 2.05 * hcSpeedMult,
        dmg: 8,
        color,
        sides: 4,
        xp,
        gold,
        pushX: 0,
        pushY: 0,
        isElite,
      });
    } else {
      let hp = Math.round(18 * commonHpMult);
      let r = 14;
      let xp = 2;
      let gold = 1;
      let color = '#ff4422';
      if (isElite) {
        hp = Math.round(hp * PHASE3_ELITE_HP_MULT);
        r = Math.round(r * 1.4);
        xp = Math.round(xp * PHASE3_ELITE_XP_MULT);
        gold += PHASE3_ELITE_CR_DROP;
        color = '#e040fb';
      }
      enemies.push({
        type: 'normal',
        x,
        y,
        r,
        hp,
        maxHp: hp,
        speed: 1.35 * hcSpeedMult,
        dmg: 10,
        color,
        sides: 3,
        xp,
        gold,
        pushX: 0,
        pushY: 0,
        isElite,
      });
    }
  }
}

function damageEnemy(e: Enemy, dmg: number): void {
  let isCrit = false;
  if (overclockedSkills.has('overclock') && Math.random() < 0.2) {
    isCrit = true;
    dmg *= 2.0;
  }
  let finalDmg = Math.round(dmg * player.dmgMult);
  if (e.type === 'boss') {
    // Укрепленная броня боссов (-15% входящего урона)
    finalDmg = Math.max(3, Math.round(finalDmg * 0.85));
  }
  e.hp -= finalDmg;
  e.hitFlash = e.type === 'boss' ? 8 : 4;
  const textColor = isCrit ? '#ff0033' : finalDmg > 25 ? '#ffea00' : '#ffffff';
  const textStr = isCrit ? `КРИТ! ${finalDmg}` : `${finalDmg}`;
  addFloatText(e.x, e.y - e.r, textStr, textColor, isCrit ? 18 : finalDmg > 25 ? 16 : 13);
}

function damagePlayer(dmg: number): boolean {
  if (player.invuln > 0 || startGraceTimer > 0) return false;
  player.hp -= dmg;
  player.invuln = Math.round(PLAYER_IFRAMES_DURATION_SEC * 60);
  playSound('player_hit');
  addFloatText(player.x, player.y - 20, `-${dmg} HP`, '#ff0055', 16);

  if (player.hp <= 0) {
    // Анимация взрыва осколков корабля
    for (let i = 0; i < 40; i++) {
      const pAngle = Math.random() * Math.PI * 2;
      const pSpeed = 30 + Math.random() * 220;
      particles.push({
        x: player.x,
        y: player.y,
        vx: Math.cos(pAngle) * pSpeed,
        vy: Math.sin(pAngle) * pSpeed,
        life: 0.8 + Math.random() * 0.4,
        color: Math.random() > 0.4 ? '#ff0055' : (Math.random() > 0.5 ? '#ffaa00' : '#ffffff'),
      });
    }

    playSound('game_over');
    state = 'GAME_OVER';
    closeBoredom();
    if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
    if (boredomModal) boredomModal.style.pointerEvents = 'none';

    save.telemetry.bestSurvivalSec = Math.max(save.telemetry.bestSurvivalSec, Math.round(elapsed));
    save.telemetry.maxLevelReached = Math.max(save.telemetry.maxLevelReached, player.lvl);
    save.telemetry.totalKills += player.kills;
    save.telemetry.runsHistory.push({
      survivalSec: Math.round(elapsed),
      lvl: player.lvl,
      kills: player.kills,
      hero: CLASSES[save.selectedClass].name,
      phaseReached: getCurrentPhaseNumber(),
      isVictory: false,
      overclockedModules: Array.from(overclockedSkills).map((k) => OVERCLOCK_SKILLS[k]?.title || k),
    });
    saveGame();
    trackGameOver('defeat');

    // Заполнение данных модального окна экрана поражения
    const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
    const secs = String(Math.floor(elapsed % 60)).padStart(2, '0');
    const goTimeVal = document.getElementById('goTimeVal');
    const goLvlVal = document.getElementById('goLvlVal');
    const goKillsVal = document.getElementById('goKillsVal');
    const goGoldVal = document.getElementById('goGoldVal');
    const gameOverSub = document.getElementById('gameOverSub');

    if (goTimeVal) goTimeVal.textContent = `${mins}:${secs}`;
    if (goLvlVal) goLvlVal.textContent = String(player.lvl);
    if (goKillsVal) goKillsVal.textContent = String(player.kills);
    if (goGoldVal) goGoldVal.innerHTML = `<span class="coin">C</span> +${player.runGold} CR`;
    if (gameOverSub) {
      gameOverSub.textContent = isHardcore
        ? 'Перехватчик уничтожен в режиме повышенной сложности [ХАРДКОР x2 CR]'
        : 'Ваш перехватчик не выдержал натиска кибер-дронов';
    }

    // Сохраняем карточку результата для отображения в ангаре
    lastRunSummaryHtml = getRunSummaryBanner('💀 ПОСЛЕДНИЙ ЗАБЕГ: КОРАБЛЬ УНИЧТОЖЕН', 'defeat');

    // Открываем модальное окно поражения
    const gameOverModal = document.getElementById('gameOverModal');
    if (gameOverModal) gameOverModal.style.display = 'flex';

    return true;
  }
  return false;
}

function findNearestEnemy(fromX: number, fromY: number, excludeSet: Set<Enemy> | null = null): Enemy | null {
  let best: Enemy | null = null;
  let minDist = 700;
  let nearestBoss: Enemy | null = null;
  let minBossDist = BOSS_ATTACK_RANGE;
  for (const e of enemies) {
    if (excludeSet && excludeSet.has(e)) continue;
    const d = Math.hypot(e.x - fromX, e.y - fromY);
    if (d < minDist) {
      minDist = d;
      best = e;
    }
    if (e.type === 'boss' && d <= minBossDist) {
      minBossDist = d;
      nearestBoss = e;
    }
  }
  // Приоритет огня по боссу внутри зоны поражения, если обычный враг не вплотную (< 115 px)
  if (nearestBoss && minDist > 115) {
    return nearestBoss;
  }
  return best;
}

function updateHud(): void {
  document.getElementById('hpEl')!.textContent = `HP: ${Math.max(0, Math.ceil(player.hp))} / ${player.maxHp}`;
  document.getElementById('lvlEl')!.textContent = `УР: ${player.lvl}`;

  document.getElementById('killsEl')!.textContent = `УБИЙСТВА: ${player.kills}`;
  document.getElementById('goldEl')!.innerHTML = `<span class="coin">C</span> +${player.runGold} CR`;

  const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const secs = String(Math.floor(elapsed % 60)).padStart(2, '0');
  document.getElementById('timeEl')!.textContent = `${mins}:${secs}`;
  document.getElementById('xpFill')!.style.width = `${Math.min(100, (player.xp / player.nextXp) * 100)}%`;

  const sb = document.getElementById('skillsBar')!;
  sb.innerHTML = Object.entries(player.skills)
    .map(([k, lvl]) => {
      const isOc = overclockedSkills.has(k);
      const name = isOc ? `⚡ ${OVERCLOCK_SKILLS[k]?.title || SKILLS[k].name}` : `${SKILLS[k].name} Ур.${lvl}`;
      return `<span class="skill-tag ${isOc ? 'overclock-tag' : ''}">${name}</span>`;
    })
    .join('');

  const phaseEl = document.getElementById('phaseEl');
  if (phaseEl) {
    if (currentPhase === 'PHASE_1') {
      if (PHASE2_TRIGGER_MODE === 'time') {
        const targetSec = isHardcore ? Math.round(PHASE2_TIME_THRESHOLD_SEC * 0.65) : PHASE2_TIME_THRESHOLD_SEC;
        const remSec = Math.max(0, Math.ceil(targetSec - elapsed));
        const m = String(Math.floor(remSec / 60)).padStart(2, '0');
        const s = String(remSec % 60).padStart(2, '0');
        phaseEl.innerHTML = `ФАЗА 1: РАЗГОН <span style="font-size:11px;opacity:0.8;">(ДО БОССА: ${m}:${s})</span>`;
      } else {
        const curVal = player.kills;
        const maxVal = nextBossThreshold;
        phaseEl.innerHTML = `ФАЗА 1: РАЗГОН <span style="font-size:11px;opacity:0.8;">(${curVal}/${maxVal})</span>`;
      }
      phaseEl.className = 'pill phase-pill p1';
    } else if (currentPhase === 'PHASE_2_BOSS') {
      const boss = enemies.find((e) => e.type === 'boss');
      const pct = boss ? Math.max(0, Math.round((boss.hp / boss.maxHp) * 100)) : 0;
      phaseEl.innerHTML = `ФАЗА 2: ПЕРВЫЙ РУБЕЖ <span style="font-size:11px;opacity:0.8;">(БОСС ${pct}%)</span>`;
      phaseEl.className = 'pill phase-pill p2';
    } else if (currentPhase === 'PHASE_3_ESCALATION') {
      if (PHASE4_TRIGGER_MODE === 'time') {
        const remSec = Math.max(0, Math.ceil(PHASE4_TIME_FROM_PHASE3_SEC - (elapsed - phase3StartTime)));
        const m = String(Math.floor(remSec / 60)).padStart(2, '0');
        const s = String(remSec % 60).padStart(2, '0');
        phaseEl.innerHTML = `ФАЗА 3: ЭСКАЛАЦИЯ <span style="font-size:11px;opacity:0.8;">(ФИНАЛ ЧЕРЕЗ: ${m}:${s})</span>`;
      } else {
        const curVal = phase3NonSwarmKills;
        const maxVal = PHASE4_KILLS_FROM_PHASE3;
        phaseEl.innerHTML = `ФАЗА 3: ЭСКАЛАЦИЯ <span style="font-size:11px;opacity:0.8;">(${Math.min(curVal, maxVal)}/${maxVal})</span>`;
      }
      phaseEl.className = 'pill phase-pill p3';
    } else if (currentPhase === 'PHASE_4_DUAL_BOSS') {
      const count = enemies.filter((e) => e.type === 'boss').length;
      phaseEl.innerHTML = `ФАЗА 4: ДВОЙНОЙ БОСС <span style="font-size:11px;opacity:0.8;">(ОСТАЛОСЬ: ${count})</span>`;
      phaseEl.className = 'pill phase-pill p4';
    } else if (currentPhase === 'PHASE_4_EXTRACTION') {
      phaseEl.innerHTML = `ФАЗА 4: ЭВАКУАЦИЯ <span style="font-size:11px;opacity:0.8;">(${Math.ceil(extractionTimer)}с)</span>`;
      phaseEl.className = 'pill phase-pill p4';
    }
  }
}

function update(dt: number): void {
  if (state !== 'PLAYING') return;
  elapsed += dt / 60;
  if (startGraceTimer > 0) {
    startGraceTimer = Math.max(0, startGraceTimer - dt / 60);
  }
  updateHud();
  if (player.invuln > 0) player.invuln -= dt;
  if (bossWarningTimer > 0) {
    bossWarningTimer -= dt / 60;
    if (bossWarningTimer < 0) bossWarningTimer = 0;
  }

  // 1. ДВИЖЕНИЕ ИГРОКА (Клавиатура или виртуальный джойстик)
  let mx = (keys['KeyD'] || keys['ArrowRight'] ? 1 : 0) - (keys['KeyA'] || keys['ArrowLeft'] ? 1 : 0);
  let my = (keys['KeyS'] || keys['ArrowDown'] ? 1 : 0) - (keys['KeyW'] || keys['ArrowUp'] ? 1 : 0);

  if (mx !== 0 || my !== 0) {
    const len = Math.hypot(mx, my);
    mx /= len;
    my /= len;
  } else if (joy.active) {
    mx = joy.dx;
    my = joy.dy;
  }

  const isMoving = mx !== 0 || my !== 0;
  player.isMoving = isMoving;

  // Плавный поворот корабля по направлению движения
  if (isMoving) {
    const targetAngle = Math.atan2(my, mx);
    let diff = targetAngle - player.angle;
    while (diff < -Math.PI) diff += Math.PI * 2;
    while (diff > Math.PI) diff -= Math.PI * 2;
    player.angle += diff * 0.22;

    // Реактивные искры из двигателей
    if (Math.random() < 0.45) {
      const tailX = player.x - Math.cos(player.angle) * (player.r + 2);
      const tailY = player.y - Math.sin(player.angle) * (player.r + 2);
      particles.push({
        x: tailX,
        y: tailY,
        vx: -Math.cos(player.angle) * 2.5 + (Math.random() - 0.5),
        vy: -Math.sin(player.angle) * 2.5 + (Math.random() - 0.5),
        life: 0.4,
        color: player.color,
      });
    }
  }

  const inBeacon = Boolean(activeBeacon && Math.hypot(player.x - activeBeacon.x, player.y - activeBeacon.y) <= activeBeacon.r);
  const beaconSpeedMult = inBeacon ? 1.35 : 1.0;

  player.x += mx * player.speed * beaconSpeedMult * dt;
  player.y += my * player.speed * beaconSpeedMult * dt;

  // Хроно-ускоритель (Оверклок скорости): плазменный след позади корабля
  if (isMoving && overclockedSkills.has('speed') && Math.random() < 0.28) {
    plasmaTrails.push({
      x: player.x,
      y: player.y,
      r: 16,
      life: 1.8,
      dps: 26,
      color: '#00e5ff',
    });
  }

  // 1.1 Нано-регенерация здоровья (пассивный навык)
  const regenLvl = player.skills.regen || 0;
  if (regenLvl > 0 && player.hp < player.maxHp) {
    player.timers.regen = (player.timers.regen || 0) + dt;
    if (player.timers.regen >= 60) {
      player.timers.regen = 0;
      let healAmount = Math.min(player.maxHp - player.hp, Math.round(regenLvl * 1.5));
      if (overclockedSkills.has('regen')) {
        healAmount = Math.min(player.maxHp - player.hp, healAmount * 2);
      }
      if (healAmount > 0) {
        player.hp = Math.min(player.maxHp, player.hp + healAmount);
        addFloatText(player.x + (Math.random() - 0.5) * 14, player.y - player.r - 8, `+${healAmount} HP`, '#10b981', 13);
        for (let p = 0; p < 3; p++) {
          particles.push({
            x: player.x + (Math.random() - 0.5) * player.r * 1.2,
            y: player.y + (Math.random() - 0.5) * player.r * 1.2,
            vx: (Math.random() - 0.5) * 0.8,
            vy: -1.2 - Math.random() * 0.8,
            life: 0.4,
            color: '#10b981',
          });
        }
      }
    }
  }

  // 1.2 Оверклок Орбитальных клинков (Гравитационный импульс каждые 4 сек)
  if (overclockedSkills.has('blades')) {
    bladePulseTimer -= dt / 60;
    if (bladePulseTimer <= 0) {
      bladePulseTimer = 4.0;
      playSound('nova');
      novaWaves.push({ x: player.x, y: player.y, r: 10, maxR: 190 });
      for (const e of enemies) {
        const d = Math.hypot(e.x - player.x, e.y - player.y);
        if (d < 190) {
          damageEnemy(e, 32);
          const sa = Math.atan2(e.y - player.y, e.x - player.x);
          e.pushX += Math.cos(sa) * 13;
          e.pushY += Math.sin(sa) * 13;
        }
      }
    }
  }

  // 1.3 Оверклок Магнита (Глобальный сбор кристаллов каждые 20 сек)
  if (overclockedSkills.has('magnet')) {
    globalMagnetTimer -= dt / 60;
    if (globalMagnetTimer <= 0) {
      globalMagnetTimer = 20.0;
      for (const g of gems) {
        g.x = player.x;
        g.y = player.y;
      }
      for (const mk of medkits) {
        mk.x = player.x;
        mk.y = player.y;
      }
      player.hp = Math.min(player.maxHp, player.hp + 8);
      addFloatText(player.x, player.y - 30, 'ГРАВИТАЦИОННЫЙ ИМПУЛЬС: +8 HP!', '#a855f7', 18);
      playSound('heal');
    }
  }

  // 1.4 Активный Маяк Перегрузки (Микро-ивент Фазы 3)
  if (activeBeacon) {
    activeBeacon.life -= dt / 60;
    if (activeBeacon.life <= 0) {
      activeBeacon = null;
    } else if (inBeacon) {
      // Находясь в зоне маяка: скорость перезарядки оружия удваивается (x2 пулемётный огонь)
      player.timers.blaster -= dt * 1.0;
      player.timers.lightning -= dt * 1.0;
      player.timers.nova -= dt * 1.0;
      player.timers.chakram -= dt * 1.0;
      player.timers.drone -= dt * 1.0;
      if (Math.random() < 0.25) {
        addParticles(player.x, player.y, '#00ffcc', 2, 1.5);
      }
    }
  }

  // 2. АВТОМАТИЧЕСКОЕ ОРУЖИЕ
  // 2.1 Авто-бластер
  const blasterLvl = player.skills.blaster || 0;
  if (blasterLvl > 0) {
    player.timers.blaster -= dt;
    if (player.timers.blaster <= 0) {
      const target = findNearestEnemy(player.x, player.y);
      if (target) {
        playSound('blaster');
        const baseA = Math.atan2(target.y - player.y, target.x - player.x);
        const count = blasterLvl;
        const isOcBlaster = overclockedSkills.has('blaster');

        for (let i = 0; i < count; i++) {
          const a = baseA + (i - (count - 1) / 2) * 0.14;
          if (isOcBlaster) {
            // Сдвоенный плазмомет с пробитием 2 целей
            for (let offset = -1; offset <= 1; offset += 2) {
              const perpA = a + Math.PI / 2;
              const spawnX = player.x + Math.cos(perpA) * 6 * offset;
              const spawnY = player.y + Math.sin(perpA) * 6 * offset;
              bullets.push({
                type: 'blaster',
                x: spawnX,
                y: spawnY,
                vx: Math.cos(a) * 11,
                vy: Math.sin(a) * 11,
                dmg: 14 + blasterLvl * 3,
                r: 5.5,
                color: '#00ffcc',
                life: 80,
                bounces: 0,
                lastHit: null,
                pierce: 2,
              });
            }
          } else {
            bullets.push({
              type: 'blaster',
              x: player.x,
              y: player.y,
              vx: Math.cos(a) * 10.5,
              vy: Math.sin(a) * 10.5,
              dmg: 12 + blasterLvl * 3,
              r: 5,
              color: '#00ffcc',
              life: 75,
              bounces: 0,
              lastHit: null,
            });
          }
        }
        player.timers.blaster = Math.max(14, 34 - blasterLvl * 4);
      }
    }
  }

  // 2.2 Цепная молния
  const lightLvl = player.skills.lightning || 0;
  if (lightLvl > 0) {
    player.timers.lightning -= dt;
    if (player.timers.lightning <= 0 && enemies.length > 0) {
      let curX = player.x;
      let curY = player.y;
      const hitSet = new Set<Enemy>();
      const jumps = 2 + lightLvl;
      const points = [{ x: player.x, y: player.y }];

      for (let j = 0; j < jumps; j++) {
        const t = findNearestEnemy(curX, curY, hitSet);
        if (!t || Math.hypot(t.x - curX, t.y - curY) > 360) break;
        hitSet.add(t);
        points.push({ x: t.x, y: t.y });
        damageEnemy(t, 16 + lightLvl * 6);
        addParticles(t.x, t.y, '#b829ff', 6, 3);

        // Оверклок Молнии: создание электрических луж Бури Теслы
        if (overclockedSkills.has('lightning')) {
          electricPuddles.push({
            x: t.x,
            y: t.y,
            r: 42,
            life: 3.0,
            dps: 24,
          });
        }

        curX = t.x;
        curY = t.y;
      }

      if (points.length > 1) {
        playSound('lightning');
        lightningArcs.push({ points, life: 1 });
        player.timers.lightning = Math.max(38, 75 - lightLvl * 7);
      }
    }
  }

  // 2.3 Сверхновая (Нова)
  const novaLvl = player.skills.nova || 0;
  if (novaLvl > 0) {
    player.timers.nova -= dt;
    if (player.timers.nova <= 0) {
      playSound('nova');
      const maxR = 135 + novaLvl * 28;
      novaWaves.push({ x: player.x, y: player.y, r: 10, maxR });
      const isOcNova = overclockedSkills.has('nova');

      if (isOcNova) {
        // Оверклок Новы: огненное кольцо
        fireRings.push({
          x: player.x,
          y: player.y,
          r: 20,
          maxR,
          life: 3.5,
          dps: 22,
        });
      }

      for (const e of enemies) {
        const d = Math.hypot(e.x - player.x, e.y - player.y);
        if (d < maxR) {
          damageEnemy(e, 18 + novaLvl * 7);
          const a = Math.atan2(e.y - player.y, e.x - player.x);
          e.pushX = Math.cos(a) * 9;
          e.pushY = Math.sin(a) * 9;
          if (isOcNova) {
            e.slowTimer = 90; // Заморозка на 1.5 сек
          }
        }
      }
      player.timers.nova = Math.max(75, 130 - novaLvl * 10);
    }
  }

  // 2.4 Рикошет-диск (Чакрам)
  const chakramLvl = player.skills.chakram || 0;
  if (chakramLvl > 0) {
    player.timers.chakram -= dt;
    if (player.timers.chakram <= 0) {
      const t = findNearestEnemy(player.x, player.y);
      if (t) {
        playSound('chakram');
        const a = Math.atan2(t.y - player.y, t.x - player.x);
        bullets.push({
          type: 'chakram',
          x: player.x,
          y: player.y,
          vx: Math.cos(a) * 8.5,
          vy: Math.sin(a) * 8.5,
          dmg: 15 + chakramLvl * 5,
          r: 9,
          color: '#ffea00',
          life: 140,
          bounces: 2 + chakramLvl,
          lastHit: null,
        });
        player.timers.chakram = 62;
      }
    }
  }

  // 2.5 Орбитальные клинки
  const bladeLvl = player.skills.blades || 0;
  const isBladeOverclocked = overclockedSkills.has('blades');
  const bladeSpeed = (0.024 + bladeLvl * 0.003) * (isBladeOverclocked ? 1.25 : 1.0);
  player.timers.bladeAngle += bladeSpeed * dt;
  const bladePositions: { x: number; y: number; r: number }[] = [];
  if (bladeLvl > 0) {
    const count = isBladeOverclocked ? (bladeLvl + 1) * 2 : bladeLvl + 1;
    const orbitDist = isBladeOverclocked ? 84 : 70;
    for (let i = 0; i < count; i++) {
      const a = player.timers.bladeAngle + (i * Math.PI * 2) / count;
      bladePositions.push({
        x: player.x + Math.cos(a) * (orbitDist + 8),
        y: player.y + Math.sin(a) * (orbitDist + 8),
        r: isBladeOverclocked ? 16 : 13,
      });
    }
  }

  // 2.6 Боевой дрон-спутник
  const droneLvl = player.skills.drone || 0;
  if (droneLvl > 0) {
    const desiredCount = droneLvl >= 4 ? 2 : 1;
    while (companionDrones.length < desiredCount) {
      const idx = companionDrones.length;
      companionDrones.push({
        x: player.x - 30,
        y: player.y - 30,
        vx: 0,
        vy: 0,
        angle: player.angle,
        recoil: 0,
        bobPhase: idx * Math.PI,
      });
    }
    while (companionDrones.length > desiredCount) {
      companionDrones.pop();
    }

    const isOcDrone = overclockedSkills.has('drone');
    for (let d = 0; d < companionDrones.length; d++) {
      const drone = companionDrones[d];
      drone.bobPhase += (isOcDrone ? 0.06 : 0.04) * dt;

      const flankAngle = player.angle + Math.PI + (d === 0 ? -0.85 : 0.85);
      const followDist = 48 + Math.sin(drone.bobPhase * 1.4) * 8;
      const hoverX = Math.cos(drone.bobPhase) * 12;
      const hoverY = Math.sin(drone.bobPhase * 1.2) * 10;
      const targetX = player.x + Math.cos(flankAngle) * followDist + hoverX;
      const targetY = player.y + Math.sin(flankAngle) * followDist + hoverY;

      const toTx = targetX - drone.x;
      const toTy = targetY - drone.y;
      drone.vx = drone.vx * 0.82 + toTx * (isOcDrone ? 0.065 : 0.045) * dt;
      drone.vy = drone.vy * 0.82 + toTy * (isOcDrone ? 0.065 : 0.045) * dt;
      drone.x += drone.vx * dt;
      drone.y += drone.vy * dt;

      const target = findNearestEnemy(drone.x, drone.y);
      let desiredAngle = player.angle;
      if (target && Math.hypot(target.x - drone.x, target.y - drone.y) < 380) {
        desiredAngle = Math.atan2(target.y - drone.y, target.x - drone.x);
      } else if (Math.hypot(drone.vx, drone.vy) > 0.4) {
        desiredAngle = Math.atan2(drone.vy, drone.vx);
      }

      let diffAngle = desiredAngle - drone.angle;
      while (diffAngle < -Math.PI) diffAngle += Math.PI * 2;
      while (diffAngle > Math.PI) diffAngle -= Math.PI * 2;
      drone.angle += diffAngle * 0.18 * dt;

      if (drone.recoil > 0) drone.recoil -= 0.12 * dt;

      if (Math.hypot(drone.vx, drone.vy) > 1.2 && Math.random() < 0.3) {
        particles.push({
          x: drone.x - Math.cos(drone.angle) * 8,
          y: drone.y - Math.sin(drone.angle) * 8,
          vx: -Math.cos(drone.angle) * 1.5 + (Math.random() - 0.5),
          vy: -Math.sin(drone.angle) * 1.5 + (Math.random() - 0.5),
          life: 0.25,
          color: '#00e5ff',
        });
      }
    }

    // Стрельба дронов
    player.timers.drone -= dt;
    if (player.timers.drone <= 0) {
      for (const drone of companionDrones) {
        const target = findNearestEnemy(drone.x, drone.y);
        if (target && Math.hypot(target.x - drone.x, target.y - drone.y) < 550) {
          playSound('blaster');
          const da = Math.atan2(target.y - drone.y, target.x - drone.x);
          bullets.push({
            type: 'drone',
            x: drone.x + Math.cos(da) * 6,
            y: drone.y + Math.sin(da) * 6,
            vx: Math.cos(da) * (isOcDrone ? 14 : 12),
            vy: Math.sin(da) * (isOcDrone ? 14 : 12),
            dmg: (11 + droneLvl * 4) * (isOcDrone ? 1.35 : 1.0),
            r: isOcDrone ? 5.5 : 4.5,
            color: '#00e5ff',
            life: 60,
            bounces: 0,
            lastHit: null,
            pierce: isOcDrone ? 1 : 0,
          });
          drone.recoil = 3.5;
          addParticles(drone.x + Math.cos(da) * 6, drone.y + Math.sin(da) * 6, '#00e5ff', 3, 2);
        }
      }
      player.timers.drone = Math.max(14, 34 - droneLvl * 3.5);
    }
  }

  // 3. СНАРЯДЫ ИГРОКА
  for (let i = bullets.length - 1; i >= 0; i--) {
    const b = bullets[i];
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.life -= dt;
    if (b.life <= 0) {
      bullets.splice(i, 1);
      continue;
    }

    let removeBullet = false;
    for (const e of enemies) {
      if (b.lastHit === e) continue;
      if (Math.hypot(e.x - b.x, e.y - b.y) < e.r + b.r) {
        damageEnemy(e, b.dmg);
        addParticles(b.x, b.y, b.color, 5, 2.5);
        b.lastHit = e;

        // Оверклок Чакрама: спавн 2 мини-дисков
        if (b.type === 'chakram' && overclockedSkills.has('chakram') && !b.isMiniChakram) {
          for (let s = -1; s <= 1; s += 2) {
            const splitA = Math.atan2(b.vy, b.vx) + s * 0.55;
            bullets.push({
              type: 'chakram',
              x: b.x,
              y: b.y,
              vx: Math.cos(splitA) * 9,
              vy: Math.sin(splitA) * 9,
              dmg: Math.round(b.dmg * 0.6),
              r: 6,
              color: '#ffd700',
              life: 60,
              bounces: 1,
              lastHit: e,
              isMiniChakram: true,
            });
          }
        }

        if (b.pierce && b.pierce > 0) {
          b.pierce--;
        } else if (b.bounces > 0) {
          b.bounces--;
          const nextTarget = findNearestEnemy(b.x, b.y, new Set([e]));
          if (nextTarget) {
            const na = Math.atan2(nextTarget.y - b.y, nextTarget.x - b.x);
            b.vx = Math.cos(na) * 8.5;
            b.vy = Math.sin(na) * 8.5;
          } else {
            b.vx *= -1;
            b.vy *= -1;
          }
        } else {
          removeBullet = true;
        }
        break;
      }
    }

    if (removeBullet) {
      bullets.splice(i, 1);
    }
  }

  // 3.1 СНАРЯДЫ ВРАГОВ
  for (let i = enemyBullets.length - 1; i >= 0; i--) {
    const eb = enemyBullets[i];
    eb.x += eb.vx * dt;
    eb.y += eb.vy * dt;
    eb.life -= dt;

    const hitPlayer = Math.hypot(eb.x - player.x, eb.y - player.y) < eb.r + player.r;
    const isExpired = eb.life <= 0;

    // Уничтожение вражеских снарядов при касании кибер-клинков
    if (bladePositions.length > 0) {
      let sliced = false;
      for (const bl of bladePositions) {
        if (Math.hypot(eb.x - bl.x, eb.y - bl.y) < eb.r + bl.r) {
          sliced = true;
          break;
        }
      }
      if (sliced) {
        addParticles(eb.x, eb.y, isBladeOverclocked ? '#ffd700' : '#ff2a85', 7, 2.2);
        playSound('chakram');
        enemyBullets.splice(i, 1);
        continue;
      }
    }

    if (eb.isExplosive && (isExpired || hitPlayer)) {
      const blastR = eb.blastRadius || 48;
      novaWaves.push({ x: eb.x, y: eb.y, r: 8, maxR: blastR });
      addParticles(eb.x, eb.y, '#ff6600', 14, 3.5);
      playSound('explosion');

      const distP = Math.hypot(player.x - eb.x, player.y - eb.y);
      if (distP < blastR + player.r && player.invuln <= 0) {
        const isDead = damagePlayer(eb.dmg);
        enemyBullets.splice(i, 1);
        if (isDead) return;
        continue;
      }
      enemyBullets.splice(i, 1);
      continue;
    }

    if (isExpired) {
      enemyBullets.splice(i, 1);
      continue;
    }

    if (hitPlayer) {
      addParticles(eb.x, eb.y, eb.color, 6, 2.5);
      const isDead = damagePlayer(eb.dmg);
      enemyBullets.splice(i, 1);
      if (isDead) return;
    }
  }

  // 4. УПРАВЛЕНИЕ 4 ФАЗАМИ И СПАВНЕРОМ ВРАГОВ
  const bossNames: Record<string, string> = {
    dreadnought: 'КИБЕР-ДРЕДНОУТ',
    archon: 'ШТОРМ-АРХОНТ ТЕСЛЫ',
    singularity: 'СИНГУЛЯРНОСТЬ БЕЗДНЫ',
  };
  const bossColors: Record<string, string> = {
    dreadnought: '#ff0055',
    archon: '#b829ff',
    singularity: '#ff6600',
  };

  // 4.1 Переход из Фазы 1 в Фазу 2 (Первый Босс)
  if (currentPhase === 'PHASE_1') {
    const isP2Trigger =
      PHASE2_TRIGGER_MODE === 'kills'
        ? player.kills >= (isHardcore ? PHASE2_HARDCORE_KILLS : PHASE2_KILLS_THRESHOLD)
        : elapsed >= (isHardcore ? Math.round(PHASE2_TIME_THRESHOLD_SEC * 0.65) : PHASE2_TIME_THRESHOLD_SEC);

    if (isP2Trigger) {
      currentPhase = 'PHASE_2_BOSS';
      trackPhaseReached(2);
      const bossKinds: ('dreadnought' | 'archon' | 'singularity')[] = ['dreadnought', 'archon', 'singularity'];
      const chosenBoss = bossKinds[Math.floor(Math.random() * bossKinds.length)];
      spawnedBossTypes = [chosenBoss];
      spawnEnemy('boss', chosenBoss);

      bossWarningTimer = PHASE2_ALERT_DURATION_SEC;
      bossWarningText = `⚠ ВНИМАНИЕ: ${bossNames[chosenBoss]}! ⚠`;
      bossWarningSub = 'ФАЗА 2: ПЕРВЫЙ РУБЕЖ — УНИЧТОЖЬТЕ БОССА ДЛЯ ЭВОЛЮЦИИ';
      bossWarningColor = bossColors[chosenBoss];
      playSound('boss_spawn');
    }
  }

  // 4.2 Микро-ивенты и Переход из Фазы 3 в Фазу 4
  if (currentPhase === 'PHASE_3_ESCALATION') {
    phase3EventTimer -= dt / 60;
    if (phase3EventTimer <= 0) {
      phase3EventTimer = PHASE3_EVENT_INTERVAL_SEC;
      const eventPick = Math.floor(Math.random() * 3);

      if (eventPick === 0) {
        // Микро-ивент 1: Рой камикадзе
        bossWarningTimer = 3.5;
        bossWarningText = '⚠ ВСПЛЕСК МАТРИЦЫ: РОЙ КАМИКАДЗЕ! ⚠';
        bossWarningSub = 'ГРУППА ДРОНОВ-САМОУБИЙЦ ПЕРЕСЕКАЕТ СЕКТОР';
        bossWarningColor = '#ff3b00';
        playSound('enemy_shoot');
        for (let k = 0; k < 14; k++) {
          const offset = (k - 7) * 45;
          enemies.push({
            type: 'kamikaze',
            isSwarm: true,
            x: player.x + 620 + offset,
            y: player.y - 620 + offset,
            r: 11,
            hp: 6,
            maxHp: 6,
            speed: 3.6,
            dmg: 14,
            color: '#ff3b00',
            sides: 3,
            xp: 2,
            gold: 2,
            pushX: 0,
            pushY: 0,
          });
        }
      } else if (eventPick === 1) {
        // Микро-ивент 2: Дрон-конвой
        const convoyCrLabel = Math.round(80 * PLAYER_CR_GAIN_MULT);
        bossWarningTimer = 4.0;
        bossWarningText = `💰 ПЕРЕХВАТ: ГРУЗОВОЙ КОНВОЙ! (+${convoyCrLabel} CR) 💰`;
        bossWarningSub = 'УНИЧТОЖЬТЕ ТЯЖЕЛЫЙ ТРАНСПОРТ ДЛЯ ПОЛУЧЕНИЯ КРЕДИТОВ';
        bossWarningColor = '#ffd700';
        playSound('boss_spawn');
        const ang = Math.random() * Math.PI * 2;
        enemies.push({
          type: 'tank',
          isConvoy: true,
          x: player.x + Math.cos(ang) * 550,
          y: player.y + Math.sin(ang) * 550,
          r: 26,
          hp: 320,
          maxHp: 320,
          speed: 0.85,
          dmg: 16,
          color: '#ffd700',
          sides: 6,
          xp: 12,
          gold: 80,
          pushX: 0,
          pushY: 0,
          targetVx: -Math.cos(ang) * 0.85,
          targetVy: -Math.sin(ang) * 0.85,
        });
      } else {
        // Микро-ивент 3: Маяк перегрузки (+35% скорости корабля и огонь x2 на 20 сек)
        bossWarningTimer = 4.0;
        bossWarningText = '⚡ ЗОНА УСКОРЕНИЯ: МАЯК ПЕРЕГРУЗКИ (20 СЕК)! ⚡';
        bossWarningSub = 'НАХОДИТЕСЬ В ЗОНЕ: +35% СКОРОСТЬ КОРАБЛЯ И ОГОНЬ x2!';
        bossWarningColor = '#00ffcc';
        playSound('upgrade');
        const bx = player.x + (Math.random() - 0.5) * 400;
        const by = player.y + (Math.random() - 0.5) * 400;
        activeBeacon = { x: bx, y: by, r: 135, life: 20.0 };
      }
    }

    // Триггер перехода в Фазу 4 (не учитывает мелких камикадзе из роя)
    const isP4Trigger =
      PHASE4_TRIGGER_MODE === 'kills'
        ? phase3NonSwarmKills >= PHASE4_KILLS_FROM_PHASE3
        : elapsed - phase3StartTime >= PHASE4_TIME_FROM_PHASE3_SEC;

    if (isP4Trigger) {
      currentPhase = 'PHASE_4_DUAL_BOSS';
      trackPhaseReached(4);
      phase4ArenaCenter = { x: Math.round(player.x), y: Math.round(player.y) };
      phase4ArenaGraceTimer = 4.0;
      laserDamageTimer = 0;
      const allBosses: ('dreadnought' | 'archon' | 'singularity')[] = ['dreadnought', 'archon', 'singularity'];
      const rem = allBosses.filter((b) => !spawnedBossTypes.includes(b));
      const firstFinalBoss = rem[0] || 'archon';
      const secondFinalBoss = rem[1] || (firstFinalBoss === 'archon' ? 'singularity' : 'dreadnought');

      spawnedBossTypes.push(firstFinalBoss, secondFinalBoss);
      spawnEnemy('boss', firstFinalBoss);
      spawnEnemy('boss', secondFinalBoss);
      secondBossSpawned = true;

      bossWarningTimer = 5.0;
      bossWarningText = '⚠ ФАЗА 4: АПОГЕЙ! ДВОЙНОЙ БОСС! ⚠';
      bossWarningSub = `${bossNames[firstFinalBoss]} И ${bossNames[secondFinalBoss]} ВСТУПАЮТ В БОЙ ОДНОВРЕМЕННО!`;
      bossWarningColor = '#ff0033';
      playSound('boss_spawn');
    }
  }

  // 4.3 Логика Фазы 4: Двойной босс (проверка уничтожения обоих)
  if (currentPhase === 'PHASE_4_DUAL_BOSS') {
    // Проверка победы над обоими боссами -> Немедленный переход в Фазу 4 Эвакуации
    if (enemies.filter((e) => e.type === 'boss').length === 0) {
      currentPhase = 'PHASE_4_EXTRACTION';
      extractionTimer = PHASE4_EXTRACTION_TIME_SEC;
      bossWarningTimer = 5.0;
      bossWarningText = '🚁 ПРОТОКОЛ ЭВАКУАЦИИ АКТИВИРОВАН! 🚁';
      bossWarningSub = 'УДЕРЖИВАЙТЕ ЦЕНТР АРЕНЫ ДО ПРИБЫТИЯ ЧЕЛНОКА (60 СЕК)!';
      bossWarningColor = '#00ffcc';
      playSound('upgrade');
    }
  }

  // 4.4 Логика Фазы 4: Эвакуация (удержание центра арены)
  if (currentPhase === 'PHASE_4_EXTRACTION') {
    const distCenter = Math.hypot(player.x - phase4ArenaCenter.x, player.y - phase4ArenaCenter.y);
    const inZone = distCenter <= PHASE4_EXTRACTION_RADIUS;
    if (inZone) {
      extractionTimer -= dt / 60;
    } else {
      extractionTimer -= (dt / 60) * 0.4; // Вне зоны таймер идет на 60% медленнее
    }

    if (extractionTimer <= 0) {
      triggerVictory();
      return;
    }
  }

  // 4.5 Лазерный периметр Фазы 4 (границы арены 960px)
  if (currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION') {
    const ARENA_LIMIT = 1100 - PHASE4_ARENA_BORDER_PADDING;
    if (phase4ArenaGraceTimer > 0) {
      phase4ArenaGraceTimer -= dt / 60;
    }
    const isOutsideArena =
      Math.abs(player.x - phase4ArenaCenter.x) > ARENA_LIMIT ||
      Math.abs(player.y - phase4ArenaCenter.y) > ARENA_LIMIT;

    if (isOutsideArena) {
      if (phase4ArenaGraceTimer <= 0) {
        laserDamageTimer -= dt / 60;
        if (laserDamageTimer <= 0) {
          laserDamageTimer = 0.35;
          const tickDmg = Math.max(1, Math.round(PHASE4_BORDER_DPS * 0.35));
          damagePlayer(tickDmg);
          playSound('enemy_shoot');
          addFloatText(player.x, player.y - 25, `ВНЕ АРЕНЫ! -${tickDmg}`, '#ff0033', 15);
          addParticles(player.x, player.y, '#ff0033', 8, 2.5);
        }
      }
    } else {
      laserDamageTimer = 0;
    }
  }

  // 4.6 Спавн регулярных волн мобов с динамическим лимитом по фазам
  let maxEnemies = ENEMY_MAX_CAP_PHASE1;
  if (currentPhase === 'PHASE_2_BOSS') {
    maxEnemies = ENEMY_MAX_CAP_PHASE2;
  } else if (currentPhase === 'PHASE_3_ESCALATION') {
    maxEnemies = ENEMY_MAX_CAP_PHASE3;
  } else if (currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION') {
    maxEnemies = ENEMY_MAX_CAP_PHASE4;
  }

  spawnTimer -= dt / 60;
  if (spawnTimer <= 0) {
    const batch = currentPhase === 'PHASE_1'
      ? (Math.random() < 0.65 ? 2 : (Math.random() < 0.35 ? 3 : 1))
      : (Math.random() < 0.6 ? 2 : 3);
    for (let b = 0; b < batch; b++) {
      if (enemies.length < maxEnemies) {
        const r = Math.random();
        if (elapsed > 40 && r < 0.16) {
          spawnEnemy('tank');
        } else if (elapsed > 25 && r < 0.38) {
          spawnEnemy('shooter');
        } else if (elapsed > 18 && r < 0.58) {
          spawnEnemy('kamikaze');
        } else if (elapsed > 8 && r < 0.8) {
          spawnEnemy('runner');
        } else {
          spawnEnemy('normal');
        }
      }
    }

    if (currentPhase === 'PHASE_3_ESCALATION') {
      spawnTimer = Math.max(ENEMY_MIN_SPAWN_INTERVAL / 1000, PHASE3_SPAWN_INTERVAL / 1000);
    } else if (currentPhase === 'PHASE_4_EXTRACTION') {
      spawnTimer = 0.38;
    } else if (currentPhase === 'PHASE_1') {
      // Плавный разгон от ENEMY_SPAWN_INTERVAL (0.58с) до 0.30с к концу фазы 1 (150 сек)
      const progress = Math.min(1.0, elapsed / PHASE2_TIME_THRESHOLD_SEC);
      spawnTimer = Math.max(0.30, (ENEMY_SPAWN_INTERVAL / 1000) - progress * 0.28);
    } else {
      spawnTimer = Math.max(ENEMY_MIN_SPAWN_INTERVAL / 1000, 0.55 - (elapsed - PHASE2_TIME_THRESHOLD_SEC) * 0.003);
    }
  }

  for (let i = enemies.length - 1; i >= 0; i--) {
    const e = enemies[i];
    if (e.bladeCd && e.bladeCd > 0) e.bladeCd -= dt;

    // Урон от клинков
    for (const bl of bladePositions) {
      if (Math.hypot(e.x - bl.x, e.y - bl.y) < e.r + bl.r && (!e.bladeCd || e.bladeCd <= 0)) {
        const hitDmg = Math.round((11 + bladeLvl * 4) * (isBladeOverclocked ? 1.4 : 1.0));
        damageEnemy(e, hitDmg);
        e.bladeCd = isBladeOverclocked ? 13 : 18;
        addParticles(e.x, e.y, isBladeOverclocked ? '#ffd700' : '#ff2a85', 5, 2.5);
      }
    }

    // Расталкивание врагов (проверка квадрата расстояния без atan2/cos/sin)
    for (let j = 0; j < enemies.length; j++) {
      if (i === j) continue;
      const other = enemies[j];
      const dx = e.x - other.x;
      const dy = e.y - other.y;
      const minSep = e.r + other.r;
      const distSq = dx * dx + dy * dy;
      if (distSq > 0 && distSq < minSep * minSep) {
        const sepDist = Math.sqrt(distSq);
        const factor = ((minSep - sepDist) * 0.08) / sepDist;
        e.x += dx * factor;
        e.y += dy * factor;
      }
    }

    if (e.hp <= 0) {
      if (e.type === 'kamikaze') {
        const blastR = 72;
        playSound('explosion');
        addParticles(e.x, e.y, '#ff3b00', 25, 4.5);
        addParticles(e.x, e.y, '#ffea00', 15, 3.5);
        novaWaves.push({ x: e.x, y: e.y, r: 8, maxR: blastR });

        const distP = Math.hypot(player.x - e.x, player.y - e.y);
        if (distP < blastR + player.r && player.invuln <= 0) {
          if (damagePlayer(14)) return;
        }

        for (const other of enemies) {
          if (other === e) continue;
          const distO = Math.hypot(other.x - e.x, other.y - e.y);
          if (distO < blastR + other.r) {
            damageEnemy(other, 24);
            const sa = Math.atan2(other.y - e.y, other.x - e.x);
            other.pushX += Math.cos(sa) * 7;
            other.pushY += Math.sin(sa) * 7;
          }
        }
      } else {
        addParticles(e.x, e.y, e.color, e.type === 'boss' ? 35 : 10, 4);
      }

      // Смерть первого босса в Фазе 2: Триггер Фазы 3, Ядро Пробуждения и отталкивающая волна
      if (e.type === 'boss' && currentPhase === 'PHASE_2_BOSS') {
        currentPhase = 'PHASE_3_ESCALATION';
        trackPhaseReached(3);
        phase3StartTime = elapsed;
        phase3StartKills = player.kills;
        phase3NonSwarmKills = 0;
        phase3EventTimer = PHASE3_EVENT_INTERVAL_SEC;
        isOverclockUnlocked = true;

        const coreCr = awardCredits(50);
        addFloatText(e.x, e.y - 30, `ЯДРО ПРОБУЖДЕНИЯ! +${coreCr} CR`, '#ffd700', 20);

        for (let k = 0; k < 10; k++) {
          spawnGem(
            e.x + (Math.random() - 0.5) * 60,
            e.y + (Math.random() - 0.5) * 60,
            6,
            false
          );
        }

        // Взрывная волна отталкивает мелких врагов на 300px
        for (const other of enemies) {
          if (other === e) continue;
          const d = Math.hypot(other.x - e.x, other.y - e.y);
          if (d < 300) {
            const sa = Math.atan2(other.y - e.y, other.x - e.x);
            other.pushX += Math.cos(sa) * 16;
            other.pushY += Math.sin(sa) * 16;
            damageEnemy(other, 35);
          }
        }

        bossWarningTimer = 4.5;
        bossWarningText = '⚡ ФАЗА 3: ПЕРЕГРУЗКА МАТРИЦЫ! ⚡';
        bossWarningSub = 'ЯДРО ПРОБУЖДЕНИЯ АКТИВИРОВАНО: ЭВОЛЮЦИЯ ОРУЖИЯ (ОВЕРКЛОК) ДОСТУПНА!';
        bossWarningColor = '#b829ff';
        playSound('boss_spawn');
      }

      const earnedGold = isHardcore ? e.gold * 2 : e.gold;
      player.kills++;
      if (currentPhase === 'PHASE_3_ESCALATION' && !e.isSwarm) {
        phase3NonSwarmKills++;
      }
      const awardedCr = awardCredits(earnedGold);
      spawnGem(e.x, e.y, e.xp, e.type === 'boss');

      if (e.isConvoy) {
        addFloatText(e.x, e.y - 25, `+${awardedCr} CR КОНВОЙ!`, '#ffd700', 18);
        for (let p = 0; p < 20; p++) {
          addParticles(e.x, e.y, '#ffd700', 4, 3);
        }
      }

      if (Math.random() < currentMedkitDropChance) {
        medkits.push({ x: e.x, y: e.y, heal: MEDKIT_HEAL_VALUE });
        currentMedkitDropChance = MEDKIT_DROP_CHANCE;
      } else {
        currentMedkitDropChance += MEDKIT_PITY_BONUS;
      }

      enemies.splice(i, 1);
      continue;
    }

    // Поведение и передвижение врагов
    if (e.hitFlash && e.hitFlash > 0) {
      e.hitFlash = Math.max(0, e.hitFlash - dt);
    }

    const phaseSpeedMult = (currentPhase === 'PHASE_3_ESCALATION' || currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION')
      ? PHASE3_ENEMY_SPEED_SCALE
      : 1.0;

    const speedMult = e.type === 'boss'
      ? PHASE2_BOSS_SPEED_SCALE
      : ENEMY_SPEED_SCALE * phaseSpeedMult;

    let effectiveSpeed = e.speed * speedMult * (1 + elapsed * ENEMY_ACCELERATION_PER_SEC);
    if (e.slowTimer && e.slowTimer > 0) {
      e.slowTimer -= dt;
      effectiveSpeed *= 0.15; // Заморозка Сингулярной вспышкой
    }

    const distToPlayer = Math.hypot(player.x - e.x, player.y - e.y);
    const aimAngle = Math.atan2(player.y - e.y, player.x - e.x);

    let moveAngle = aimAngle;
    let moveSpeed = effectiveSpeed;

    if (e.isConvoy) {
      // Конвой движется равномерно по вектору цели
      e.x += (e.targetVx || 0.8) * dt;
      e.y += (e.targetVy || 0.8) * dt;
      if (Math.hypot(e.x - player.x, e.y - player.y) > 1200) {
        // Если конвой ушел слишком далеко — разворачиваем его к игроку
        const toP = Math.atan2(player.y - e.y, player.x - e.x);
        e.targetVx = Math.cos(toP) * 0.85;
        e.targetVy = Math.sin(toP) * 0.85;
      }
    } else if (e.type === 'boss') {
      e.pushX = 0;
      e.pushY = 0;

      const isEnraged = e.hp < e.maxHp * PHASE2_BOSS_ENRAGE_HP_RATIO;
      const baseSpeed = effectiveSpeed * (isEnraged ? 1.25 : 1.0);
      const bKind = e.bossType || 'dreadnought';

      if (bKind === 'dreadnought') {
        if (e.dashTime && e.dashTime > 0) {
          e.dashTime -= dt;
          moveSpeed = baseSpeed * 2.6;
          if (Math.random() < 0.6) {
            addParticles(e.x, e.y, isEnraged ? '#ff0033' : '#ff0055', 2, 2.5);
          }
        } else {
          moveSpeed = baseSpeed;
        }

        e.bossTimer = (e.bossTimer || 70) - dt;
        if (e.bossTimer <= 0) {
          const doDash = Math.random() < 0.35 && distToPlayer > 180;
          if (doDash) {
            e.dashTime = 38;
            addFloatText(e.x, e.y - e.r - 15, 'РЫВОК!', isEnraged ? '#ff0033' : '#ff0055', 18);
            e.bossTimer = isEnraged ? 85 : 130;
          } else {
            const bulletCount = isEnraged ? 7 : 5;
            const spread = isEnraged ? 0.95 : 0.75;
            for (let b = 0; b < bulletCount; b++) {
              const bAngle = aimAngle - spread / 2 + (b / (bulletCount - 1)) * spread;
              enemyBullets.push({
                x: e.x + Math.cos(bAngle) * (e.r + 6),
                y: e.y + Math.sin(bAngle) * (e.r + 6),
                vx: Math.cos(bAngle) * 5.4,
                vy: Math.sin(bAngle) * 5.4,
                dmg: Math.round(11 + elapsed * 0.04),
                r: 6,
                color: isEnraged ? '#ff0033' : '#ff0055',
                life: 175,
              });
            }
            playSound('enemy_shoot');
            e.bossTimer = isEnraged ? 90 : 145;
          }
        }
      } else if (bKind === 'archon') {
        moveSpeed = baseSpeed * 0.92;
        const fieldR = e.fieldRadius || (isEnraged ? 235 : 195);
        e.fieldRadius = fieldR;

        if (distToPlayer <= fieldR + player.r) {
          e.fieldZapTimer = (e.fieldZapTimer || 25) - dt;
          if (e.fieldZapTimer <= 0) {
            lightningArcs.push({
              points: [{ x: e.x, y: e.y }, { x: player.x, y: player.y }],
              life: 0.85,
            });
            playSound('lightning');
            const isDead = damagePlayer(9);
            addParticles(player.x, player.y, '#b829ff', 7, 2.5);
            addFloatText(player.x, player.y - 20, 'ТОК ТЕСЛЫ!', '#b829ff', 16);
            e.fieldZapTimer = isEnraged ? 18 : 26;
            if (isDead) return;
          }
        } else {
          e.fieldZapTimer = 15;
        }

        if (e.burstCount && e.burstCount > 0) {
          e.burstTimer = (e.burstTimer || 0) - dt;
          if (e.burstTimer <= 0) {
            e.burstTimer = 5;
            e.burstCount--;
            e.spinAngle = (e.spinAngle || 0) + (isEnraged ? 0.42 : 0.35);

            const streams = isEnraged ? 5 : 4;
            for (let s = 0; s < streams; s++) {
              const bAngle = (s / streams) * Math.PI * 2 + e.spinAngle;
              enemyBullets.push({
                x: e.x + Math.cos(bAngle) * (e.r + 6),
                y: e.y + Math.sin(bAngle) * (e.r + 6),
                vx: Math.cos(bAngle) * 5.0,
                vy: Math.sin(bAngle) * 5.0,
                dmg: Math.round(9 + elapsed * 0.035),
                r: 5.5,
                color: '#b829ff',
                life: 190,
              });
            }
            playSound('enemy_shoot');
          }
        }

        e.bossTimer = (e.bossTimer || 80) - dt;
        if (e.bossTimer <= 0) {
          e.burstCount = isEnraged ? 7 : 5;
          e.burstTimer = 0;
          addFloatText(e.x, e.y - e.r - 15, 'ШТОРМ-СПИРАЛЬ!', '#b829ff', 17);
          e.bossTimer = isEnraged ? 90 : 130;
        }
      } else if (bKind === 'singularity') {
        moveSpeed = baseSpeed * 0.85;

        const vortexRadius = 320;
        if (distToPlayer < vortexRadius && distToPlayer > e.r + player.r) {
          const pull = (1 - distToPlayer / vortexRadius) * (isEnraged ? 1.35 : 0.9);
          player.x += Math.cos(aimAngle + Math.PI) * pull * dt;
          player.y += Math.sin(aimAngle + Math.PI) * pull * dt;
          if (Math.random() < 0.15) {
            novaWaves.push({ x: e.x, y: e.y, r: 8, maxR: 55 });
          }
        }

        e.bossTimer = (e.bossTimer || 45) - dt;
        if (e.bossTimer <= 0) {
          const shotCount = isEnraged ? 3 : 1;
          const spread = 0.32;
          for (let s = 0; s < shotCount; s++) {
            const bAngle = shotCount === 1 ? aimAngle : aimAngle - spread / 2 + (s / (shotCount - 1)) * spread;
            enemyBullets.push({
              x: e.x + Math.cos(bAngle) * (e.r + 8),
              y: e.y + Math.sin(bAngle) * (e.r + 8),
              vx: Math.cos(bAngle) * 5.2,
              vy: Math.sin(bAngle) * 5.2,
              dmg: Math.round(15 + elapsed * 0.04),
              r: 8.5,
              color: '#ff6600',
              life: 115,
              isExplosive: true,
              blastRadius: 48,
            });
          }
          playSound('nova');
          addFloatText(e.x, e.y - e.r - 15, 'ВЗРЫВНАЯ ПЛАЗМА!', '#ff6600', 16);
          e.bossTimer = isEnraged ? 32 : 48;
        }

        e.specialTimer = (e.specialTimer || 180) - dt;
        if (e.specialTimer <= 0) {
          addFloatText(e.x, e.y - e.r - 15, 'ПРИЗЫВ КАМИКАДЗЕ!', '#ff6600', 18);
          playSound('explosion');
          const count = isEnraged ? 3 : 2;
          for (let k = 0; k < count; k++) {
            const ka = Math.random() * Math.PI * 2;
            enemies.push({
              type: 'kamikaze',
              x: e.x + Math.cos(ka) * (e.r + 20),
              y: e.y + Math.sin(ka) * (e.r + 20),
              r: 11,
              hp: 6,
              maxHp: 6,
              speed: 3.25,
              dmg: 12,
              color: '#ff3b00',
              sides: 3,
              xp: 1,
              gold: 1,
              pushX: 0,
              pushY: 0,
            });
          }
          e.specialTimer = isEnraged ? 130 : 200;
        }
      }

      // Механика сближения босса: не позволяет боссу остаться навсегда вне экрана при беге по кругу
      if (distToPlayer > 1250) {
        const warpAngle = Math.atan2(e.y - player.y, e.x - player.x);
        e.x = player.x + Math.cos(warpAngle) * 560;
        e.y = player.y + Math.sin(warpAngle) * 560;
        novaWaves.push({ x: e.x, y: e.y, r: 10, maxR: 110 });
        addFloatText(e.x, e.y - e.r - 22, '⚡ БОСС ПРИБЛИЖАЕТСЯ!', e.color, 18);
      } else if (distToPlayer > BOSS_CATCHUP_DIST) {
        moveSpeed = Math.max(moveSpeed, player.speed * 1.38);
        if (Math.random() < 0.35) {
          addParticles(e.x, e.y, e.color, 1, 2.2);
        }
      }
    } else if (e.type === 'shooter') {
      if (distToPlayer < 200) {
        moveAngle = aimAngle + Math.PI;
        moveSpeed = effectiveSpeed * 0.85;
      } else if (distToPlayer > 330) {
        moveAngle = aimAngle;
        moveSpeed = effectiveSpeed;
      } else {
        moveAngle = aimAngle + Math.PI / 2;
        moveSpeed = effectiveSpeed * 0.55;
      }

      if (e.shootCooldown !== undefined) {
        e.shootCooldown -= dt;
        if (e.shootCooldown <= 0 && distToPlayer < 650) {
          enemyBullets.push({
            x: e.x + Math.cos(aimAngle) * (e.r + 5),
            y: e.y + Math.sin(aimAngle) * (e.r + 5),
            vx: Math.cos(aimAngle) * 5.8,
            vy: Math.sin(aimAngle) * 5.8,
            dmg: Math.round(8 + elapsed * 0.03),
            r: 5,
            color: '#ff3366',
            life: 165,
          });
          playSound('enemy_shoot');
          e.shootCooldown = 110 + Math.random() * 40;
        }
      }
    } else if (e.type === 'kamikaze') {
      if (distToPlayer < 220) {
        moveSpeed = effectiveSpeed * 1.25;
        if (Math.random() < 0.35) {
          particles.push({
            x: e.x - Math.cos(aimAngle) * (e.r + 3),
            y: e.y - Math.sin(aimAngle) * (e.r + 3),
            vx: -Math.cos(aimAngle) * 2 + (Math.random() - 0.5),
            vy: -Math.sin(aimAngle) * 2 + (Math.random() - 0.5),
            life: 0.25,
            color: Math.random() < 0.5 ? '#ffea00' : '#ff3b00',
          });
        }
      }
    }

    if (!e.isConvoy) {
      e.x += (Math.cos(moveAngle) * moveSpeed + e.pushX) * dt;
      e.y += (Math.sin(moveAngle) * moveSpeed + e.pushY) * dt;
      e.pushX *= Math.pow(0.85, dt);
      e.pushY *= Math.pow(0.85, dt);

      // Подтягиваем сильно отставших обычных врагов к краю экрана, чтобы бег по периметру не оставлял пустую арену
      if (e.type !== 'boss' && distToPlayer > ENEMY_REPOSITION_DIST) {
        const repDist = Math.max(W, H) * 0.56 + 40;
        const repAngle = Math.random() * Math.PI * 2;
        e.x = player.x + Math.cos(repAngle) * repDist;
        e.y = player.y + Math.sin(repAngle) * repDist;
      }
    }

    if (distToPlayer < e.r + player.r) {
      if (e.type === 'kamikaze') {
        e.hp = 0;
      }
    }
  }

  // Механика «Давка толпы» (Crowd Crush) и контактный урон
  let collidingCount = 0;
  let hasBossColliding = false;
  for (const e of enemies) {
    if (e.hp > 0 && e.type !== 'kamikaze' && Math.hypot(e.x - player.x, e.y - player.y) < e.r + player.r) {
      collidingCount++;
      if (e.type === 'boss') hasBossColliding = true;
    }
  }

  if (collidingCount > 0 && player.invuln <= 0) {
    const currentPhaseIndex = Math.min(3, Math.max(0, getCurrentPhaseNumber() - 1));
    const phaseMult = ENEMY_DAMAGE_PHASE_SCALE[currentPhaseIndex];
    const crowdMult = 1 + Math.max(0, collidingCount - 1) * CROWD_CRUSH_EXTRA_DAMAGE_MULT;
    const baseDamage = hasBossColliding ? 28 : ENEMY_BASE_CONTACT_DAMAGE;
    const finalDamage = Math.round(baseDamage * phaseMult * crowdMult);
    if (damagePlayer(finalDamage)) return;
  }

  // 5. КРИСТАЛЛЫ ОПЫТА И АПТЕЧКИ
  for (let i = gems.length - 1; i >= 0; i--) {
    const g = gems[i];
    const d = Math.hypot(player.x - g.x, player.y - g.y);
    if (d < player.magnetR) {
      const pull = (1 - d / player.magnetR) * 8 + 3;
      g.x += ((player.x - g.x) / d) * pull * dt;
      g.y += ((player.y - g.y) / d) * pull * dt;
    }
    if (d < player.r + 10) {
      if (g.isBoss) {
        player.hp = Math.min(player.maxHp, player.hp + 40);
        addFloatText(player.x, player.y - 30, 'ТРОФЕЙ БОССА: +40 HP!', '#ffd700', 18);
      }
      player.xp += g.xp * PLAYER_XP_GAIN_MULT;
      gems.splice(i, 1);

      if (player.xp >= player.nextXp) {
        player.xp -= player.nextXp;
        player.lvl++;
        player.nextXp = Math.floor(player.nextXp * 1.22 + 3);
        openLevelUp();
        return;
      }
    }
  }

  for (let i = medkits.length - 1; i >= 0; i--) {
    const mk = medkits[i];
    const d = Math.hypot(player.x - mk.x, player.y - mk.y);
    if (d < player.magnetR) {
      const pull = (1 - d / player.magnetR) * 8 + 3;
      mk.x += ((player.x - mk.x) / d) * pull * dt;
      mk.y += ((player.y - mk.y) / d) * pull * dt;
    }
    if (d < player.r + 10) {
      player.hp = Math.min(player.maxHp, player.hp + mk.heal);
      addFloatText(player.x, player.y - 25, `+${mk.heal} HP`, '#10b981', 16);
      addParticles(mk.x, mk.y, '#10b981', 8, 2.5);
      playSound('heal');
      medkits.splice(i, 1);
    }
  }

  // 6. ПЕРИОДИЧЕСКИЕ ОБЛАСТИ УРОНА (Оверклок лужи, кольца, шлейф)
  for (let i = electricPuddles.length - 1; i >= 0; i--) {
    const ep = electricPuddles[i];
    ep.life -= dt / 60;
    if (ep.life <= 0) {
      electricPuddles.splice(i, 1);
      continue;
    }
    const tickDmg = ep.dps * (dt / 60);
    for (const e of enemies) {
      if (Math.hypot(e.x - ep.x, e.y - ep.y) < ep.r + e.r) {
        damageEnemy(e, tickDmg);
      }
    }
  }

  for (let i = fireRings.length - 1; i >= 0; i--) {
    const fr = fireRings[i];
    fr.life -= dt / 60;
    if (fr.life <= 0) {
      fireRings.splice(i, 1);
      continue;
    }
    const tickDmg = fr.dps * (dt / 60);
    for (const e of enemies) {
      const d = Math.hypot(e.x - fr.x, e.y - fr.y);
      if (d < fr.maxR && d > fr.maxR * 0.5) {
        damageEnemy(e, tickDmg);
      }
    }
  }

  for (let i = plasmaTrails.length - 1; i >= 0; i--) {
    const pt = plasmaTrails[i];
    pt.life -= dt / 60;
    if (pt.life <= 0) {
      plasmaTrails.splice(i, 1);
      continue;
    }
    const tickDmg = pt.dps * (dt / 60);
    for (const e of enemies) {
      if (Math.hypot(e.x - pt.x, e.y - pt.y) < pt.r + e.r) {
        damageEnemy(e, tickDmg);
      }
    }
  }

  // 7. ЭФФЕКТЫ
  for (let i = novaWaves.length - 1; i >= 0; i--) {
    novaWaves[i].r += 7 * dt;
    if (novaWaves[i].r >= novaWaves[i].maxR) novaWaves.splice(i, 1);
  }
  for (let i = lightningArcs.length - 1; i >= 0; i--) {
    lightningArcs[i].life -= 0.08 * dt;
    if (lightningArcs[i].life <= 0) lightningArcs.splice(i, 1);
  }
  for (let i = floatTexts.length - 1; i >= 0; i--) {
    floatTexts[i].y -= 0.9 * dt;
    floatTexts[i].life -= 0.03 * dt;
    if (floatTexts[i].life <= 0) floatTexts.splice(i, 1);
  }
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.life -= 0.04 * dt;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

function triggerVictory(): void {
  for (const e of enemies) {
    addParticles(e.x, e.y, '#ffd700', 16, 4);
    novaWaves.push({ x: e.x, y: e.y, r: 8, maxR: 70 });
  }
  enemies = [];
  enemyBullets = [];
  playSound('upgrade');
  state = 'GAME_OVER';
  closeBoredom();
  if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
  if (boredomModal) boredomModal.style.pointerEvents = 'none';

  awardCredits(PHASE4_VICTORY_CR_BONUS);
  save.telemetry.bestSurvivalSec = Math.max(save.telemetry.bestSurvivalSec, Math.round(elapsed));
  save.telemetry.maxLevelReached = Math.max(save.telemetry.maxLevelReached, player.lvl);
  save.telemetry.totalKills += player.kills;
  const ocNames = Array.from(overclockedSkills).map((k) => OVERCLOCK_SKILLS[k]?.title || k);
  save.telemetry.runsHistory.push({
    survivalSec: Math.round(elapsed),
    lvl: player.lvl,
    kills: player.kills,
    hero: CLASSES[save.selectedClass].name,
    phaseReached: 4,
    isVictory: true,
    overclockedModules: ocNames,
  });
  saveGame();
  trackGameOver('victory');

  const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const secs = String(Math.floor(elapsed % 60)).padStart(2, '0');
  const vicTimeVal = document.getElementById('vicTimeVal');
  const vicLvlVal = document.getElementById('vicLvlVal');
  const vicKillsVal = document.getElementById('vicKillsVal');
  const vicGoldVal = document.getElementById('vicGoldVal');
  const vicOverclockWrap = document.getElementById('vicOverclockWrap');
  const vicOverclockList = document.getElementById('vicOverclockList');

  if (vicTimeVal) vicTimeVal.textContent = `${mins}:${secs}`;
  if (vicLvlVal) vicLvlVal.textContent = String(player.lvl);
  if (vicKillsVal) vicKillsVal.textContent = String(player.kills);
  if (vicGoldVal) vicGoldVal.innerHTML = `<span class="coin">C</span> +${player.runGold} CR`;

  if (vicOverclockWrap && vicOverclockList) {
    if (ocNames.length > 0) {
      vicOverclockWrap.style.display = 'block';
      vicOverclockList.innerHTML = ocNames
        .map((name) => `<span class="lvl-card-badge overclock" style="font-size:12px;padding:4px 10px;">⚡ ${name}</span>`)
        .join('');
    } else {
      vicOverclockWrap.style.display = 'none';
    }
  }

  lastRunSummaryHtml = getRunSummaryBanner('🏆 ПОЛНАЯ ПОБЕДА (ЭВАКУАЦИЯ ВЫПОЛНЕНА)', 'victory');

  const victoryModal = document.getElementById('victoryModal');
  if (victoryModal) victoryModal.style.display = 'flex';
}

function draw(): void {
  ctx.fillStyle = '#06070d';
  ctx.fillRect(0, 0, W, H);
  if (state === 'MENU') return;

  ctx.save();
  // Камера центрируется на герое
  const camX = W / 2 - player.x;
  const camY = H / 2 - player.y;
  ctx.translate(camX, camY);

  // Границы видимого окна (viewport culling) для пропуска объектов за экраном
  const CULL_PAD = 90;
  const viewLeft = player.x - W / 2 - CULL_PAD;
  const viewRight = player.x + W / 2 + CULL_PAD;
  const viewTop = player.y - H / 2 - CULL_PAD;
  const viewBottom = player.y + H / 2 + CULL_PAD;

  // Бесконечная неоновая сетка пола
  const gridSize = 90;
  const startX = Math.floor((player.x - W / 2) / gridSize) * gridSize;
  const startY = Math.floor((player.y - H / 2) / gridSize) * gridSize;
  ctx.strokeStyle = 'rgba(0, 255, 204, 0.06)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = startX; x < player.x + W / 2 + gridSize; x += gridSize) {
    ctx.moveTo(x, player.y - H / 2);
    ctx.lineTo(x, player.y + H / 2);
  }
  for (let y = startY; y < player.y + H / 2 + gridSize; y += gridSize) {
    ctx.moveTo(player.x - W / 2, y);
    ctx.lineTo(player.x + W / 2, y);
  }
  ctx.stroke();

  // Лазерный периметр Фазы 4 (границы арены 960px)
  if (currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION') {
    const ARENA_LIMIT = 1100 - PHASE4_ARENA_BORDER_PADDING;
    ctx.save();
    ctx.strokeStyle = '#ff0033';
    ctx.shadowColor = '#ff0033';
    ctx.shadowBlur = 18;
    ctx.lineWidth = 4;
    ctx.strokeRect(phase4ArenaCenter.x - ARENA_LIMIT, phase4ArenaCenter.y - ARENA_LIMIT, ARENA_LIMIT * 2, ARENA_LIMIT * 2);
    ctx.setLineDash([16, 12]);
    ctx.strokeStyle = 'rgba(255, 0, 51, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(phase4ArenaCenter.x - ARENA_LIMIT - 6, phase4ArenaCenter.y - ARENA_LIMIT - 6, (ARENA_LIMIT + 6) * 2, (ARENA_LIMIT + 6) * 2);
    ctx.restore();
  }

  // Голографическая зона эвакуации Фазы 4
  if (currentPhase === 'PHASE_4_EXTRACTION') {
    ctx.save();
    const pulse = 1 + Math.sin(elapsed * 4) * 0.08;
    const rad = PHASE4_EXTRACTION_RADIUS * pulse;
    const isInside = Math.hypot(player.x - phase4ArenaCenter.x, player.y - phase4ArenaCenter.y) <= PHASE4_EXTRACTION_RADIUS;

    ctx.shadowBlur = 20;
    ctx.shadowColor = isInside ? '#00ffcc' : '#ffd700';
    ctx.fillStyle = isInside ? 'rgba(0, 255, 204, 0.15)' : 'rgba(255, 215, 0, 0.08)';
    ctx.beginPath();
    ctx.arc(phase4ArenaCenter.x, phase4ArenaCenter.y, rad, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = isInside ? '#00ffcc' : '#ffd700';
    ctx.lineWidth = 3;
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.arc(phase4ArenaCenter.x, phase4ArenaCenter.y, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.textAlign = 'center';
    ctx.font = "900 20px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = isInside ? '#00ffcc' : '#ffd700';
    ctx.fillText(`🚁 ЭВАКУАЦИЯ: ${Math.ceil(extractionTimer)}с`, phase4ArenaCenter.x, phase4ArenaCenter.y - 10);
    ctx.font = "700 12px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#ffffff';
    ctx.fillText(isInside ? 'УДЕРЖАНИЕ ЗОНЫ (100% СКОРОСТЬ)' : 'ВЕРНИТЕСЬ В ЗОНУ! (40% СКОРОСТЬ)', phase4ArenaCenter.x, phase4ArenaCenter.y + 16);
    ctx.restore();
  }

  // Зона Маяка Перегрузки
  if (activeBeacon) {
    ctx.save();
    const pulse = 1 + Math.sin(elapsed * 6) * 0.1;
    ctx.shadowBlur = 18;
    ctx.shadowColor = '#00ffcc';
    ctx.strokeStyle = '#00ffcc';
    ctx.lineWidth = 2.5;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.arc(activeBeacon.x, activeBeacon.y, activeBeacon.r * pulse, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(0, 255, 204, 0.12)';
    ctx.beginPath();
    ctx.arc(activeBeacon.x, activeBeacon.y, activeBeacon.r * pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.font = "800 12px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#00ffcc';
    ctx.fillText(`⚡ МАЯК ПЕРЕГРУЗКИ: ${Math.ceil(activeBeacon.life)}с (+35% СКОРОСТЬ / ОГОНЬ x2)`, activeBeacon.x, activeBeacon.y - activeBeacon.r - 8);
    ctx.restore();
  }

  // Электрические лужи (Буря Теслы)
  ctx.shadowBlur = 0;
  for (const ep of electricPuddles) {
    if (ep.x + ep.r < viewLeft || ep.x - ep.r > viewRight || ep.y + ep.r < viewTop || ep.y - ep.r > viewBottom) continue;
    ctx.save();
    const alpha = Math.min(1, ep.life / 3.0);
    ctx.fillStyle = `rgba(184, 41, 255, ${alpha * 0.22})`;
    ctx.beginPath();
    ctx.arc(ep.x, ep.y, ep.r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = `rgba(184, 41, 255, ${alpha * 0.75})`;
    ctx.lineWidth = 1.8;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.arc(ep.x, ep.y, ep.r + Math.sin(elapsed * 12 + ep.x) * 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  // Огненные кольца (Сингулярная вспышка)
  for (const fr of fireRings) {
    if (fr.x + fr.maxR < viewLeft || fr.x - fr.maxR > viewRight || fr.y + fr.maxR < viewTop || fr.y - fr.maxR > viewBottom) continue;
    const alpha = Math.min(1, fr.life / 3.5);
    ctx.strokeStyle = `rgba(255, 102, 0, ${alpha * 0.8})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(fr.x, fr.y, fr.maxR, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Плазменный след (Турбо-тяга)
  for (const pt of plasmaTrails) {
    if (pt.x < viewLeft || pt.x > viewRight || pt.y < viewTop || pt.y > viewBottom) continue;
    const alpha = Math.min(1, pt.life / 1.8);
    ctx.fillStyle = `rgba(0, 229, 255, ${alpha * 0.35})`;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Волны Сверхновой
  for (const nw of novaWaves) {
    if (nw.x + nw.maxR < viewLeft || nw.x - nw.maxR > viewRight || nw.y + nw.maxR < viewTop || nw.y - nw.maxR > viewBottom) continue;
    ctx.strokeStyle = `rgba(0, 255, 204, ${1 - nw.r / nw.maxR})`;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(nw.x, nw.y, nw.r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Кристаллы опыта (без дорогого shadowBlur — лёгкий ореол + яркая грань)
  for (const g of gems) {
    if (g.x < viewLeft || g.x > viewRight || g.y < viewTop || g.y > viewBottom) continue;
    const pulse = 1 + Math.sin(elapsed * 4.5 + g.x * 0.05) * 0.12;
    const r = (g.isBoss ? 11 : 5.5) * pulse;
    ctx.fillStyle = g.isBoss ? '#ffd700' : g.xp > 1 ? '#00e5ff' : '#00ffcc';
    ctx.beginPath();
    ctx.moveTo(g.x, g.y - r);
    ctx.lineTo(g.x + r * 0.8, g.y);
    ctx.lineTo(g.x, g.y + r);
    ctx.lineTo(g.x - r * 0.8, g.y);
    ctx.closePath();
    ctx.fill();

    // Внутренняя сверкающая грань
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(g.x, g.y - r * 0.45);
    ctx.lineTo(g.x + r * 0.35, g.y);
    ctx.lineTo(g.x, g.y + r * 0.45);
    ctx.lineTo(g.x - r * 0.35, g.y);
    ctx.closePath();
    ctx.fill();
  }

  // Аптечки (нано-ремонт с неоновым зеленым крестом)
  for (const mk of medkits) {
    if (mk.x < viewLeft || mk.x > viewRight || mk.y < viewTop || mk.y > viewBottom) continue;
    ctx.beginPath();
    ctx.arc(mk.x, mk.y, 9, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(16, 185, 129, 0.28)';
    ctx.fill();
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(mk.x - 5, mk.y - 1.5, 10, 3);
    ctx.fillRect(mk.x - 1.5, mk.y - 5, 3, 10);
  }

  // Враги
  const activeBosses = enemies.filter((e) => e.type === 'boss');
  for (const e of enemies) {
    const isBoss = e.type === 'boss';
    if (!isBoss && (e.x + e.r < viewLeft || e.x - e.r > viewRight || e.y + e.r < viewTop || e.y - e.r > viewBottom)) {
      continue;
    }
    const isFlashing = Boolean(e.hitFlash && e.hitFlash > 0);
    ctx.shadowBlur = isBoss ? 12 : 0;
    if (isBoss) ctx.shadowColor = isFlashing ? '#ffffff' : e.color;
    ctx.strokeStyle = isFlashing ? '#ffffff' : e.color;
    ctx.lineWidth = isBoss ? (isFlashing ? 5.5 : 4) : 3;
    ctx.beginPath();
    for (let k = 0; k < e.sides; k++) {
      const a = (k * Math.PI * 2) / e.sides + elapsed * 1.5;
      const px = e.x + Math.cos(a) * e.r;
      const py = e.y + Math.sin(a) * e.r;
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    if (isBoss && isFlashing) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.fill();
    }
    ctx.stroke();
    if (isBoss) ctx.shadowBlur = 0;

    // Визуальные маркеры элитных врагов и конвоя
    if (e.isElite) {
      ctx.save();
      ctx.strokeStyle = '#ffd700';
      ctx.shadowColor = '#ffd700';
      ctx.shadowBlur = 12;
      ctx.lineWidth = 2.2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(e.x, e.y, e.r + 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.textAlign = 'center';
      ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
      ctx.fillStyle = '#ffd700';
      ctx.fillText('⚡ ЭЛИТА', e.x, e.y - e.r - 14);
      ctx.restore();
    } else if (e.isConvoy) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.font = "800 12px 'Segoe UI', system-ui, sans-serif";
      ctx.fillStyle = '#ffd700';
      ctx.fillText(`💰 КОНВОЙ (+${Math.round(80 * PLAYER_CR_GAIN_MULT)} CR)`, e.x, e.y - e.r - 14);
      ctx.restore();
    }

    // Орудийный ствол стрелка
    if (e.type === 'shooter') {
      const aim = Math.atan2(player.y - e.y, player.x - e.x);
      ctx.strokeStyle = '#ff3366';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(e.x, e.y);
      ctx.lineTo(e.x + Math.cos(aim) * (e.r + 7), e.y + Math.sin(aim) * (e.r + 7));
      ctx.stroke();
    }

    // Пульсирующее ядро камикадзе
    if (e.type === 'kamikaze') {
      const pulse = 0.5 + Math.sin(elapsed * 14) * 0.5;
      ctx.fillStyle = pulse > 0.5 ? '#ffea00' : '#ff3b00';
      ctx.beginPath();
      ctx.arc(e.x, e.y, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // Силовое кольцо и ядро босса
    if (e.type === 'boss') {
      const isEnraged = e.hp < e.maxHp * 0.45;
      const bKind = e.bossType || 'dreadnought';

      if (bKind === 'archon') {
        const fieldR = e.fieldRadius || (isEnraged ? 235 : 195);

        ctx.save();
        ctx.beginPath();
        ctx.arc(e.x, e.y, fieldR, 0, Math.PI * 2);
        ctx.fillStyle = isEnraged ? 'rgba(184, 41, 255, 0.12)' : 'rgba(184, 41, 255, 0.07)';
        ctx.fill();
        ctx.clip();

        const boltCount = isEnraged ? 7 : 5;
        ctx.shadowBlur = 10;
        ctx.shadowColor = '#00ffff';
        ctx.strokeStyle = '#00ffff';
        ctx.lineWidth = 1.4;

        for (let b = 0; b < boltCount; b++) {
          const boltBaseAngle = ((b / boltCount) * Math.PI * 2) + Math.sin(elapsed * 8 + b) * 0.4;
          const targetDist = (fieldR * 0.3) + ((b * 37 + Math.floor(elapsed * 15)) % Math.floor(fieldR * 0.65));
          const tx = e.x + Math.cos(boltBaseAngle) * targetDist;
          const ty = e.y + Math.sin(boltBaseAngle) * targetDist;

          ctx.beginPath();
          ctx.moveTo(e.x, e.y);
          const midX = (e.x + tx) / 2 + (Math.sin(elapsed * 25 + b * 5) * 8);
          const midY = (e.y + ty) / 2 + (Math.cos(elapsed * 25 + b * 5) * 8);
          ctx.lineTo(midX, midY);
          ctx.lineTo(tx, ty);
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(tx, ty, 2, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.restore();

        ctx.save();
        ctx.shadowBlur = 14;
        ctx.shadowColor = '#b829ff';
        ctx.strokeStyle = isEnraged ? '#ff00ff' : 'rgba(184, 41, 255, 0.8)';
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.arc(e.x, e.y, fieldR + Math.sin(elapsed * 8) * 2.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.strokeStyle = isEnraged ? '#00ffff' : '#b829ff';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.r + 8, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = isEnraged ? '#00ffff' : '#ffffff';
        ctx.beginPath();
        ctx.arc(e.x, e.y, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (bKind === 'singularity') {
        ctx.strokeStyle = isEnraged ? '#ffea00' : 'rgba(255, 102, 0, 0.8)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.r + 11, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#0a0503';
        ctx.beginPath();
        ctx.arc(e.x, e.y, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = isEnraged ? '#ff3b00' : '#ffea00';
        ctx.beginPath();
        ctx.arc(e.x, e.y, 4, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.strokeStyle = isEnraged ? '#ff0033' : 'rgba(255, 0, 85, 0.65)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.r + 9, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = isEnraged ? '#ffea00' : '#ffffff';
        ctx.beginPath();
        ctx.arc(e.x, e.y, 7, 0, Math.PI * 2);
        ctx.fill();
      }

      // Индикатор захвата цели на боссе (показывает, достают ли атаки игрока)
      const distToBoss = Math.hypot(e.x - player.x, e.y - player.y);
      const inBossFireRange = distToBoss <= BOSS_ATTACK_RANGE;
      ctx.save();
      if (inBossFireRange) {
        ctx.strokeStyle = 'rgba(0, 255, 204, 0.32)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(player.x, player.y);
        ctx.lineTo(e.x, e.y);
        ctx.stroke();
        ctx.setLineDash([]);

        const br = e.r + 17;
        const corner = 11;
        ctx.strokeStyle = '#00ffcc';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        // Левый верхний
        ctx.moveTo(e.x - br, e.y - br + corner);
        ctx.lineTo(e.x - br, e.y - br);
        ctx.lineTo(e.x - br + corner, e.y - br);
        // Правый верхний
        ctx.moveTo(e.x + br - corner, e.y - br);
        ctx.lineTo(e.x + br, e.y - br);
        ctx.lineTo(e.x + br, e.y - br + corner);
        // Правый нижний
        ctx.moveTo(e.x + br, e.y + br - corner);
        ctx.lineTo(e.x + br, e.y + br);
        ctx.lineTo(e.x + br - corner, e.y + br);
        // Левый нижний
        ctx.moveTo(e.x - br + corner, e.y + br);
        ctx.lineTo(e.x - br, e.y + br);
        ctx.lineTo(e.x - br, e.y + br - corner);
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
        ctx.fillStyle = '#00ffcc';
        ctx.fillText('🎯 В ЗОНЕ ОГНЯ', e.x, e.y - e.r - 18);
      } else {
        ctx.textAlign = 'center';
        ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
        ctx.fillStyle = '#fbbf24';
        ctx.fillText('⚠ ПРИБЛИЗЬТЕСЬ ДЛЯ АТАКИ', e.x, e.y - e.r - 18);
      }
      ctx.restore();
    }

    if (e.hp < e.maxHp || e.type === 'boss') {
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(e.x - e.r, e.y - e.r - 10, e.r * 2, 4);
      ctx.fillStyle = e.color;
      ctx.fillRect(e.x - e.r, e.y - e.r - 10, e.r * 2 * Math.max(0, e.hp / e.maxHp), 4);
    }
  }

  // Снаряды игрока (без shadowBlur — лёгкий полупрозрачный ореол + яркое ядро)
  ctx.shadowBlur = 0;
  for (const b of bullets) {
    if (b.x < viewLeft || b.x > viewRight || b.y < viewTop || b.y > viewBottom) continue;
    ctx.fillStyle = b.color;
    ctx.globalAlpha = 0.28;
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r + 2.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Снаряды врагов
  ctx.lineCap = 'round';
  for (const eb of enemyBullets) {
    if (eb.x < viewLeft || eb.x > viewRight || eb.y < viewTop || eb.y > viewBottom) continue;
    const bSpeed = Math.hypot(eb.vx, eb.vy);
    const bAngle = Math.atan2(eb.vy, eb.vx);

    if (eb.isExplosive) {
      const pulse = 1 + Math.sin(elapsed * 12) * 0.18;
      ctx.fillStyle = 'rgba(255, 102, 0, 0.28)';
      ctx.beginPath();
      ctx.arc(eb.x, eb.y, (eb.r + 5) * pulse, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ff3b00';
      ctx.beginPath();
      ctx.arc(eb.x, eb.y, eb.r, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ffea00';
      ctx.beginPath();
      ctx.arc(eb.x, eb.y, eb.r * 0.5, 0, Math.PI * 2);
      ctx.fill();

      const tailLen = Math.max(16, bSpeed * 3.2);
      ctx.strokeStyle = 'rgba(255, 102, 0, 0.6)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(eb.x, eb.y);
      ctx.lineTo(eb.x - Math.cos(bAngle) * tailLen, eb.y - Math.sin(bAngle) * tailLen);
      ctx.stroke();
      continue;
    }

    const tailLen = Math.max(16, bSpeed * 3.4);
    const tailX = eb.x - Math.cos(bAngle) * tailLen;
    const tailY = eb.y - Math.sin(bAngle) * tailLen;

    ctx.strokeStyle = eb.color;
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(eb.x, eb.y);
    ctx.stroke();

    ctx.strokeStyle = '#ff0033';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(eb.x, eb.y, eb.r + 2.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = '#fff6cc';
    ctx.beginPath();
    ctx.arc(eb.x, eb.y, eb.r * 0.75, 0, Math.PI * 2);
    ctx.fill();
  }

  // Молнии
  for (const arc of lightningArcs) {
    ctx.strokeStyle = `rgba(184, 41, 255, ${arc.life})`;
    ctx.shadowBlur = 15;
    ctx.shadowColor = '#00ffcc';
    ctx.lineWidth = 3;
    ctx.beginPath();
    arc.points.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
  }

  // Орбитальные клинки (высокодетализированные неоновые энерго-клинки)
  const bladeLvl = player.skills.blades || 0;
  if (bladeLvl > 0) {
    const isOc = overclockedSkills.has('blades');
    const count = isOc ? (bladeLvl + 1) * 2 : bladeLvl + 1;
    const orbitDist = isOc ? 84 : 70;

    for (let i = 0; i < count; i++) {
      const a = player.timers.bladeAngle + (i * Math.PI * 2) / count;
      const bx = player.x + Math.cos(a) * orbitDist;
      const by = player.y + Math.sin(a) * orbitDist;

      ctx.save();
      ctx.translate(bx, by);
      // Направление клинка острием наружу от корабля игрока
      ctx.rotate(a);

      const bladeColor = isOc ? '#ff007f' : '#ff2a85';
      const coreColor = isOc ? '#ffd700' : '#ffffff';

      ctx.shadowBlur = 0;

      // 1. Длинное кинжальное лезвие (стилет)
      // Верхняя грань лезвия (освещенная плазменная грань)
      ctx.beginPath();
      ctx.moveTo(26, 0);
      ctx.lineTo(2, -3.2);
      ctx.lineTo(2, 0);
      ctx.closePath();
      ctx.fillStyle = coreColor;
      ctx.fill();

      // Нижняя грань лезвия (насыщенная неоновая грань)
      ctx.beginPath();
      ctx.moveTo(26, 0);
      ctx.lineTo(2, 0);
      ctx.lineTo(2, 3.2);
      ctx.closePath();
      ctx.fillStyle = bladeColor;
      ctx.fill();

      // Осевое ребро (гребень клинка)
      ctx.beginPath();
      ctx.moveTo(26, 0);
      ctx.lineTo(2, 0);
      ctx.strokeStyle = coreColor;
      ctx.lineWidth = 1;
      ctx.stroke();

      // Неоновый контур лезвия
      ctx.beginPath();
      ctx.moveTo(26, 0);
      ctx.lineTo(2, -3.2);
      ctx.lineTo(2, 3.2);
      ctx.closePath();
      ctx.strokeStyle = bladeColor;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // 2. Изогнутая крестовина (гарда с опущенными дугами)
      ctx.beginPath();
      ctx.moveTo(4, -8.5);
      ctx.quadraticCurveTo(1.5, 0, 4, 8.5);
      ctx.lineTo(1.5, 8);
      ctx.quadraticCurveTo(-1.5, 0, 1.5, -8);
      ctx.closePath();
      ctx.fillStyle = isOc ? '#2b1b06' : '#0f172a';
      ctx.strokeStyle = isOc ? '#ffd700' : '#e2e8f0';
      ctx.lineWidth = 1.2;
      ctx.fill();
      ctx.stroke();

      // Заклепка / центральный кристалл гарды
      ctx.beginPath();
      ctx.arc(1.5, 0, 2, 0, Math.PI * 2);
      ctx.fillStyle = bladeColor;
      ctx.fill();

      // 3. Рукоять с обмоткой (направлена внутрь к игроку)
      ctx.beginPath();
      ctx.rect(-8.5, -1.8, 9.5, 3.6);
      ctx.fillStyle = '#080c14';
      ctx.strokeStyle = isOc ? '#ffd700' : bladeColor;
      ctx.lineWidth = 0.8;
      ctx.fill();
      ctx.stroke();

      // Тонкие витки обмотки рукояти
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 0.8;
      for (let rx = -6.5; rx <= -0.5; rx += 2) {
        ctx.beginPath();
        ctx.moveTo(rx, -1.8);
        ctx.lineTo(rx, 1.8);
        ctx.stroke();
      }

      // 4. Круглое навершие рукояти (яблоко)
      ctx.beginPath();
      ctx.arc(-11, 0, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = isOc ? '#ffd700' : '#e2e8f0';
      ctx.strokeStyle = bladeColor;
      ctx.lineWidth = 1;
      ctx.fill();
      ctx.stroke();

      ctx.restore();
    }
  }

  // Боевой дрон-спутник
  const droneLvl = player.skills.drone || 0;
  if (droneLvl > 0 && companionDrones.length > 0) {
    for (const drone of companionDrones) {
      ctx.save();
      const renderX = drone.x - Math.cos(drone.angle) * (drone.recoil || 0);
      const renderY = drone.y - Math.sin(drone.angle) * (drone.recoil || 0);
      ctx.translate(renderX, renderY);
      ctx.rotate(drone.angle + Math.PI / 2);

      ctx.shadowBlur = 12;
      ctx.shadowColor = '#00e5ff';

      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(0, -10);
      ctx.lineTo(8, 4);
      ctx.lineTo(0, 8);
      ctx.lineTo(-8, 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = 'rgba(0, 229, 255, 0.6)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(-8, 4);
      ctx.lineTo(-11, 8);
      ctx.moveTo(8, 4);
      ctx.lineTo(11, 8);
      ctx.stroke();

      ctx.fillStyle = '#00e5ff';
      ctx.beginPath();
      ctx.arc(0, -2, 2.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#00ffff';
      ctx.beginPath();
      ctx.arc(0, 7, 1.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    }
  }

  // Тактический радиус авто-огня по боссу (виден, пока на арене есть босс)
  if (activeBosses.length > 0) {
    const anyBossInRange = activeBosses.some((b) => Math.hypot(b.x - player.x, b.y - player.y) <= BOSS_ATTACK_RANGE);
    ctx.save();
    ctx.strokeStyle = anyBossInRange ? 'rgba(0, 255, 204, 0.28)' : 'rgba(251, 191, 36, 0.24)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.arc(player.x, player.y, BOSS_ATTACK_RANGE, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  // Стартовый защитный щит (4 сек при входе в сектор)
  if (startGraceTimer > 0) {
    ctx.save();
    const shieldPulse = 1 + Math.sin(elapsed * 12) * 0.08;
    ctx.strokeStyle = 'rgba(0, 255, 204, 0.85)';
    ctx.fillStyle = 'rgba(0, 255, 204, 0.12)';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(player.x, player.y, (player.r + 13) * shieldPulse, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#00ffcc';
    ctx.fillText(`🛡 ЩИТ ${Math.ceil(startGraceTimer)}с`, player.x, player.y + player.r + 28);
    ctx.restore();
  }

  // Игрок (корабль со скином)
  if (Math.floor(player.invuln) % 4 < 3) {
    drawShip(ctx, player.x, player.y, player.r, player.angle, player.skinId, player.color, player.isMoving);
  }

  // Частицы и текст урона (shadowBlur сброшен ДО цикла частиц!)
  ctx.shadowBlur = 0;
  for (const p of particles) {
    if (p.x < viewLeft || p.x > viewRight || p.y < viewTop || p.y > viewBottom) continue;
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - 2, p.y - 2, 4, 4);
  }
  ctx.globalAlpha = 1;

  ctx.textAlign = 'center';
  for (const ft of floatTexts) {
    if (ft.x < viewLeft || ft.x > viewRight || ft.y < viewTop || ft.y > viewBottom) continue;
    ctx.globalAlpha = Math.max(0, ft.life);
    ctx.font = `800 ${ft.size}px 'Segoe UI', system-ui, sans-serif`;
    ctx.fillStyle = ft.color;
    ctx.fillText(ft.text, ft.x, ft.y);
  }
  ctx.globalAlpha = 1;
  ctx.restore();

  // Стрелка направления к арене или к центру эвакуации
  const ARENA_LIMIT = 1100 - PHASE4_ARENA_BORDER_PADDING;
  const isOutsidePhase4Arena =
    (currentPhase === 'PHASE_4_DUAL_BOSS' || currentPhase === 'PHASE_4_EXTRACTION') &&
    (Math.abs(player.x - phase4ArenaCenter.x) > ARENA_LIMIT ||
      Math.abs(player.y - phase4ArenaCenter.y) > ARENA_LIMIT);

  if (isOutsidePhase4Arena) {
    const toCenterX = phase4ArenaCenter.x - player.x;
    const toCenterY = phase4ArenaCenter.y - player.y;
    const angleToCenter = Math.atan2(toCenterY, toCenterX);
    const arrowDist = Math.min(W, H) * 0.40;
    const arrowX = W / 2 + Math.cos(angleToCenter) * arrowDist;
    const arrowY = H / 2 + Math.sin(angleToCenter) * arrowDist;

    ctx.save();
    ctx.translate(arrowX, arrowY);
    ctx.rotate(angleToCenter);
    ctx.fillStyle = '#ff0033';
    ctx.shadowColor = '#ff0033';
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.moveTo(22, 0);
    ctx.lineTo(-14, -12);
    ctx.lineTo(-6, 0);
    ctx.lineTo(-14, 12);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (
    currentPhase === 'PHASE_4_EXTRACTION' &&
    Math.hypot(player.x - phase4ArenaCenter.x, player.y - phase4ArenaCenter.y) > PHASE4_EXTRACTION_RADIUS
  ) {
    const toCenterX = phase4ArenaCenter.x - player.x;
    const toCenterY = phase4ArenaCenter.y - player.y;
    const angleToCenter = Math.atan2(toCenterY, toCenterX);
    const arrowDist = Math.min(W, H) * 0.42;
    const arrowX = W / 2 + Math.cos(angleToCenter) * arrowDist;
    const arrowY = H / 2 + Math.sin(angleToCenter) * arrowDist;

    ctx.save();
    ctx.translate(arrowX, arrowY);
    ctx.rotate(angleToCenter);
    ctx.fillStyle = '#ffd700';
    ctx.shadowColor = '#ffd700';
    ctx.shadowBlur = 14;
    ctx.beginPath();
    ctx.moveTo(18, 0);
    ctx.lineTo(-12, -10);
    ctx.lineTo(-6, 0);
    ctx.lineTo(-12, 10);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Указатели направления на боссов за пределами экрана
  for (const boss of activeBosses) {
    const isOffScreen =
      boss.x < viewLeft + 30 ||
      boss.x > viewRight - 30 ||
      boss.y < viewTop + 30 ||
      boss.y > viewBottom - 30;
    if (!isOffScreen) continue;

    const dx = boss.x - player.x;
    const dy = boss.y - player.y;
    const dist = Math.hypot(dx, dy);
    const angle = Math.atan2(dy, dx);
    const pad = 52;
    const maxX = W / 2 - pad;
    const maxY = H / 2 - pad - 24;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const scaleX = Math.abs(cos) > 0.001 ? maxX / Math.abs(cos) : Infinity;
    const scaleY = Math.abs(sin) > 0.001 ? maxY / Math.abs(sin) : Infinity;
    const edgeDist = Math.min(scaleX, scaleY);
    const ix = W / 2 + cos * edgeDist;
    const iy = H / 2 + sin * edgeDist;

    ctx.save();
    ctx.translate(ix, iy);
    ctx.rotate(angle);
    ctx.fillStyle = boss.color;
    ctx.shadowColor = boss.color;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(16, 0);
    ctx.lineTo(-10, -9);
    ctx.lineTo(-5, 0);
    ctx.lineTo(-10, 9);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.textAlign = 'center';
    ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
    const label = `⚠ БОСС · ${Math.round(dist)}м`;
    const lw = ctx.measureText(label).width + 12;
    const lx = Math.max(lw / 2 + 8, Math.min(W - lw / 2 - 8, ix));
    const ly = iy > H - 64 ? iy - 22 : iy + 22;
    ctx.fillStyle = 'rgba(8, 10, 18, 0.88)';
    ctx.fillRect(lx - lw / 2, ly - 11, lw, 16);
    ctx.strokeStyle = boss.color;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(lx - lw / 2, ly - 11, lw, 16);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, lx, ly + 1);
    ctx.restore();
  }

  // Стеки полосок здоровья боссов сверху экрана
  activeBosses.forEach((boss, idx) => {
    const isEnraged = boss.hp < boss.maxHp * PHASE2_BOSS_ENRAGE_HP_RATIO;
    const bKind = boss.bossType || 'dreadnought';
    const bossDist = Math.hypot(boss.x - player.x, boss.y - player.y);
    const inFireRange = bossDist <= BOSS_ATTACK_RANGE;
    const barW = Math.min(540, W * 0.72);
    const barH = 14;
    const barX = (W - barW) / 2;
    const barY = 56 + idx * 44;

    const themeColor = bKind === 'archon' ? '#b829ff' : bKind === 'singularity' ? '#ff6600' : '#ff0055';
    const enragedColor = bKind === 'archon' ? '#ff00ff' : bKind === 'singularity' ? '#ffea00' : '#ff0033';
    const activeColor = isEnraged ? enragedColor : themeColor;
    const isFlashing = Boolean(boss.hitFlash && boss.hitFlash > 0);

    ctx.fillStyle = 'rgba(8, 10, 18, 0.92)';
    ctx.fillRect(barX - 8, barY - 24, barW + 16, barH + 32);
    ctx.strokeStyle = isFlashing ? '#ffffff' : activeColor;
    ctx.lineWidth = isFlashing ? 2.4 : 1.8;
    ctx.strokeRect(barX - 8, barY - 24, barW + 16, barH + 32);

    ctx.font = "800 12px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = activeColor;
    ctx.textAlign = 'left';
    const bName = boss.bossName || 'БОСС';
    ctx.fillText(
      isEnraged ? `⚠ ${bName} [ЯРОСТЬ!]` : `${bName}`,
      barX,
      barY - 8
    );

    ctx.textAlign = 'center';
    ctx.font = "800 11px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = inFireRange ? '#00ffcc' : '#fbbf24';
    ctx.fillText(
      inFireRange ? '🎯 В ЗОНЕ ОГНЯ' : `⚠ ДАЛЕКО (${Math.round(bossDist)}м) — ПРИБЛИЗЬТЕСЬ`,
      barX + barW / 2,
      barY - 8
    );

    ctx.textAlign = 'right';
    ctx.font = "800 12px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#ffffff';
    const bossMaxHp = Math.round(boss.maxHp);
    const bossCurHp = Math.min(bossMaxHp, Math.max(0, Math.ceil(boss.hp)));
    ctx.fillText(`${bossCurHp} / ${bossMaxHp}`, barX + barW, barY - 8);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(barX, barY, barW, barH);

    const fillW = barW * Math.max(0, Math.min(1, boss.hp / boss.maxHp));
    ctx.fillStyle = isFlashing ? '#ffffff' : activeColor;
    ctx.shadowBlur = 10;
    ctx.shadowColor = activeColor;
    ctx.fillRect(barX, barY, fillW, barH);
    ctx.shadowBlur = 0;
  });

  // Большое визуальное уведомление о событиях
  if (bossWarningTimer > 0) {
    const alpha = Math.min(1, bossWarningTimer, (3.5 - bossWarningTimer) * 2.5);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));

    const bannerW = Math.min(480, W * 0.88);
    const bannerH = 50;
    const bannerX = (W - bannerW) / 2;
    const bannerY = 82;

    const pulse = 0.85 + Math.sin(performance.now() * 0.012) * 0.15;
    ctx.fillStyle = 'rgba(10, 12, 22, 0.94)';
    ctx.fillRect(bannerX, bannerY, bannerW, bannerH);
    ctx.strokeStyle = bossWarningColor;
    ctx.lineWidth = 2 * pulse;
    ctx.shadowColor = bossWarningColor;
    ctx.shadowBlur = 14 * pulse;
    ctx.strokeRect(bannerX, bannerY, bannerW, bannerH);

    ctx.textAlign = 'center';
    ctx.font = "900 15px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = bossWarningColor;
    ctx.fillText(bossWarningText, W / 2, bannerY + 22);

    ctx.font = "700 11px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#cbd5e1';
    ctx.shadowBlur = 0;
    ctx.fillText(bossWarningSub, W / 2, bannerY + 40);

    ctx.restore();
  }

  // Экранное предупреждение при выходе за пределы арены Фазы 4
  if (isOutsidePhase4Arena) {
    ctx.save();
    const edgePulse = 0.5 + Math.sin(performance.now() * 0.015) * 0.5;
    ctx.strokeStyle = `rgba(255, 0, 51, ${0.35 + edgePulse * 0.4})`;
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, W - 6, H - 6);

    let warnY = 82;
    if (activeBosses.length > 0) {
      warnY = 56 + activeBosses.length * 42 + 8;
    } else if (bossWarningTimer > 0) {
      warnY = 138;
    }

    const warnW = Math.min(480, W * 0.9);
    const warnH = 48;
    const warnX = (W - warnW) / 2;
    const pulse = 0.85 + Math.sin(performance.now() * 0.015) * 0.15;

    ctx.fillStyle = 'rgba(20, 4, 10, 0.95)';
    ctx.fillRect(warnX, warnY, warnW, warnH);
    ctx.strokeStyle = '#ff0033';
    ctx.lineWidth = 2.5 * pulse;
    ctx.shadowColor = '#ff0033';
    ctx.shadowBlur = 16 * pulse;
    ctx.strokeRect(warnX, warnY, warnW, warnH);

    ctx.textAlign = 'center';
    ctx.font = "900 16px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#ff2255';
    ctx.fillText('⚠ ВЕРНИТЕСЬ НА АРЕНУ! ⚠', W / 2, warnY + 21);

    ctx.font = "700 11px 'Segoe UI', system-ui, sans-serif";
    ctx.fillStyle = '#ff99aa';
    ctx.shadowBlur = 0;
    if (phase4ArenaGraceTimer > 0) {
      ctx.fillText(`АКТИВАЦИЯ ЛАЗЕРНОГО ПЕРИМЕТРА ЧЕРЕЗ: ${Math.ceil(phase4ArenaGraceTimer)} СЕК`, W / 2, warnY + 39);
    } else {
      ctx.fillText(`ЛАЗЕРНЫЙ ПЕРИМЕТР • КРИТИЧЕСКИЙ УРОН (-${PHASE4_BORDER_DPS} HP/СЕК)`, W / 2, warnY + 39);
    }

    ctx.restore();
  }

  // Стартовая ненавязчивая подсказка управления внизу экрана в первые 7 секунд боя
  if (state === 'PLAYING' && elapsed < 7.0) {
    const hintAlpha = elapsed > 5.5 ? Math.max(0, (7.0 - elapsed) / 1.5) : 0.92;
    ctx.save();
    ctx.globalAlpha = hintAlpha;
    const hintText =
      startGraceTimer > 0
        ? `WASD / Стрелки / Мышь — движение  •  Стрельба авто  •  🛡 Щит ${Math.ceil(startGraceTimer)}с`
        : 'WASD / Стрелки / Мышь — движение  •  Стрельба авто  •  ESC — пауза  •  L — кодекс';
    ctx.font = "700 12px 'Segoe UI', system-ui, sans-serif";
    const tw = ctx.measureText(hintText).width + 28;
    const hx = (W - tw) / 2;
    const hy = H - 50;
    ctx.fillStyle = 'rgba(8, 12, 22, 0.88)';
    ctx.fillRect(hx, hy, tw, 28);
    ctx.strokeStyle = 'rgba(0, 255, 204, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(hx, hy, tw, 28);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#e2e8f0';
    ctx.fillText(hintText, W / 2, hy + 18);
    ctx.restore();
  }

  // Виртуальный экранный джойстик при таче / зажатой мыши
  if (joy.active) {
    ctx.strokeStyle = 'rgba(0, 255, 204, 0.35)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(joy.startX, joy.startY, 42, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(0, 255, 204, 0.6)';
    ctx.beginPath();
    ctx.arc(joy.startX + joy.dx * 28, joy.startY + joy.dy * 28, 16, 0, Math.PI * 2);
    ctx.fill();
  }
}

function renderTelemetryModal(): void {
  const body = document.getElementById('telemetryBody');
  if (!body) return;

  if (!save.telemetry.runsHistory || save.telemetry.runsHistory.length === 0) {
    body.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:24px;">История забегов пуста. Завершите первый бой в секторе!</td></tr>`;
    return;
  }

  body.innerHTML = save.telemetry.runsHistory
    .slice()
    .reverse()
    .map((r, idx) => {
      const runNum = save.telemetry.runsHistory.length - idx;
      const mins = String(Math.floor(r.survivalSec / 60)).padStart(2, '0');
      const secs = String(Math.floor(r.survivalSec % 60)).padStart(2, '0');
      const phaseNum = r.phaseReached || (r.isVictory ? 4 : 1);
      const isVic = r.isVictory === true;
      const badgeHtml = isVic
        ? `<span class="telemetry-badge vic">ПОБЕДА</span>`
        : `<span class="telemetry-badge def">ПОРАЖЕНИЕ</span>`;

      const modulesHtml =
        r.overclockedModules && r.overclockedModules.length > 0
          ? r.overclockedModules
              .map((m) => `<span class="skill-tag overclock-tag" style="font-size:10px;padding:2px 6px;">${m}</span>`)
              .join(' ')
          : '<span style="color:#64748b;font-size:11px;">—</span>';

      return `
        <tr>
          <td>#${runNum}</td>
          <td>${mins}:${secs}</td>
          <td>${r.lvl}</td>
          <td>${r.kills}</td>
          <td>${r.hero}</td>
          <td><span class="telemetry-badge phase">Фаза ${phaseNum}</span></td>
          <td>${badgeHtml}</td>
          <td style="text-align:left;">${modulesHtml}</td>
        </tr>
      `;
    })
    .join('');
}

function exportTelemetryJson(): void {
  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(save.telemetry, null, 2));
  const dlAnchor = document.createElement('a');
  dlAnchor.setAttribute('href', dataStr);
  dlAnchor.setAttribute('download', `cyber_survivors_telemetry_${Date.now()}.json`);
  document.body.appendChild(dlAnchor);
  dlAnchor.click();
  dlAnchor.remove();
}

// --- КОДЕКС И ЛЕГЕНДА ОРУЖИЯ (СИСТЕМА ЭВОЛЮЦИЙ VAMPIRE SURVIVORS) ---
let codexOpenedFrom: 'menu' | 'pause' | 'playing' = 'menu';

function renderCodexList(): void {
  const container = document.getElementById('codexList');
  if (!container) return;

  const inRun = !!player && (state === 'PLAYING' || state === 'PAUSED' || state === 'LEVEL_UP');

  container.innerHTML = Object.keys(SKILLS)
    .map((k) => {
      const sk = SKILLS[k];
      const oc = OVERCLOCK_SKILLS[k];
      const playerLvl = inRun && player.skills ? player.skills[k] || 0 : 0;
      const isEvolved = inRun && overclockedSkills.has(k);

      let cardClass = 'codex-card';
      if (isEvolved) {
        cardClass += ' overclocked';
      } else if (playerLvl > 0) {
        cardClass += ' equipped';
      }

      let baseStatusHtml = '';
      if (inRun) {
        if (playerLvl > 0) {
          baseStatusHtml = `<span class="codex-status-pill active">✓ В БОЮ: УР. ${playerLvl}/${sk.max}</span>`;
        } else {
          baseStatusHtml = `<span class="codex-status-pill">НЕ УСТАНОВЛЕНО</span>`;
        }
      } else {
        baseStatusHtml = `<span class="codex-status-pill">МАКС. ${sk.max} УР.</span>`;
      }

      let evoStatusHtml = '';
      if (inRun) {
        if (isEvolved) {
          evoStatusHtml = `<span class="codex-status-pill evo-active">⚡ МУТАЦИЯ АКТИВНА</span>`;
        } else if (playerLvl >= sk.max) {
          evoStatusHtml = `<span class="codex-status-pill ready">ГОТОВО К МУТАЦИИ (ФАЗА 3)</span>`;
        } else {
          evoStatusHtml = `<span class="codex-status-pill">ТРЕБУЕТСЯ 5 УР.</span>`;
        }
      } else {
        evoStatusHtml = `<span class="codex-status-pill ready">УСЛОВИЕ: 5 УР. + ФАЗА 3</span>`;
      }

      const typeLabel = sk.type === 'weapon' ? 'ОРУЖИЕ' : 'ПАССИВНОЕ';

      return `
        <div class="${cardClass}">
          <div class="codex-base">
            <div class="codex-icon" style="color: ${sk.color}">${sk.icon}</div>
            <div class="codex-info">
              <div class="codex-title">
                ${sk.name}
                <span class="codex-tag">${typeLabel}</span>
              </div>
              <div class="codex-desc">${sk.desc}</div>
              <div>${baseStatusHtml}</div>
            </div>
          </div>

          <div class="codex-arrow">
            <span>➔</span>
            <span class="codex-cond">5 УР + ФАЗА 3</span>
          </div>

          <div class="codex-evo">
            <div class="codex-icon" style="color: ${oc.color}; border-color: ${oc.color}66;">${oc.icon}</div>
            <div class="codex-info">
              <div class="codex-title" style="color: ${oc.color}">
                ★ ${oc.title}
                <span class="lvl-card-badge overclock" style="font-size:9px;padding:2px 6px;">[ОВЕРКЛОК]</span>
              </div>
              <div class="codex-desc">${oc.desc}</div>
              <div>${evoStatusHtml}</div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function openCodex(): void {
  const codexModal = document.getElementById('codexModal');
  if (!codexModal) return;
  if (state === 'PLAYING') {
    codexOpenedFrom = 'playing';
    togglePause(true);
  } else if (state === 'PAUSED') {
    codexOpenedFrom = 'pause';
  } else {
    codexOpenedFrom = 'menu';
  }
  renderCodexList();
  codexModal.style.display = 'flex';
}

function closeCodex(): void {
  const codexModal = document.getElementById('codexModal');
  if (codexModal) codexModal.style.display = 'none';
  if (codexOpenedFrom === 'playing' && state === 'PAUSED') {
    togglePause(false);
  }
}

function loop(now: number): void {
  const dt = Math.min(2.5, (now - lastTime) / 16.667);
  lastTime = now;
  update(dt);
  draw();
  requestAnimationFrame(loop);
}

// Привязка кнопок интерфейса
document.getElementById('startBtn')!.onclick = () => startGame(false);

const toggleHangarBtn = document.getElementById('toggleHangarBtn');
if (toggleHangarBtn) {
  toggleHangarBtn.onclick = () => {
    hangarExpanded = !hangarExpanded;
    syncHangarVisibility();
  };
}

const retryBtn = document.getElementById('retryBtn');
if (retryBtn) {
  retryBtn.onclick = () => {
    const gameOverModal = document.getElementById('gameOverModal');
    if (gameOverModal) gameOverModal.style.display = 'none';
    startGame(true);
  };
}

const toHangarBtn = document.getElementById('toHangarBtn');
if (toHangarBtn) {
  toHangarBtn.onclick = () => {
    const gameOverModal = document.getElementById('gameOverModal');
    if (gameOverModal) gameOverModal.style.display = 'none';
    state = 'MENU';
    hangarExpanded = true;
    renderMenu();
    document.getElementById('menuModal')!.style.display = 'flex';
  };
}

const vicRetryBtn = document.getElementById('vicRetryBtn');
if (vicRetryBtn) {
  vicRetryBtn.onclick = () => {
    const victoryModal = document.getElementById('victoryModal');
    if (victoryModal) victoryModal.style.display = 'none';
    startGame(true);
  };
}

const vicHangarBtn = document.getElementById('vicHangarBtn');
if (vicHangarBtn) {
  vicHangarBtn.onclick = () => {
    const victoryModal = document.getElementById('victoryModal');
    if (victoryModal) victoryModal.style.display = 'none';
    state = 'MENU';
    hangarExpanded = true;
    renderMenu();
    document.getElementById('menuModal')!.style.display = 'flex';
  };
}

const telemetryBtn = document.getElementById('telemetryBtn');
if (telemetryBtn) {
  telemetryBtn.onclick = () => {
    renderTelemetryModal();
    const modal = document.getElementById('telemetryModal');
    if (modal) modal.style.display = 'flex';
  };
}

const closeTelemetryBtn = document.getElementById('closeTelemetryBtn');
if (closeTelemetryBtn) {
  closeTelemetryBtn.onclick = () => {
    const modal = document.getElementById('telemetryModal');
    if (modal) modal.style.display = 'none';
  };
}

const exportTelemetryBtn = document.getElementById('exportTelemetryBtn');
if (exportTelemetryBtn) {
  exportTelemetryBtn.onclick = exportTelemetryJson;
}

const rulesBtn = document.getElementById('rulesBtn');
if (rulesBtn) rulesBtn.onclick = openRules;

const rulesGameOverBtn = document.getElementById('rulesGameOverBtn');
if (rulesGameOverBtn) rulesGameOverBtn.onclick = openRules;

const rulesPauseBtn = document.getElementById('rulesPauseBtn');
if (rulesPauseBtn) rulesPauseBtn.onclick = openRules;

const rulesHudBtn = document.getElementById('rulesHudBtn');
if (rulesHudBtn) rulesHudBtn.onclick = openRules;

const killPlayerHudBtn = document.getElementById('killPlayerHudBtn');
if (killPlayerHudBtn) killPlayerHudBtn.onclick = triggerPlayerDeath;

const killPlayerPauseBtn = document.getElementById('killPlayerPauseBtn');
if (killPlayerPauseBtn) killPlayerPauseBtn.onclick = triggerPlayerDeath;

const closeRulesBtn = document.getElementById('closeRulesBtn');
if (closeRulesBtn) closeRulesBtn.onclick = closeRules;

const resumeBtn = document.getElementById('resumeBtn');
if (resumeBtn) resumeBtn.onclick = () => togglePause(false);

const surrenderBtn = document.getElementById('surrenderBtn');
if (surrenderBtn) surrenderBtn.onclick = surrenderRun;

const pauseHintBtn = document.getElementById('pauseHintBtn');
if (pauseHintBtn) {
  pauseHintBtn.onclick = () => {
    if (state === 'PLAYING') togglePause(true);
    else if (state === 'PAUSED') togglePause(false);
  };
}

// --- ЛОГИКА "МНЕ СКУЧНО" (ЧИСТКА КОВРА С МГНОВЕННЫМ ПЕРЕКЛЮЧЕНИЕМ И ЗВУКОМ) ---
const carpetVideos = [
  document.getElementById('carpetVideo0') as HTMLVideoElement,
  document.getElementById('carpetVideo1') as HTMLVideoElement,
  document.getElementById('carpetVideo2') as HTMLVideoElement,
];
let currentVideoIdx = 0;
let isBoredomMuted = true;

const boredomBtn = document.getElementById('boredomBtn')!;
const boredomModal = document.getElementById('boredomModal')!;
const boredomSpeedBtn = document.getElementById('boredomSpeedBtn');
const boredomMuteBtn = document.getElementById('boredomMuteBtn');
const boredomNextBtn = document.getElementById('boredomNextBtn')!;
const boredomCloseBtn = document.getElementById('boredomCloseBtn')!;
const boredomLoader = document.getElementById('boredomLoader');
const boredomTitle = document.querySelector('.boredom-title') as HTMLElement | null;

const VIDEO_SPEEDS = [1.0, 1.5, 2.0];
let currentSpeedIdx = 0;

function setPlaybackSpeed(idx: number): void {
  currentSpeedIdx = idx % VIDEO_SPEEDS.length;
  const speed = VIDEO_SPEEDS[currentSpeedIdx];
  if (boredomSpeedBtn) {
    boredomSpeedBtn.textContent = `${speed}x`;
  }
  carpetVideos.forEach((v) => {
    if (v) v.playbackRate = speed;
  });
}

if (boredomSpeedBtn) {
  boredomSpeedBtn.onclick = () => {
    setPlaybackSpeed(currentSpeedIdx + 1);
  };
}

function setMuteState(muted: boolean): void {
  isBoredomMuted = muted;
  if (boredomMuteBtn) {
    boredomMuteBtn.textContent = isBoredomMuted ? '🔇' : '🔊';
    boredomMuteBtn.classList.toggle('unmuted', !isBoredomMuted);
  }
  carpetVideos.forEach((v) => {
    if (!v) return;
    v.muted = isBoredomMuted;
    if (!isBoredomMuted) v.volume = 0.75;
  });
}

if (boredomMuteBtn) {
  boredomMuteBtn.onclick = () => {
    setMuteState(!isBoredomMuted);
  };
}

// Гарантируем корректные атрибуты звука и плавную загрузку
carpetVideos.forEach((v) => {
  if (!v) return;
  v.muted = true;
  v.defaultMuted = true;
  v.playsInline = true;

  v.addEventListener('waiting', () => {
    if (boredomLoader) boredomLoader.style.display = 'flex';
  });
  v.addEventListener('playing', () => {
    if (boredomLoader) boredomLoader.style.display = 'none';
  });
  v.addEventListener('canplay', () => {
    if (boredomLoader) boredomLoader.style.display = 'none';
  });
});

function updateCarpetUI(): void {
  if (boredomTitle) {
    boredomTitle.textContent = `🧼 ДОФАМИН [${currentVideoIdx + 1}/3]`;
  }
}

function playActiveCarpet(): void {
  carpetVideos.forEach((v, idx) => {
    if (!v) return;
    if (idx === currentVideoIdx) {
      v.style.display = 'block';
      v.muted = isBoredomMuted;
      v.playbackRate = VIDEO_SPEEDS[currentSpeedIdx];
      if (!isBoredomMuted) v.volume = 0.75;
      const p = v.play();
      if (p !== undefined) {
        p.catch(() => {});
      }
    } else {
      v.style.display = 'none';
      v.pause();
    }
  });
  updateCarpetUI();
}

function switchVideo(): void {
  currentVideoIdx = (currentVideoIdx + 1) % carpetVideos.length;
  const nextVid = carpetVideos[currentVideoIdx];
  if (nextVid) {
    nextVid.currentTime = 0;
  }
  playActiveCarpet();
}

function pauseBoredom(): void {
  carpetVideos.forEach((v) => {
    if (v) v.pause();
  });
}

function resumeBoredom(): void {
  if (boredomModal && boredomModal.style.display === 'block') {
    playActiveCarpet();
  }
}

function closeBoredom(): void {
  if (boredomModal) boredomModal.style.display = 'none';
  if (boredomBtn) boredomBtn.classList.remove('active');
  pauseBoredom();
}

function openBoredom(): void {
  if (!ENABLE_DEV_AND_BOREDOM_UI) return;
  boredomModal.style.display = 'block';
  boredomBtn.classList.add('active');
  playActiveCarpet();
}

// При нажатии на кнопку "МНЕ СКУЧНО":
// Если окно закрыто — открывает.
// Если окно уже открыто — мгновенно переключает на следующее видео!
boredomBtn.onclick = () => {
  const isVisible = boredomModal.style.display === 'block';
  if (!isVisible) {
    openBoredom();
  } else {
    switchVideo();
  }
};

boredomNextBtn.onclick = switchVideo;

boredomCloseBtn.onclick = closeBoredom;

const muteHudBtn = document.getElementById('muteHudBtn');
if (muteHudBtn) muteHudBtn.onclick = toggleMute;

const musicHudBtn = document.getElementById('musicHudBtn');
if (musicHudBtn) musicHudBtn.onclick = toggleMusicMute;

const muteMenuBtn = document.getElementById('muteMenuBtn');
if (muteMenuBtn) muteMenuBtn.onclick = toggleMute;

const musicMenuBtn = document.getElementById('musicMenuBtn');
if (musicMenuBtn) musicMenuBtn.onclick = toggleMusicMute;

const mutePauseBtn = document.getElementById('mutePauseBtn');
if (mutePauseBtn) mutePauseBtn.onclick = toggleMute;

const musicPauseBtn = document.getElementById('musicPauseBtn');
if (musicPauseBtn) musicPauseBtn.onclick = toggleMusicMute;

const codexHudBtn = document.getElementById('codexHudBtn');
if (codexHudBtn) codexHudBtn.onclick = openCodex;

const codexMenuBtn = document.getElementById('codexMenuBtn');
if (codexMenuBtn) codexMenuBtn.onclick = openCodex;

const codexPauseBtn = document.getElementById('codexPauseBtn');
if (codexPauseBtn) codexPauseBtn.onclick = openCodex;

const closeCodexBtn = document.getElementById('closeCodexBtn');
if (closeCodexBtn) closeCodexBtn.onclick = closeCodex;

updateMuteButtons();

if (boredomBtn) boredomBtn.style.display = ENABLE_DEV_AND_BOREDOM_UI ? '' : 'none';
if (boredomModal && !ENABLE_DEV_AND_BOREDOM_UI) boredomModal.style.display = 'none';
if (killPlayerHudBtn) killPlayerHudBtn.style.display = ENABLE_DEV_AND_BOREDOM_UI ? '' : 'none';
if (killPlayerPauseBtn) killPlayerPauseBtn.style.display = ENABLE_DEV_AND_BOREDOM_UI ? '' : 'none';
if (telemetryBtn) telemetryBtn.style.display = ENABLE_DEV_AND_BOREDOM_UI ? '' : 'none';

if (boredomBtn) boredomBtn.style.pointerEvents = 'none';
if (boredomModal) boredomModal.style.pointerEvents = 'none';
renderMenu();
requestAnimationFrame(loop);


