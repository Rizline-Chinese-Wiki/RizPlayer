/*@nomin*/
/**
 * RizPlayer - MediaWiki 谱面播放器
 * 参考 ch-rzl 项目移植 (https://github.com/CHCAT1320/ch-rzl)
 *
 * @version 2.0.2
 * @license MIT
 */

(function() {
	'use strict';

	// ============================================================
	// 1. 缓动函数 & 音频辅助
	// ============================================================
	const { pow, sin, cos, PI, sqrt } = Math;

	// 对齐官方 NoteJudgeControl (0x1D000AC / 0x1CFF6FC): hitFXVolume * 1.5f
	const NATIVE_HITFX_GAIN_SCALE = 1.5;

	// 预览 WaveShaperNode 默认输入域仅 [-1, +1]；前置 1/K 衰减并在 [-K, +K] 映射同一软限幅曲线，
	// 保留 0ms 零延迟同时避免单颗 drag (1.14x) 或多押 (2x+) 触发平顶硬削波。
	const SOFT_CLIP_HEADROOM = 8;

	function createZeroLatencySoftClipper(audioCtx) {
		if (!audioCtx || typeof audioCtx.createWaveShaper !== 'function' || typeof audioCtx.createGain !== 'function') return null;
		try {
			const preGain = audioCtx.createGain();
			preGain.gain.value = 1 / SOFT_CLIP_HEADROOM;
			const ws = audioCtx.createWaveShaper();
			const n = 8192;
			const curve = new Float32Array(n);
			for (let i = 0; i < n; i++) {
				const u = (i * 2) / (n - 1) - 1;
				const x = u * SOFT_CLIP_HEADROOM;
				const ax = Math.abs(x);
				curve[i] = ax <= 0.85
					? x
					: Math.sign(x) * (0.85 + 0.14 * Math.tanh((ax - 0.85) / 0.14));
			}
			ws.curve = curve;
			ws.oversample = 'none';
			preGain.connect(ws);
			return { input: preGain, output: ws };
		} catch (_) {
			return null;
		}
	}

	function trimAudioBufferLeadingSilence(audioCtx, buf) {
		if (!audioCtx || !buf || buf.length <= 64) return buf;
		const sr = buf.sampleRate || 44100;
		const scanLen = Math.min(buf.length, Math.round(sr * 0.05));
		let peak = 0;
		for (let c = 0; c < buf.numberOfChannels; c++) {
			const ch = buf.getChannelData(c);
			for (let i = 0; i < buf.length; i++) {
				const a = Math.abs(ch[i]);
				if (a > peak) peak = a;
			}
		}
		if (!(peak > 1e-4)) return buf;
		const thresh = peak * 0.01;
		let firstIdx = scanLen;
		for (let i = 0; i < scanLen; i++) {
			let hit = false;
			for (let c = 0; c < buf.numberOfChannels; c++) {
				if (Math.abs(buf.getChannelData(c)[i]) >= thresh) {
					hit = true;
					break;
				}
			}
			if (hit) {
				firstIdx = i;
				break;
			}
		}
		if (firstIdx <= 4 || firstIdx >= buf.length - 64) return buf;
		const outLen = buf.length - firstIdx;
		const out = audioCtx.createBuffer(buf.numberOfChannels, outLen, sr);
		for (let c = 0; c < buf.numberOfChannels; c++) {
			out.getChannelData(c).set(buf.getChannelData(c).subarray(firstIdx));
		}
		return out;
	}

	function linear(x) {
		return x;
	}

	function easeInQuad(x) {
		return x * x;
	}

	function easeOutQuad(x) {
		return 1 - (1 - x) * (1 - x);
	}

	function easeInOutQuad(x) {
		return x < 0.5 ? 2 * x * x : 1 - pow(-2 * x + 2, 2) / 2;
	}

	function easeInCubic(x) {
		return x * x * x;
	}

	function easeOutCubic(x) {
		return 1 - pow(1 - x, 3);
	}

	function easeInOutCubic(x) {
		return x < 0.5 ? 4 * x * x * x : 1 - pow(-2 * x + 2, 3) / 2;
	}

	function easeInQuart(x) {
		return x * x * x * x;
	}

	function easeOutQuart(x) {
		return 1 - pow(1 - x, 4);
	}

	function easeInOutQuart(x) {
		return x < 0.5 ? 8 * x * x * x * x : 1 - pow(-2 * x + 2, 4) / 2;
	}

	function easeInQuint(x) {
		return x * x * x * x * x;
	}

	function easeOutQuint(x) {
		return 1 - pow(1 - x, 5);
	}

	function easeInOutQuint(x) {
		return x < 0.5 ? 16 * x * x * x * x * x : 1 - pow(-2 * x + 2, 5) / 2;
	}

	function easeZero(x) {
		return 0;
	}

	function easeOne(x) {
		return 1;
	}

	function easeInCirc(x) {
		return 1 - sqrt(1 - pow(x, 2));
	}

	function easeOutCirc(x) {
		return sqrt(1 - pow(x - 1, 2));
	}

	function easeOutSine(x) {
		return sin((x * PI) / 2);
	}

	function easeInSine(x) {
		return 1 - cos((x * PI) / 2);
	}

	// ============================================================
	// 移动版 InLevel.GetEase 表中的谱面缓动编号。
	// UI 动画的 TweenInfo 使用另一套编号。
	// ============================================================
	const easeFuncs = [
		linear,          // 0
		easeInQuad,      // 1
		easeOutQuad,     // 2
		easeInOutQuad,   // 3
		easeInCubic,     // 4
		easeOutCubic,    // 5
		easeInOutCubic,  // 6
		easeInQuart,     // 7
		easeOutQuart,    // 8
		easeInOutQuart,  // 9
		easeInQuint,     // 10
		easeOutQuint,    // 11
		easeInOutQuint,  // 12
		easeZero,        // 13
		easeOne,         // 14
		easeInCirc,      // 15
		easeOutCirc,     // 16
		easeOutSine,     // 17
		easeInSine      // 18
	];

	// ============================================================
	// 游戏常量
	// 参考 dump.cs 和汇编分析。
	// ============================================================
	const GAME_LINE_WIDTH = 0.045;
	const CAMERA_HEIGHT = 10;
	const GAME_SCENE_WIDTH = 5.625;
	const GAME_REFERENCE_ASPECT = GAME_SCENE_WIDTH / CAMERA_HEIGHT;
	const GAME_MAX_ASPECT = 18 / 29;
	// APK 2.8.0 第 5 场景的 Tap/Drag 贴图矩形、PPU 和子节点 XY 缩放。
	const TAP_BACKGROUND_WORLD_DIAMETER = 0.48;
	const TAP_CORE_WORLD_DIAMETER = (512 / 100) * 0.05203125;
	const DRAG_SPRITE_WORLD_DIAMETER = 0.60;
	// Hold 头的三个同心贴图节点：外底、外底子节点的黑圆、根节点的白圆。
	const HOLD_HEAD_BACKGROUND_DIAMETER = 0.48;
	const HOLD_HEAD_BLACK_DIAMETER = 0.3264;
	const HOLD_HEAD_WHITE_DIAMETER = 0.2304;
	// Hold 条身中间 .192 世界单位，两道独立黑边分别为中段宽度的 1/4。
	const HOLD_STRIP_WORLD_WIDTH = 0.192;
	const JUDGE_WORLD_Y = -2.4;
	// Steam 25977441 InLevel.NoteJudgeControl.GameViewEdge = 3.3125f (2.3125 + 1.0 LeftSide/RightSide opaque edge)
	const GAME_VIEW_EDGE = 3.3125;
	// 原版判定环：在高度 1600px、纵跨 10 世界单位的场景中，1 倍缩放时约宽 100px。
	const JUDGE_RING_WORLD_DIAMETER = (532 / 100) * (15 / 128);
	const MAX_PREVIEW_PIXELS = 2560 * 1440;
	// 「填充」全屏按实测 CSS 视口比例绘制；
	// 画布像素取整与 DPR、像素预算限额不改变这个比例。
	const nativeFullscreenAspect = new WeakMap();
	// Steam 25977441 GameManager.Update (0x36F030) & InLevel.UIControl.UpdateUI (0x4052D0):
	// PC 模式下 GameSceneCanvas 按 gmScale = min(1, (W/H)/(16/9)) 缩放为 32/29 * gmScale (= 1.10344828 * gmScale)，
	// 且原点下移 -12/29 * gmScale (= -0.41379310 * gmScale) 世界单位。
	const pcCanvasGmScale = new WeakMap();
	function computePcGmScale(outW, outH) {
		return outW > 0 && outH > 0 ? Math.min(1, (outW / outH) / (16 / 9)) : 1;
	}
	const getSceneAspect = canvas => nativeFullscreenAspect.get(canvas) ?? canvas.width / canvas.height;

	// 第 5 场景的正交相机占满视口。UIControl 按宽高比缩放场景，最宽钳制到平板上限；
	// 比例超过 9:16 时也会把场景向下移。
	function getSceneScale(canvas) {
		if (pcCanvasGmScale.has(canvas)) {
			return (GAME_MAX_ASPECT / GAME_REFERENCE_ASPECT) * pcCanvasGmScale.get(canvas);
		}
		return Math.min(getSceneAspect(canvas), GAME_MAX_ASPECT) / GAME_REFERENCE_ASPECT;
	}

	function getSceneUnit(canvas) {
		return canvas.height * getSceneScale(canvas) / CAMERA_HEIGHT;
	}

	function getSceneOriginY(canvas) {
		if (pcCanvasGmScale.has(canvas)) {
			return canvas.height * (0.5 + ((12 / 29) * pcCanvasGmScale.get(canvas)) / CAMERA_HEIGHT);
		}
		const extraAspect = Math.max(0, Math.min(getSceneAspect(canvas), GAME_MAX_ASPECT) - GAME_REFERENCE_ASPECT);
		return canvas.height * (0.5 + extraAspect * (64 / 9) / CAMERA_HEIGHT);
	}

	function getPlayfieldWidth(canvas) {
		return GAME_SCENE_WIDTH * getSceneUnit(canvas);
	}

	function getLineWidth(canvas, scale) {
		return Math.max(0.5, GAME_LINE_WIDTH * getSceneUnit(canvas) * scale);
	}

	function getGuideLineWorldWidth(canvas) {
		return GAME_LINE_WIDTH * (pcCanvasGmScale.get(canvas) ?? 1);
	}

	function getGuideLineWidth(canvas) {
		// 引导线先变换中心顶点，再用正交相机的屏幕比例展开宽度（PC 模式同步乘 GameManager.Scale），不乘谱面镜头变焦。
		return getGuideLineWorldWidth(canvas) * canvas.height / CAMERA_HEIGHT;
	}

	// ============================================================
	// 缓动表 (预计算查表优化)
	// 为性能匹配游戏的 GetEase / EaseInfor 结构
	// ============================================================
	const EASE_SAMPLES = 100;
	const easeTable = [];

	function initEaseTable() {
		// 预计算所有缓动函数
		for (let i = 0; i < easeFuncs.length; i++) {
			const table = new Float32Array(EASE_SAMPLES + 1);
			const func = easeFuncs[i];
			for (let j = 0; j <= EASE_SAMPLES; j++) {
				table[j] = func(j / EASE_SAMPLES);
			}
			easeTable[i] = table;
		}
		// console.log("Ease table initialized");
	}

	// 立即初始化
	initEaseTable();

	// ============================================================
	// 贴图系统 (与模拟器保持一致)
	// 加载游戏贴图以实现精确渲染
	// ============================================================
	const TEX_NAMES = [
		'NoteBackground','Circle','CircleSplit','project_tl_drag',
		'Ring_40px','side','cross','Soft','Border100','Border110','BorderAP',
		'HoldLine512px','Square'
	];
	const TEX_VERSIONS = {
		Circle: '577da261',
		CircleSplit: '577da261',
		HoldLine512px: 'b89fb274',
		NoteBackground: 'c7909f9b',
		Ring_40px: 'd9ada4a4',
		cross: '4bbe50df',
		project_tl_drag: 'c5da2343',
		side: 'ac2cbae4'
	};

	// 原始 HitFx 动画以 60 FPS 播放 HitFX_00001..HitFX_00040。
	const HITFX_ATLAS_FRAME_SIZE = 256;
	const HITFX_ATLAS_COLUMNS = 7;
	const HITFX_FRAME_FIRST = 1;
	const HITFX_FRAME_LAST = 40;
	const HITFX_FPS = 60;
	const HITFX_DURATION = 0.550000011920929; // APK Hit/Max/Bad 回收间隔。
	const HITFX_FALLBACK_ANIMATION_DURATION = HITFX_FRAME_LAST / HITFX_FPS;
	// APK HitFx 帧统一 655px / 576 PPU；两种命中共享 1.55 子节点缩放。
	const HITFX_SPRITE_WORLD_SIZE = 655 / 576;
	const HITFX_PREFAB_SCALE = 1.55;
	const BAD_HITFX_PREFAB_SCALE = 2.2;
	const HITFX_PARTICLE_LIFETIME = 0.5;
	const HITFX_PARTICLE_INTERVAL = 0.01;
	const HITFX_PARTICLE_COUNT = 5;
	const HITFX_PARTICLE_FADE_HOLD = 32768 / 65535;
	const HITFX_PARTICLE_SIZE_HOLD = 0.5004164;
	const HITFX_PARTICLE_SIZE_END_SLOPE = -4.257264;
	const HITFX_PARTICLE_TIME_EPSILON = 1e-9;
	const HITFX_PARTICLE_TINT_SIZE = 128;
	const HITFX_MOTION_FRAME = 1 / 60;
	const HITFX_MOTION_MAX_STEP = 0.03;
	const HITFX_MOTION_SPEED_MIN = 3;
	const HITFX_MOTION_SPEED_RANGE = 5;
	const HITFX_MOTION_SPEED_BINS = 64;
	const HITFX_MOTION_RADIUS = 0.20;
	const HITFX_MOTION_INNER_RADIUS_SQUARED = 0.64;

	// 离屏画布：给白色贴图着色
	const _tintCanvas = document.createElement('canvas');
	const _tintCtx = _tintCanvas.getContext('2d');
	const _tintCache = new Map();
	const _tintImageIds = new WeakMap();
	const TINT_CACHE_PIXEL_LIMIT = 8 * 1024 * 1024;
	let _nextTintImageId = 1;
	let _tintCachePixels = 0;

	// 缓存音符、侧遮罩等大尺寸且反复着色的贴图。挑战主题只会
	// 重用少量固定颜色，复用结果可省去逐帧的整张贴图合成，
	// 不改变渲染像素。
	function tintImgCached(img, color, w, h) {
		let imageId = _tintImageIds.get(img);
		if (!imageId) {
			imageId = _nextTintImageId++;
			_tintImageIds.set(img, imageId);
		}

		const width = Math.max(1, Math.round(w));
		const height = Math.max(1, Math.round(h));
		const key = `${imageId}:${width}x${height}:${color.r || 0},${color.g || 0},${color.b || 0}`;
		const cached = _tintCache.get(key);
		if (cached) {
			// 刷新插入顺序，让这个 Map 同时充当一个小型 LRU 缓存。
			_tintCache.delete(key);
			_tintCache.set(key, cached);
			return cached.canvas;
		}

		const pixels = width * height;
		let canvas = null;
		while (_tintCachePixels + pixels > TINT_CACHE_PIXEL_LIMIT && _tintCache.size > 1) {
			const oldestKey = _tintCache.keys().next().value;
			const oldest = _tintCache.get(oldestKey);
			_tintCache.delete(oldestKey);
			_tintCachePixels -= oldest.pixels;
			if (!canvas && oldest.canvas.width === width && oldest.canvas.height === height) {
				canvas = oldest.canvas;
			} else {
				oldest.canvas.width = oldest.canvas.height = 0;
			}
		}
		if (!canvas) {
			canvas = document.createElement('canvas');
			canvas.width = width;
			canvas.height = height;
		}
		const ctx = canvas.getContext('2d');
		ctx.clearRect(0, 0, width, height);
		ctx.globalCompositeOperation = 'source-over';
		ctx.drawImage(img, 0, 0, width, height);
		ctx.globalCompositeOperation = 'source-atop';
		ctx.fillStyle = `rgb(${color.r || 0},${color.g || 0},${color.b || 0})`;
		ctx.fillRect(0, 0, width, height);
		ctx.globalCompositeOperation = 'source-over';

		_tintCache.set(key, { canvas, pixels });
		_tintCachePixels += pixels;

		return canvas;
	}

	const _holdHeadTextureReadable = new WeakMap();
	const _holdHeadBlackCircle = new WeakMap();

	function canReadHoldHeadTexture(tex) {
		const cached = _holdHeadTextureReadable.get(tex);
		if (cached !== undefined) return cached;
		let readable = false;
		try {
			const probe = document.createElement('canvas');
			probe.width = probe.height = 1;
			const ctx = probe.getContext('2d');
			ctx.drawImage(tex, 0, 0, 1, 1);
			ctx.getImageData(0, 0, 1, 1);
			readable = true;
		} catch (_) {}
		// 只测一次，防止只能显示的跨域图片污染导出的主画布。
		_holdHeadTextureReadable.set(tex, readable);
		return readable;
	}

	function getHoldHeadBlackCircle(white) {
		let black = _holdHeadBlackCircle.get(white);
		if (black !== undefined) return black;
		try {
			black = document.createElement('canvas');
			black.width = Math.min(512, white.naturalWidth);
			black.height = Math.min(512, white.naturalHeight || white.naturalWidth);
			const ctx = black.getContext('2d');
			ctx.drawImage(white, 0, 0, black.width, black.height);
			ctx.globalCompositeOperation = 'source-atop';
			ctx.fillStyle = 'black';
			ctx.fillRect(0, 0, black.width, black.height);
			ctx.globalCompositeOperation = 'source-over';
		} catch (_) { black = null; }
		_holdHeadBlackCircle.set(white, black);
		return black;
	}

	// HoldLine512px 只用左上角的 512×64；顶部透明，接近音符头的一端不透明。
	const HOLD_STRIP_SOURCE_W = 512;
	const HOLD_STRIP_SOURCE_H = 64;
	const HOLD_STRIP_PALETTE_LIMIT = 16;
	const _holdStripCache = new WeakMap();

	function tintHoldStrip(tex, rgb, checkReadable = false) {
		const canvas = document.createElement('canvas');
		const w = HOLD_STRIP_SOURCE_W, h = HOLD_STRIP_SOURCE_H;
		canvas.width = w;
		canvas.height = h;
		const ctx = canvas.getContext('2d');
		ctx.drawImage(tex, 0, 0, w, h, 0, 0, w, h);
		if (checkReadable) {
			// 个别跨域贴图只能显示，无法编码；不要让它污染导出画布。
			try { ctx.getImageData(0, 0, 1, 1); } catch (_) { return null; }
		}
		ctx.globalCompositeOperation = 'source-atop';
		ctx.fillStyle = '#' + rgb.toString(16).padStart(6, '0');
		ctx.fillRect(0, 0, w, h);
		ctx.globalCompositeOperation = 'source-over';
		return canvas;
	}

	const holdStripChannel = v => Math.max(0, Math.min(255, Math.round(v || 0)));

	function getHoldStripState(tex) {
		let state = _holdStripCache.get(tex);
		if (state === false) return null;
		if (!state) {
			const edge = tintHoldStrip(tex, 0, true);
			if (!edge) {
				_holdStripCache.set(tex, false);
				return null;
			}
			state = { edge, palettes: new Map() };
			_holdStripCache.set(tex, state);
		}
		return state;
	}

	function getHoldStripLayers(tex, color) {
		const state = getHoldStripState(tex);
		if (!state) return null;
		const key = (holdStripChannel(color.r) << 16) | (holdStripChannel(color.g) << 8) | holdStripChannel(color.b);
		let layers = state.palettes.get(key);
		if (!layers) {
			// 仅换色时生成固定大小的贴图，不随长条长度或画布分辨率重新分配。
			layers = { edge: state.edge, body: key ? tintHoldStrip(tex, key) : state.edge };
			state.palettes.set(key, layers);
			if (state.palettes.size > HOLD_STRIP_PALETTE_LIMIT) {
				state.palettes.delete(state.palettes.keys().next().value);
			}
		}
		return layers;
	}


	// 高清图一次加载；URL 含内容指纹，可由浏览器长期缓存。
	const HITFX_HQ_FILE = 'HitFX-hq512.371a6bbcabec3d04.png';
	const HITFX_QUALITY_PREF = 'rizplayer-hitfx-quality';
	const normalizeHitFxQuality = value => value === 'standard' ? 'standard' : 'high';
	function readHitFxQuality() {
		try { return normalizeHitFxQuality(window.localStorage?.getItem(HITFX_QUALITY_PREF)); }
		catch (_) { return 'high'; }
	}
	const HITFX_HQ_WIDTH = 3056, HITFX_HQ_HEIGHT = 2992, HITFX_HQ_TILE = 512;
	// 图集矩形及相对未裁切帧的 X/Y。只裁全透明外部，不移动动画锚点。
	const HITFX_HQ_RECTS = [null,[2849,2053,188,188,162,162],[2733,2551,266,266,123,123],[2417,2551,314,314,99,99],[2065,2551,350,350,81,81],[1687,2551,376,376,68,68],[1289,2551,396,396,58,58],[873,2551,414,414,49,49],[443,2551,428,428,42,42],[1,2551,440,440,36,36],[2397,2053,450,450,31,31],[1937,2053,458,458,27,27],[1469,2053,466,466,23,23],[993,2053,474,474,19,19],[2571,515,478,478,17,17],[2571,1,484,484,14,14],[2567,1029,488,488,12,12],[499,2053,492,492,10,10],[1,2053,496,496,8,8],[2535,1543,498,498,7,7],[2031,1543,502,502,5,5],[1019,1543,504,504,4,4],[1525,1543,504,504,4,4],[511,1543,506,506,3,3],[1,1543,508,508,2,2],[1543,1029,510,510,1,1],[2055,1029,510,510,1,1],[1,1,512,512,0,0],[515,1,512,512,0,0],[1029,1,512,512,0,0],[1543,1,512,512,0,0],[2057,1,512,512,0,0],[1,515,512,512,0,0],[515,515,512,512,0,0],[1029,515,512,512,0,0],[1543,515,512,512,0,0],[2057,515,512,512,0,0],[1,1029,512,512,0,0],[515,1029,512,512,0,0],[1029,1029,512,512,0,0],null];
	const HITFX_LOAD_LIMIT_MS = 20000, HITFX_SOURCE_CACHE_LIMIT = 2;
	const HITFX_TINT_PIXEL_BUDGET = 12 * 1024 * 1024;
	const _hitFxFreePool = [];
	const hitFxSources = new Map(), hitFxTints = new Map();
	let hitFxTintPixels = 0, hitFxSourceId = 0;

	function loadHitFxImage(url, expectedW, expectedH) {
		return new Promise(resolve => {
			const image = new Image();
			const finish = value => {
				image.onload = image.onerror = null;
				clearTimeout(timer);
				resolve(value);
			};
			const timer = setTimeout(() => { finish(null); image.removeAttribute('src'); }, HITFX_LOAD_LIMIT_MS);
			image.crossOrigin = 'anonymous';
			image.onload = () => {
				try {
					if (image.naturalWidth !== expectedW || image.naturalHeight !== expectedH) return finish(null);
					const probe = document.createElement('canvas');
					probe.width = probe.height = 1;
					const ctx = probe.getContext('2d');
					ctx.drawImage(image, 0, 0, 1, 1);
					ctx.getImageData(0, 0, 1, 1);
					finish(image);
				} catch (_) { finish(null); }
			};
			image.onerror = () => finish(null);
			image.src = url;
		});
	}

	async function prepareHitFxTiles(image) {
		if (typeof createImageBitmap !== 'function') return null;
		const tiles = new Array(HITFX_FRAME_LAST + 1);
		try {
			// 串行切分，避免每个动画帧同时分配。主循环不会从大图集中反复切图。
			for (let i = HITFX_FRAME_FIRST; i <= HITFX_FRAME_LAST; i++) {
				const rect = HITFX_HQ_RECTS[i];
				if (rect) tiles[i] = await createImageBitmap(image, ...rect.slice(0, 4));
			}
			return tiles;
		} catch (_) {
			for (const tile of tiles) tile?.close?.();
			return null;
		}
	}

	function getHitFxSource(path, quality) {
		let base;
		try { base = new URL(path.replace(/\/+$/, '') + '/textures/', document.baseURI).href; }
		catch (_) { return null; }
		return getHitFxSourceAt(base, normalizeHitFxQuality(quality));
	}

	function getHitFxSourceAt(base, quality) {
		const key = quality + ':' + base;
		let entry = hitFxSources.get(key);
		if (entry) {
			hitFxSources.delete(key);
			hitFxSources.set(key, entry);
			return entry;
		}
		entry = { current: null };
		entry.ready = (async () => {
			if (quality === 'standard') {
				const low = await loadHitFxImage(base + 'HitFX.png', HITFX_ATLAS_COLUMNS * HITFX_ATLAS_FRAME_SIZE, 6 * HITFX_ATLAS_FRAME_SIZE);
				return (entry.current = low ? { id: ++hitFxSourceId, image: low, high: false } : null);
			}
			const high = await loadHitFxImage(base + HITFX_HQ_FILE, HITFX_HQ_WIDTH, HITFX_HQ_HEIGHT);
			if (high) {
				try { if (typeof high.decode === 'function') await high.decode(); } catch (_) {}
				const cur = (entry.current = { id: ++hitFxSourceId, image: high, rawImage: high, tiles: null, high: true });
				for (const glInst of _glActiveInstances) {
					if (glInst && !glInst.isLost()) glInst.getSpriteTex(high, 'hitfx_hq_' + cur.id, true);
				}
				return cur;
			}
			// 高清失败时共享标准资源：切换或同时存在多个播放器不会重复请求。
			return (entry.current = await getHitFxSourceAt(base, 'standard').ready);
		})().catch(() => null).finally(() => {
			entry.settled = true;
			if (!entry.current && hitFxSources.get(key) === entry) hitFxSources.delete(key);
			trimHitFxSources();
		});
		hitFxSources.set(key, entry);
		trimHitFxSources();
		return entry;
	}

	function trimHitFxSources() {
		for (const [url, entry] of hitFxSources) {
			if (hitFxSources.size <= HITFX_SOURCE_CACHE_LIMIT) break;
			if (entry.settled) hitFxSources.delete(url);
		}
	}

	function tintHitFxHigh(source, frame, spriteSize, color) {
		const rect = HITFX_HQ_RECTS[frame];
		if (!rect) return null; // 原动画的透明帧确实不绘制。
		// 高分辨率源始终相同。中间画布按目标像素选择 16px 档，不超过源尺寸。
		const size = Math.min(HITFX_HQ_TILE, Math.max(16, Math.ceil(spriteSize / 16) * 16));
		const rgb = `rgb(${color.r || 0},${color.g || 0},${color.b || 0})`;
		const key = `${source.id}/${frame}/${size}/${rgb}`;
		const hit = hitFxTints.get(key);
		if (hit) {
			hitFxTints.delete(key);
			hitFxTints.set(key, hit);
			return hit;
		}
		const pixels = size * size;
		let canvas;
		while (hitFxTintPixels + pixels > HITFX_TINT_PIXEL_BUDGET && hitFxTints.size > 0) {
			const [firstKey, first] = hitFxTints.entries().next().value;
			hitFxTints.delete(firstKey);
			hitFxTintPixels -= first.width * first.height;
			if (!canvas && first.width === size) canvas = first;
			else if (_hitFxFreePool.length < 16) _hitFxFreePool.push(first);
			else first.width = first.height = 0;
		}
		if (!canvas) {
			for (let pi = _hitFxFreePool.length - 1; pi >= 0; pi--) {
				if (_hitFxFreePool[pi].width === size) {
					canvas = _hitFxFreePool.splice(pi, 1)[0];
					break;
				}
			}
		}
		if (!canvas) {
			canvas = _hitFxFreePool.pop() || document.createElement('canvas');
			canvas.width = canvas.height = size;
		}
		const ctx = canvas.getContext('2d');
		ctx.clearRect(0, 0, size, size);
		const [x, y, w, h, dx, dy] = rect;
		const scale = size / HITFX_HQ_TILE;
		ctx.globalCompositeOperation = 'source-over';
		const tile = source.tiles?.[frame];
		if (tile) ctx.drawImage(tile, dx * scale, dy * scale, w * scale, h * scale);
		else ctx.drawImage(source.image, x, y, w, h, dx * scale, dy * scale, w * scale, h * scale);
		ctx.globalCompositeOperation = 'source-atop';
		ctx.fillStyle = rgb;
		ctx.fillRect(0, 0, size, size);
		ctx.globalCompositeOperation = 'source-over';
		hitFxTints.set(key, canvas);
		hitFxTintPixels += pixels;
		return canvas;
	}

	function tintAtlasFrame(img, frameIndex, color) {
		const frameSize = HITFX_ATLAS_FRAME_SIZE;
		const safeFrame = Math.max(HITFX_FRAME_FIRST, Math.min(HITFX_FRAME_LAST, frameIndex));
		const sx = (safeFrame % HITFX_ATLAS_COLUMNS) * frameSize;
		const sy = Math.floor(safeFrame / HITFX_ATLAS_COLUMNS) * frameSize;

		return tintHitRegion(img, sx, sy, frameSize, frameSize, frameSize, color);
	}

	const _tintImgIds = new WeakMap();
	let _nextTintImgId = 1;
	const _tintRegionCache = new Map();
	const _TINT_REGION_CACHE_LIMIT = 96;
	function tintHitRegion(img, sx, sy, sw, sh, size, color) {
		let imgId = _tintImgIds.get(img);
		if (!imgId) {
			imgId = _nextTintImgId++;
			_tintImgIds.set(img, imgId);
		}
		const r = color.r || 0, g = color.g || 0, b = color.b || 0;
		const key = `${imgId}|${sx}|${sy}|${sw}|${sh}|${size}|${r},${g},${b}`;
		let entry = _tintRegionCache.get(key);
		if (entry) {
			_tintRegionCache.delete(key);
			_tintRegionCache.set(key, entry);
			return entry.canvas;
		}
		let canvas, ctx;
		if (_tintRegionCache.size >= _TINT_REGION_CACHE_LIMIT) {
			const oldestKey = _tintRegionCache.keys().next().value;
			const oldest = _tintRegionCache.get(oldestKey);
			_tintRegionCache.delete(oldestKey);
			const cw = Math.max(size, HITFX_ATLAS_FRAME_SIZE);
			if (oldest.canvas.width === cw && oldest.canvas.height === cw) {
				canvas = oldest.canvas;
				ctx = oldest.ctx;
			} else {
				oldest.canvas.width = oldest.canvas.height = 0;
			}
		}
		if (!canvas) {
			canvas = document.createElement('canvas');
			const cw2 = Math.max(size, HITFX_ATLAS_FRAME_SIZE);
			canvas.width = cw2;
			canvas.height = cw2;
			ctx = canvas.getContext('2d');
		}
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.globalAlpha = 1;
		ctx.globalCompositeOperation = 'source-over';
		ctx.drawImage(img, sx, sy, sw, sh, 0, 0, size, size);
		ctx.globalCompositeOperation = 'source-atop';
		ctx.fillStyle = `rgb(${r},${g},${b})`;
		ctx.fillRect(0, 0, size, size);
		ctx.globalCompositeOperation = 'source-over';
		_tintRegionCache.set(key, { canvas, ctx });
		return canvas;
	}

	function getEaseValue(easeType, progress) {
		const type = easeType >= 0 && easeType < easeTable.length ? easeType : 0;
		const table = easeTable[type] || easeTable[0];
		if (!(progress > 0)) return table[0];
		if (progress >= 1) return table[EASE_SAMPLES];

		const position = progress * EASE_SAMPLES;
		const index = Math.floor(position);
		const fraction = position - index;
		return table[index] + (table[index + 1] - table[index]) * fraction;
	}

	// 静态线段按局部 XY 预计算，动态线段使用当前世界 XYZ。
	// 两种都在同一张 0–100 缓动表上按步长取样。

	const nativeF32 = Math.fround;

	// 第 5 场景的透明 SpriteRenderer：从 +Z 到 −Z 绘制，不写入深度。
	const NOTE_HOLD_BACK = 0, NOTE_HOLD_EDGE = 1, NOTE_HOLD_BODY = 2, NOTE_HOLD_BLACK = 3, NOTE_HOLD_WHITE = 4;
	const NOTE_TAP_BACK = 5, NOTE_TAP_OUT = 6, NOTE_TAP_IN = 7, NOTE_DRAG = 8;
	const NOTE_PART_DEPTH = [2e-5, 1e-5, 0, -1e-5, -2e-5, 0, -.01, -.02, 0].map(nativeF32);
	const NOTE_TYPE_DEPTH = [0, 1, 2].map(type => nativeF32(nativeF32(type * nativeF32(.05)) - .5));
	const NOTE_CAMERA_Z = -10;
	const NATIVE_HOLD_HEAD_TAIL_SECONDS = .25;
	const REAR_OUT_DEPTH = nativeF32(NOTE_CAMERA_Z - nativeF32(.4));
	const REAR_IN_DEPTH = nativeF32(NOTE_CAMERA_Z - nativeF32(nativeF32(.4) - nativeF32(.1)));
	const REAR_COVERS = [{ y: JUDGE_WORLD_Y, top: false }];

	function rearLineKey(group, zoom) {
		return nativeF32(NOTE_CAMERA_Z - nativeF32(group.depth * zoom));
	}

	// The line plan is sorted once by local Z. Positive uniform Game zoom
	// preserves that order; only locate the cut. At equality retain line→cover.
	function rearLineCut(plan, depth, zoom) {
		let lo = 0, hi = plan.length;
		while (lo < hi) {
			const i = (lo + hi) >>> 1;
			if (rearLineKey(plan[i], zoom) <= depth) lo = i + 1;
			else hi = i;
		}
		return lo;
	}

	function rearNoteCut(commands, depth) {
		let lo = 0, hi = commands.length;
		while (lo < hi) {
			const i = (lo + hi) >>> 1;
			if (commands[i].cameraDepth < depth) lo = i + 1; // cover precedes exact ties
			else hi = i;
		}
		return lo;
	}

	function nativeNoteOwner(points, tick) {
		// 使用音符被挂到的原始线段，不用当前判定环或合并后的线段。最后一段接收其起点之后的音符。
		let lo = 0, hi = Math.max(0, points.length - 2);
		while (lo < hi) {
			const mid = (lo + hi + 1) >>> 1;
			if (points[mid].time <= tick) lo = mid;
			else hi = mid - 1;
		}
		const a = points[lo], b = points[lo + 1] || a;
		const t = Number.isFinite(a?.time) ? a.time : 0;
		return { depth: nativeF32(nativeF32(.6) + nativeF32(nativeF32(t) * nativeF32(-1e-5))),
			moving: !!a && !!b && a.canvasIndex !== b.canvasIndex, segmentIndex: lo };
	}

	function nativeMovingNoteLocalDepth(type, scene, zoom) {
		const scale = nativeF32(nativeF32(scene) * nativeF32(zoom));
		return scale !== 0 && Number.isFinite(scale) ? nativeF32(NOTE_TYPE_DEPTH[type] / scale) : NOTE_TYPE_DEPTH[type];
	}

	function compareNativeNoteParts(a, b) {
		// 正交相机以 float32 相机空间深度排序；同一键的原版渲染序号未恢复，网页保留谱面序。
		return a.cameraDepth - b.cameraDepth || a.ordinal - b.ordinal;
	}

	function nativeSpanLength(x1, y1, z1, x2, y2, z2) {
		const x = nativeF32(nativeF32(x1) - nativeF32(x2));
		const y = nativeF32(nativeF32(y1) - nativeF32(y2));
		const z = nativeF32(nativeF32(z1) - nativeF32(z2));
		const xy = nativeF32(nativeF32(x * x) + nativeF32(y * y));
		return nativeF32(Math.sqrt(nativeF32(xy + nativeF32(z * z))));
	}

	function nativeCurveStride(length, dynamic) {
		length = nativeF32(length);
		if (dynamic) {
			if (length < 0.5) return 20;
			if (length < 1.5) return 10;
			if (length < 2.5) return 5;
			return length < 3.5 ? 2 : 1;
		}
		if (length < 0.25) return 20;
		if (length < 0.5) return 10;
		if (length < 1) return 5;
		return length < 2 ? 2 : 1;
	}

	// 纵向画面定位使用原版流速系数；Hold 深度历史沿用旧系数。
	function visualFloorSpeed(player){
		if(!Number.isFinite(player.speed))return player.realSpeed;
		const f=nativeF32;
		return f(f(f(f(f(player.speed)-1)/9)*7)+6)/CAMERA_HEIGHT;
	}

	function nativeCurveFrame(state, canvas, sliderSpeed, renderedSpeed, cameraScale, camX) {
		const f = nativeF32;
		if (pcCanvasGmScale.has(canvas)) {
			const gmScale = f(pcCanvasGmScale.get(canvas));
			state.xyScale = f(f(1.1034482717514038) * gmScale);
			state.yShift = -f(f(12 / 29) * gmScale);
		} else {
			const sensorAspect = f(nativeFullscreenAspect.get(canvas) ?? f(f(canvas.width) / f(canvas.height)));
			const maxAspect = f(0.6206896305084229);
			const aspect = Math.min(sensorAspect, maxAspect);
			state.xyScale = sensorAspect > maxAspect ? f(1.1034482717514038) : f(f(aspect * 5) / 2.8125);
			state.yShift = aspect > 0.5625 ? -f(f(f(f(aspect - 0.5625) * 4) / 9) * 16) : 0;
		}
		state.cameraScale = f(cameraScale);
		state.cameraX = f(f(-f(camX) * GAME_SCENE_WIDTH) * state.cameraScale);
		state.speed = Number.isFinite(sliderSpeed)
			? f(f(f(f(f(sliderSpeed) - 1) / 9) * 7) + 6)
			: f(renderedSpeed * CAMERA_HEIGHT);
		return state;
	}

	function curveStrideForEndpoints(point, nextPoint, state, startCanvas, endCanvas) {
		if (!state || !Number.isFinite(point.fp) || !Number.isFinite(nextPoint.fp) ||
			!Number.isFinite(point.xPosition) || !Number.isFinite(nextPoint.xPosition)) return 1;
		const f = nativeF32;
		let x1 = f(f(point.xPosition) * GAME_SCENE_WIDTH);
		let x2 = f(f(nextPoint.xPosition) * GAME_SCENE_WIDTH);
		let y1 = f(state.speed * f(point.fp));
		let y2 = f(state.speed * f(nextPoint.fp));
		const dynamic = point.canvasIndex !== nextPoint.canvasIndex;
		if (!dynamic) return nativeCurveStride(nativeSpanLength(x1, y1, 0, x2, y2, 0), false);
		if (!startCanvas || !endCanvas ||
			!Number.isFinite(startCanvas.nativeCurveX) || !Number.isFinite(endCanvas.nativeCurveX) ||
			!Number.isFinite(startCanvas.fp) || !Number.isFinite(endCanvas.fp)) return 1;
		// 第 5 场景的层级：GameSceneCanvas → Game (相机缩放) → 谱面
		// 画布变换 → 端点。沿用谱面插值得到的画布位置和 floor 值；
		// 不改变已投影的轨迹。
		x1 = f(f(f(f(x1 + startCanvas.nativeCurveX) * state.cameraScale) + state.cameraX) * state.xyScale);
		x2 = f(f(f(f(x2 + endCanvas.nativeCurveX) * state.cameraScale) + state.cameraX) * state.xyScale);
		y1 = f(state.yShift + f(f(f(f(y1 - f(state.speed * f(startCanvas.fp))) * state.cameraScale) + f(-2.4)) * state.xyScale));
		y2 = f(state.yShift + f(f(f(f(y2 - f(state.speed * f(endCanvas.fp))) * state.cameraScale) + f(-2.4)) * state.xyScale));
		const z1 = f(f(f(f(point.time) * f(-1e-5)) + f(0.6)) * state.cameraScale);
		const z2 = f(f(f(f(point.time) * f(-1e-4)) + f(0.6)) * state.cameraScale);
		return nativeCurveStride(nativeSpanLength(x1, y1, z1, x2, y2, z2), true);
	}

	function guideArcEndpoints(point, next, state, start, end) {
		const f = nativeF32;
		if (!state || !Number.isFinite(point.fp) || !Number.isFinite(next.fp)) return null;
		let x0 = f(f(point.xPosition) * GAME_SCENE_WIDTH), x1 = f(f(next.xPosition) * GAME_SCENE_WIDTH);
		let y0 = f(state.speed * f(point.fp)), y1 = f(state.speed * f(next.fp));
		const dynamic = point.canvasIndex !== next.canvasIndex;
		if (dynamic) {
			if (!start || !end) return null;
			x0 = f(f(f(f(x0 + start.nativeCurveX) * state.cameraScale) + state.cameraX) * state.xyScale);
			x1 = f(f(f(f(x1 + end.nativeCurveX) * state.cameraScale) + state.cameraX) * state.xyScale);
			y0 = f(state.yShift + f(f(f(f(y0 - f(state.speed * f(start.fp))) * state.cameraScale) - f(2.4)) * state.xyScale));
			y1 = f(state.yShift + f(f(f(f(y1 - f(state.speed * f(end.fp))) * state.cameraScale) - f(2.4)) * state.xyScale));
		}
		if (!Number.isFinite(x0 + x1 + y0 + y1)) return null;
		// 两端的 Transform.Z 决定动态段采样档位；提交给引擎的逐顶点 Z 均为 0。
		const zoom = f(state.xyScale * state.cameraScale);
		if (zoom === 0 || !Number.isFinite(zoom)) return null;
		return { dx: f(x1 - x0), dy: f(y1 - y0), dynamic, unit: zoom, zoom,
			scene: dynamic ? state.xyScale : 1, camera: dynamic ? state.cameraScale : 1 };
	}

	function buildGuideArcMesh(mesh, table, stride, x0, y0, x1, y1, radius, spans) {
		const f = nativeF32, wx = x1 - x0, wy = y1 - y0;
		mesh.hasPoint = mesh.hasEdge = false;
		mesh.num = 0;
		mesh._monotonicY = wy < 0 ? -1 : wy > 0 ? 1 : 0;
		mesh._triBuiltLen = 0;
		mesh._localBounds = null;
		const lengths = mesh.lengths ||= [], edges = mesh.edges ||= [];
		let total = 0, prevX, prevY, minChord = Infinity;
		for (let j = 0; ; j = Math.min(j + stride, EASE_SAMPLES)) {
			const index = j / EASE_SAMPLES, v = f(index), u = table[j];
			// 静态点计算夹紧 ease；动态点直接使用缓动表。
			const nativeU = spans.dynamic ? u : Math.max(0, Math.min(1, u));
			const x = f(f(f(f(nativeU * spans.dx) / spans.scene) / spans.camera) * spans.zoom);
			const y = f(f(f(f(v * spans.dy) / spans.scene) / spans.camera) * spans.zoom);
			if (j) {
				const segLen = nativeSpanLength(prevX, prevY, 0, x, y, 0);
				if (segLen < minChord) minChord = segLen;
				total = f(total + segLen);
			}
			prevX = x; prevY = y;
			const px = x0 + wx * u, py = y0 + wy * index;
			const oldCount = mesh.num;
			appendJudgedLinePoint(mesh, px, py, radius);
			if (mesh.num !== oldCount || j === 0) lengths[mesh.num] = total;
			if (j === EASE_SAMPLES) break;
		}
		if (!mesh.hasEdge || !(total > 0) || !Number.isFinite(total)) return false;
		saveJudgedLineCrossSection(mesh, mesh.x, mesh.y, mesh.nx * radius, mesh.ny * radius);
		const inv = f(1 / total), last = mesh.num - 1;
		for (let j = 0; j < mesh.num; j++) edges[j] = Math.min(1, f(lengths[j] * inv));
		edges[last] = 1;
		let minChordPx = Infinity;
		for (let j = 1; j < mesh.num; j++) {
			const c = Math.hypot(mesh.xs[j] - mesh.xs[j - 1], mesh.ys[j] - mesh.ys[j - 1]);
			if (c < minChordPx) minChordPx = c;
		}
		mesh.minChordLen1 = minChordPx;
		return true;
	}

	// 静态段只缓存几何，不缓存随屏幕像素相位变化的光栅结果。
	function getStaticGuideArc(player, scratch, table, ease, stride, dx, dy, radius, input, xyScale = input.zoom) {
		const key = [ease, stride, dx, dy, radius, input.dx, input.dy, xyScale]
			.map(value => Object.is(value, -0) ? '-0' : value).join('/');
		const cache = player.guideArcGeometry ||= new Map();
		let mesh = cache.get(key);
		if (mesh) {
			cache.delete(key);
			cache.set(key, mesh);
		} else {
			mesh = { xs: [], ys: [], nxs: [], nys: [] };
			const unitInput = xyScale === input.zoom ? input : {
				dx: input.dx, dy: input.dy, dynamic: false,
				unit: xyScale, zoom: xyScale, scene: 1, camera: 1
			};
			if (!buildGuideArcMesh(mesh, table, stride, 0, 0, dx, dy, radius, unitInput)) return null;
			if (cache.size >= 512) cache.delete(cache.keys().next().value);
			cache.set(key, mesh);
		}
		// 共用绘制临时数组，缓存项只保留顶点和渐变进度。
		return mesh;
	}

	// 三角形共享边按同一归属规则处理；局部折返真正交叠时仍按三角形顺序合成。
	// 大笔画在同一绘制位置提交不重叠的像素块，不因尺寸重算弧长。
	const GUIDE_ARC_SINGLE_PIXELS = 450000, GUIDE_ARC_MAX_CACHE_PIXELS = 6 * 1024 * 1024;
	const GUIDE_ARC_TILE_EDGE = 192, GUIDE_ARC_TILE_CACHE_PIXELS = 3 * 1024 * 1024;
	const GUIDE_ARC_COMPACT_MIN_PIXELS = 1000000;
	const guideArcCache = new Map(), guideArcTileCache = new Map();
	let guideArcScratch, guideArcCachePixels = 0, guideArcTilePixels = 0;
	const guideArcDirtyTile = new WeakMap(), scratchGuideTile = new WeakMap(), packedGuideTile = new WeakMap();
	let packedGuideFallback;

	function isExactGuideTileCrop(p, sx, sy, sw, sh) {
		if (!p) return false;
		const {x,y,px,py,tr}=p;
		return (x+sx)*tr.a+tr.e===(px+sx)*tr.a && (y+sy)*tr.d+tr.f===(py+sy)*tr.d &&
			(x+sx+sw)*tr.a+tr.e===(px+sx+sw)*tr.a && (y+sy+sh)*tr.d+tr.f===(py+sy+sh)*tr.d;
	}

	function guideArcCacheKey(input, ease, stride, x, y, radius, color0, color1) {
		const relative = v => Math.round(v * 1e6);
		return [ease, stride, relative(x), relative(y), relative(input.dx), relative(input.dy),
			relative(input.zoom), relative(radius),
			color0.r, color0.g, color0.b, color0.a, color1.r, color1.g, color1.b, color1.a].join('/');
	}

	function lookupGuideArc(key) {
		const layer = guideArcCache.get(key);
		if (layer) {
			guideArcCache.delete(key);
			guideArcCache.set(key, layer);
		}
		return layer;
	}

	// 判定线柔边取自原版线纹理横向 Alpha，线帽沿用原画法。
	const GUIDE_ARC_TRANSVERSE_ALPHA = [11, 25, 42, 61, 82, 103, 126, 149, 171, 191, 211, 228, 243, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 254, 243, 228, 211, 192, 171, 149, 127, 104, 82, 61, 42, 25, 11];

	const _glActiveInstances = new Set();
	const _glDynColU32 = new Uint32Array(512);
	const _UNIT_CIRCLE_SEGS = 40;
	const _UNIT_CIRCLE_COS = new Float32Array(_UNIT_CIRCLE_SEGS + 1);
	const _UNIT_CIRCLE_SIN = new Float32Array(_UNIT_CIRCLE_SEGS + 1);
	for (let i = 0; i <= _UNIT_CIRCLE_SEGS; i++) {
		const ang = (i / _UNIT_CIRCLE_SEGS) * Math.PI * 2;
		_UNIT_CIRCLE_COS[i] = Math.cos(ang);
		_UNIT_CIRCLE_SIN[i] = Math.sin(ang);
	}

	function glPackRGBA(r, g, b, a) {
		const cr = r <= 0 ? 0 : r >= 255 ? 255 : (r | 0);
		const cg = g <= 0 ? 0 : g >= 255 ? 255 : (g | 0);
		const cb = b <= 0 ? 0 : b >= 255 ? 255 : (b | 0);
		const ca = a <= 0 ? 0 : a >= 255 ? 255 : (a | 0);
		return ((ca << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
	}

	function glPackColorAlpha(c, alphaMul = 1) {
		const a = Math.round((c.a ?? 255) * alphaMul);
		return glPackRGBA(c.r || 0, c.g || 0, c.b || 0, a);
	}

	function glPackRgbWithAlpha(c, alpha01) {
		return glPackRGBA(c.r || 0, c.g || 0, c.b || 0, Math.round(255 * alpha01));
	}

	const _glArcWxs = new Float64Array(EASE_SAMPLES + 1);
	const _glArcWys = new Float64Array(EASE_SAMPLES + 1);
	const _glArcCum = new Float32Array(EASE_SAMPLES + 1);

	function buildGlGuideArcMesh(mesh, table, stride, x0, y0, x1, y1, radius, spans, worldWidth = GAME_LINE_WIDTH) {
		const f = nativeF32, wx = x1 - x0, wy = y1 - y0;
		const unitPx = radius / (worldWidth * 0.5);
		if (!(unitPx > 0) || !Number.isFinite(wx + wy + unitPx)) return false;
		const invUnit = 1 / unitPx;
		let count = 0, total = 0, prevX = 0, prevY = 0;
		for (let j = 0; ; j = Math.min(j + stride, EASE_SAMPLES)) {
			const index = j / EASE_SAMPLES, v = f(index), u = table[j];
			const nativeU = spans.dynamic ? u : Math.max(0, Math.min(1, u));
			const x = f(f(f(f(nativeU * spans.dx) / spans.scene) / spans.camera) * spans.zoom);
			const y = f(f(f(f(v * spans.dy) / spans.scene) / spans.camera) * spans.zoom);
			if (j) total = f(total + nativeSpanLength(prevX, prevY, 0, x, y, 0));
			prevX = x; prevY = y;
			_glArcWxs[count] = (x0 + wx * nativeU) * invUnit;
			_glArcWys[count] = (y0 + wy * index) * invUnit;
			_glArcCum[count] = total;
			count++;
			if (j === EASE_SAMPLES) break;
		}
		if (count < 2 || !(total > 0) || !Number.isFinite(total)) return false;
		const sec = nativeStaticGuideSections(_glArcWxs.subarray(0, count), _glArcWys.subarray(0, count), null, worldWidth);
		const xs = mesh.xs, ys = mesh.ys, nxs = mesh.nxs, nys = mesh.nys;
		const edges = mesh.edges ||= [];
		const invTotal = f(1 / total);
		for (let i = 0; i < count; i++) {
			xs[i] = _glArcWxs[i] * unitPx;
			ys[i] = _glArcWys[i] * unitPx;
			nxs[i] = sec.nxs[i] * unitPx;
			nys[i] = sec.nys[i] * unitPx;
			edges[i] = Math.min(1, f(_glArcCum[i] * invTotal));
		}
		edges[count - 1] = 1;
		mesh.num = count;
		mesh.radius = radius;
		mesh.unitPx = unitPx;
		mesh.worldWidth = worldWidth;
		mesh.minChordLen1 = sec.minChordLen;
		mesh._monotonicY = wy < 0 ? -1 : wy > 0 ? 1 : 0;
		mesh._glTemplate = null;
		mesh._zoomNormals = null;
		return true;
	}

	function getGlStaticGuideArc(player, table, ease, stride, dx, dy, radius, input, xyScale = input.zoom, worldWidth = GAME_LINE_WIDTH) {
		const key = [ease, stride, dx, dy, radius, input.dx, input.dy, xyScale, worldWidth]
			.map(value => Object.is(value, -0) ? '-0' : value).join('/');
		const cache = player._glGuideArcGeometry ||= new Map();
		let mesh = cache.get(key);
		if (mesh) {
			cache.delete(key);
			cache.set(key, mesh);
		} else {
			mesh = { xs: [], ys: [], nxs: [], nys: [], edges: [] };
			const unitInput = xyScale === input.zoom ? input : {
				dx: input.dx, dy: input.dy, dynamic: false,
				unit: xyScale, zoom: xyScale, scene: 1, camera: 1
			};
			if (!buildGlGuideArcMesh(mesh, table, stride, 0, 0, dx, dy, radius, unitInput, worldWidth)) return null;
			if (cache.size >= 512) cache.delete(cache.keys().next().value);
			cache.set(key, mesh);
		}
		return mesh;
	}

	const _monoYRangeOut = [0, 0];
	function findMonotonicYRange(ys, num, arcScale, oy, dir, clipLo, clipHi) {
		if (num < 2 || !dir) {
			_monoYRangeOut[0] = 0; _monoYRangeOut[1] = num - 1;
			return _monoYRangeOut;
		}
		const y0 = ys[0] * arcScale + oy;
		const yN = ys[num - 1] * arcScale + oy;
		if (dir < 0) {
			if (y0 < clipLo || yN > clipHi) return null;
			let iStart = 0;
			if (y0 > clipHi) {
				let lo = 0, hi = num - 2;
				while (lo < hi) {
					const mid = (lo + hi + 1) >>> 1;
					if (ys[mid] * arcScale + oy >= clipHi) lo = mid;
					else hi = mid - 1;
				}
				iStart = lo;
			}
			let iEnd = num - 1;
			if (yN < clipLo) {
				let lo = iStart + 1, hi = num - 1;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if (ys[mid] * arcScale + oy <= clipLo) hi = mid;
					else lo = mid + 1;
				}
				iEnd = lo;
			}
			_monoYRangeOut[0] = iStart;
			_monoYRangeOut[1] = iEnd;
			return _monoYRangeOut;
		}
		if (yN < clipLo || y0 > clipHi) return null;
		let iStart = 0;
		if (y0 < clipLo) {
			let lo = 0, hi = num - 2;
			while (lo < hi) {
				const mid = (lo + hi + 1) >>> 1;
				if (ys[mid] * arcScale + oy <= clipLo) lo = mid;
				else hi = mid - 1;
			}
			iStart = lo;
		}
		let iEnd = num - 1;
		if (yN > clipHi) {
			let lo = iStart + 1, hi = num - 1;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (ys[mid] * arcScale + oy >= clipHi) hi = mid;
				else lo = mid + 1;
			}
			iEnd = lo;
		}
		_monoYRangeOut[0] = iStart;
		_monoYRangeOut[1] = iEnd;
		return _monoYRangeOut;
	}

	function getGlZoomArcNormals(mesh, scale) {
		const sign = scale < 0 ? -1 : 1;
		const qScale = sign * Math.max(0.05, Math.round(Math.abs(scale) * 64) / 64);
		let zn = mesh._zoomNormals;
		if (zn && zn.qScale === qScale) return zn;
		const count = mesh.num, unitPx = mesh.unitPx;
		const worldWidth = mesh.worldWidth || GAME_LINE_WIDTH;
		const scaleOverUnit = qScale / unitPx;
		const xs = mesh.xs, ys = mesh.ys;
		for (let i = 0; i < count; i++) {
			_glArcWxs[i] = xs[i] * scaleOverUnit;
			_glArcWys[i] = ys[i] * scaleOverUnit;
		}
		const scratchOut = zn || { qScale, nxs: new Float32Array(count), nys: new Float32Array(count) };
		if (scratchOut.nxs.length < count) {
			scratchOut.nxs = new Float32Array(count);
			scratchOut.nys = new Float32Array(count);
		}
		nativeStaticGuideSections(_glArcWxs.subarray(0, count), _glArcWys.subarray(0, count), scratchOut, worldWidth);
		for (let i = 0; i < count; i++) {
			scratchOut.nxs[i] *= unitPx;
			scratchOut.nys[i] *= unitPx;
		}
		scratchOut.qScale = qScale;
		return (mesh._zoomNormals = scratchOut);
	}

	function buildLocalGlTriTemplate(xs, ys, nxs, nys, num) {
		const nVerts = (num - 1) * 6 + 24;
		const tpl = new Float32Array(nVerts * 3);
		const vIdx = new Uint16Array(nVerts);
		let o = 0, vi = 0;
		const put = (x, y, v, idx) => {
			tpl[o] = x; tpl[o + 1] = y; tpl[o + 2] = v; o += 3;
			vIdx[vi++] = idx;
		};
		for (let i = 1; i < num; i++) {
			const j = i - 1;
			const ax = xs[j], ay = ys[j], bx = xs[i], by = ys[i];
			const an = nxs[j], aq = nys[j], bn = nxs[i], bq = nys[i];
			put(ax + an, ay + aq, 1, j); put(bx + bn, by + bq, 1, i); put(bx - bn, by - bq, 0, i);
			put(ax + an, ay + aq, 1, j); put(bx - bn, by - bq, 0, i); put(ax - an, ay - aq, 0, j);
		}
		const addCap = (i, sign) => {
			const x = xs[i], y = ys[i], snx = sign * nxs[i], sny = sign * nys[i];
			const tx = sny, ty = -snx, d = Math.SQRT1_2;
			const ax = x + snx, ay = y + sny;
			const bx = x + (snx + tx) * d, by = y + (sny + ty) * d;
			const cx = x + tx, cy = y + ty;
			const fx = x + (tx - snx) * d, fy = y + (ty - sny) * d;
			const ex = x - snx, ey = y - sny;
			const v0 = sign > 0 ? 1 : 0, v1 = 0.5 + 0.25 * sign, v3 = 0.5 - 0.25 * sign, v4 = 1 - v0;
			put(x, y, 0.5, i); put(ax, ay, v0, i); put(bx, by, v1, i);
			put(x, y, 0.5, i); put(bx, by, v1, i); put(cx, cy, 0.5, i);
			put(x, y, 0.5, i); put(cx, cy, 0.5, i); put(fx, fy, v3, i);
			put(x, y, 0.5, i); put(fx, fy, v3, i); put(ex, ey, v4, i);
		};
		addCap(0, -1);
		addCap(num - 1, 1);
		return { tpl, vIdx, nVerts };
	}

	const RENDER_MODE_PREF = 'rizplayer.renderMode.v1';
	const RENDER_MODE_EVENT = 'rizplayer-render-mode-change';
	let _hwWebGLProbeCache = null;

	function _probeHardwareWebGL() {
		if (typeof window !== 'undefined') {
			if (window.__RIZ_FORCE_2D === true) {
				return { ok: false, api: '', renderer: '', reasonCode: 'forced-2d', reason: '当前页面已通过调试开关强制使用 Canvas 2D 渲染。' };
			}
			if (window.__RIZ_FORCE_WEBGL === true) {
				return { ok: true, api: 'WebGL2', renderer: 'hardware', reasonCode: '', reason: '' };
			}
		}
		if (_hwWebGLProbeCache !== null) return _hwWebGLProbeCache;
		let probeCanvas = null, gl = null;
		let result = { ok: false, api: '', renderer: '', reasonCode: 'no-webgl', reason: '当前浏览器不支持 WebGL，或已在浏览器设置中关闭图形硬件加速，已自动回退到 Canvas 2D。' };
		try {
			if (typeof OffscreenCanvas !== 'undefined') {
				probeCanvas = new OffscreenCanvas(1, 1);
			} else if (typeof document !== 'undefined') {
				probeCanvas = document.createElement('canvas');
				probeCanvas.width = 1;
				probeCanvas.height = 1;
			}
			if (probeCanvas) {
				const pAttrs = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' };
				let api = '';
				gl = probeCanvas.getContext('webgl2', pAttrs);
				if (gl) api = 'WebGL2';
				else {
					gl = probeCanvas.getContext('webgl', pAttrs);
					if (gl) api = 'WebGL';
				}
				if (gl) {
					let rendererStr = '';
					try {
						const dbg = gl.getExtension('WEBGL_debug_renderer_info');
						rendererStr = String((dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '').trim();
					} catch (_) {}
					if (/SwiftShader|llvmpipe|Software|Basic Render/i.test(rendererStr)) {
						const shortRenderer = rendererStr.length > 48 ? rendererStr.slice(0, 48) + '…' : rendererStr;
						result = {
							ok: false, api, renderer: rendererStr, reasonCode: 'software-webgl',
							reason: '当前环境仅提供软件模拟 WebGL（' + (shortRenderer || 'Software') + '），实际性能不如 Canvas 2D，已自动回退。如需启用，请在浏览器设置中开启硬件加速。'
						};
					} else {
						result = { ok: true, api, renderer: rendererStr, reasonCode: '', reason: '' };
					}
				}
			}
		} catch (_) {
			result = { ok: false, api: '', renderer: '', reasonCode: 'probe-error', reason: '检测 WebGL 硬件加速时发生异常，已自动回退到 Canvas 2D。' };
		} finally {
			try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) {}
			if (probeCanvas) { try { probeCanvas.width = 0; probeCanvas.height = 0; } catch (_) {} }
		}
		_hwWebGLProbeCache = result;
		return result;
	}

	function _probeHardwareWebGLSupported() {
		return _probeHardwareWebGL().ok;
	}

	function readSavedRenderMode() {
		try {
			const v = window.localStorage?.getItem(RENDER_MODE_PREF);
			if (v === 'canvas' || v === 'webgl') return v;
		} catch (_) {}
		return 'webgl';
	}

	function createNativeSceneGL(canvas, opts = null) {
		const probe = _probeHardwareWebGL();
		if (!canvas || !probe.ok) {
			opts?.onFail?.(probe.reasonCode || 'no-webgl', probe.reason || '当前浏览器不支持 WebGL 硬件加速，已自动回退到 Canvas 2D。');
			return null;
		}
		const attrs = {
			alpha: false,
			antialias: true,
			depth: false,
			stencil: false,
			preserveDrawingBuffer: !!(opts && opts.preserveDrawingBuffer),
			powerPreference: 'high-performance'
		};
		let gl = null, isWebGL2 = false;
		try {
			gl = canvas.getContext('webgl2', attrs);
			if (!gl) gl = canvas.getContext('webgl2', Object.assign({}, attrs, { antialias: false }));
			if (gl) isWebGL2 = true;
			else {
				gl = canvas.getContext('webgl', attrs);
				if (!gl) gl = canvas.getContext('webgl', Object.assign({}, attrs, { antialias: false }));
			}
		} catch (_) {}
		if (!gl) {
			opts?.onFail?.('context-failed', '无法为画布创建 WebGL 上下文（可能上下文数已达上限或被浏览器拦截），已自动回退到 Canvas 2D。');
			return null;
		}

		const vsSrc = [
			'attribute vec2 a_pos;',
			'attribute vec2 a_uv;',
			'attribute vec4 a_color;',
			'uniform vec2 u_invHalfSize;',
			'varying vec2 v_uv;',
			'varying vec4 v_color;',
			'void main() {',
			'  gl_Position = vec4(a_pos.x * u_invHalfSize.x - 1.0, 1.0 - a_pos.y * u_invHalfSize.y, 0.0, 1.0);',
			'  v_uv = a_uv;',
			'  v_color = a_color;',
			'}'
		].join('\n');

		// Fast mobile TBDR shader: ZERO discard, ZERO branches, ZERO gl_FragCoord (exact Unity Sprites/Default)
		const fsFastSrc = [
			'precision mediump float;',
			'uniform sampler2D u_tex;',
			'varying vec2 v_uv;',
			'varying vec4 v_color;',
			'void main() {',
			'  vec4 t = texture2D(u_tex, v_uv);',
			'  float s = v_color.a;',
			'  gl_FragColor = vec4(t.rgb * v_color.rgb * s, t.a * s);',
			'}'
		].join('\n');

		// Masked shader only used during Riztime circle transitions or rare rear Y-clip inversions
		const fsMaskedSrc = [
			'precision highp float;',
			'uniform sampler2D u_tex;',
			'uniform float u_maskMode;',
			'uniform vec3 u_maskCircle;',
			'uniform vec2 u_clipY;',
			'uniform float u_canvasHeight;',
			'varying vec2 v_uv;',
			'varying vec4 v_color;',
			'void main() {',
			'  float sy = u_canvasHeight - gl_FragCoord.y;',
			'  if (sy < u_clipY.x || sy > u_clipY.y) discard;',
			'  vec4 t = texture2D(u_tex, v_uv);',
			'  float s = v_color.a;',
			'  if (u_maskMode != 0.0) {',
			'    float d = distance(vec2(gl_FragCoord.x, sy), u_maskCircle.xy) - u_maskCircle.z;',
			'    float cov = clamp(0.5 - d, 0.0, 1.0);',
			'    float m = u_maskMode > 0.0 ? cov : (1.0 - cov);',
			'    if (m <= 0.0) discard;',
			'    s *= m;',
			'  }',
			'  gl_FragColor = vec4(t.rgb * v_color.rgb * s, t.a * s);',
			'}'
		].join('\n');

		let prog = null, progMasked = null, vbo = null, texWhite = null, texLine = null;
		const spriteTextures = new Map();
		let lost = false;

		function compileShader(type, src) {
			const s = gl.createShader(type);
			gl.shaderSource(s, src);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
				gl.deleteShader(s);
				return null;
			}
			return s;
		}

		const aPos = 0, aUv = 1, aColor = 2;
		let uInvHalfFast = null, uInvHalfMasked = null, uMaskMode = null, uMaskCircle = null, uClipY = null, uCanvasHeight = null;
		let vboCapBytes = 0;

		function buildProg(vsCode, fsCode) {
			const vs = compileShader(gl.VERTEX_SHADER, vsCode);
			const fs = compileShader(gl.FRAGMENT_SHADER, fsCode);
			if (!vs || !fs) return null;
			const p = gl.createProgram();
			gl.bindAttribLocation(p, 0, 'a_pos');
			gl.bindAttribLocation(p, 1, 'a_uv');
			gl.bindAttribLocation(p, 2, 'a_color');
			gl.attachShader(p, vs);
			gl.attachShader(p, fs);
			gl.linkProgram(p);
			gl.deleteShader(vs);
			gl.deleteShader(fs);
			if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { gl.deleteProgram(p); return null; }
			gl.useProgram(p);
			gl.uniform1i(gl.getUniformLocation(p, 'u_tex'), 0);
			return p;
		}

		function initGpuResources() {
			prog = buildProg(vsSrc, fsFastSrc);
			progMasked = buildProg(vsSrc, fsMaskedSrc);
			if (!prog || !progMasked) return false;
			uInvHalfFast = gl.getUniformLocation(prog, 'u_invHalfSize');
			uInvHalfMasked = gl.getUniformLocation(progMasked, 'u_invHalfSize');
			uMaskMode = gl.getUniformLocation(progMasked, 'u_maskMode');
			uMaskCircle = gl.getUniformLocation(progMasked, 'u_maskCircle');
			uClipY = gl.getUniformLocation(progMasked, 'u_clipY');
			uCanvasHeight = gl.getUniformLocation(progMasked, 'u_canvasHeight');
			gl.useProgram(prog);

			// Slot White: 1x1 premultiplied opaque white
			texWhite = gl.createTexture();
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, texWhite);
			gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
			gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

			// Line Transverse Profile: 1x127 (sampled along v, matching apk-line-fixture.json singleMip = 1)
			texLine = gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, texLine);
			const lineBytes = new Uint8Array(127 * 4);
			for (let i = 0; i < 127; i++) {
				const a = GUIDE_ARC_TRANSVERSE_ALPHA[i];
				const o = i * 4;
				lineBytes[o] = a; lineBytes[o + 1] = a; lineBytes[o + 2] = a; lineBytes[o + 3] = a;
			}
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 127, 0, gl.RGBA, gl.UNSIGNED_BYTE, lineBytes);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

			vbo = gl.createBuffer();
			gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
			vboCapBytes = 65536 * 20;
			gl.bufferData(gl.ARRAY_BUFFER, vboCapBytes, gl.STREAM_DRAW);
			gl.enableVertexAttribArray(aPos);
			gl.enableVertexAttribArray(aUv);
			gl.enableVertexAttribArray(aColor);
			gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 20, 0);
			gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 20, 8);
			gl.vertexAttribPointer(aColor, 4, gl.UNSIGNED_BYTE, true, 20, 16);

			gl.disable(gl.DEPTH_TEST);
			gl.disable(gl.CULL_FACE);
			gl.enable(gl.BLEND);
			gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
			return true;
		}

		if (!initGpuResources()) { try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) {} opts?.onFail?.('shader-failed', 'WebGL 着色器编译或管线初始化失败，已自动回退到 Canvas 2D。'); return null; }

		let destroyed = false;
		canvas.addEventListener?.('webglcontextlost', e => {
			e.preventDefault();
			lost = true;
			spriteTextures.clear();
			if (!destroyed) opts?.onContextLost?.();
		});
		canvas.addEventListener?.('webglcontextrestored', () => {
			lost = false;
			spriteTextures.clear();
			initGpuResources();
		});

		let cap = 65536;
		let rawBuf = new ArrayBuffer(cap * 20);
		let f32 = new Float32Array(rawBuf);
		let u32 = new Uint32Array(rawBuf);
		let vertCount = 0;

		const runs = [];
		let runCount = 0;
		let curTex = null, curScissor = 0, curMaskMode = 0, curClipY0 = -1e9, curClipY1 = 1e9;
		let outW = 1, outH = 1;
		let scX = 0, scW = 1;
		let maskCX = 0, maskCY = 0, maskR = 0;
		// Active coordinate transform from local playfield/centered coords -> output canvas pixel coords:
		// px = x * trScale + trOX, py = y * trScale + trOY
		let trScale = 1, trOX = 0, trOY = 0;
		// Top-left playfield rect mapping: px = rx * pfScale + pfOX, py = ry * pfScale
		let pfScale = 1, pfOX = 0;

		function ensureVerts(add) {
			const need = vertCount + add;
			if (need <= cap) return;
			while (cap < need) cap *= 2;
			rawBuf = new ArrayBuffer(cap * 20);
			const nf32 = new Float32Array(rawBuf);
			nf32.set(f32.subarray(0, vertCount * 5));
			f32 = nf32;
			u32 = new Uint32Array(rawBuf);
		}

		function selectRun(tex) {
			const prev = runCount > 0 ? runs[runCount - 1] : null;
			if (prev && prev.tex === tex && prev.scissor === curScissor &&
				prev.maskMode === curMaskMode && prev.clipY0 === curClipY0 && prev.clipY1 === curClipY1 &&
				prev.start + prev.count === vertCount) {
				return prev;
			}
			let r = runs[runCount];
			if (!r) r = runs[runCount] = { tex: null, scissor: 0, maskMode: 0, clipY0: 0, clipY1: 0, start: 0, count: 0 };
			r.tex = tex;
			r.scissor = curScissor;
			r.maskMode = curMaskMode;
			r.clipY0 = curClipY0;
			r.clipY1 = curClipY1;
			r.start = vertCount;
			r.count = 0;
			runCount++;
			return r;
		}

		function getSpriteTex(img, keyHint, useMipmap = true, cropW = 0, cropH = 0) {
			if (!img) return null;
			const key = keyHint || img;
			let entry = spriteTextures.get(key);
			if (entry) return entry;
			const w = cropW || img.naturalWidth || img.width;
			const h = cropH || img.naturalHeight || img.height;
			if (!(w > 0 && h > 0)) return null;
			let uploadSource = img;
			let tmpCanvas = null;
			if (cropW > 0 && cropH > 0) {
				tmpCanvas = document.createElement('canvas');
				tmpCanvas.width = cropW;
				tmpCanvas.height = cropH;
				const cctx = tmpCanvas.getContext('2d');
				cctx.drawImage(img, 0, 0, cropW, cropH, 0, 0, cropW, cropH);
				uploadSource = tmpCanvas;
			}
			const tex = gl.createTexture();
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, tex);
			gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
			try {
				gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSource);
			} catch (_) {
				gl.deleteTexture(tex);
				if (tmpCanvas) tmpCanvas.width = tmpCanvas.height = 0;
				return null;
			}
			if (tmpCanvas) tmpCanvas.width = tmpCanvas.height = 0;
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			const isPot = (w & (w - 1)) === 0 && (h & (h - 1)) === 0;
			if (useMipmap && (isWebGL2 || isPot)) {
				if (isWebGL2 && typeof key === 'string' && key.startsWith('hitfx_')) {
					gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 1);
				}
				gl.generateMipmap(gl.TEXTURE_2D);
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
			} else {
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
			}
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			entry = { tex, w, h };
			spriteTextures.set(key, entry);
			return entry;
		}

		// Centered-coordinate quad (using trScale, trOX, trOY)
		function emitQuadCentered(tex, x0, y0, x1, y1, u0, v0, u1, v1, rgba) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = x0 * trScale + trOX, py0 = y0 * trScale + trOY;
			const px1 = x1 * trScale + trOX, py1 = y1 * trScale + trOY;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=u0; f32[o+3]=v0; u32[o+4]=rgba;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=u1; f32[o+8]=v0; u32[o+9]=rgba;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=u1; f32[o+13]=v1; u32[o+14]=rgba;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=u0; f32[o+18]=v0; u32[o+19]=rgba;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=u1; f32[o+23]=v1; u32[o+24]=rgba;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=u0; f32[o+28]=v1; u32[o+29]=rgba;
			vertCount += 6;
			r.count += 6;
		}

		function emitQuadCenteredVGrad(tex, x0, y0, x1, y1, rgba0, rgba1) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = x0 * trScale + trOX, py0 = y0 * trScale + trOY;
			const px1 = x1 * trScale + trOX, py1 = y1 * trScale + trOY;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgba0;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgba0;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgba1;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgba0;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=rgba1;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgba1;
			vertCount += 6;
			r.count += 6;
		}

		function emitQuadTopLeftHGrad(tex, rx0, ry0, rx1, ry1, rgbaLeft, rgbaRight) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = rx0 * pfScale + pfOX, py0 = ry0 * pfScale;
			const px1 = rx1 * pfScale + pfOX, py1 = ry1 * pfScale;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgbaLeft;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgbaRight;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgbaRight;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgbaLeft;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=rgbaRight;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgbaLeft;
			vertCount += 6;
			r.count += 6;
		}

		// Top-left playfield-coordinate quad (using pfScale, pfOX) with arbitrary 4-corner UVs & top/bottom colors
		function emitQuadTopLeftUV(tex, rx0, ry0, rx1, ry1, ua, va, ub, vb, uc, vc, ud, vd, rgbaTop, rgbaBot) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = rx0 * pfScale + pfOX, py0 = ry0 * pfScale;
			const px1 = rx1 * pfScale + pfOX, py1 = ry1 * pfScale;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=ua; f32[o+3]=va; u32[o+4]=rgbaTop;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=ub; f32[o+8]=vb; u32[o+9]=rgbaTop;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=uc; f32[o+13]=vc; u32[o+14]=rgbaBot;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=ua; f32[o+18]=va; u32[o+19]=rgbaTop;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=uc; f32[o+23]=vc; u32[o+24]=rgbaBot;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=ud; f32[o+28]=vd; u32[o+29]=rgbaBot;
			vertCount += 6;
			r.count += 6;
		}

		function emitQuadTopLeftHGrad(tex, rx0, ry0, rx1, ry1, rgbaLeft, rgbaRight) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = rx0 * pfScale + pfOX, py0 = ry0 * pfScale;
			const px1 = rx1 * pfScale + pfOX, py1 = ry1 * pfScale;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgbaLeft;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgbaRight;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgbaRight;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgbaLeft;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=rgbaRight;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgbaLeft;
			vertCount += 6;
			r.count += 6;
		}

		// Screen-pixel fullscreen/arbitrary rect
		function emitScreenRect(x0, y0, x1, y1, rgba) {
			ensureVerts(6);
			const r = selectRun(texWhite);
			let o = vertCount * 5;
			f32[o]=x0; f32[o+1]=y0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgba;
			f32[o+5]=x1; f32[o+6]=y0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgba;
			f32[o+10]=x1; f32[o+11]=y1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgba;
			f32[o+15]=x0; f32[o+16]=y0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgba;
			f32[o+20]=x1; f32[o+21]=y1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=rgba;
			f32[o+25]=x0; f32[o+26]=y1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgba;
			vertCount += 6;
			r.count += 6;
		}

		function emitQuadTopLeftHGrad(tex, rx0, ry0, rx1, ry1, rgbaLeft, rgbaRight) {
			ensureVerts(6);
			const r = selectRun(tex);
			const px0 = rx0 * pfScale + pfOX, py0 = ry0 * pfScale;
			const px1 = rx1 * pfScale + pfOX, py1 = ry1 * pfScale;
			let o = vertCount * 5;
			f32[o]=px0; f32[o+1]=py0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgbaLeft;
			f32[o+5]=px1; f32[o+6]=py0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgbaRight;
			f32[o+10]=px1; f32[o+11]=py1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgbaRight;
			f32[o+15]=px0; f32[o+16]=py0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgbaLeft;
			f32[o+20]=px1; f32[o+21]=py1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=rgbaRight;
			f32[o+25]=px0; f32[o+26]=py1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgbaLeft;
			vertCount += 6;
			r.count += 6;
		}
		

		function emitCenterFan(r, pcx, pcy, rad, colCenter, colEdge) {
			let o = vertCount * 5;
			for (let i = 0; i < _UNIT_CIRCLE_SEGS; i++) {
				const x0 = pcx + _UNIT_CIRCLE_COS[i] * rad, y0 = pcy + _UNIT_CIRCLE_SIN[i] * rad;
				const x1 = pcx + _UNIT_CIRCLE_COS[i + 1] * rad, y1 = pcy + _UNIT_CIRCLE_SIN[i + 1] * rad;
				f32[o]=pcx; f32[o+1]=pcy; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=colCenter;
				f32[o+5]=x0; f32[o+6]=y0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=colEdge;
				f32[o+10]=x1; f32[o+11]=y1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=colEdge;
				o += 15;
			}
			const n = _UNIT_CIRCLE_SEGS * 3;
			vertCount += n;
			r.count += n;
		}

		function emitAnnulusBand(r, pcx, pcy, rIn, rOut, colIn, colOut) {
			let o = vertCount * 5;
			for (let i = 0; i < _UNIT_CIRCLE_SEGS; i++) {
				const c0 = _UNIT_CIRCLE_COS[i], s0 = _UNIT_CIRCLE_SIN[i];
				const c1 = _UNIT_CIRCLE_COS[i + 1], s1 = _UNIT_CIRCLE_SIN[i + 1];
				const ix0 = pcx + c0 * rIn, iy0 = pcy + s0 * rIn, ox0 = pcx + c0 * rOut, oy0 = pcy + s0 * rOut;
				const ix1 = pcx + c1 * rIn, iy1 = pcy + s1 * rIn, ox1 = pcx + c1 * rOut, oy1 = pcy + s1 * rOut;
				f32[o]=ix0; f32[o+1]=iy0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=colIn;
				f32[o+5]=ox0; f32[o+6]=oy0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=colOut;
				f32[o+10]=ox1; f32[o+11]=oy1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=colOut;
				f32[o+15]=ix0; f32[o+16]=iy0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=colIn;
				f32[o+20]=ox1; f32[o+21]=oy1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=colOut;
				f32[o+25]=ix1; f32[o+26]=iy1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=colIn;
				o += 30;
			}
			const n = _UNIT_CIRCLE_SEGS * 6;
			vertCount += n;
			r.count += n;
		}

		const _BOKEH_SEGS = 72;
		const _BOKEH_COS = new Float32Array(_BOKEH_SEGS + 1);
		const _BOKEH_SIN = new Float32Array(_BOKEH_SEGS + 1);
		for (let i = 0; i <= _BOKEH_SEGS; i++) {
			const a = (i / _BOKEH_SEGS) * Math.PI * 2;
			_BOKEH_COS[i] = Math.cos(a);
			_BOKEH_SIN[i] = Math.sin(a);
		}

		function emitScreenDisk(pcx, pcy, pr, rgba) {
			if (!(pr > 0)) return;
			const baseA = (rgba >>> 24) & 255;
			if (baseA === 0) return;
			const colZero = (rgba & 0x00ffffff) >>> 0;
			if (pr <= 0.5) {
				const scaledA = Math.max(1, Math.round(baseA * pr * 2));
				const colC = ((rgba & 0x00ffffff) | (scaledA << 24)) >>> 0;
				ensureVerts(_UNIT_CIRCLE_SEGS * 3);
				const r = selectRun(texWhite);
				emitCenterFan(r, pcx, pcy, pr + 0.5, colC, colZero);
				return;
			}
			ensureVerts(_BOKEH_SEGS * 9);
			const r = selectRun(texWhite);
			const rIn = pr - 0.5, rOut = pr + 0.5;
			let o = vertCount * 5;
			for (let i = 0; i < _BOKEH_SEGS; i++) {
				const c0 = _BOKEH_COS[i], s0 = _BOKEH_SIN[i];
				const c1 = _BOKEH_COS[i + 1], s1 = _BOKEH_SIN[i + 1];
				const ix0 = pcx + c0 * rIn, iy0 = pcy + s0 * rIn;
				const ix1 = pcx + c1 * rIn, iy1 = pcy + s1 * rIn;
				f32[o]=pcx; f32[o+1]=pcy; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgba;
				f32[o+5]=ix0; f32[o+6]=iy0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=rgba;
				f32[o+10]=ix1; f32[o+11]=iy1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=rgba;
				o += 15;
			}
			for (let i = 0; i < _BOKEH_SEGS; i++) {
				const c0 = _BOKEH_COS[i], s0 = _BOKEH_SIN[i];
				const c1 = _BOKEH_COS[i + 1], s1 = _BOKEH_SIN[i + 1];
				const ix0 = pcx + c0 * rIn, iy0 = pcy + s0 * rIn, ox0 = pcx + c0 * rOut, oy0 = pcy + s0 * rOut;
				const ix1 = pcx + c1 * rIn, iy1 = pcy + s1 * rIn, ox1 = pcx + c1 * rOut, oy1 = pcy + s1 * rOut;
				f32[o]=ix0; f32[o+1]=iy0; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgba;
				f32[o+5]=ox0; f32[o+6]=oy0; f32[o+7]=0.5; f32[o+8]=0.5; u32[o+9]=colZero;
				f32[o+10]=ox1; f32[o+11]=oy1; f32[o+12]=0.5; f32[o+13]=0.5; u32[o+14]=colZero;
				f32[o+15]=ix0; f32[o+16]=iy0; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgba;
				f32[o+20]=ox1; f32[o+21]=oy1; f32[o+22]=0.5; f32[o+23]=0.5; u32[o+24]=colZero;
				f32[o+25]=ix1; f32[o+26]=iy1; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgba;
				o += 30;
			}
			const n = _BOKEH_SEGS * 9;
			vertCount += n;
			r.count += n;
		}

		function emitDiskCentered(cx, cy, radius, rgba) {
			const pr = radius * trScale;
			if (!(pr > 0)) return;
			const baseA = (rgba >>> 24) & 255;
			if (baseA === 0) return;
			const pcx = cx * trScale + trOX, pcy = cy * trScale + trOY;
			const colZero = (rgba & 0x00ffffff) >>> 0;
			if (pr <= 0.5) {
				const scaledA = Math.max(1, Math.round(baseA * pr * 2));
				const colC = ((rgba & 0x00ffffff) | (scaledA << 24)) >>> 0;
				ensureVerts(_UNIT_CIRCLE_SEGS * 3);
				const r = selectRun(texWhite);
				emitCenterFan(r, pcx, pcy, pr + 0.5, colC, colZero);
				return;
			}
			ensureVerts(_UNIT_CIRCLE_SEGS * 9);
			const r = selectRun(texWhite);
			emitCenterFan(r, pcx, pcy, pr - 0.5, rgba, rgba);
			emitAnnulusBand(r, pcx, pcy, pr - 0.5, pr + 0.5, rgba, colZero);
		}

		function emitNoteBackgroundCentered(cx, cy, radiusBg, alpha01) {
			const prBg = radiusBg * trScale;
			if (!(prBg > 0 && alpha01 > 0)) return;
			const aBlk = Math.round(255 * alpha01);
			if (aBlk <= 0) return;
			const cBlk = glPackRGBA(0, 0, 0, aBlk);
			if (prBg <= 1.5) {
				emitDiskCentered(cx, cy, radiusBg, cBlk);
				return;
			}
			const pcx = cx * trScale + trOX, pcy = cy * trScale + trOY;
			const cHalo = glPackRGBA(0, 0, 0, Math.round(102 * alpha01));
			const prBlk = prBg * (464 / 512);
			const r0 = Math.max(0, prBlk - 0.5);
			const r1 = Math.min(prBg, prBlk + 0.5);
			const r2 = Math.max(r1, prBg - 0.5);
			const r3 = prBg + 0.5;
			ensureVerts(_UNIT_CIRCLE_SEGS * 21);
			const r = selectRun(texWhite);
			if (r0 > 0) emitCenterFan(r, pcx, pcy, r0, cBlk, cBlk);
			if (r1 > r0) {
				if (r0 === 0) emitCenterFan(r, pcx, pcy, r1, cBlk, cHalo);
				else emitAnnulusBand(r, pcx, pcy, r0, r1, cBlk, cHalo);
			}
			if (r2 > r1) emitAnnulusBand(r, pcx, pcy, r1, r2, cHalo, cHalo);
			emitAnnulusBand(r, pcx, pcy, r2, r3, cHalo, 0);
		}

		function emitDragNoteCentered(cx, cy, fullRadius, alpha01) {
			const prFull = fullRadius * trScale;
			if (!(prFull > 0 && alpha01 > 0)) return;
			const aDrag = Math.round(253 * alpha01);
			if (aDrag <= 0) return;
			const prB = prFull * (278 / 512), prW = prFull * (196 / 512);
			if (prB <= 1.2) {
				emitDiskCentered(cx, cy, fullRadius * (278 / 512), glPackRGBA(140, 140, 140, aDrag));
				return;
			}
			const pcx = cx * trScale + trOX, pcy = cy * trScale + trOY;
			const cW = glPackRGBA(255, 255, 255, aDrag), cB = glPackRGBA(0, 0, 0, aDrag);
			const r0 = Math.max(0, prW - 0.5);
			const r1 = Math.min(prB, prW + 0.5);
			const r2 = Math.max(r1, prB - 0.5);
			const r3 = prB + 0.5;
			ensureVerts(_UNIT_CIRCLE_SEGS * 21);
			const r = selectRun(texWhite);
			if (r0 > 0) emitCenterFan(r, pcx, pcy, r0, cW, cW);
			if (r1 > r0) {
				if (r0 === 0) emitCenterFan(r, pcx, pcy, r1, cW, cB);
				else emitAnnulusBand(r, pcx, pcy, r0, r1, cW, cB);
			}
			if (r2 > r1) emitAnnulusBand(r, pcx, pcy, r1, r2, cB, cB);
			emitAnnulusBand(r, pcx, pcy, r2, r3, cB, 0);
		}

		function emitRingStrokeCentered(cx, cy, radius, lineW, rgba) {
			if (!(radius > 0 && lineW > 0)) return;
			const baseA = (rgba >>> 24) & 255;
			if (baseA === 0) return;
			const pcx = cx * trScale + trOX, pcy = cy * trScale + trOY;
			const halfW = lineW * 0.5 * trScale, pr = radius * trScale;
			const rIn = Math.max(0, pr - halfW), rOut = pr + halfW;
			const colZero = (rgba & 0x00ffffff) >>> 0;
			const r0 = Math.max(0, rIn - 0.5), r1 = Math.min(rOut, rIn + 0.5);
			const r2 = Math.max(r1, rOut - 0.5), r3 = rOut + 0.5;
			ensureVerts(_UNIT_CIRCLE_SEGS * 18);
			const r = selectRun(texWhite);
			if (r1 > r0) emitAnnulusBand(r, pcx, pcy, r0, r1, colZero, rgba);
			if (r2 > r1) emitAnnulusBand(r, pcx, pcy, r1, r2, rgba, rgba);
			emitAnnulusBand(r, pcx, pcy, r2, r3, rgba, colZero);
		}

		// LineRenderer primitives (using texLine, where u=0.5, v=transverse 0..1)
		function pushLineCap(r, px, py, pnx, pny, sign, rgba) {
			const snx = sign * pnx, sny = sign * pny;
			const tx = sny, ty = -snx, d = Math.SQRT1_2;
			const ax = px + snx, ay = py + sny;
			const bx = px + (snx + tx) * d, by = py + (sny + ty) * d;
			const cx = px + tx, cy = py + ty;
			const fx = px + (tx - snx) * d, fy = py + (ty - sny) * d;
			const ex = px - snx, ey = py - sny;
			const v0 = sign > 0 ? 1 : 0, v1 = 0.5 + 0.25 * sign, v3 = 0.5 - 0.25 * sign, v4 = 1 - v0;
			let o = vertCount * 5;
			f32[o]=px; f32[o+1]=py; f32[o+2]=0.5; f32[o+3]=0.5; u32[o+4]=rgba;
			f32[o+5]=ax; f32[o+6]=ay; f32[o+7]=0.5; f32[o+8]=v0; u32[o+9]=rgba;
			f32[o+10]=bx; f32[o+11]=by; f32[o+12]=0.5; f32[o+13]=v1; u32[o+14]=rgba;
			f32[o+15]=px; f32[o+16]=py; f32[o+17]=0.5; f32[o+18]=0.5; u32[o+19]=rgba;
			f32[o+20]=bx; f32[o+21]=by; f32[o+22]=0.5; f32[o+23]=v1; u32[o+24]=rgba;
			f32[o+25]=cx; f32[o+26]=cy; f32[o+27]=0.5; f32[o+28]=0.5; u32[o+29]=rgba;
			f32[o+30]=px; f32[o+31]=py; f32[o+32]=0.5; f32[o+33]=0.5; u32[o+34]=rgba;
			f32[o+35]=cx; f32[o+36]=cy; f32[o+37]=0.5; f32[o+38]=0.5; u32[o+39]=rgba;
			f32[o+40]=fx; f32[o+41]=fy; f32[o+42]=0.5; f32[o+43]=v3; u32[o+44]=rgba;
			f32[o+45]=px; f32[o+46]=py; f32[o+47]=0.5; f32[o+48]=0.5; u32[o+49]=rgba;
			f32[o+50]=fx; f32[o+51]=fy; f32[o+52]=0.5; f32[o+53]=v3; u32[o+54]=rgba;
			f32[o+55]=ex; f32[o+56]=ey; f32[o+57]=0.5; f32[o+58]=v4; u32[o+59]=rgba;
			vertCount += 12;
			r.count += 12;
		}

		function emitLineDot(x, y, radius, color, fadeAlpha = 1, color2 = color) {
			if (!(radius > 0) || !Number.isFinite(x + y + radius)) return;
			const a1 = color?.a ?? 255, a2 = color2?.a ?? 255;
			if (a1 === 0 && a2 === 0) return;
			ensureVerts(24);
			const r = selectRun(texLine);
			const rgba1 = glPackColorAlpha(color, fadeAlpha);
			const rgba2 = color2 === color ? rgba1 : glPackColorAlpha(color2, fadeAlpha);
			const px = x * trScale + trOX, py = y * trScale + trOY, pr = radius * trScale;
			if (a1 > 0) pushLineCap(r, px, py, 0, pr, -1, rgba1);
			if (a2 > 0) pushLineCap(r, px, py, 0, pr, 1, rgba2);
		}

		const _clipPolyX1 = new Float64Array(8), _clipPolyY1 = new Float64Array(8), _clipPolyV1 = new Float64Array(8);
		const _clipPolyR1 = new Float64Array(8), _clipPolyG1 = new Float64Array(8), _clipPolyB1 = new Float64Array(8), _clipPolyA1 = new Float64Array(8);
		const _clipPolyX2 = new Float64Array(8), _clipPolyY2 = new Float64Array(8), _clipPolyV2 = new Float64Array(8);
		const _clipPolyR2 = new Float64Array(8), _clipPolyG2 = new Float64Array(8), _clipPolyB2 = new Float64Array(8), _clipPolyA2 = new Float64Array(8);

		function clipPolyPlaneY(inLen, inX, inY, inV, inR, inG, inB, inA, outX, outY, outV, outR, outG, outB, outA, boundY, keepAbove) {
			if (inLen < 3) return 0;
			let outLen = 0;
			let px = inX[inLen - 1], py = inY[inLen - 1], pv = inV[inLen - 1];
			let pr = inR[inLen - 1], pg = inG[inLen - 1], pb = inB[inLen - 1], pa = inA[inLen - 1];
			let pIn = keepAbove ? (py >= boundY) : (py <= boundY);
			for (let i = 0; i < inLen; i++) {
				const cx = inX[i], cy = inY[i], cv = inV[i];
				const cr = inR[i], cg = inG[i], cb = inB[i], ca = inA[i];
				const cIn = keepAbove ? (cy >= boundY) : (cy <= boundY);
				if (cIn !== pIn) {
					const dy = cy - py;
					const t = dy !== 0 ? (boundY - py) / dy : 0;
					outX[outLen] = px + (cx - px) * t;
					outY[outLen] = boundY;
					outV[outLen] = pv + (cv - pv) * t;
					outR[outLen] = pr + (cr - pr) * t;
					outG[outLen] = pg + (cg - pg) * t;
					outB[outLen] = pb + (cb - pb) * t;
					outA[outLen] = pa + (ca - pa) * t;
					outLen++;
				}
				if (cIn) {
					outX[outLen] = cx; outY[outLen] = cy; outV[outLen] = cv;
					outR[outLen] = cr; outG[outLen] = cg; outB[outLen] = cb; outA[outLen] = ca;
					outLen++;
				}
				px = cx; py = cy; pv = cv; pr = cr; pg = cg; pb = cb; pa = ca; pIn = cIn;
			}
			return outLen;
		}

		function emitClippedLineTri(r, x0, y0, v0, c0, x1, y1, v1, c1, x2, y2, v2, c2, pyLo, pyHi) {
			if ((y0 < pyLo && y1 < pyLo && y2 < pyLo) || (y0 > pyHi && y1 > pyHi && y2 > pyHi)) return;
			if (y0 >= pyLo && y0 <= pyHi && y1 >= pyLo && y1 <= pyHi && y2 >= pyLo && y2 <= pyHi) {
				ensureVerts(3);
				let o = vertCount * 5;
				f32[o]=x0; f32[o+1]=y0; f32[o+2]=0.5; f32[o+3]=v0; u32[o+4]=c0;
				f32[o+5]=x1; f32[o+6]=y1; f32[o+7]=0.5; f32[o+8]=v1; u32[o+9]=c1;
				f32[o+10]=x2; f32[o+11]=y2; f32[o+12]=0.5; f32[o+13]=v2; u32[o+14]=c2;
				vertCount += 3;
				r.count += 3;
				return;
			}
			_clipPolyX1[0]=x0; _clipPolyY1[0]=y0; _clipPolyV1[0]=v0;
			_clipPolyR1[0]=c0&255; _clipPolyG1[0]=(c0>>>8)&255; _clipPolyB1[0]=(c0>>>16)&255; _clipPolyA1[0]=(c0>>>24)&255;
			_clipPolyX1[1]=x1; _clipPolyY1[1]=y1; _clipPolyV1[1]=v1;
			_clipPolyR1[1]=c1&255; _clipPolyG1[1]=(c1>>>8)&255; _clipPolyB1[1]=(c1>>>16)&255; _clipPolyA1[1]=(c1>>>24)&255;
			_clipPolyX1[2]=x2; _clipPolyY1[2]=y2; _clipPolyV1[2]=v2;
			_clipPolyR1[2]=c2&255; _clipPolyG1[2]=(c2>>>8)&255; _clipPolyB1[2]=(c2>>>16)&255; _clipPolyA1[2]=(c2>>>24)&255;
			let n = clipPolyPlaneY(3, _clipPolyX1, _clipPolyY1, _clipPolyV1, _clipPolyR1, _clipPolyG1, _clipPolyB1, _clipPolyA1,
				_clipPolyX2, _clipPolyY2, _clipPolyV2, _clipPolyR2, _clipPolyG2, _clipPolyB2, _clipPolyA2, pyLo, true);
			n = clipPolyPlaneY(n, _clipPolyX2, _clipPolyY2, _clipPolyV2, _clipPolyR2, _clipPolyG2, _clipPolyB2, _clipPolyA2,
				_clipPolyX1, _clipPolyY1, _clipPolyV1, _clipPolyR1, _clipPolyG1, _clipPolyB1, _clipPolyA1, pyHi, false);
			if (n < 3) return;
			const tris = n - 2;
			ensureVerts(tris * 3);
			const col0 = glPackRGBA(Math.round(_clipPolyR1[0]), Math.round(_clipPolyG1[0]), Math.round(_clipPolyB1[0]), Math.round(_clipPolyA1[0]));
			let colPrev = glPackRGBA(Math.round(_clipPolyR1[1]), Math.round(_clipPolyG1[1]), Math.round(_clipPolyB1[1]), Math.round(_clipPolyA1[1]));
			let o = vertCount * 5;
			for (let k = 1; k <= tris; k++) {
				const next = k + 1;
				const colNext = glPackRGBA(Math.round(_clipPolyR1[next]), Math.round(_clipPolyG1[next]), Math.round(_clipPolyB1[next]), Math.round(_clipPolyA1[next]));
				f32[o]=_clipPolyX1[0]; f32[o+1]=_clipPolyY1[0]; f32[o+2]=0.5; f32[o+3]=_clipPolyV1[0]; u32[o+4]=col0;
				f32[o+5]=_clipPolyX1[k]; f32[o+6]=_clipPolyY1[k]; f32[o+7]=0.5; f32[o+8]=_clipPolyV1[k]; u32[o+9]=colPrev;
				f32[o+10]=_clipPolyX1[next]; f32[o+11]=_clipPolyY1[next]; f32[o+12]=0.5; f32[o+13]=_clipPolyV1[next]; u32[o+14]=colNext;
				o += 15;
				colPrev = colNext;
			}
			vertCount += tris * 3;
			r.count += tris * 3;
		}

		function emitLineStraight(x1, y1, x2, y2, radius, c1, c2, fadeAlpha = 1, visTop = -Infinity, visBot = Infinity) {
			const dx = x2 - x1, dy = y2 - y1;
			const len = Math.hypot(dx, dy);
			if (!(len > 0) || !Number.isFinite(len + radius)) return;
			const pnx = (-dy / len) * radius * trScale, pny = (dx / len) * radius * trScale;
			const px1 = x1 * trScale + trOX, py1 = y1 * trScale + trOY;
			const px2 = x2 * trScale + trOX, py2 = y2 * trScale + trOY;
			const rgba1 = glPackColorAlpha(c1, fadeAlpha);
			const rgba2 = c1 === c2 ? rgba1 : glPackColorAlpha(c2, fadeAlpha);
			const ax0 = px1 + pnx, ay0 = py1 + pny, ax1 = px1 - pnx, ay1 = py1 - pny;
			const bx0 = px2 + pnx, by0 = py2 + pny, bx1 = px2 - pnx, by1 = py2 - pny;
			const guardLo = -4096, guardHi = outH + 4096;
			if (ay0 < guardLo || ay0 > guardHi || by0 < guardLo || by0 > guardHi ||
				ay1 < guardLo || ay1 > guardHi || by1 < guardLo || by1 > guardHi) {
				const pyLo = Math.max(-64, Number.isFinite(visTop) ? visTop * trScale + trOY - 64 : -64);
				const pyHi = Math.min(outH + 64, Number.isFinite(visBot) ? visBot * trScale + trOY + 64 : outH + 64);
				const rClip = selectRun(texLine);
				emitClippedLineTri(rClip, ax0, ay0, 1, rgba1, bx0, by0, 1, rgba2, bx1, by1, 0, rgba2, pyLo, pyHi);
				emitClippedLineTri(rClip, ax0, ay0, 1, rgba1, bx1, by1, 0, rgba2, ax1, ay1, 0, rgba1, pyLo, pyHi);
				const capPad = radius * trScale * 2 + 4;
				if (py1 + capPad >= pyLo && py1 - capPad <= pyHi) {
					ensureVerts(12);
					pushLineCap(rClip, px1, py1, pnx, pny, -1, rgba1);
				}
				if (py2 + capPad >= pyLo && py2 - capPad <= pyHi) {
					ensureVerts(12);
					pushLineCap(rClip, px2, py2, pnx, pny, 1, rgba2);
				}
				return;
			}
			ensureVerts(30);
			const r = selectRun(texLine);
			let o = vertCount * 5;
			f32[o]=ax0; f32[o+1]=ay0; f32[o+2]=0.5; f32[o+3]=1; u32[o+4]=rgba1;
			f32[o+5]=bx0; f32[o+6]=by0; f32[o+7]=0.5; f32[o+8]=1; u32[o+9]=rgba2;
			f32[o+10]=bx1; f32[o+11]=by1; f32[o+12]=0.5; f32[o+13]=0; u32[o+14]=rgba2;
			f32[o+15]=ax0; f32[o+16]=ay0; f32[o+17]=0.5; f32[o+18]=1; u32[o+19]=rgba1;
			f32[o+20]=bx1; f32[o+21]=by1; f32[o+22]=0.5; f32[o+23]=0; u32[o+24]=rgba2;
			f32[o+25]=ax1; f32[o+26]=ay1; f32[o+27]=0.5; f32[o+28]=0; u32[o+29]=rgba1;
			vertCount += 6;
			r.count += 6;
			pushLineCap(r, px1, py1, pnx, pny, -1, rgba1);
			pushLineCap(r, px2, py2, pnx, pny, 1, rgba2);
		}

		function emitLineTemplate(tpl, nVerts, ox, oy, rgba) {
			ensureVerts(nVerts);
			const r = selectRun(texLine);
			const s = trScale, pox = ox * s + trOX, poy = oy * s + trOY;
			let out = vertCount * 5;
			for (let k = 0, tOff = 0; k < nVerts; k++, tOff += 3, out += 5) {
				f32[out] = tpl[tOff] * s + pox;
				f32[out + 1] = tpl[tOff + 1] * s + poy;
				f32[out + 2] = 0.5;
				f32[out + 3] = tpl[tOff + 2];
				u32[out + 4] = rgba;
			}
			vertCount += nVerts;
			r.count += nVerts;
		}

		function emitScaledLineTemplate(px1, py1, nx, ny, mLen, scale, ox, oy, rgba) {
			if (mLen < 2) return;
			const bodyVerts = (mLen - 1) * 6;
			ensureVerts(bodyVerts + 24);
			const r = selectRun(texLine);
			const s = trScale, pMul = scale * s, baseX = ox * s + trOX, baseY = oy * s + trOY;
			let o = vertCount * 5;
			const xStart = px1[0] * pMul + baseX, yStart = py1[0] * pMul + baseY;
			const nxStart = nx[0] * s, nyStart = ny[0] * s;
			let ax = xStart + nxStart, ay = yStart + nyStart, bx = xStart - nxStart, by = yStart - nyStart;
			let xEnd = xStart, yEnd = yStart, nxEnd = nxStart, nyEnd = nyStart;
			for (let i = 1; i < mLen; i++) {
				xEnd = px1[i] * pMul + baseX; yEnd = py1[i] * pMul + baseY;
				nxEnd = nx[i] * s; nyEnd = ny[i] * s;
				const cx = xEnd + nxEnd, cy = yEnd + nyEnd, dx = xEnd - nxEnd, dy = yEnd - nyEnd;
				f32[o] = ax; f32[o+1] = ay; f32[o+2] = 0.5; f32[o+3] = 1; u32[o+4] = rgba;
				f32[o+5] = cx; f32[o+6] = cy; f32[o+7] = 0.5; f32[o+8] = 1; u32[o+9] = rgba;
				f32[o+10] = dx; f32[o+11] = dy; f32[o+12] = 0.5; f32[o+13] = 0; u32[o+14] = rgba;
				f32[o+15] = ax; f32[o+16] = ay; f32[o+17] = 0.5; f32[o+18] = 1; u32[o+19] = rgba;
				f32[o+20] = dx; f32[o+21] = dy; f32[o+22] = 0.5; f32[o+23] = 0; u32[o+24] = rgba;
				f32[o+25] = bx; f32[o+26] = by; f32[o+27] = 0.5; f32[o+28] = 0; u32[o+29] = rgba;
				o += 30;
				ax = cx; ay = cy; bx = dx; by = dy;
			}
			vertCount += bodyVerts;
			r.count += bodyVerts;
			pushLineCap(r, xStart, yStart, nxStart, nyStart, -1, rgba);
			pushLineCap(r, xEnd, yEnd, nxEnd, nyEnd, 1, rgba);
		}

		function emitLineArcMesh(mesh, ox, oy, color0, color1, isStatic, fadeAlpha = 1, arcScale = 1, visTop = -Infinity, visBot = Infinity, customNxs = null, customNys = null) {
			const { xs, ys, edges, num } = mesh;
			if (!(num >= 2)) return;
			const nxs = customNxs || mesh.nxs;
			const nys = customNys || mesh.nys;
			const hasVis = Number.isFinite(visTop) && Number.isFinite(visBot);
			const pad = (mesh.radius || 8) * 4 + 4;
			const clipLo = visTop - pad, clipHi = visBot + pad;
			let iStart = 0, iEnd = num - 1;
			if (hasVis && mesh._monotonicY) {
				const dirY = arcScale < 0 ? -mesh._monotonicY : mesh._monotonicY;
				const range = findMonotonicYRange(ys, num, arcScale, oy, dirY, clipLo, clipHi);
				if (!range) return;
				iStart = range[0];
				iEnd = range[1];
			}
			const yStart = ys[0] * arcScale + oy, yEnd = ys[num - 1] * arcScale + oy;
			const startCapVis = iStart === 0 && (!hasVis || (yStart >= clipLo && yStart <= clipHi));
			const endCapVis = iEnd === num - 1 && (!hasVis || (yEnd >= clipLo && yEnd <= clipHi));
			const uniform = color0.r === color1.r && color0.g === color1.g && color0.b === color1.b && color0.a === color1.a;
			const uniformRgba = uniform ? glPackColorAlpha(color0, fadeAlpha) : 0;

			if (isStatic && iStart === 0 && iEnd === num - 1 && Math.abs(arcScale - 1) < 1e-6 &&
				Math.max(Math.abs(yStart), Math.abs(yEnd)) <= 4096) {
				let cached = mesh._glTemplate;
				if (!cached) cached = mesh._glTemplate = buildLocalGlTriTemplate(xs, ys, mesh.nxs, mesh.nys, num);
				if (uniform) {
					emitLineTemplate(cached.tpl, cached.nVerts, ox, oy, uniformRgba);
					return;
				}
				const { tpl, vIdx, nVerts } = cached;
				const colSig = fadeAlpha + '|' + color0.r + ',' + color0.g + ',' + color0.b + ',' + color0.a + '|' + color1.r + ',' + color1.g + ',' + color1.b + ',' + color1.a;
				let cols = mesh._glColU32;
				if (!cols || mesh._glColSig !== colSig) {
					cols = mesh._glColU32 = new Uint32Array(num);
					const r0 = color0.r, g0 = color0.g, b0 = color0.b, a0 = color0.a;
					const dr = color1.r - r0, dg = color1.g - g0, db = color1.b - b0, da = color1.a - a0;
					for (let i = 0; i < num; i++) {
						const p = edges[i];
						cols[i] = glPackRGBA(
							Math.round(r0 + dr * p),
							Math.round(g0 + dg * p),
							Math.round(b0 + db * p),
							Math.round((a0 + da * p) * fadeAlpha)
						);
					}
					mesh._glColSig = colSig;
				}
				ensureVerts(nVerts);
				const r = selectRun(texLine);
				const s = trScale, pox = ox * s + trOX, poy = oy * s + trOY;
				let out = vertCount * 5;
				for (let k = 0, tOff = 0; k < nVerts; k++, tOff += 3, out += 5) {
					f32[out] = tpl[tOff] * s + pox;
					f32[out + 1] = tpl[tOff + 1] * s + poy;
					f32[out + 2] = 0.5;
					f32[out + 3] = tpl[tOff + 2];
					u32[out + 4] = cols[vIdx[k]];
				}
				vertCount += nVerts;
				r.count += nVerts;
				return;
			}

			let cols = null;
			if (!uniform) {
				if (isStatic) {
					const colSig = fadeAlpha + '|' + color0.r + ',' + color0.g + ',' + color0.b + ',' + color0.a + '|' + color1.r + ',' + color1.g + ',' + color1.b + ',' + color1.a;
					cols = mesh._glColU32;
					if (!cols || mesh._glColSig !== colSig) {
						cols = mesh._glColU32 = new Uint32Array(num);
						const r0 = color0.r, g0 = color0.g, b0 = color0.b, a0 = color0.a;
						const dr = color1.r - r0, dg = color1.g - g0, db = color1.b - b0, da = color1.a - a0;
						for (let i = 0; i < num; i++) {
							const p = edges[i];
							cols[i] = glPackRGBA(
								Math.round(r0 + dr * p),
								Math.round(g0 + dg * p),
								Math.round(b0 + db * p),
								Math.round((a0 + da * p) * fadeAlpha)
							);
						}
						mesh._glColSig = colSig;
					}
				} else {
					cols = _glDynColU32;
					if (cols.length < num) cols = new Uint32Array(num * 2);
					const r0 = color0.r, g0 = color0.g, b0 = color0.b, a0 = color0.a;
					const dr = color1.r - r0, dg = color1.g - g0, db = color1.b - b0, da = color1.a - a0;
					for (let i = iStart; i <= iEnd; i++) {
						const p = edges ? edges[i] : (i / (num - 1));
						cols[i] = glPackRGBA(
							Math.round(r0 + dr * p),
							Math.round(g0 + dg * p),
							Math.round(b0 + db * p),
							Math.round((a0 + da * p) * fadeAlpha)
						);
					}
				}
			}

			const s = trScale, pMul = arcScale * s, pox = ox * s + trOX, poy = oy * s + trOY;
			const guardLo = -4096, guardHi = outH + 4096;
			const pyVisLo = Math.max(-64, hasVis ? visTop * s + trOY - 64 : -64);
			const pyVisHi = Math.min(outH + 64, hasVis ? visBot * s + trOY + 64 : outH + 64);
			const r = selectRun(texLine);
			const quads = Math.max(0, iEnd - iStart);
			const needsReserve = quads * 6 + (startCapVis ? 12 : 0) + (endCapVis ? 12 : 0);
			if (needsReserve > 0) ensureVerts(needsReserve);
			for (let i = iStart + 1; i <= iEnd; i++) {
				const j = i - 1;
				const ax = xs[j] * pMul + pox, ay = ys[j] * pMul + poy;
				const bx = xs[i] * pMul + pox, by = ys[i] * pMul + poy;
				const an = nxs[j] * s, aq = nys[j] * s, bn = nxs[i] * s, bq = nys[i] * s;
				const cj = uniform ? uniformRgba : cols[j];
				const ci = uniform ? uniformRgba : cols[i];
				const ax0 = ax + an, ay0 = ay + aq, ax1 = ax - an, ay1 = ay - aq;
				const bx0 = bx + bn, by0 = by + bq, bx1 = bx - bn, by1 = by - bq;
				if (ay0 < guardLo || ay0 > guardHi || by0 < guardLo || by0 > guardHi ||
					ay1 < guardLo || ay1 > guardHi || by1 < guardLo || by1 > guardHi) {
					emitClippedLineTri(r, ax0, ay0, 1, cj, bx0, by0, 1, ci, bx1, by1, 0, ci, pyVisLo, pyVisHi);
					emitClippedLineTri(r, ax0, ay0, 1, cj, bx1, by1, 0, ci, ax1, ay1, 0, cj, pyVisLo, pyVisHi);
				} else {
					ensureVerts(6);
					let o = vertCount * 5;
					f32[o]=ax0; f32[o+1]=ay0; f32[o+2]=0.5; f32[o+3]=1; u32[o+4]=cj;
					f32[o+5]=bx0; f32[o+6]=by0; f32[o+7]=0.5; f32[o+8]=1; u32[o+9]=ci;
					f32[o+10]=bx1; f32[o+11]=by1; f32[o+12]=0.5; f32[o+13]=0; u32[o+14]=ci;
					f32[o+15]=ax0; f32[o+16]=ay0; f32[o+17]=0.5; f32[o+18]=1; u32[o+19]=cj;
					f32[o+20]=bx1; f32[o+21]=by1; f32[o+22]=0.5; f32[o+23]=0; u32[o+24]=ci;
					f32[o+25]=ax1; f32[o+26]=ay1; f32[o+27]=0.5; f32[o+28]=0; u32[o+29]=cj;
					vertCount += 6;
					r.count += 6;
				}
			}
			if (startCapVis) {
				ensureVerts(12);
				pushLineCap(r, xs[0] * pMul + pox, ys[0] * pMul + poy, nxs[0] * s, nys[0] * s, -1, uniform ? uniformRgba : cols[0]);
			}
			if (endCapVis) {
				ensureVerts(12);
				pushLineCap(r, xs[num - 1] * pMul + pox, ys[num - 1] * pMul + poy, nxs[num - 1] * s, nys[num - 1] * s, 1, uniform ? uniformRgba : cols[num - 1]);
			}
		}

		// Minimal 2D-compatible stub for external setRatio / translate calls on player.ctx
		let stubMat = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
		const stubStack = [];
		const ctxStub = {
			canvas,
			globalAlpha: 1,
			globalCompositeOperation: 'source-over',
			fillStyle: '#000',
			strokeStyle: '#000',
			lineWidth: 1,
			imageSmoothingEnabled: true,
			save() { stubStack.push({ ...stubMat }); },
			restore() { if (stubStack.length) stubMat = stubStack.pop(); },
			setTransform(a, b, c, d, e, f) { stubMat = { a, b, c, d, e, f }; },
			translate(x, y) { stubMat.e += stubMat.a * x + stubMat.c * y; stubMat.f += stubMat.b * x + stubMat.d * y; },
			scale(x, y) { stubMat.a *= x; stubMat.b *= x; stubMat.c *= y; stubMat.d *= y; },
			rotate() {},
			getTransform() { return { ...stubMat }; },
			clearRect() {},
			fillRect() {},
			beginPath() {},
			arc() {},
			rect() {},
			clip() {},
			fill() {},
			stroke() {},
			closePath() {},
			moveTo() {},
			lineTo() {},
			drawImage() {}
		};

		const api = {
			canvas, gl, ctxStub,
			apiVersion: isWebGL2 ? 'WebGL2' : 'WebGL',
			get texWhite() { return texWhite; },
			get texLine() { return texLine; },
			isLost() { return lost || !!gl.isContextLost?.(); },
			beginFrame(w, h, bgClearColor) {
				outW = w; outH = h;
				vertCount = 0;
				runCount = 0;
				curScissor = 0;
				curMaskMode = 0;
				curClipY0 = -1e9;
				curClipY1 = 1e9;
				gl.disable(gl.SCISSOR_TEST);
				gl.viewport(0, 0, w, h);
				gl.clearColor(bgClearColor.r / 255, bgClearColor.g / 255, bgClearColor.b / 255, 1);
				gl.clear(gl.COLOR_BUFFER_BIT);
			},
			setPlayfieldTransform(scaleR, gameLeftX, centeredOriginX, centeredOriginY, scissorOn, scissorX, scissorW) {
				pfScale = scaleR;
				pfOX = gameLeftX;
				trScale = scaleR;
				trOX = centeredOriginX;
				trOY = centeredOriginY;
				curScissor = scissorOn ? 1 : 0;
				if (scissorOn) { scX = scissorX; scW = scissorW; }
			},
			setScissor(on) { curScissor = on ? 1 : 0; },
			setMaskCircle(cx, cy, r) { maskCX = cx; maskCY = cy; maskR = r; },
			setMaskMode(mode) { curMaskMode = mode; },
			getMaskMode() { return curMaskMode; },
			setClipY(y0, y1) { curClipY0 = y0; curClipY1 = y1; },
			clearClipY() { curClipY0 = -1e9; curClipY1 = 1e9; },
			getSpriteTex,
			emitScreenRect,
			emitQuadCentered,
			emitQuadCenteredVGrad,
			emitQuadTopLeftUV,
			emitQuadTopLeftHGrad,
			emitDiskCentered,
			emitScreenDisk,
			emitNoteBackgroundCentered,
			emitDragNoteCentered,
			emitRingStrokeCentered,
			emitLineDot,
			emitLineStraight,
			emitLineTemplate, emitScaledLineTemplate,
			emitLineArcMesh,
			endFrame() {
				if (vertCount <= 0 || runCount <= 0) return;
				gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
				const neededBytes = f32.byteLength;
				if (neededBytes > vboCapBytes) {
					gl.bufferData(gl.ARRAY_BUFFER, neededBytes, gl.STREAM_DRAW);
					vboCapBytes = neededBytes;
					gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 20, 0);
					gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 20, 8);
					gl.vertexAttribPointer(aColor, 4, gl.UNSIGNED_BYTE, true, 20, 16);
				}
				gl.bufferSubData(gl.ARRAY_BUFFER, 0, f32.subarray(0, vertCount * 5));
				gl.viewport(0, 0, outW, outH);
				gl.activeTexture(gl.TEXTURE0);

				const invW = 2 / outW, invH = 2 / outH;
				let activeProg = null, fastInited = false, maskedInited = false;
				let lastTex = null, lastScissor = -1, lastMask = 999, lastY0 = NaN, lastY1 = NaN;
				for (let i = 0; i < runCount; i++) {
					const r = runs[i];
					if (r.count <= 0) continue;
					const needsMask = r.maskMode !== 0 || r.clipY0 > -1e8 || r.clipY1 < 1e8;
					const wantProg = needsMask ? progMasked : prog;
					if (wantProg !== activeProg) {
						activeProg = wantProg;
						gl.useProgram(activeProg);
						if (needsMask) {
							if (!maskedInited) {
								maskedInited = true;
								gl.uniform2f(uInvHalfMasked, invW, invH);
								gl.uniform1f(uCanvasHeight, outH);
								gl.uniform3f(uMaskCircle, maskCX, maskCY, maskR);
							}
							lastMask = 999; lastY0 = NaN; lastY1 = NaN;
						} else if (!fastInited) {
							fastInited = true;
							gl.uniform2f(uInvHalfFast, invW, invH);
						}
					}
					if (r.scissor !== lastScissor) {
						lastScissor = r.scissor;
						if (r.scissor) {
							gl.enable(gl.SCISSOR_TEST);
							gl.scissor(scX, 0, scW, outH);
						} else {
							gl.disable(gl.SCISSOR_TEST);
						}
					}
					if (r.tex !== lastTex) {
						lastTex = r.tex;
						gl.bindTexture(gl.TEXTURE_2D, r.tex);
					}
					if (needsMask) {
						if (r.maskMode !== lastMask) {
							lastMask = r.maskMode;
							gl.uniform1f(uMaskMode, r.maskMode);
						}
						if (r.clipY0 !== lastY0 || r.clipY1 !== lastY1) {
							lastY0 = r.clipY0; lastY1 = r.clipY1;
							gl.uniform2f(uClipY, r.clipY0, r.clipY1);
						}
					}
					gl.drawArrays(gl.TRIANGLES, r.start, r.count);
				}
				if (lastScissor === 1) gl.disable(gl.SCISSOR_TEST);
			},
			releaseSpriteTextures() {
				if (!lost && !gl.isContextLost?.()) {
					for (const entry of spriteTextures.values()) {
						if (entry?.tex) gl.deleteTexture(entry.tex);
					}
				}
				spriteTextures.clear();
			},
			destroy() {
				destroyed = true;
				_glActiveInstances.delete(api);
				if (!lost && !gl.isContextLost?.()) {
					for (const entry of spriteTextures.values()) {
						if (entry?.tex) gl.deleteTexture(entry.tex);
					}
					if (texWhite) gl.deleteTexture(texWhite);
					if (texLine) gl.deleteTexture(texLine);
					if (vbo) gl.deleteBuffer(vbo);
					if (prog) gl.deleteProgram(prog);
					if (progMasked) gl.deleteProgram(progMasked);
					try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) {}
				}
				spriteTextures.clear();
				lost = true;
			}
		};
		_glActiveInstances.add(api);
		return api;
	}

	function guideArcFeather(v) {
		const k = v * 127 - .5;
		if (k >= 14 && k <= 111) return 1;
		const kc = k <= 0 ? 0 : k >= 126 ? 126 : k;
		const i = kc | 0;
		return (GUIDE_ARC_TRANSVERSE_ALPHA[i] + (GUIDE_ARC_TRANSVERSE_ALPHA[i < 126 ? i + 1 : 126] - GUIDE_ARC_TRANSVERSE_ALPHA[i]) * (kc - i)) / 255;
	}

	function paintGuideArc(ctx, canvas, mesh, color0, color1, cacheKey = null, ox = 0, oy = 0, compactTiles = true) {
		const rasterize = compactTiles ? rasterGuideArcScanFast : rasterGuideArc;
		if (typeof ctx.getTransform !== 'function' || typeof ctx.drawImage !== 'function') return false;
		const tr = ctx.getTransform();
		if (!tr || Math.abs(tr.a) !== 1 || Math.abs(tr.d) !== 1 || tr.b !== 0 || tr.c !== 0 ||
			!Number.isFinite(tr.e + tr.f)) return false;
		// 静态曲线缓存按局部形状着色，不随舞台滚动或镜头平移重建。
		// 复用时由画布采样亚像素位置；当前图层的裁剪条件照常生效。
		const cached=cacheKey && lookupGuideArc(cacheKey);
		if (cached) {
			ctx.drawImage(cached.layer, cached.left + ox, cached.top + oy);
			return true;
		}
		const screenLeft=tr.a===1?0:-canvas.width, screenRight=tr.a===1?canvas.width:0;
		const screenTop=tr.d===1?0:-canvas.height, screenBottom=tr.d===1?canvas.height:0;
		const {xs, ys, nxs, nys, edges, num} = mesh;
		const last = num - 1, pad = mesh.radius + 1;
		let l, r, t, b;
		if (cacheKey && mesh._localBounds) {
			const lb = mesh._localBounds;
			l = lb[0]; r = lb[1]; t = lb[2]; b = lb[3];
		} else {
			l = Infinity; r = -Infinity; t = Infinity; b = -Infinity;
			for (let i = 0; i < num; i++) {
				const anx = Math.abs(nxs[i]), any = Math.abs(nys[i]);
				if (xs[i] - anx < l) l = xs[i] - anx;
				if (xs[i] + anx > r) r = xs[i] + anx;
				if (ys[i] - any < t) t = ys[i] - any;
				if (ys[i] + any > b) b = ys[i] + any;
			}
			if (cacheKey) mesh._localBounds = [l, r, t, b];
		}
		if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b)) return false;
		const origL = l, origR = r, origT = t, origB = b;
		const tileBase = cacheKey;
		const needsTile = (w, h) => w*h > GUIDE_ARC_SINGLE_PIXELS || w > 2048 || h > 2048;
		// 超大局部图只放弃整张缓存；裁剪显示区以后继续用完整弧长着色。
		let tiled = Boolean(cacheKey && needsTile(Math.ceil(r+pad)-Math.floor(l-pad),Math.ceil(b+pad)-Math.floor(t-pad)));
		if (tiled) cacheKey = null;
		let tx=cacheKey?(mesh.anglePhaseX||0):tr.e*tr.a+ox, ty=cacheKey?(mesh.anglePhaseY||0):tr.f*tr.d+oy;
		l = Math.max(cacheKey?-Infinity:screenLeft, Math.floor(l + tx - pad));
		t = Math.max(cacheKey?-Infinity:screenTop, Math.floor(t + ty - pad));
		r = Math.min(cacheKey?Infinity:screenRight, Math.ceil(r + tx + pad));
		b = Math.min(cacheKey?Infinity:screenBottom, Math.ceil(b + ty + pad));
		let w = r - l, h = b - t;
		if (!(w > 0 && h > 0)) return true;
		tiled ||= needsTile(w,h);
		if (tiled && cacheKey) {
			cacheKey = null;
			tx = tr.e * tr.a + ox; ty = tr.f * tr.d + oy;
			l = Math.max(screenLeft, Math.floor(origL + tx - pad));
			t = Math.max(screenTop, Math.floor(origT + ty - pad));
			r = Math.min(screenRight, Math.ceil(origR + tx + pad));
			b = Math.min(screenBottom, Math.ceil(origB + ty + pad));
			w = r - l; h = b - t;
			if (!(w > 0 && h > 0)) return true;
		}
		let hasSubRange = false, subStart = 0, subEnd = last, startCapVis = true, endCapVis = true;
		if ((tiled || !cacheKey) && mesh._monotonicY) {
			const scrTx = tr.e * tr.a + ox, scrTy = tr.f * tr.d + oy;
			const padSub = (mesh.radius || 4) * 3.5 + 2;
			const clipLo = screenTop - padSub - scrTy, clipHi = screenBottom + padSub - scrTy;
			const range = findMonotonicYRange(ys, num, 1, 0, mesh._monotonicY, clipLo, clipHi);
			if (!range) return true;
			hasSubRange = true;
			subStart = range[0];
			subEnd = range[1];
			const iStart = subStart, iEnd = subEnd;
			startCapVis = iStart === 0 && ys[0] >= clipLo && ys[0] <= clipHi;
			endCapVis = iEnd === last && ys[last] >= clipLo && ys[last] <= clipHi;
			if (iEnd > iStart && !startCapVis && !endCapVis && mesh.radius > 0) {
				const dir = mesh._monotonicY;
				const mLo = screenTop - mesh.radius * 3 - 4 - scrTy;
				const mHi = screenBottom + mesh.radius * 3 + 4 - scrTy;
				const yFrom = dir < 0 ? mHi : mLo;
				const yTo = dir < 0 ? mLo : mHi;
				let q0 = iStart;
				while (q0 + 1 < iEnd && (dir < 0 ? ys[q0 + 1] > yFrom : ys[q0 + 1] < yFrom)) q0++;
				let q1 = iEnd;
				while (q1 - 1 > q0 && (dir < 0 ? ys[q1 - 1] < yTo : ys[q1 - 1] > yTo)) q1--;
				const dy0 = ys[q0 + 1] - ys[q0], dy1 = ys[q1] - ys[q1 - 1];
				if (Math.abs(dy0) > 1e-3 && Math.abs(dy1) > 1e-3 && dy0 * dir > 0 && dy1 * dir > 0) {
					let normsOk = true;
					const nxBase = nxs[q0], nyBase = nys[q0];
					for (let k = q0 + 1; k <= q1; k++) {
						if (Math.hypot(nxs[k] - nxBase, nys[k] - nyBase) >= 0.05) {
							normsOk = false;
							break;
						}
					}
					if (normsOk) {
						const t0 = Math.max(0, Math.min(1, (yFrom - ys[q0]) / dy0));
						const t1 = Math.max(0, Math.min(1, (yTo - ys[q1 - 1]) / dy1));
						if (q1 > q0 + 1 || t1 > t0 + 1e-9) {
							const lx0 = xs[q0] + (xs[q0 + 1] - xs[q0]) * t0;
							const ly0 = ys[q0] + dy0 * t0;
							const lx1 = xs[q1 - 1] + (xs[q1] - xs[q1 - 1]) * t1;
							const ly1 = ys[q1 - 1] + dy1 * t1;
							const cdx = lx1 - lx0, cdy = ly1 - ly0;
							const cLen = Math.hypot(cdx, cdy);
							if (cLen > 1e-3) {
								const p0 = edges[q0] + (edges[q0 + 1] - edges[q0]) * t0;
								const p1 = edges[q1 - 1] + (edges[q1] - edges[q1 - 1]) * t1;
								const r0 = color0.r, g0 = color0.g, b0 = color0.b, a0 = color0.a;
								const dr = color1.r - r0, dg = color1.g - g0, db = color1.b - b0, da = color1.a - a0;
								const maxChDelta = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db), Math.abs(da));
								const cLenSq = cLen * cLen;
								let linearOk = true;
								for (let k = q0 + 1; k < q1; k++) {
									const vx = xs[k] - lx0, vy = ys[k] - ly0;
									if (Math.abs(vx * cdy - vy * cdx) / cLen >= 0.25) {
										linearOk = false;
										break;
									}
									const u = (vx * cdx + vy * cdy) / cLenSq;
									const pLin = p0 + (p1 - p0) * u;
									if (Math.abs(edges[k] - pLin) * maxChDelta > 0.5) {
										linearOk = false;
										break;
									}
								}
								if (linearOk) {
									const cx0 = ox + lx0, cy0 = oy + ly0, cx1 = ox + lx1, cy1 = oy + ly1;
									const colA = {
										r: Math.round(r0 + dr * p0),
										g: Math.round(g0 + dg * p0),
										b: Math.round(b0 + db * p0),
										a: Math.round(a0 + da * p0)
									};
									const colB = {
										r: Math.round(r0 + dr * p1),
										g: Math.round(g0 + dg * p1),
										b: Math.round(b0 + db * p1),
										a: Math.round(a0 + da * p1)
									};
									if (colA.a === 0 && colB.a === 0) return true;
									if (sameJudgedLineColor(colA, colB)) {
										ctx.fillStyle = getRGBAString(colA);
										fillStraightJudgedLine(ctx, cx0, cy0, cx1, cy1, mesh.radius, colA);
										return true;
									}
									if (paintGradientStraightGuide(ctx, canvas, cx0, cy0, cx1, cy1, mesh.radius, cx0, cy0, cx1, cy1, colA, colB)) {
										return true;
									}
								}
							}
						}
					}
				}
			}
			let lSub = Infinity, rSub = -Infinity;
			for (let i = iStart; i <= iEnd; i++) {
				const anx = Math.abs(nxs[i]);
				if (xs[i] - anx < lSub) lSub = xs[i] - anx;
				if (xs[i] + anx > rSub) rSub = xs[i] + anx;
			}
			l = Math.max(screenLeft, Math.floor(lSub + scrTx - pad));
			r = Math.min(screenRight, Math.ceil(rSub + scrTx + pad));
			w = r - l;
			if (!(w > 0)) return true;
		}
		const layer = cacheKey ? document.createElement('canvas') : null;
		const colorSig = tileBase ? (color0.r + ',' + color0.g + ',' + color0.b + ',' + color0.a + '|' + color1.r + ',' + color1.g + ',' + color1.b + ',' + color1.a) : null;
		const colors = mesh.vertexColors ||= [];
		if (!colorSig || mesh._colorSig !== colorSig) {
			const r0 = color0.r, g0 = color0.g, b0 = color0.b, a0 = color0.a;
			const dr = color1.r - r0, dg = color1.g - g0, db = color1.b - b0, da = color1.a - a0;
			for (let i = 0; i < num; i++) {
				const p = edges[i], j = i * 4;
				colors[j] = Math.round(r0 + dr * p);
				colors[j+1] = Math.round(g0 + dg * p);
				colors[j+2] = Math.round(b0 + db * p);
				colors[j+3] = Math.round(a0 + da * p);
			}
			if (colorSig) mesh._colorSig = colorSig;
		}

		const neededFloats = ((num - 1) * 2 + 8) * 12;
		let triBuf = mesh.arcTriBuf;
		let triLen = mesh._triBuiltLen || 0;
		if (!tileBase || !triBuf || !triLen) {
			if (!triBuf || triBuf.length < neededFloats) {
				triBuf = mesh.arcTriBuf = new Float64Array(tileBase ? neededFloats : Math.max(neededFloats, 256 * 12));
				if (!tileBase && this?.guideArcMesh) this.guideArcMesh.arcTriBuf = triBuf;
			}
			triLen = 0;
			const triangle = (x0,y0,i0,x1,y1,i1,x2,y2,i2,va,vb,vc) => {
				triBuf[triLen]=x0; triBuf[triLen+1]=y0; triBuf[triLen+2]=i0;
				triBuf[triLen+3]=x1; triBuf[triLen+4]=y1; triBuf[triLen+5]=i1;
				triBuf[triLen+6]=x2; triBuf[triLen+7]=y2; triBuf[triLen+8]=i2;
				triBuf[triLen+9]=va; triBuf[triLen+10]=vb; triBuf[triLen+11]=vc;
				triLen += 12;
			};
			for (let i = 1; i < num; i++) {
				const j=i-1, ax=xs[j], ay=ys[j], bx=xs[i], by=ys[i], an=nxs[j], aq=nys[j], bn=nxs[i], bq=nys[i];
				triangle(ax+an,ay+aq,j,bx+bn,by+bq,i,bx-bn,by-bq,i,1,1,0);
				triangle(ax+an,ay+aq,j,bx-bn,by-bq,i,ax-an,ay-aq,j,1,0,0);
			}
			const cap = (i, sign) => {
				const x=xs[i], y=ys[i], nx=sign*nxs[i], ny=sign*nys[i], tx2=ny, ty2=-nx, d=Math.SQRT1_2;
				const ax=x+nx, ay=y+ny, bx=x+(nx+tx2)*d, by=y+(ny+ty2)*d;
				const cx=x+tx2, cy=y+ty2, fx=x+(tx2-nx)*d, fy=y+(ty2-ny)*d;
				const v0=sign>0?1:0, v1=.5+.25*sign, v3=.5-.25*sign, v4=1-v0;
				triangle(x,y,i,ax,ay,i,bx,by,i,.5,v0,v1);
				triangle(x,y,i,bx,by,i,cx,cy,i,.5,v1,.5);
				triangle(x,y,i,cx,cy,i,fx,fy,i,.5,.5,v3);
				triangle(x,y,i,fx,fy,i,x-nx,y-ny,i,.5,v3,v4);
			};
			cap(0,-1); cap(last,1);
			if (tileBase) mesh._triBuiltLen = triLen;
		}
		if (tiled) {
			const step=GUIDE_ARC_TILE_EDGE;
			const canCrop=compactTiles && ctx.globalCompositeOperation==='source-over' &&
				(ctx.filter===undefined || ctx.filter==='none') &&
				(ctx.shadowColor===undefined || ctx.shadowColor==='rgba(0, 0, 0, 0)');
			const cols = Math.ceil(w / step);
			const colBins = paintGuideArc._colBins ||= [];
			while (colBins.length < cols) colBins.push([]);
			const quadTiStart = hasSubRange ? subStart * 24 : 0;
			const quadTiEnd = hasSubRange ? subEnd * 24 : triLen;
			const capStartOff = (num - 1) * 24, capEndOff = capStartOff + 48;
			const binTri = (ti, py, pyEnd) => {
				const extent = guideArcTileExtent(triBuf, ti, ty, py, pyEnd);
				if (!extent) return false;
				const start = Math.max(0, Math.floor((extent[0] + tx - l - 1) / step));
				const end = Math.min(cols - 1, Math.floor((extent[1] + tx - l + 1) / step));
				for (let k = start; k <= end; k++) colBins[k].push(ti);
				return end >= start;
			};
			for(let py=t;py<b;py+=step) {
				const th=Math.min(step,b-py), pyEnd = py + th;
				for (let c = 0; c < cols; c++) colBins[c].length = 0;
				let anyBin = false;
				for (let ti = quadTiStart; ti < quadTiEnd; ti += 12) {
					if (binTri(ti, py, pyEnd)) anyBin = true;
				}
				if (hasSubRange) {
					if (startCapVis) {
						for (let ti = capStartOff; ti < capEndOff && ti < triLen; ti += 12) {
							if (binTri(ti, py, pyEnd)) anyBin = true;
						}
					}
					if (endCapVis) {
						for (let ti = capEndOff; ti < triLen; ti += 12) {
							if (binTri(ti, py, pyEnd)) anyBin = true;
						}
					}
				}
				if (!anyBin) continue;
				for(let k=0;k<cols;k++) {
					const triIndices = colBins[k];
					if (!triIndices.length) continue;
					const px=l+k*step, tw=Math.min(step,r-px);
					const x=px-tx+ox,y=py-ty+oy;
					const pack=tileBase && canCrop &&
						x*tr.a+tr.e===px*tr.a && y*tr.d+tr.f===py*tr.d ? {x,y,tr,px,py} : null;
					const dtx = tx - px, dty = ty - py;
					const reusablePhase = tileBase && ((dtx * 4) === Math.floor(dtx * 4) && (dty * 4) === Math.floor(dty * 4));
					const key = reusablePhase ? (tileBase + '|' + dtx + '/' + dty + '/' + tw + '/' + th) : null;
					let tile;
					if(key && guideArcTileCache.has(key)) {
						tile=guideArcTileCache.get(key);
						guideArcTileCache.delete(key); guideArcTileCache.set(key,tile);
					} else {
						const stored=key ? document.createElement('canvas') : null;
						tile=rasterize(triBuf,triIndices,colors,dtx,dty,tw,th,stored,true,key?pack:null,canCrop);
						if(tile===false)return false;
						if(key)rememberGuideArcTile(key,tile);
					}
					if (tile) {
					const packedRect = packedGuideTile.get(tile);
					if (packedRect) {
						const [sx,sy,sw,sh]=packedRect;
						if (isExactGuideTileCrop(pack,sx,sy,sw,sh)) {
							ctx.drawImage(tile,0,0,sw,sh,x+sx,y+sy,sw,sh);
							continue;
						}
						// 整像素条件不满足时，恢复同一份缓存像素的原始留白。
						const full=packedGuideFallback ||= document.createElement('canvas');
						if (full.width!==tw || full.height!==th) { full.width=tw; full.height=th; }
						const fullCtx=full.getContext('2d');
						fullCtx.clearRect(0,0,tw,th);
						fullCtx.putImageData(packedRect[5],sx,sy);
						ctx.drawImage(full,0,0,tw,th,x,y,tw,th);
						continue;
					}
					const scratchRect = scratchGuideTile.get(tile);
					if (scratchRect) {
						const [sx,sy,sw,sh] = scratchRect;
						ctx.drawImage(tile,0,0,sw,sh,x+sx,y+sy,sw,sh);
						continue;
					}
					const dirty=canCrop ? guideArcDirtyTile.get(tile) : null;
					if (dirty && canCrop &&
						x*tr.a+tr.e===px*tr.a && y*tr.d+tr.f===py*tr.d) {
							const [sx,sy,sw,sh]=dirty;
							if ((x+sx)*tr.a+tr.e===(px+sx)*tr.a && (y+sy)*tr.d+tr.f===(py+sy)*tr.d) {
								ctx.drawImage(tile,sx,sy,sw,sh,x+sx,y+sy,sw,sh);
							} else ctx.drawImage(tile,0,0,tw,th,x,y,tw,th);
					} else ctx.drawImage(tile,0,0,tw,th,x,y,tw,th);
				}
				}
			}
			return true;
		}
		let triSpec = triLen;
		if (hasSubRange && (subStart > 0 || subEnd < last || !startCapVis || !endCapVis)) {
			const subTris = paintGuideArc._subTris ||= [];
			subTris.length = 0;
			const quadTiStart = subStart * 24, quadTiEnd = subEnd * 24;
			const capStartOff = (num - 1) * 24, capEndOff = capStartOff + 48;
			for (let ti = quadTiStart; ti < quadTiEnd; ti += 12) subTris.push(ti);
			if (startCapVis) for (let ti = capStartOff; ti < capEndOff && ti < triLen; ti += 12) subTris.push(ti);
			if (endCapVis) for (let ti = capEndOff; ti < triLen; ti += 12) subTris.push(ti);
			triSpec = subTris;
		}
		const raster=rasterize(triBuf,triSpec,colors,tx-l,ty-t,w,h,layer,false);
		if (raster===false) return false;
		if (!raster) return true;
		const pixels=w*h;
		if (cacheKey) {
			while (guideArcCachePixels + pixels > GUIDE_ARC_MAX_CACHE_PIXELS || guideArcCache.size >= 1024) {
				const oldest=guideArcCache.keys().next().value, old=guideArcCache.get(oldest);
				guideArcCache.delete(oldest);
				guideArcCachePixels -= old.layer.width * old.layer.height;
				// 前一帧可能还有未执行的 drawImage，交给画布管理其源引用，不主动改尺寸。
			}
			guideArcCache.set(cacheKey,{layer,left:l,top:t});
			guideArcCachePixels += pixels;
		}
		const scratchRect = !cacheKey ? scratchGuideTile.get(raster) : null;
		if (scratchRect) {
			const [sx,sy,sw,sh] = scratchRect;
			ctx.drawImage(raster,0,0,sw,sh,l-tx+ox+sx,t-ty+oy+sy,sw,sh);
		} else {
			ctx.drawImage(raster,0,0,w,h,l-(cacheKey?0:tx)+ox,t-(cacheKey?0:ty)+oy,w,h);
		}
		return true;
	}

	function rememberGuideArcTile(key, tile) {
		const pixels=tile?(packedGuideTile.get(tile)?.[4] ?? tile.width*tile.height):0;
		while(guideArcTilePixels+pixels>GUIDE_ARC_TILE_CACHE_PIXELS || guideArcTileCache.size>=512) {
			const oldest=guideArcTileCache.keys().next().value, previous=guideArcTileCache.get(oldest);
			guideArcTileCache.delete(oldest);
			if(previous)guideArcTilePixels-=(packedGuideTile.get(previous)?.[4] ?? previous.width*previous.height);
		}
		guideArcTileCache.set(key,tile); guideArcTilePixels+=pixels;
	}

	const _tileExtentOut = [0, 0];
	function guideArcTileExtent(tri, base, offset, top, bottom) {
		const y0=tri[base+1]+offset, y1=tri[base+4]+offset, y2=tri[base+7]+offset;
		const maxY = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
		if (maxY < top) return null;
		const minY = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
		if (minY > bottom) return null;
		const x0=tri[base], x1=tri[base+3], x2=tri[base+6];
		let left=Infinity,right=-Infinity;
		if(y0>=top && y0<=bottom){if(x0<left)left=x0;if(x0>right)right=x0;}
		if(y0!==y1){const a=y0<y1?y0:y1,b=y0<y1?y1:y0,d=(x1-x0)/(y1-y0);if(a<top&&top<b){const x=x0+(top-y0)*d;if(x<left)left=x;if(x>right)right=x;}if(a<bottom&&bottom<b){const x=x0+(bottom-y0)*d;if(x<left)left=x;if(x>right)right=x;}}
		if(y1>=top && y1<=bottom){if(x1<left)left=x1;if(x1>right)right=x1;}
		if(y1!==y2){const a=y1<y2?y1:y2,b=y1<y2?y2:y1,d=(x2-x1)/(y2-y1);if(a<top&&top<b){const x=x1+(top-y1)*d;if(x<left)left=x;if(x>right)right=x;}if(a<bottom&&bottom<b){const x=x1+(bottom-y1)*d;if(x<left)left=x;if(x>right)right=x;}}
		if(y2>=top && y2<=bottom){if(x2<left)left=x2;if(x2>right)right=x2;}
		if(y2!==y0){const a=y2<y0?y2:y0,b=y2<y0?y0:y2,d=(x0-x2)/(y0-y2);if(a<top&&top<b){const x=x2+(top-y2)*d;if(x<left)left=x;if(x>right)right=x;}if(a<bottom&&bottom<b){const x=x2+(bottom-y2)*d;if(x<left)left=x;if(x>right)right=x;}}
		if (right < left) return null;
		_tileExtentOut[0] = left; _tileExtentOut[1] = right;
		return _tileExtentOut;
	}

	function makeGuideArcScratchEntry() {
		return { canvas: document.createElement('canvas'), ctx: null };
	}

	function resetGuideArcScratchFrame() {
		if (!guideArcScratch) return;
		guideArcScratch.tFrameUsed = 0;
		guideArcScratch.cFrameUsed = 0;
	}

	function acquireGuideArcScratchStage(pixels, w, h, destination, tile, pack) {
		const stage = guideArcScratch ||= {
			canvases: Array.from({ length: 4 }, makeGuideArcScratchEntry),
			tiles: Array.from({ length: 4 }, makeGuideArcScratchEntry),
			cFrameUsed: 0, tFrameUsed: 0,
			samples: new Uint32Array(Math.min(GUIDE_ARC_SINGLE_PIXELS, 262144) * 4),
			first: new Int32Array(1024), last: new Int32Array(1024),
			imgData: null, imgU32: null, imgW: 0, imgH: 0
		};
		if (stage.samples.length < pixels * 4) stage.samples = new Uint32Array(Math.max(pixels * 4, Math.min(GUIDE_ARC_SINGLE_PIXELS * 4, stage.samples.length * 2)));
		if (stage.first.length < h) { stage.first = new Int32Array(h); stage.last = new Int32Array(h); }
		let scratchEntry = null;
		if (!destination) {
			if (tile) {
				const idx = stage.tFrameUsed++;
				const pool = stage.tiles;
				if (idx < 16) {
					while (pool.length <= idx) pool.push(makeGuideArcScratchEntry());
					scratchEntry = pool[idx];
				} else {
					scratchEntry = pool[idx % pool.length];
				}
			} else {
				const idx = stage.cFrameUsed++;
				const pool = stage.canvases;
				if (idx < 8) {
					while (pool.length <= idx) pool.push(makeGuideArcScratchEntry());
					scratchEntry = pool[idx];
				} else {
					scratchEntry = pool[idx % pool.length];
				}
			}
		}
		const layer = destination || scratchEntry.canvas;
		const maxPix = tile ? GUIDE_ARC_TILE_EDGE ** 2 : GUIDE_ARC_SINGLE_PIXELS;
		if (!pack) {
			if (destination) {
				layer.width = w; layer.height = h;
			} else if (layer.width < w || layer.height < h || layer.width * layer.height > maxPix) {
				const nw = Math.max(layer.width, w), nh = Math.max(layer.height, h);
				if (nw * nh <= maxPix) { layer.width = nw; layer.height = nh; }
				else { layer.width = w; layer.height = h; }
			}
		}
		const lctx = destination
			? layer.getContext('2d')
			: (scratchEntry.ctx ||= layer.getContext('2d'));
		if (!lctx || typeof lctx.createImageData !== 'function' || typeof lctx.putImageData !== 'function') return null;
		return { stage, layer, lctx };
	}

	function flushGuideArcRaster(stage, lctx, layer, destination, samples, first, final, sw, w, h, pixels, pack, trackTile) {
		let left = w, right = -1, top = h, bottom = -1;
		for (let y = 0; y < h; y++) if (final[y] >= first[y]) {
			left = Math.min(left, first[y]); right = Math.max(right, final[y]);
			top = Math.min(top, y); bottom = y;
		}
		if (right < left) return null;
		const width = right - left + 1, height = bottom - top + 1;
		if (pack) {
			const out = lctx.createImageData(width, height), data = out.data;
			for (let y = top; y <= bottom; y++) {
				for (let x = first[y], p = ((y - top) * width + x - left) * 4; x <= final[y]; x++, p += 4) {
					const i = y * sw * 2 + x * 2, c0 = samples[i], c1 = samples[i + 1], c2 = samples[i + sw], c3 = samples[i + sw + 1];
					samples[i] = samples[i + 1] = samples[i + sw] = samples[i + sw + 1] = 0;
					const a = (c0 >>> 24) + (c1 >>> 24) + (c2 >>> 24) + (c3 >>> 24);
					if (!a) continue;
					const f = 255 / a;
					data[p] = ((c0 & 255) + (c1 & 255) + (c2 & 255) + (c3 & 255)) * f;
					data[p + 1] = (((c0 >>> 8) & 255) + ((c1 >>> 8) & 255) + ((c2 >>> 8) & 255) + ((c3 >>> 8) & 255)) * f;
					data[p + 2] = (((c0 >>> 16) & 255) + ((c1 >>> 16) & 255) + ((c2 >>> 16) & 255) + ((c3 >>> 16) & 255)) * f;
					data[p + 3] = a / 4;
				}
			}
			if (isExactGuideTileCrop(pack, left, top, width, height)) {
				layer.width = width; layer.height = height;
				layer.getContext('2d').putImageData(out, 0, 0);
				packedGuideTile.set(layer, [left, top, width, height, pixels, out]);
				return layer;
			}
			layer.width = w; layer.height = h;
			lctx.putImageData(out, left, top);
			if (trackTile) guideArcDirtyTile.set(layer, [left, top, width, height]);
			return layer;
		}
		if (destination) {
			if (!stage.imgData || stage.imgW < width || stage.imgH < height) {
				stage.imgW = Math.max(stage.imgW, width, 256);
				stage.imgH = Math.max(stage.imgH, height, 256);
				stage.imgData = lctx.createImageData(stage.imgW, stage.imgH);
				stage.imgU32 = new Uint32Array(stage.imgData.data.buffer);
			}
			const out = stage.imgData, data = out.data, u32 = stage.imgU32, strideW = stage.imgW;
			for (let y = top; y <= bottom; y++) {
				const rowOff = (y - top) * strideW;
				const fx = first[y], lx = final[y];
				if (fx > lx) {
					u32.fill(0, rowOff, rowOff + width);
					continue;
				}
				if (fx > left) u32.fill(0, rowOff, rowOff + (fx - left));
				if (lx < right) u32.fill(0, rowOff + (lx - left + 1), rowOff + width);
				for (let x = fx, idx = rowOff + (fx - left), p = idx * 4; x <= lx; x++, idx++, p += 4) {
					const i = y * sw * 2 + x * 2, c0 = samples[i], c1 = samples[i + 1], c2 = samples[i + sw], c3 = samples[i + sw + 1];
					samples[i] = samples[i + 1] = samples[i + sw] = samples[i + sw + 1] = 0;
					const a = (c0 >>> 24) + (c1 >>> 24) + (c2 >>> 24) + (c3 >>> 24);
					if (!a) { u32[idx] = 0; continue; }
					const f = a === 1020 ? 0.25 : 255 / a;
					data[p] = ((c0 & 255) + (c1 & 255) + (c2 & 255) + (c3 & 255)) * f;
					data[p + 1] = (((c0 >>> 8) & 255) + ((c1 >>> 8) & 255) + ((c2 >>> 8) & 255) + ((c3 >>> 8) & 255)) * f;
					data[p + 2] = (((c0 >>> 16) & 255) + ((c1 >>> 16) & 255) + ((c2 >>> 16) & 255) + ((c3 >>> 16) & 255)) * f;
					data[p + 3] = a / 4;
				}
			}
			lctx.putImageData(out, left, top, 0, 0, width, height);
			if (trackTile) guideArcDirtyTile.set(layer, [left, top, width, height]);
			return layer;
		}
		// 临时复用的画布直接整块打包写入 (0, 0) 并附带 1px 透明安全边，避免局部 clearRect 在 GPU 2D 管线上留残影。
		const pLeft = left > 0 ? left - 1 : 0;
		const pTop = top > 0 ? top - 1 : 0;
		const pRight = right + 1 < w ? right + 1 : w - 1;
		const pBottom = bottom + 1 < h ? bottom + 1 : h - 1;
		const pw = pRight - pLeft + 1, ph = pBottom - pTop + 1;
		if (!stage.imgData || stage.imgW < pw || stage.imgH < ph) {
			stage.imgW = Math.max(stage.imgW, pw, 256);
			stage.imgH = Math.max(stage.imgH, ph, 256);
			stage.imgData = lctx.createImageData(stage.imgW, stage.imgH);
			stage.imgU32 = new Uint32Array(stage.imgData.data.buffer);
		}
		const out = stage.imgData, data = out.data, u32 = stage.imgU32, strideW = stage.imgW;
		for (let y = pTop; y <= pBottom; y++) {
			const rowOff = (y - pTop) * strideW;
			if (y < top || y > bottom) {
				u32.fill(0, rowOff, rowOff + pw);
				continue;
			}
			const fx = first[y], lx = final[y];
			if (fx > lx) {
				u32.fill(0, rowOff, rowOff + pw);
				continue;
			}
			if (fx > pLeft) u32.fill(0, rowOff, rowOff + (fx - pLeft));
			if (lx < pRight) u32.fill(0, rowOff + (lx - pLeft + 1), rowOff + pw);
			for (let x = fx, idx = rowOff + (fx - pLeft), p = idx * 4; x <= lx; x++, idx++, p += 4) {
				const i = y * sw * 2 + x * 2, c0 = samples[i], c1 = samples[i + 1], c2 = samples[i + sw], c3 = samples[i + sw + 1];
				samples[i] = samples[i + 1] = samples[i + sw] = samples[i + sw + 1] = 0;
				const a = (c0 >>> 24) + (c1 >>> 24) + (c2 >>> 24) + (c3 >>> 24);
				if (!a) { u32[idx] = 0; continue; }
				const f = a === 1020 ? 0.25 : 255 / a;
				data[p] = ((c0 & 255) + (c1 & 255) + (c2 & 255) + (c3 & 255)) * f;
				data[p + 1] = (((c0 >>> 8) & 255) + ((c1 >>> 8) & 255) + ((c2 >>> 8) & 255) + ((c3 >>> 8) & 255)) * f;
				data[p + 2] = (((c0 >>> 16) & 255) + ((c1 >>> 16) & 255) + ((c2 >>> 16) & 255) + ((c3 >>> 16) & 255)) * f;
				data[p + 3] = a / 4;
			}
		}
		lctx.putImageData(out, 0, 0, 0, 0, pw, ph);
		scratchGuideTile.set(layer, [pLeft, pTop, pw, ph]);
		return layer;
	}

	function rasterGuideArc(triBuf,triSpec,colors,dx,dy,w,h,destination,tile,pack=null,trackTile=false) {
		const pixels = w*h, sw=w*2, sh=h*2;
		const acquired = acquireGuideArcScratchStage(pixels, w, h, destination, tile, pack);
		if (!acquired) return false;
		const { stage, layer, lctx } = acquired;
		const samples=stage.samples, first=stage.first, final=stage.last;
		first.fill(w,0,h); final.fill(-1,0,h);
		function triangle(ax, ay, ai, bx, by, bi, cx, cy, ci, va, vb, vc) {
			ax += dx; ay += dy; bx += dx; by += dy; cx += dx; cy += dy;
			let area = (bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
			if (Math.abs(area) < 1e-8) return;
			if (area < 0) {
				const x = bx, y = by, i = bi; bx = cx; by = cy; bi = ci; cx = x; cy = y; ci = i; const sv=vb; vb=vc; vc=sv;
				area = -area;
			}
			const bdx = bx-ax, bdy = by-ay, cdx = cx-ax, cdy = cy-ay;
			const u = by-cy, v = cy-ay, q = ay-by;
			const bc = cx-bx, ca = ax-cx, ab = bx-ax;
			const minY = Math.max(0, Math.ceil((Math.min(ay,by,cy) - .25) * 2));
			const maxY = Math.min(sh-1, Math.floor((Math.max(ay,by,cy) - .25) * 2));
			const edgeA = u > 0 || (u === 0 && bc > 0);
			const edgeB = v > 0 || (v === 0 && ca > 0);
			const edgeC = q > 0 || (q === 0 && ab > 0);
			const ra=ai*4, rb=bi*4, rc=ci*4, inv=1/area;
			const abLo=Math.min(ay,by), abHi=Math.max(ay,by), abSlope=bdx/bdy;
			const acLo=Math.min(ay,cy), acHi=Math.max(ay,cy), acSlope=cdx/cdy;
			const bcLo=Math.min(by,cy), bcHi=Math.max(by,cy), bcSlope=bc/u;
			for (let sy = minY; sy <= maxY; sy++) {
				const py = sy * .5 + .25, ay0 = py-ay;
				let lo=Infinity, hi=-Infinity, s;
				if (py >= abLo && py <= abHi && bdy) { s=ax+ay0*abSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				if (py >= acLo && py <= acHi && cdy) { s=ax+ay0*acSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				if (py >= bcLo && py <= bcHi && u) { s=bx-(py-by)*bcSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				const minX = Math.max(0, Math.ceil((lo-.250000001)*2)), maxX = Math.min(sw-1,Math.floor((hi-.249999999)*2));
				const row=sy>>1, sampleBase=sy*sw;
				let firstHit=-1,lastHit=-1;
				for (let sx = minX; sx <= maxX; sx++) {
					const px = sx*.5+.25;
					const a0 = u*(px-bx) + bc*(py-by), b0 = v*(px-cx) + ca*(py-cy), c0 = q*(px-ax) + ab*ay0;
					if (a0 < -1e-8 || b0 < -1e-8 || c0 < -1e-8 ||
						(Math.abs(a0)<=1e-8 && !edgeA) || (Math.abs(b0)<=1e-8 && !edgeB) || (Math.abs(c0)<=1e-8 && !edgeC)) continue;
					const wa=a0*inv, wb=b0*inv, wc=c0*inv;
					const a = Math.min(255, Math.max(0, Math.round((colors[ra+3]*wa+colors[rb+3]*wb+colors[rc+3]*wc) * (va === undefined ? 1 : guideArcFeather(va*wa+vb*wb+vc*wc)))));
					if (!a) continue;
					const loc=sampleBase+sx, old=samples[loc], opacity=a/255;
					const red=(colors[ra]*wa+colors[rb]*wb+colors[rc]*wc)*opacity;
					const green=(colors[ra+1]*wa+colors[rb+1]*wb+colors[rc+1]*wc)*opacity;
					const blue=(colors[ra+2]*wa+colors[rb+2]*wb+colors[rc+2]*wc)*opacity;
					if (old===0) {
						samples[loc]=(a<<24)|(Math.round(blue)<<16)|(Math.round(green)<<8)|Math.round(red);
					} else {
						const retain=(255-a)/255;
						const oa=a+Math.round((old>>>24)*retain);
						const rr=Math.round(red+(old&255)*retain);
						const gg=Math.round(green+((old>>>8)&255)*retain);
						const bb=Math.round(blue+((old>>>16)&255)*retain);
						samples[loc]=(oa<<24)|(bb<<16)|(gg<<8)|rr;
					}
					if (firstHit<0) firstHit=sx;
					lastHit=sx;
				}
				if (firstHit>=0) {
					const lo=firstHit>>1, hi=lastHit>>1;
					if (lo<first[row]) first[row]=lo;
					if (hi>final[row]) final[row]=hi;
				}
			}
		}
		if (typeof triSpec === 'number') {
			for (let ti = 0; ti < triSpec; ti += 12) triangle(triBuf[ti],triBuf[ti+1],triBuf[ti+2],triBuf[ti+3],triBuf[ti+4],triBuf[ti+5],triBuf[ti+6],triBuf[ti+7],triBuf[ti+8],triBuf[ti+9],triBuf[ti+10],triBuf[ti+11]);
		} else {
			for (let k = 0; k < triSpec.length; k++) { const ti = triSpec[k]; triangle(triBuf[ti],triBuf[ti+1],triBuf[ti+2],triBuf[ti+3],triBuf[ti+4],triBuf[ti+5],triBuf[ti+6],triBuf[ti+7],triBuf[ti+8],triBuf[ti+9],triBuf[ti+10],triBuf[ti+11]); }
		}
		return flushGuideArcRaster(stage, lctx, layer, destination, samples, first, final, sw, w, h, pixels, pack, trackTile);
	}

	// Keep the original raster for exports and small previews. Hoist only loop-invariant work here.
	function rasterGuideArcScanFast(triBuf,triSpec,colors,dx,dy,w,h,destination,tile,pack=null,trackTile=false) {
		const pixels = w*h, sw=w*2, sh=h*2;
		const acquired = acquireGuideArcScratchStage(pixels, w, h, destination, tile, pack);
		if (!acquired) return false;
		const { stage, layer, lctx } = acquired;
		const samples=stage.samples, first=stage.first, final=stage.last;
		first.fill(w,0,h); final.fill(-1,0,h);
		function triangle(ax, ay, ai, bx, by, bi, cx, cy, ci, va, vb, vc) {
			ax += dx; ay += dy; bx += dx; by += dy; cx += dx; cy += dy;
			let area = (bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
			if (Math.abs(area) < 1e-8) return;
			if (area < 0) {
				const x = bx, y = by, i = bi; bx = cx; by = cy; bi = ci; cx = x; cy = y; ci = i; const sv=vb; vb=vc; vc=sv;
				area = -area;
			}
			const bdx = bx-ax, bdy = by-ay, cdx = cx-ax, cdy = cy-ay;
			const u = by-cy, v = cy-ay, q = ay-by;
			const bc = cx-bx, ca = ax-cx, ab = bx-ax;
			const minY = Math.max(0, Math.ceil((Math.min(ay,by,cy) - .25) * 2));
			const maxY = Math.min(sh-1, Math.floor((Math.max(ay,by,cy) - .25) * 2));
			const edgeA = u > 0 || (u === 0 && bc > 0);
			const edgeB = v > 0 || (v === 0 && ca > 0);
			const edgeC = q > 0 || (q === 0 && ab > 0);
			const ra=ai*4, rb=bi*4, rc=ci*4, inv=1/area;
			const channelr0=colors[ra],channelr1=colors[rb],channelr2=colors[rc];
			const channelg0=colors[ra+1],channelg1=colors[rb+1],channelg2=colors[rc+1];
			const channelb0=colors[ra+2],channelb1=colors[rb+2],channelb2=colors[rc+2];
			const channela0=colors[ra+3],channela1=colors[rb+3],channela2=colors[rc+3];
			const abLo=Math.min(ay,by), abHi=Math.max(ay,by), abSlope=bdx/bdy;
			const acLo=Math.min(ay,cy), acHi=Math.max(ay,cy), acSlope=cdx/cdy;
			const bcLo=Math.min(by,cy), bcHi=Math.max(by,cy), bcSlope=bc/u;
			for (let sy = minY; sy <= maxY; sy++) {
				const py = sy * .5 + .25, ay0 = py-ay;
				let lo=Infinity, hi=-Infinity, s;
				if (py >= abLo && py <= abHi && bdy) { s=ax+ay0*abSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				if (py >= acLo && py <= acHi && cdy) { s=ax+ay0*acSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				if (py >= bcLo && py <= bcHi && u) { s=bx-(py-by)*bcSlope; lo=Math.min(lo,s); hi=Math.max(hi,s); }
				const minX = Math.max(0, Math.ceil((lo-.250000001)*2)), maxX = Math.min(sw-1,Math.floor((hi-.249999999)*2));
				const row=sy>>1, sampleBase=sy*sw;
				const aY=bc*(py-by),bY=ca*(py-cy),cY=ab*ay0;
				let firstHit=-1,lastHit=-1;
				for (let sx = minX; sx <= maxX; sx++) {
					const px = sx*.5+.25;
					const a0 = u*(px-bx) + aY, b0 = v*(px-cx) + bY, c0 = q*(px-ax) + cY;
					if (a0 < -1e-8 || b0 < -1e-8 || c0 < -1e-8 ||
						(Math.abs(a0)<=1e-8 && !edgeA) || (Math.abs(b0)<=1e-8 && !edgeB) || (Math.abs(c0)<=1e-8 && !edgeC)) continue;
					const wa=a0*inv, wb=b0*inv, wc=c0*inv;
					const a = Math.min(255, Math.max(0, Math.round((channela0*wa+channela1*wb+channela2*wc) * (va === undefined ? 1 : guideArcFeather(va*wa+vb*wb+vc*wc)))));
					if (!a) continue;
					const loc=sampleBase+sx, old=samples[loc], opacity=a/255;
					const red=(channelr0*wa+channelr1*wb+channelr2*wc)*opacity;
					const green=(channelg0*wa+channelg1*wb+channelg2*wc)*opacity;
					const blue=(channelb0*wa+channelb1*wb+channelb2*wc)*opacity;
					if (old===0) {
						samples[loc]=(a<<24)|(Math.round(blue)<<16)|(Math.round(green)<<8)|Math.round(red);
					} else {
						const retain=(255-a)/255;
						const oa=a+Math.round((old>>>24)*retain);
						const rr=Math.round(red+(old&255)*retain);
						const gg=Math.round(green+((old>>>8)&255)*retain);
						const bb=Math.round(blue+((old>>>16)&255)*retain);
						samples[loc]=(oa<<24)|(bb<<16)|(gg<<8)|rr;
					}
					if (firstHit<0) firstHit=sx;
					lastHit=sx;
				}
				if (firstHit>=0) {
					const lo=firstHit>>1, hi=lastHit>>1;
					if (lo<first[row]) first[row]=lo;
					if (hi>final[row]) final[row]=hi;
				}
			}
		}
		if (typeof triSpec === 'number') {
			for (let ti = 0; ti < triSpec; ti += 12) triangle(triBuf[ti],triBuf[ti+1],triBuf[ti+2],triBuf[ti+3],triBuf[ti+4],triBuf[ti+5],triBuf[ti+6],triBuf[ti+7],triBuf[ti+8],triBuf[ti+9],triBuf[ti+10],triBuf[ti+11]);
		} else {
			for (let k = 0; k < triSpec.length; k++) { const ti = triSpec[k]; triangle(triBuf[ti],triBuf[ti+1],triBuf[ti+2],triBuf[ti+3],triBuf[ti+4],triBuf[ti+5],triBuf[ti+6],triBuf[ti+7],triBuf[ti+8],triBuf[ti+9],triBuf[ti+10],triBuf[ti+11]); }
		}
		return flushGuideArcRaster(stage, lctx, layer, destination, samples, first, final, sw, w, h, pixels, pack, trackTile);
	}

	function getLineXAtJudge(point, nextPoint, tick, x1, y1, x2, y2) {
		if (x1 === x2) return x1;

		// 对齐官方 LineControl.SetRing / GetEaseWithProgress：水平线段 y1 === y2 时除零回退至 table[0]（仅 easeType 14 为 1，其余为 0）。
		const progress = y1 !== y2 ? -y1 / (y2 - y1) : 0;
		return x1 + getEaseValue(point.easeType, progress) * (x2 - x1);
	}

	function findActiveRingSegmentIndex(points, tick) {
		const maxSeg = points.length - 2;
		if (maxSeg < 0) return -1;
		const t = nativeF32(tick);
		let lo = 0, hi = maxSeg;
		while (lo < hi) {
			const mid = (lo + hi + 1) >>> 1;
			const pt = points[mid];
			const ptTime = pt.fTime !== undefined ? pt.fTime : nativeF32(pt.time);
			if (ptTime < t) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	}

	// ============================================================
	// 2. 时间换算函数
	// ============================================================

	/**
	 * 将秒转换为 tick
	 * @param {number} seconds - 目标秒数
	 * @param {Array} bpmShifts - BPM 变化数组
	 * @param {number} baseBPM - 基础 BPM
	 * @returns {number} 对应的 tick
	 */
	function secondsToTick(seconds, bpmShifts, baseBPM) {
		if (!bpmShifts || bpmShifts.length === 0) {
			return seconds / (60 / baseBPM);
		}

		let idx = 0;
		const len = bpmShifts.length;
		if (len > 8) {
			let lo = 0, hi = len - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >>> 1;
				const fp = Number.isFinite(bpmShifts[mid].floorPosition) ? bpmShifts[mid].floorPosition : 0;
				if (fp <= seconds) {
					idx = mid;
					lo = mid + 1;
				} else {
					hi = mid - 1;
				}
			}
		} else {
			for (let i = len - 1; i >= 0; i--) {
				const fp = Number.isFinite(bpmShifts[i].floorPosition) ? bpmShifts[i].floorPosition : 0;
				if (fp <= seconds) {
					idx = i;
					break;
				}
			}
		}
		const key = bpmShifts[idx];
		const val = key.value || 1;
		const fp = Number.isFinite(key.floorPosition) ? key.floorPosition : 0;
		return key.time + (seconds - fp) * ((baseBPM * val) / 60);
	}

	/**
	 * 将 tick 转换为秒
	 * @param {number} tick - 目标 tick
	 * @param {Array} bpmShifts - BPM 变化数组
	 * @param {number} baseBPM - 基础 BPM
	 * @returns {number} 对应的秒数
	 */
	function tickToSeconds(tick, bpmShifts, baseBPM) {
		if (!bpmShifts || bpmShifts.length === 0) {
			return tick * (60 / baseBPM);
		}

		let idx = 0;
		const len = bpmShifts.length;
		if (len > 8) {
			let lo = 0, hi = len - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >>> 1;
				if (bpmShifts[mid].time <= tick) {
					idx = mid;
					lo = mid + 1;
				} else {
					hi = mid - 1;
				}
			}
		} else {
			for (let i = len - 1; i >= 0; i--) {
				if (bpmShifts[i].time <= tick) {
					idx = i;
					break;
				}
			}
		}
		const key = bpmShifts[idx];
		const val = key.value || 1;
		const fp = Number.isFinite(key.floorPosition) ? key.floorPosition : 0;
		return fp + (tick - key.time) * (60 / (baseBPM * val));
	}

	// ============================================================
	// 3. 数值查找函数
	// ============================================================

	/**
	 * 二分查找事件区间，再按缓动插值（全局对齐原版 CameraControl / CanvasControl 的 nowTime > key.time 语义）
	 * @param {number} tick - 当前 tick
	 * @param {Array} events - 事件数组，含 time、value、easeType
	 * @param {number} fallback - 空数组时的默认值
	 * @returns {number} 插值后的数值
	 */
	const _eventsSortedCache = new WeakMap();

	function isKeyPointsTimeSorted(events) {
		const len = events.length;
		const cached = _eventsSortedCache.get(events);
		if (cached && cached.len === len) return cached.sorted;
		let sorted = true;
		for (let i = 1; i < len; i++) {
			if (events[i].time < events[i - 1].time) {
				sorted = false;
				break;
			}
		}
		_eventsSortedCache.set(events, { len, sorted });
		return sorted;
	}

	function findValue(tick, events, fallback = 0) {
		if (!events || events.length === 0) return fallback;
		const len = events.length;
		let seg = 0;
		if (!isKeyPointsTimeSorted(events)) {
			// 对齐官方 CameraControl.SetScale / SetXPosition 与 CanvasControl.GetInformations：
			// 对乱序关键帧数组从末尾倒序扫描首个 kp.time < tick。
			for (let i = len - 1; i >= 0; i--) {
				if (events[i].time < tick) {
					seg = i;
					break;
				}
			}
		} else if (tick > events[len - 1].time) {
			seg = len - 1;
		} else if (tick > events[0].time) {
			let lo = 0, hi = len - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1;
				if (events[mid].time < tick) {
					seg = mid;
					lo = mid + 1;
				} else {
					hi = mid - 1;
				}
			}
		}
		const a = events[seg];
		const b = seg + 1 < len ? events[seg + 1] : a;
		const span = b.time - a.time;
		if (Math.abs(span) <= 1e-6) return a.value;
		const progress = (tick - a.time) / span;
		const ease = Math.max(0, Math.min(1, getEaseValue(a.easeType, progress)));
		return a.value + (b.value - a.value) * ease;
	}

	// ============================================================
	// 4. 颜色函数
	// ============================================================

	/**
	 * 将颜色对象转换为 RGBA 字符串
	 */
	function getRGBAString(color) {
		if (!color) return 'rgba(255,255,255,1)';
		const a = (color.a !== undefined ? color.a : 255) / 255;
		return `rgba(${color.r || 0}, ${color.g || 0}, ${color.b || 0}, ${a})`;
	}

	/**
	 * 按 alpha 混合两种颜色
	 * @param {Object} color1 - 底色 {r, g, b, a}
	 * @param {Object} color2 - 叠加色 {r, g, b, a}
	 * @returns {Object} 混合后的颜色
	 */
	function mixColor(color1, color2) {
		if (!color2 || color2.a === 0) return { ...color1 };
		if (color2.a === 255) return { r: color2.r, g: color2.g, b: color2.b, a: color1.a };

		const mixRatio = color2.a / 255;
		return {
			r: Math.round(color1.r + (color2.r - color1.r) * mixRatio),
			g: Math.round(color1.g + (color2.g - color1.g) * mixRatio),
			b: Math.round(color1.b + (color2.b - color1.b) * mixRatio),
			a: color1.a
		};
	}

	/**
	 * 获取指定 tick 的判定线颜色
	 * 基础版不记录索引，保留兼容
	 */
	function getCurrentLineColor(lineColor, tick) {
		if (!lineColor || !Array.isArray(lineColor) || lineColor.length === 0) {
			return null;
		}

		// 早于第一项，返回该项的 startColor
		if (tick < lineColor[0].time) {
			return lineColor[0].startColor;
		}

		if (lineColor.length === 1) {
			return lineColor[0].startColor;
		}

		if (tick >= lineColor[lineColor.length - 1].time) {
			return lineColor[lineColor.length - 1].startColor;
		}

		// 查找当前区间
		for (let i = 0; i < lineColor.length; i++) {
			const segment = lineColor[i];
			const nextSegment = lineColor[i + 1];

			if (!nextSegment || tick < nextSegment.time) {
				// 在区间内插值
				if (nextSegment) {
					const duration = nextSegment.time - segment.time;
					// 将进度限制在 [0, 1] 以内
					const progress = duration > 0 ? Math.max(0, Math.min(1, (tick - segment.time) / duration)) : 1;
					return interpolateColor(segment.startColor, segment.endColor, progress);
				}
				return segment.endColor;
			}
		}

		return lineColor[0].startColor;
	}

	/**
	 * 从上次的索引继续查找判定线颜色
	 * 与游戏的 LinesGroupInformation.nowColorIndex / nowLineColorIndex 一致
	 * @param {Array} lineColor - 颜色关键帧数组
	 * @param {number} tick - 当前 tick
	 * @param {object} indexTracker - 保存上次查到的 { index: number }
	 * @returns {object} 颜色对象 { r, g, b, a }
	 */
	function getCurrentLineColorWithIndex(lineColor, tick, indexTracker) {
		if (!lineColor || !Array.isArray(lineColor) || lineColor.length === 0) {
			return null;
		}

		// 早于第一项
		if (tick < lineColor[0].time) {
			indexTracker.index = 0;
			return lineColor[0].startColor;
		}

		// 只有一项
		if (lineColor.length === 1) {
			indexTracker.index = 0;
			return lineColor[0].startColor;
		}

		// 超过最后一项
		if (tick >= lineColor[lineColor.length - 1].time) {
			indexTracker.index = lineColor.length - 1;
			return lineColor[lineColor.length - 1].startColor;
		}

		// 从上次的索引继续，不必从头查找
		let startIdx = indexTracker.index || 0;
		
		// 回跳到上次索引之前时，从头查找
		if (startIdx > 0 && lineColor[startIdx].time > tick) {
			startIdx = 0;
		}

		// 从上次索引查找当前区间
		for (let i = startIdx; i < lineColor.length; i++) {
			const segment = lineColor[i];
			const nextSegment = lineColor[i + 1];

			if (!nextSegment || tick < nextSegment.time) {
				// 记录当前索引
				indexTracker.index = i;
				
				// 在区间内插值
				if (nextSegment) {
					const duration = nextSegment.time - segment.time;
					const progress = duration > 0 ? Math.max(0, Math.min(1, (tick - segment.time) / duration)) : 1;
					return interpolateColor(segment.startColor, segment.endColor, progress);
				}
				return segment.endColor;
			}
		}

		indexTracker.index = 0;
		return lineColor[0].startColor;
	}

	function getCurrentGuideColorWithIndex(colors, tick, indexTracker) {
		if (!Array.isArray(colors) || !colors.length) return null;
		const f = nativeF32;
		const t = f(tick);
		if (!Number.isFinite(t)) return getCurrentLineColorWithIndex(colors, tick, indexTracker);
		let i = Math.min(indexTracker.index || 0, colors.length - 1);
		// 严格超过下一色键的单精度时间后才切换。
		// 回跳恰落在色键上也要回退，确保拖动或分段导出与顺播一致。
		if (i > 0 && !(f(colors[i].time) < t)) i = 0;
		while (i + 1 < colors.length && f(colors[i + 1].time) < t) i++;
		indexTracker.index = i;
		const a = colors[i], b = colors[i + 1];
		if (!b) return a.startColor;
		const start = f(a.time), duration = f(f(b.time) - start);
		if (!Number.isFinite(start) || !Number.isFinite(duration))
			return getCurrentLineColorWithIndex(colors, tick, indexTracker);
		if (Math.abs(duration) <= 1e-6) return a.startColor;
		const progress = Math.max(0, Math.min(1, f(f(t - start) / duration)));
		return interpolateColor(a.startColor, a.endColor, progress);
	}

	function getCurrentJudgeRingColor(colors, tick, indexTracker) {
		return getCurrentGuideColorWithIndex(colors, tick, indexTracker);
	}

	/**
	 * 在两种颜色之间插值
	 */
	function interpolateColor(startColor, endColor, progress) {
		if (!startColor || !endColor) return startColor || endColor || { r: 255, g: 255, b: 255, a: 255 };
		return {
			r: Math.round(startColor.r + (endColor.r - startColor.r) * progress),
			g: Math.round(startColor.g + (endColor.g - startColor.g) * progress),
			b: Math.round(startColor.b + (endColor.b - startColor.b) * progress),
			a: Math.round(startColor.a + (endColor.a - startColor.a) * progress)
		};
	}

	/**
	 * 按平滑系数对两种颜色做线性插值
	 * 用于帧间颜色过渡 (与游戏的 LinesGroupInformation 一致)
	 */
	function lerpColor(color1, color2, t) {
		if (!color1) return color2 || { r: 255, g: 255, b: 255, a: 255 };
		if (!color2) return color1;
		return {
			r: Math.round(color1.r + (color2.r - color1.r) * t),
			g: Math.round(color1.g + (color2.g - color1.g) * t),
			b: Math.round(color1.b + (color2.b - color1.b) * t),
			a: Math.round(color1.a + (color2.a - color1.a) * t)
		};
	}

	/**
	 * 混合端点颜色和判定线颜色
	 */
	function calculateMixedColor(tick, pointColor, lineColor) {
		if (!lineColor || lineColor.length === 0) {
			return { ...pointColor };
		}

		const currentLineColor = getCurrentLineColor(lineColor, tick);
		if (!currentLineColor) {
			return { ...pointColor };
		}

		return mixColor(pointColor, currentLineColor);
	}

	const RATIO_PRESETS = ['auto', '9:16', '3:4', 'pc'];
	const RATIO_LABELS = { auto: '填充', '9:16': '9:16', '3:4': '3:4', pc: 'PC' };
	const SONG_PROGRESS_PREF = 'rizplayer.topProgress.v1';
	const PREVIEW_FPS_PREF = 'rizplayer.previewFPS.v1';
	const PREVIEW_FPS_EVENT = 'rizplayer-preview-fps-change';
	const PREVIEW_FPS_CAPS = [30, 60, 90, 120, 144, 165, 240];
	const PREVIEW_FRAME_EPSILON_MS = 0.15;
	let controlPopupSequence = 0;
	const SONG_PROGRESS_EVENT = 'rizplayer-top-progress-change';
	const SONG_PROGRESS_THEME_FALLBACK = { r: 53, g: 52, b: 110 };

	const CUSTOM_RATIO_MIN = 1 / 4, CUSTOM_RATIO_MAX = 4;

	const SONG_PROGRESS_OUTRO_FADE = 0.35;

	function getSongProgressRailGeometry(width, height, pcMode = false) {
		// APK 2.8.0 NormalModeInLevelController.safeAreaPanel (9/14 限宽) + CanvasScaleControl (9/16 分界 0 / 0.5 缩放)
		const stageW = pcMode ? Math.min(width, height * 9 / 16) : width;
		const stageX = (width - stageW) / 2;
		const frame = Math.min(stageW, height * 9 / 14);
		const aspect = height > 0 ? stageW / height : 0.5625;
		const unit = aspect < 0.5625
			? stageW / 1080
			: Math.sqrt((stageW * height) / (1080 * 1920));
		const railWidth = Math.max(24, frame - 118 * unit);
		const y = 85 * unit;
		return {
			x: stageX + (stageW - railWidth) / 2,
			y,
			width: railWidth,
			height: 32 * unit,
			rim: 3 * unit,
			safeY: y,
			unit
		};
	}

	function songProgressEntry(time, reduceMotion = false, outroElapsed = null) {
		if (Number.isFinite(outroElapsed) && outroElapsed >= 0) {
			if (outroElapsed >= SONG_PROGRESS_OUTRO_FADE) return { alpha: 0, offset: -16 };
			const p = outroElapsed / SONG_PROGRESS_OUTRO_FADE;
			const ease = 1 - Math.pow(1 - p, 2);
			return { alpha: 1 - ease, offset: reduceMotion ? 0 : -16 * ease };
		}
		const t = Number.isFinite(time) ? Math.max(0, time) : 1;
		if (t >= 1) return { alpha: 1, offset: 0 };
		const alpha = watchInOutSine(t);
		if (reduceMotion || t >= .75) return { alpha, offset: 0 };
		const rise = watchBezier(t / .75, .00106382952, .5003091, 0, .999999644);
		const bounce = t < .25
			? watchBezier(t / .25, .32553190, .35031574, 0, .99909455)
			: 1 - watchBezier((t - .25) / .5, .03138297, 0, .50212762, .99937141);
		return { alpha, offset: -38 * (1 - rise) + 9 * bounce };
	}

	function songProgressPill(ctx, x, y, w, h) {
		const radius = Math.min(w, h) / 2;
		ctx.beginPath();
		if (typeof ctx.roundRect === 'function') {
			ctx.roundRect(x, y, w, h, radius);
			return;
		}
		ctx.moveTo(x + radius, y);
		ctx.arcTo(x + w, y, x + w, y + h, radius);
		ctx.arcTo(x + w, y + h, x, y + h, radius);
		ctx.arcTo(x, y + h, x, y, radius);
		ctx.arcTo(x, y, x + w, y, radius);
		ctx.closePath();
	}

	function parseCustomRatioSide(input) {
		const text = String(input ?? '').trim().replace(',', '.');
		if (!/^(?:[0-9]{1,4}(?:\.[0-9]{1,3})?|\.[0-9]{1,3})$/.test(text)) return null;
		const value = Number(text);
		return value > 0 ? value : null;
	}

	function parseCustomRatio(widthInput, heightInput) {
		const width = parseCustomRatioSide(widthInput);
		if (width == null) return { error: '请输入有效的宽度。', side: 'width' };
		const height = parseCustomRatioSide(heightInput);
		if (height == null) return { error: '请输入有效的高度。', side: 'height' };
		const aspect = width / height;
		if (aspect < CUSTOM_RATIO_MIN || aspect > CUSTOM_RATIO_MAX) {
			return { error: '请使用 1:4 到 4:1 之间的比例。', side: 'width' };
		}
		return { width, height, aspect, label: width + ':' + height };
	}

	function getCustomExportFrame(ratio, resolution = '1080p') {
		const quality = /^(1080|1440|2160)p?$/.exec(String(resolution));
		const shortEdge = quality ? Number(quality[1]) : 1080;
		const maxAxis = 4096, maxPixels = 3840 * 2160;
		const aspect = ratio.aspect;
		const heightLimit = Math.min(maxAxis, maxAxis / aspect, Math.sqrt(maxPixels / aspect),
			shortEdge / Math.min(1, aspect));
		const widthUnits = Math.round(ratio.width * 1000), heightUnits = Math.round(ratio.height * 1000);
		let a = widthUnits, b = heightUnits;
		while (b) [a, b] = [b, a % b];
		// 常规视频编码要求宽、高都是偶数。
		const evenWidth = 2 * (widthUnits / a), evenHeight = 2 * (heightUnits / a);
		const multiples = Math.floor(heightLimit / evenHeight + 1e-9);
		let width, height;
		if (multiples >= 1) {
			width = evenWidth * multiples;
			height = evenHeight * multiples;
		} else {
			height = Math.max(2, 2 * Math.floor(heightLimit / 2));
			width = Math.max(2, 2 * Math.min(Math.round(height * aspect / 2),
				Math.floor(maxAxis / 2), Math.floor(maxPixels / (2 * height))));
		}
		return {
			width, height, ratioLabel: ratio.label,
			displayAspect: aspect, renderAspect: width / height,
			exactAspect: width * heightUnits === height * widthUnits,
			pcMode: false
		};
	}

	function isPlayableNoteType(type) {
		return type === 0 || type === 1 || type === 2;
	}

	function getInitialRatio(markupRatio, ratioSource) {
		// 兼容 RizWiki 标记中写入的旧默认值 "9:16"。
		// 模板或编辑者可以显式标记确实需要固定为 9:16 的实例。
		if (markupRatio === '9:16' && ratioSource !== 'explicit') return 'auto';
		return RATIO_PRESETS.includes(markupRatio) ? markupRatio : 'auto';
	}

	// ============================================================
	// 5. RizPlayer 类
	// 播放器主体
	// ============================================================

	const FULLSCREEN_MODE_PREF = 'rizplayer-fullscreen-mode';
	const FULLSCREEN_MODE_CHANGE = 'rizplayer:fullscreen-mode';
	const FULLSCREEN_MODE_HISTORY = 'rizplayerWebFullscreen';
	let fullscreenMode, webFullscreenPlayer = null, webFullscreenBackPending = false, webFullscreenSequence = 0;

	// Steam PC Chart.get_ChartDelay (VA 0x1803D0350)：仅读取 chartDelayMs / 1000；APK 2.8.0 LevelControl.Start 忽略旧版 chart.offset。
	function getChartDelaySeconds(chart) {
		const ms = chart?.chartDelayMs;
		if (ms === undefined || ms === null || ms === '') return 0;
		const value = Number(ms);
		return Number.isFinite(value) ? value / 1000 : 0;
	}

	const WATCH_PREF = 'rizplayer-watch-display';
	const NATIVE_PRE_ROLL_SECONDS = 3.0;
	const WATCH_INTRO_REVEAL = 2.5, WATCH_INTRO_SLIDE = 2.5, WATCH_OUTRO = 1.7;
	const WATCH_INTRO = WATCH_INTRO_REVEAL + WATCH_INTRO_SLIDE;
	const WATCH_POST_INTRO_PRE_ROLL = Math.max(0, NATIVE_PRE_ROLL_SECONDS - WATCH_INTRO_SLIDE);
	const watchIntroSceneTime = elapsed => -NATIVE_PRE_ROLL_SECONDS + Math.max(0, Math.min(WATCH_INTRO_SLIDE, (Number(elapsed) || 0) - WATCH_INTRO_REVEAL));
	const watchOutroAudioGate = duration => Math.fround(Math.fround(duration) - Math.fround(.1));
	const watchJudgeFloat = new Float32Array(1), watchJudgeBits = new Uint32Array(watchJudgeFloat.buffer);
	const watchJudgeWindows = { EZ: [.14, .18], HD: [.115, .145], fallback: [.09, .11] };

	function firstWatchTimePastJudgeThreshold(threshold) {
		// 将严格的单精度比较转换成可供预览和导出共用的秒数下界。
		watchJudgeFloat[0] = threshold;
		if (threshold === 0) watchJudgeBits[0] = 1;
		else watchJudgeBits[0] += threshold > 0 ? 1 : -1;
		const midpoint = (threshold + watchJudgeFloat[0]) / 2;
		// 中点若按「舍入到偶数」仍落在阈值，取相邻的下一个双精度值。
		return Math.fround(midpoint) > threshold ? midpoint :
			midpoint + 2 ** (Math.floor(Math.log2(Math.abs(midpoint))) - 52);
	}
	function watchJudgeRealTime(tick, bpmShifts, baseBPM) {
		// 谱面值与结果为单精度，换算过程用双精度。
		const f = Math.fround, t = f(tick), bpm = f(baseBPM);
		if (!bpmShifts?.length) return f(t * 60 / bpm);
		let lo = 1, hi = bpmShifts.length;
		while (lo < hi) {
			const i = (lo + hi) >>> 1;
			if (f(bpmShifts[i].time) <= t) lo = i + 1;
			else hi = i;
		}
		const key = bpmShifts[lo - 1];
		return f((t - f(key.time)) / f(key.value) / bpm * 60 + f(key.floorPosition));
	}

	// 对齐官方 Steam PC LevelControl.Start (VA 0x1803D4720)：
	// 预处理 challengeTimes：start < 0 钳位为 0；(end - start) < 1e-4f 置为 float.MaxValue（Infinity）禁用。
	const _normalizedChallengeTimesCache = new WeakMap();
	const NATIVE_CHALLENGE_MIN_DURATION = nativeF32(1e-4);

	function getNormalizedChallengeTimes(chart) {
		const raw = chart?.challengeTimes;
		if (!Array.isArray(raw) || raw.length === 0) return [];
		const cached = _normalizedChallengeTimesCache.get(raw);
		if (cached && cached.len === raw.length) return cached.list;
		const list = new Array(raw.length);
		for (let i = 0; i < raw.length; i++) {
			const c = raw[i];
			let start = nativeF32(Number(c?.start));
			let end = nativeF32(Number(c?.end));
			let disabled = false;
			if (!Number.isFinite(start) || !Number.isFinite(end)) {
				start = Infinity;
				end = Infinity;
				disabled = true;
			} else {
				if (start < 0) start = 0;
				if (nativeF32(end - start) < NATIVE_CHALLENGE_MIN_DURATION) {
					start = Infinity;
					end = Infinity;
					disabled = true;
				}
			}
			list[i] = { start, end, disabled, transTime: c?.transTime };
		}
		_normalizedChallengeTimesCache.set(raw, { len: raw.length, list });
		return list;
	}

	// 对齐官方 InLevel.Chart.Mirror (VA 0x1803CFC40)：
	// 仅对 LinePoint.xPosition、CanvasMove.xPositionKeyPoints[].value、CameraMove.xPositionKeyPoints[].value 取反。
	const _chartMirrorState = new WeakMap();

	function applyChartMirror(chart, wantMirror) {
		if (!chart) return false;
		const target = Boolean(wantMirror);
		const current = Boolean(_chartMirrorState.get(chart));
		if (current === target) return false;
		if (Array.isArray(chart.lines)) {
			for (let i = 0; i < chart.lines.length; i++) {
				const pts = chart.lines[i]?.linePoints;
				if (!Array.isArray(pts)) continue;
				for (let j = 0; j < pts.length; j++) {
					const p = pts[j];
					if (p && Number.isFinite(p.xPosition)) p.xPosition = -p.xPosition;
				}
			}
		}
		if (Array.isArray(chart.canvasMoves)) {
			for (let i = 0; i < chart.canvasMoves.length; i++) {
				const xk = chart.canvasMoves[i]?.xPositionKeyPoints;
				if (!Array.isArray(xk)) continue;
				for (let j = 0; j < xk.length; j++) {
					const kp = xk[j];
					if (kp && Number.isFinite(kp.value)) kp.value = -kp.value;
				}
			}
		}
		const camX = chart.cameraMove?.xPositionKeyPoints;
		if (Array.isArray(camX)) {
			for (let i = 0; i < camX.length; i++) {
				const kp = camX[i];
				if (kp && Number.isFinite(kp.value)) kp.value = -kp.value;
			}
		}
		_chartMirrorState.set(chart, target);
		return true;
	}

	function watchHoldJudgeProfile(chart, base) {
		const [ordinary, challenge] = (watchJudgeWindows[base] || watchJudgeWindows.fallback).map(nativeF32);
		const intervals = [];
		const normalized = getNormalizedChallengeTimes(chart);
		for (let i = 0; i < normalized.length; i++) {
			const c = normalized[i];
			if (!c.disabled) intervals.push([c.start, c.end]);
		}
		return { ordinary, challenge, intervals };
	}

	function watchShortHoldThreshold(chart, profile, head, tail) {
		const { ordinary, challenge, intervals } = profile;
		const f = nativeF32;
		const headTime = watchJudgeRealTime(head, chart.bpmShifts, chart.bPM);
		const tailTime = watchJudgeRealTime(tail, chart.bpmShifts, chart.bPM);
		if (!Number.isFinite(headTime) || !Number.isFinite(tailTime) || f(headTime + challenge) < tailTime) return -Infinity;
		const headTick = f(head);
		// 挑战区间按 Hold 头部的 (起点, 终点] 判定。
		const threshold = f(headTime + (intervals.some(([start, end]) =>
			headTick > start && headTick <= end) ? challenge : ordinary));
		return threshold >= tailTime && Number.isFinite(threshold) ? threshold : -Infinity;
	}

	// 对齐原版 ProgressControl::Update (0x1D022BC–0x1D02314): elapsed <= 1.5 时为 (2.5 - elapsed) * 0.5 / 2.5，> 1.5 归 0
	const watchOutroMusicGain = elapsed => elapsed <= 1.5 ? (2.5 - Math.max(0, elapsed)) * 0.5 / 2.5 : 0;
	const WATCH_HUD_REVEAL_DURATION = 1, WATCH_HUD_REVEAL_LEAD = .2;
	const WATCH_CIRCLE_URL = '/extensions/RizPlayer/resources/textures/WatchCircle-apk280.png?v=7793704f';
	const WATCH_AUTOGRAPH_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAALY0lEQVR4nO2de4wV1R3HP1wXcYGWh/gAFl0M5aVLH4CSdGlTi7tYqlazNA38wR/+0ZCmSf2vNm3SJrRig9W+sv2Hpo9oYkEbqNSyamnqtgFdRNx0eVR5lYeWdwXZjbTbP74ze+fO3tfcOzPn3L3nk9zM3tl7Z353fr8558w5v/M9owYHBxmBfARoAW4BbgdmAdOBycBEYCzQ4H0O4H3gKvABcB44B5wA3gaOAr3e60paPyAtRo2AAJgBtCKHtwJ3AJMSOtdpYD/QjQKiG/hXQudKhVoMgPHI0Su87SeMWgNvokDY5m0vGbUmIrUSAA1AG9ABPICKchs5B2wFNgNdwIdmzSmN7QEwG3gYWAU0GbYlKqeAjcBvgYOGbSmIrQGwDFgLPGTakJh4HugEXjZtSBjbAqAdWAcsMm1IQvQA3wa2mzbEx5YAaAceAz5p2pCU2AM8igWBYDoAbgN+Diw3aYRB/gh8DThiyoCMqRMDPwTeoX6dD/AF4DCw3pQBJkqAe4EngTlpn9hy9gGPkHK1kGYJ0Ag8gYo95/zhzAP+BGwArkvrpGmVAPOAp6mfRl617AZWAweSPlEaJcCXgbdwzo/CQnTNOpI+UdIB8BTwLOrKdUTjWmAT8KMkT5JUFdCIivwHkzh4HfIcqhIG4j5wEgFwI/ACsDjuA9c5u4AvAmfiPGjcAdAEvIIGcRzxsx+Nk5yI64BxBkAT8CrQHNcBHXk5DCwlpiCIqxHonJ8eM9G1nh7HweIIgCnASzjnp8lMNLQ8pdoDVRsAjajBN7daQxyRmYuufWM1B6k2AJ4G7qryGI7KuQv5oGKqCYCncM/5NvAg8kVFVPoUsBL4XaUndSRCB+owikQlATAX9VOPjvpFR6IMAAuImIAatQrwu3id8+1jDPJNpKHkqAGwDvhUxO840mMR8lHZRKkClgMvRrXIYYR2NDGlJFECYB/ueb9W6EOTYktSbhXwOM75tcR8lGZfknJKgJnAoWotchihGU1vL0g5JcBPYzHFYYKflPpAqRKgHWWqOmqXNjRYl5dSAfAGLpmz1tlNkbmWxaqAdpzzRwILgXsK/bNYCfA6I3eWbr3xGgVGbQsFwDKK1BsG6EJtkW6k03PRrDkFmQDcgKRrlqP61xY+D/w5vLNQvv7aZG0pm37gr2Sd/zZS8bKV8wwPzqVUmbQRE2vJEwD5SoDZpDAlqQz6keN/gKqjWmQx0gFYjh1B8DF0Ew2RrwRYk44tRTmJ1DSeoLTzTY9MFhOCeh3N7LkGtaempWJRYdYA3wnuCJcAo5Hu3U0pGpWPrcAOcjNdRqO6dQESgPSxQuLE4xgK3F4kPunzDeBzwP0GbApyCukq/tffES4B2jDvfJDzewLvfeevpTYC4BnUZvGDwP8tpgNgKgrEIbGqcAAkPhu1THrIbYf4zl9pxpyymUt2VtRF4O/e3za0qXxWEwiAYEfQeMxHqE8fetzzmYru/Foggxp/zYF9p9Fwug08EHwTDIBW7FXgbKK2hCJttncSkukBcgNgRfq2OAwx5OtwCeCoD4Z87QdAM+ZVt4OEW/ajqAHh5QAfIpuD/M+EIQX4ON6TlB8A7u6vP1ohGwAtBg1xmKEFXAlQz+SUAPMMGuIww1xQADSR3Bo7DnuZAkzN4Or/eqbFBUB905JBun6O+uTGDE7cqZ5pzqCVNB31ycQMcLNpKxzGuDkDXG/aCocxJmawI1vVYYYJGZSx6qhTMigVzFGfjDe5bFwxwvkAVzG7xF1UMsjmIOH8ACvIkJu/7qgvLmWwK1PFkTIZ4IppI/IwIfT+uPeqFfLZG/5NNnAxA5w1bUUe7kDiVD570BTx2BdNSoABZOuewL5m7My5ON8AvEuZmnIpssTbHva2x4BO7+87sTfn/jgSY+hENvvMJ/ubbOLdBuCCaSvy4AsrbPO2/UgEuRNNGQ8GQLi1nTbB6XXHUdCGBZuXYJdYhM+FBgwuXV6EO73tTrQKWb/3/iAR1bANcx1wN3K+jQtrHGkA/m3aigIsBL6HVLB3Is2AWmIauvO/hb0C26dHDQ4O3otW9LaVvSgAuqiNQPAd3+ZtF2BpJxDQPmpwcLAJiULYzFlUv+5E1cF/Av8zfXGDvZYfRcX+EtROsX2kdZqvEHIOlxlcb5wBbvBbsH3Apw0aUw6Xva3pO74UYftsHW7vg+wjTDf2BsBl9OjnaxbbPknUX7JlDpJjacHOIfduyAZAr0FDivEBcvzP8AzG/HN/ufhye9/FzrS7XsgOsXYX+aBJrpAViaw1DiKxq9OlPmiIbsgGwFFy+65t4Vokbng7GrU0cfdnQq8oTMbONsBevMGqYDdmN/apg48FVnl/P+Nt8zUC32F4XsM4JIJQrZCkX6efJH8fxHhyZ1f5j4VzkOhWLKt8x8xQiRoMgG3A19O3pSjXoOfpVWQvcn/oM12omA0GwDikg7OK6kuN4HP+DuCXeWxoIau7459vjvcqpMdsEn+MZVgJcBY7Oy8KqW4dADaT2zEEcsY3kWPidMAiNNizg/xBMHPYN+zjPIHl/4J12mUk0VorvIfWxHmR3Lt/DvAVVJ3Fffc1IcHKxYF9l4DfoLWVaiFfYUvwTbhRszlFQ6pls/cKysdPQg5KalXzBuA+VLcHJ9X2o2K1EzszrILkLDcfDoAudGfZzg7k/OBI5iRU9Kehd3g/w1VV/XyFnuEft4ZT6NoNEQ6Aq8DG1MypjPeQ8/8S2t+CGn2zUrBhNgqApaH9x4BfAG+mYEMlbCSgFA75n2t/lYoplfE+su/lwL6x3msZAQnUFGgDvork13360eOqjX0qkMe3+QLgn8BziZtSGQNoECOccbuK9Je5GQN8FqltzQj9rxf7GoSbUH9JDoV6tjoL7DdNI0qwDD4StiDnTzFgj/9UEJTZuwk7ZXfy+rRQALyCnev0NKJkiyWo2J+NGn23FPtSwrQih8/wXq2ePWMM2hRmF6HGn0+xdQPbgO1JWeRIlXvIbTcNUWrp2N3Ym9DoKI8ecjuucig1uvVovLY4DFDUh6UCoAt4IT5bHCmzhQJFv0+pKgA0r+1wqQ85rORWcqeoDaOcBIcjwONxWONIlcco4XworwTw6cPOGa6O4fwDzbAuSZQUp0cqs8VhgLJ9FSUAtqO1fB12swF4qdwPR6kCQPlxf8P1DdhKD+qJLHscImoAgFaaeAvzq3Y7chlAE1EjTZ+vRHptP1p/1mEXq6lAO6FS7b1NwI8r/K4jfr5PhUP4lVQBQZ4nufw7R3lsJbQgdBSqDYBGNMxoo/xJPbATjfRdqvQA1QYAKBHjVbxlyBypsQ/lJFYl8xeH/u4ZlI/nxgvS4xC65lVrPMYlwHwCRaMLguQ5hK51LFpJcSpw+0FwIMZjOnLxi/3YhLLilmD3g+C1mI/rUIMvVudDMhr8p4HPYG9qeS2yhZjq/DBJLcIwAHQATyZ0/HpiHfAlsiJZsRLHY2ApVqIJiW7sIBoDqHs30ZI0jWVYNqFBijdSONdIoQdds8Sr0bTW4dmPZOhcPkFpNqAh3VREsdOoAsK0obbB/LRPbDl9KJOnK82TmliJqwupfq03cG5bWY+uSarOBzMlQJBbkbTKfSaNMMjv0V1/1JQBptfiO4qEFtqpr0ZiDxrFewiDzgfzAeDThRaIaGdk9yLuQo5fTIkZO2lhugooxN1o3n2HaUNiYhOan593irZJbA0An1nAGuBhYKphW6JyEmny/Jo8yhy2YHsA+GTQ42MH6ha1UcwSJFn3B9TzuQP7pe1rJgCCjEMdJSu8rWl9471II7CbgAJnrVCLARDmenIXabqN5PSCzqB5d91ICKobDYHXLCMhAPIxFen2tCBFz+neazISlBzvfW6it73gbS+hYvwccuwJJEbZ671OJW55yvwfYstvXUahpyIAAAAASUVORK5CYII=';
	const watchInOutSine = p => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, p)))) / 2;

	// Paste inside the RizPlayer IIFE. Only explicit loadWatchMetadata() calls cause network reads.
	const watchMetadataRequests = new Map();
	const watchAuthorLabel = /^(?:音乐作者|音樂作者)[:：]?$/;
	const watchDesignerLabel = /^(?:关卡设计|關卡設計)[:：]?$/;
	const watchIllustratorLabel = /^\s*(?:插画设计|插畫設計)\s*[:：]?\s*/;
	const watchTitleKey = value => String(value ?? '').normalize('NFKC').replace(/[_\s]+/g, ' ').trim().toLowerCase();
	const watchText = value => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 240);
	const watchNodeText = element => watchText(element?.textContent);

	function watchChartCreditKey(label) {
		const match = /^(?:(mr|cn)[_ -]?)?([a-z]{2,})(?=[ +.\d]|$)/i.exec(watchText(label));
		return match ? (match[1] ? match[1].toLowerCase() + '_' : '') + match[2].toUpperCase() : '';
	}

	function watchSafeUrl(value, base) {
		if (!value || !base) return '';
		try {
			const url = new URL(value, base);
			return url.protocol === 'https:' && !url.username && !url.password &&
				(url.origin === new URL(base).origin || url.origin === 'https://rizwiki.guguwo.top')
				? url.href : '';
		} catch (_) {
			return '';
		}
	}

	function watchCoverFile(anchor, base) {
		try {
			const url = new URL(anchor?.getAttribute('href') || '', base);
			if (url.origin !== new URL(base).origin) return '';
			const path = decodeURIComponent(url.pathname);
			const title = url.searchParams.get('title') || path.split('/').at(-1);
			return /^File:Illustration\.[^/]{1,200}\.(?:png|jpe?g|webp|gif|avif)$/i.test(title) ? title : '';
		} catch (_) {
			return '';
		}
	}

	function readWatchMetadata(container, options = {}) {
		const doc = container?.ownerDocument;
		const root = options.root || container?.closest?.('.mw-parser-output') || doc;
		const cfg = (options.mw || doc?.defaultView?.mw)?.config;
		const base = options.base || doc?.location?.href || '';
		const title = watchText(container?.dataset?.song);
		const pageTitle = options.pageTitle || cfg?.get('wgTitle');
		const platform = options.platform === 'pc' ? 'pc' : 'pe';
		const pageMatch = title && watchTitleKey(title) === watchTitleKey(pageTitle);
		const result = { title, artist: '', illustrator: '', coverUrl: '', coverFile: '', chartDesigners: {},
			copyright: watchText(container?.dataset?.watchCopyright) || '©2026 Pigeon Games' };
		if (!title || !root?.querySelectorAll) return result;

		const owned = (table, selector) => Array.from(table.querySelectorAll(selector))
			.filter(node => node.closest('table.infobox') === table);
		const outer = Array.from(root.querySelectorAll('table.infobox'))
			.filter(table => !table.parentElement?.closest('table.infobox'));
		const candidates = outer.filter(table => owned(table, '.infobox-label')
			.some(cell => watchAuthorLabel.test(watchNodeText(cell))));
		const matching = candidates.filter(table =>
			owned(table, 'caption, .infobox-title, th[colspan="2"]').some(node =>
				watchTitleKey(watchNodeText(node)) === watchTitleKey(title)));
		let table;
		if (matching.length === 1) table = matching[0];
		else if (matching.length === 0 && pageMatch && candidates.length === 1) table = candidates[0];
		if (!table) return result;

		const valueFor = cell => {
			if (!cell) return '';
			const target = cell.querySelector('.val-' + platform);
			return target ? watchNodeText(target) :
				cell.querySelector('.val-pe, .val-pc') ? '' : watchNodeText(cell);
		};
		const author = owned(table, '.infobox-label').find(node => watchAuthorLabel.test(watchNodeText(node)));
		if (author) result.artist = valueFor(author.parentElement.querySelector('.infobox-data'));

		const caption = owned(table, '.infobox-caption').find(node => watchIllustratorLabel.test(watchNodeText(node)));
		if (caption) {
			result.illustrator = valueFor(caption).replace(watchIllustratorLabel, '');
			const sameCoverRow = caption.closest('tr');
			const links = Array.from(sameCoverRow?.querySelectorAll('a.mw-file-description[href]') || []);
			const figures = links.map(anchor => ({
				anchor, file: watchCoverFile(anchor, base), image: anchor.querySelector('img.mw-file-element'),
				platform: anchor.closest('.val-pe, .val-pc')
			})).filter(item => item.file);
			const selected = figures.find(item => item.platform?.classList.contains('val-' + platform)) ||
				figures.find(item => !item.platform) ||
				(figures[0] && figures.every(item => item.file === figures[0].file) ? figures[0] : null);
			if (selected) {
				result.coverFile = selected.file;
				result.coverUrl = watchSafeUrl(selected.image?.currentSrc || selected.image?.getAttribute('src'), base);
			}
		}

		let chartSection = false;
		for (const row of owned(table, 'tr')) {
			const header = row.querySelector('.infobox-header');
			if (row.classList.contains('infobox-header') || header) {
				chartSection = watchDesignerLabel.test(watchNodeText(header || row.querySelector('th')));
				continue;
			}
			if (!chartSection) continue;
			const label = row.querySelector('.infobox-label');
			const relevantLabel = label?.querySelector('.diff-' + platform) ||
				(!label?.querySelector('.diff-pe, .diff-pc') ? label : null);
			const key = watchChartCreditKey(watchNodeText(relevantLabel));
			const credit = valueFor(row.querySelector('.infobox-data'));
			if (key && credit) {
				if (result.chartDesigners[key] && result.chartDesigners[key] !== credit) result.chartDesigners[key] = '';
				else if (!(key in result.chartDesigners)) result.chartDesigners[key] = credit;
			}
		}

		return result;
	}

	const watchArtworkByDocument = new WeakMap();

	function watchPreloadArtwork(doc, url) {
		if (!doc || !url) return null;
		let cache = watchArtworkByDocument.get(doc);
		if (!cache) {
			cache = new Map();
			watchArtworkByDocument.set(doc, cache);
		}
		const prior = cache.get(url);
		if (prior && (prior.state !== 'error' || Date.now() - prior.failedAt < 12000)) return prior;
		if (cache.size >= 24) cache.delete(cache.keys().next().value);
		const image = doc.createElement('img');
		const entry = { url, image, state: 'pending', failedAt: 0 };
		cache.set(url, entry);
		entry.promise = new Promise(resolve => {
			const settle = ok => {
				if (entry.state !== 'pending') return;
				image.onload = image.onerror = null;
				entry.state = ok ? 'ready' : 'error';
				if (!ok) entry.failedAt = Date.now();
				resolve(ok);
			};
			image.decoding = 'async';
			image.fetchPriority = 'high';
			image.onerror = () => settle(false);
			image.onload = () => {
				if (typeof image.decode === 'function') image.decode().then(() => settle(true), () => settle(image.naturalWidth > 0));
				else settle(true);
			};
			image.src = url;
		});
		return entry;
	}

	function watchFetchJson(url, fetcher, key) {
		const now = Date.now(), cached = watchMetadataRequests.get(key);
		if (cached && cached.until > now) return cached.promise;
		if (watchMetadataRequests.size >= 24) watchMetadataRequests.delete(watchMetadataRequests.keys().next().value);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 4500);
		const entry = { until: now + 120000, promise: null };
		entry.promise = Promise.resolve().then(() => fetcher(url.href, {
			signal: controller.signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error'
		})).then(response => {
			if (!response.ok) return null;
			return response.json();
		}).catch(() => null).then(value => {
			if (!value || value.error) {
				entry.until = Date.now() + 12000;
				return null;
			}
			return value;
		}).finally(() => clearTimeout(timer));
		watchMetadataRequests.set(key, entry);
		return entry.promise;
	}

	async function loadWatchMetadata(container, options = {}) {
		const local = readWatchMetadata(container, options);
		if (options.artistOnly && local.artist) return local;
		const doc = container?.ownerDocument, win = doc?.defaultView;
		const cfg = (options.mw || win?.mw)?.config;
		const base = options.base || doc?.location?.href || '';
		const pageTitle = cfg?.get('wgTitle');
		const articleId = Number(cfg?.get('wgArticleId'));
		const fetcher = options.fetch || win?.fetch?.bind(win);
		if (!fetcher || !doc?.createElement || !base || !local.title ||
			watchTitleKey(local.title) !== watchTitleKey(pageTitle) ||
			!Number.isSafeInteger(articleId) || articleId <= 0 || Number(cfg?.get('wgNamespaceNumber')) !== 0) return local;
		try {
			const mw = options.mw || win.mw;
			const api = new URL(mw?.util?.wikiScript?.('api') || '/api.php', base);
			if (api.origin !== new URL(base).origin || api.protocol !== 'https:') return local;

			let merged = local;
			if (!local.artist || !local.illustrator || !local.coverFile ||
				!Object.values(local.chartDesigners).some(Boolean)) {
				const parsedUrl = new URL(api);
				parsedUrl.search = new URLSearchParams({
					action: 'parse', pageid: String(articleId), prop: 'text|revid', format: 'json', formatversion: '2'
				});
				const variant = cfg?.get('wgUserVariant');
				if (typeof variant === 'string' && /^[a-z-]{2,12}$/i.test(variant)) parsedUrl.searchParams.set('variant', variant);
				const parsed = (await watchFetchJson(parsedUrl, fetcher, parsedUrl.href))?.parse;
				if (parsed?.pageid === articleId && watchTitleKey(parsed.title) === watchTitleKey(local.title) &&
					typeof parsed.text === 'string') {
					const fragment = doc.createElement('template');
					fragment.innerHTML = parsed.text;
					const remote = readWatchMetadata(container, {
						...options, root: fragment.content, base, pageTitle: parsed.title
					});
					const sameCover = !local.coverFile || remote.coverFile === local.coverFile;
					merged = { ...local, artist: local.artist || remote.artist,
						illustrator: local.illustrator || remote.illustrator,
						coverFile: local.coverFile || remote.coverFile,
						coverUrl: local.coverUrl || (sameCover ? remote.coverUrl : ''),
						chartDesigners: { ...remote.chartDesigners, ...local.chartDesigners } };
				}
			}
			if (!options.artistOnly && merged.coverFile && !merged.coverUrl) {
				const imageUrl = new URL(api);
				imageUrl.search = new URLSearchParams({ action: 'query', titles: merged.coverFile,
					prop: 'imageinfo', iiprop: 'url', iiurlwidth: '600', format: 'json', formatversion: '2' });
				const page = (await watchFetchJson(imageUrl, fetcher, imageUrl.href))?.query?.pages?.[0];
				if (watchTitleKey(page?.title) === watchTitleKey(merged.coverFile)) {
					const info = page?.imageinfo?.[0];
					merged.coverUrl = watchSafeUrl(info?.thumburl || info?.url, base);
				}
			}
			return merged;
		} catch (_) {
			return local;
		}
	}

	// Measure in design units so zoom, DPR and rounded CSS pixels cannot change the selected font size.
	const watchTypeMetrics = new WeakMap();
	const WATCH_HUD_FALLBACK_FONTS = '"Comfortaa", "Noto Sans SC", "Source Han Sans SC", sans-serif';
	const WATCH_HUD_FONTS = '"rizline", ' + WATCH_HUD_FALLBACK_FONTS;
	const portraitHudPainters = new WeakMap();

	function getPortraitWatchHudGeometry(w, h, s = w / h < .5625 ? w / 1080 : Math.sqrt(w * h / (1080 * 1920))) {
		return { s, bottom: Math.max(w > h ? 28 * s : 0, .218 * (.5*h - 480*s)),
			left: 66.3183*s, right: 60.7493*s, titleWidth: Math.min(w*.46, 491.3633*s),
			artistWidth: Math.min(w*.46, 341.23*s), copyrightWidth: Math.min(w*.33, 333.10168*s) };
	}

	function createPortraitWatchHudPainter(doc, ctx, w, h, metadata, fonts = WATCH_HUD_FONTS) {
		const g = getPortraitWatchHudGeometry(w, h);
		const titleSize = fitWatchTitle(doc, metadata.title, g.titleWidth / g.s, 3, false, fonts);
		ctx.save();
		ctx.textBaseline = 'alphabetic';
		if ('fontKerning' in ctx) ctx.fontKerning = 'none';
		const role = (text, x, y, size, width, align) => {
			const em = size * g.s;
			const font = '400 ' + em + 'px ' + fonts;
			ctx.font = font;
			const measure = ctx.measureText(text || 'M');
			const A = measure.fontBoundingBoxAscent, D = measure.fontBoundingBoxDescent;
			// Reproduce the single-em CSS line box, not the individual glyph's measured ink height.
			const shift = Number.isFinite(A) && Number.isFinite(D) ? (A - D - em)/2 : -.16*em;
			return {text,x,y:y+shift,font,width,align};
		};
		const y = h - g.bottom;
		const title = role(metadata.title, g.left, y, titleSize, g.titleWidth, 'left');
		const artist = role(metadata.artist, g.left, y-65*g.s, 24, g.artistWidth, 'left');
		const copyright = role(metadata.copyright, w-g.right, y, 24, g.copyrightWidth, 'right');
		ctx.restore();
		return (accent, alpha) => {
			if (!(alpha > 0)) return;
			const paint = (r, fill) => {
				if (!r.text || !(r.width > 0)) return;
				ctx.save();
				ctx.beginPath();
				ctx.rect(r.align === 'right' ? r.x-r.width : r.x, 0, r.width, h);
				ctx.clip();
				ctx.font = r.font;
				ctx.textBaseline = 'alphabetic';
				ctx.textAlign = r.align;
				if ('fontKerning' in ctx) ctx.fontKerning = 'none';
				ctx.fillStyle = fill;
				ctx.globalAlpha = alpha;
				ctx.fillText(r.text, r.x, r.y);
				ctx.restore();
			};
			paint(artist, accent);
			paint(title, accent);
			paint(copyright, 'rgba(0,0,0,.2980392)');
		};
	}
	function fitWatchTitle(doc, text, width, minSize, centered = false, fonts = WATCH_HUD_FONTS, maxSize = 53) {
		if (!text || !(width > 0)) return maxSize;
		let ctx = watchTypeMetrics.get(doc);
		if (!ctx) {
			ctx = doc.createElement('canvas').getContext('2d');
			if (!ctx) return maxSize;
			watchTypeMetrics.set(doc, ctx);
		}
		ctx.font = '1000px ' + fonts;
		ctx.textAlign = 'left';
		ctx.fontKerning = 'none';
		const m = ctx.measureText(text);
		const right = Number.isFinite(m.actualBoundingBoxRight) && m.actualBoundingBoxRight > 0
			? m.actualBoundingBoxRight : m.width;
		const left = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : 0;
		const extent = centered ? 2 * Math.max(m.width / 2 + left, right - m.width / 2) : right;
		if (!(extent > 0)) return maxSize;
		return Math.max(minSize, Math.min(maxSize, Math.floor(width * 1000 / extent)));
	}

	const watchClamp = x => Math.min(1, Math.max(0, x));
	const watchBezierPoint = (t, a, b) => 3 * (1 - t) * t * ((1 - t) * a + t * b) + t * t * t;
	function watchBezier(x, ax, ay, bx, by) {
		let lo = 0, hi = 1;
		for (let i = 0; i < 15; i += 1) {
			const m = (lo + hi) / 2;
			if (watchBezierPoint(m, ax, bx) > x) hi = m;
			else lo = m;
		}
		return x <= 0 ? 0 : x >= 1 ? 1 : watchBezierPoint((lo + hi) / 2, ay, by);
	}

	function watchPhaseFrame(startup, elapsed, s, cy) {
		const seconds = Math.max(0, Number(elapsed) || 0);
		const revealTime = startup ? seconds : 0;
		const t = startup ? Math.max(0, seconds - WATCH_INTRO_REVEAL) : seconds;
		const fade = 1 - Math.pow(watchClamp((t - 1.3) / 1.2), 4);
		const approach = watchClamp(t / 1.7);
		const leave = watchBezier(watchClamp(((t - .8) / 1.7 - .0013771) / .9986229),
			.52957356, .00243309, .95873449, .01946477);
		const rise = startup ? 1920*s*leave : 0;
		const y = startup ? cy - rise :
			cy - 2000*s*(1 - watchBezier(approach, .105226964, .91727496, .151306748, 1));
		return { revealTime, fade, approach, rise, y };
	}

	// Android 2.8.0 watch display using the original Circle and CircleMask alpha.
	function makeWatchOverlay(container) {
		const ns = 'http://www.w3.org/2000/svg';
		const el = (tag, attrs = {}, parent) => {
			const n = container.ownerDocument.createElementNS(ns, tag);
			for (const [key, val] of Object.entries(attrs)) n.setAttribute(key, val);
			if (parent) parent.appendChild(n);
			return n;
		};
		ensureWatchShadowlessStyles(container.ownerDocument);
		const svg = el('svg', { 'aria-hidden': 'true', focusable: 'false', class: 'riz-watch-overlay' }, container);
		Object.assign(svg.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', zIndex: '3', pointerEvents: 'none', overflow: 'hidden', display: 'none' });
		const unique = 'riz-watch-mask-' + (++makeWatchOverlay.serial);
		const defs = el('defs', {}, svg);
		const positive = el('mask', { id: unique, maskUnits: 'objectBoundingBox', maskContentUnits: 'objectBoundingBox',
			x: 0, y: 0, width: 1, height: 1, 'mask-type': 'alpha' }, defs);
		const positiveImage = el('image', { x: 0, y: 0, width: 1, height: 1, preserveAspectRatio: 'none' }, positive);
		const positiveMask = 'url(#' + unique + ')';
		const intro = el('g', {}, svg);
		const sheet = el('rect', { fill: '#fff' }, intro);
		const badge = el('g', {}, intro);
		const disc = (diameter, attrs) => el('rect', { x: -diameter/2, y: -diameter/2,
			width: diameter, height: diameter, mask: positiveMask, ...attrs }, badge);
		const accent = disc(451.143, {});
		disc(453, { fill: '#fff', opacity: .85882354 });
		// Two native edge groups (426/428 units). Each mixes a white layer over the song color.
		const ring = (diameter, thickness) => {
			const style = { r: (diameter - thickness) / 2, fill: 'none', 'stroke-width': thickness };
			const base = el('circle', style, badge);
			el('circle', { ...style, stroke: '#fff', opacity: .85882354 }, badge);
			return base;
		};
		const innerRing = ring(426, 8);
		const outerRing = ring(428, 4);
		disc(412.4096, { fill: '#e7e7eb' });
		const art = el('image', { x: -206.2048, y: -206.2048, width: 412.4096, height: 412.4096,
			mask: positiveMask, preserveAspectRatio: 'xMidYMid slice' }, badge);
		const titleGroup = el('g', { class: 'riz-watch-card-text' }, intro);
		const credits = el('g', { class: 'riz-watch-card-text riz-watch-card-credits' }, intro);
		const nextLabel = el('text', { 'text-anchor': 'middle' }, titleGroup);
		const startTitle = el('text', { 'text-anchor': 'middle' }, titleGroup);
		startTitle.style.fontKerning = 'none';
		const startArtist = el('text', { 'text-anchor': 'middle' }, titleGroup);
		const watchPill = el('g', {}, titleGroup);
		const pill = el('rect', { rx: 35.5, width: 526, height: 71 }, watchPill);
		const pillLight = el('rect', { rx: 35.5, width: 526, height: 71, fill: '#fff', opacity: .6 }, watchPill);
		const autograph = el('image', { href: WATCH_AUTOGRAPH_URL }, watchPill);
		const watchLabel = el('text', { 'text-anchor': 'start' }, watchPill);
		const illustrator = el('text', {}, credits);
		const designer = el('text', {}, credits);
		function setImage(node, value) {
			if (value) node.setAttribute('href', value);
			else node.removeAttribute('href');
		}
		let lastCover = '', lastCircle = '', titleMetrics = '', introTitleSize = 53, introArtistSize = 32, pillInCredits = false;
		function paint(phase, t, metadata = {}, geometry = {}) {
			const startup = phase === 'intro';
			if (!startup && phase !== 'outro') {
				svg.style.display = 'none';
				return;
			}
			const { circleUrl = '' } = geometry;
			if (circleUrl !== lastCircle) {
				setImage(positiveImage, circleUrl);
				lastCircle = circleUrl;
			}
			const w = geometry.width || container.clientWidth, h = geometry.height || container.clientHeight;
			if (!(w > 0 && h > 0)) return;
			const wide = !!(geometry.pcMode && w > h);
			if (wide !== pillInCredits) {
				(wide ? credits : titleGroup).appendChild(watchPill);
				pillInCredits = wide;
			}
			const s = wide
				? (geometry.introScale || Math.sqrt(w * h / (1920 * 1080)))
				: (geometry.scale || (w / h < .5625 ? w / 1080 : Math.sqrt(w * h / (1080 * 1920))));
			const cx = w / 2, cy = h / 2;
			const color = metadata.accent || '#00c0ff';
			const { revealTime, fade, approach, rise, y } = watchPhaseFrame(startup, t, s, cy);
			svg.style.display = '';
			svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
			// The two native text states share one clock, without the selection scene's load wait.
			badge.setAttribute('transform', 'translate(' + cx + ' ' + y + ') scale(' + s + ')');
			sheet.setAttribute('width', w);
			sheet.setAttribute('height', h);
			sheet.setAttribute('opacity', startup ? fade : 2*approach-approach*approach);
			badge.style.display = circleUrl ? '' : 'none';
			accent.setAttribute('fill', color);
			innerRing.setAttribute('stroke', color);
			outerRing.setAttribute('stroke', color);
			const cover = metadata.coverUrl || '';
			if (cover !== lastCover) {
				setImage(art, cover);
				lastCover = cover;
			}
			credits.style.display = titleGroup.style.display = startup ? '' : 'none';
			if (startup) {
				const write = (n, text, x, y, size, alpha = 1) => {
					n.setAttribute('x', x);
					n.setAttribute('y', y);
					n.setAttribute('font-size', size*s);
					n.setAttribute('opacity', alpha);
					n.setAttribute('dominant-baseline', 'central');
					const value = String(text || '');
					if (n.textContent !== value) n.textContent = value;
				};
				titleGroup.setAttribute('transform', 'translate(0 ' + -rise + ')');
				const nextAlpha = watchInOutSine((revealTime - .6) / 1.2);
				const detailAlpha = watchInOutSine((revealTime - 1) / 1.2);
				// The two large center labels sit two design units above the browser's default central baseline.
				write(nextLabel, '接下来', cx, cy-328.39*s, 42, nextAlpha);
				const doc = container.ownerDocument;
				const fontKey = (metadata.title || '') + ':' + (metadata.artist || '') + '|' + (doc.fonts?.check('53px "rizline"') ?? true);
				if (fontKey !== titleMetrics) {
					titleMetrics = fontKey;
					introTitleSize = fitWatchTitle(doc, metadata.title, 700, 5, true);
					introArtistSize = fitWatchTitle(doc, metadata.artist, 550, 3, true, WATCH_HUD_FONTS, 32);
				}
				write(startTitle, metadata.title, cx, cy+(316.2998 - 2*introTitleSize/53)*s, introTitleSize, detailAlpha);
				write(startArtist, metadata.artist, cx, cy+378.9990*s, introArtistSize, detailAlpha);
				const ps = wide ? 0.9 * s : s;
				const px = wide ? w - 541.7 * s : cx - 263 * s;
				const py = wide ? h - 120.2 * s : cy + 455.5 * s;
				const pillTransform = 'translate(' + px + ' ' + py + ') scale(' + ps + ')';
				pill.setAttribute('transform', pillTransform);
				pillLight.setAttribute('transform', pillTransform);
				pill.setAttribute('fill', color);
				watchPill.setAttribute('opacity', detailAlpha * fade);
				autograph.setAttribute('x', px + 3 * ps);
				autograph.setAttribute('y', py + 3 * ps);
				autograph.setAttribute('width', 65 * ps);
				autograph.setAttribute('height', 65 * ps);
				write(watchLabel, '请观赏', px + 82 * ps, py + 35.5 * ps, wide ? 26 * 0.9 : 26);
				const author = metadata.designer || metadata.chartDesigner;
				write(illustrator, metadata.illustrator ? '插画设计：'+metadata.illustrator : '', 62*s, h-116.25*s, 24, detailAlpha * fade);
				write(designer, author ? '关卡设计：'+author : '', 62*s, h-73*s, 24, detailAlpha * fade);
			}
		}
		return { node: svg, paint, destroy: () => svg.remove() };
	}
	makeWatchOverlay.serial = 0;
	const _watchStyledDocs = new WeakSet();
	function ensureWatchShadowlessStyles(doc) {
		if (!doc || _watchStyledDocs.has(doc)) return;
		_watchStyledDocs.add(doc);
		const style = doc.createElement('style');
		style.setAttribute('data-riz-watch-shadowless', '1');
		style.textContent = [
			'.rizplayer-container .riz-watch-overlay, .rizplayer-container .riz-watch-hud { font-family: "rizline", "Comfortaa", "Noto Sans SC", "Source Han Sans SC", sans-serif; font-weight: 400; font-synthesis: none; font-kerning: none; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }',
			'.rizplayer-container .riz-watch-overlay text { font-family: inherit; font-weight: 400; font-kerning: none; }',
			'.rizplayer-container .riz-watch-overlay { z-index: 3; }',
			'.rizplayer-container[data-watch-active="1"] .rizplayer-overlay.hidden { opacity: 0 !important; transition: none !important; }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-controls-wrapper { background: none !important; }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-controls-wrapper .rizplayer-btn:not(.rizplayer-export-btn) { color: #757a84; }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-controls-wrapper .rizplayer-btn:not(.rizplayer-export-btn):hover { color: #9ea4b0; background: rgba(117, 122, 132, 0.14); }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-time { color: #757a84; }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-progress-slider { background: rgba(117, 122, 132, 0.36); }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-progress-slider::-webkit-slider-thumb { background: #646973; border: 1.5px solid #ffffff; box-sizing: border-box; }',
			'.rizplayer-container[data-watch-sheet="light"] .rizplayer-progress-slider::-moz-range-thumb { background: #646973; border: 1.5px solid #ffffff; box-sizing: border-box; }',
			'.rizplayer-preplay-settings:not(.playing, .paused, .locked) .rizplayer-controls-wrapper .rizplayer-btn:not(.rizplayer-drawer-btn) { visibility: hidden !important; transition: none !important; }',
			'.rizplayer-container[data-watch-sheet="light"].rizplayer-preplay-settings:not(.playing, .paused, .locked) .rizplayer-drawer-btn { color: #757a84; }',
			'.rizplayer-container[data-watch-end-card="1"] .rizplayer-overlay { background: transparent !important; }',
			'.rizplayer-container[data-watch-end-card="1"] .rizplayer-play-btn { background: rgba(56, 60, 68, 0.44); border-color: rgba(255, 255, 255, 0.55); }',
			'.rizplayer-container[data-watch-end-card="1"] .rizplayer-play-btn:hover { background: rgba(56, 60, 68, 0.58); }'
		].join(' ');
		(doc.head || doc.documentElement)?.appendChild(style);
	}

	// Native-style credits HUD. Uses existing site fonts or platform CJK fallback.
	function makeWatchHud(container) {
		const add = (name, parent) => {
			const n = container.ownerDocument.createElement('div');
			n.className = name;
			parent.appendChild(n);
			return n;
		};
		const node = add('riz-watch-hud', container);
		node.setAttribute('aria-hidden', 'true');
		const left = add('riz-watch-hud-left', node);
		const artist = add('riz-watch-hud-artist', left);
		const title = add('riz-watch-hud-title', left);
		const copyright = add('riz-watch-hud-copyright', node);
		Object.assign(node.style, { position: 'absolute', display: 'none', inset: '0', overflow: 'hidden', pointerEvents: 'none' });
		Object.assign(left.style, { position: 'absolute', width: '46%', textAlign: 'left' });
		for (const n of [artist, title, copyright]) {
			// Extend the clipping box below the baseline without shifting the text or widening it.
			Object.assign(n.style, { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
				paddingBottom: '.25em', marginBottom: '-.25em' });
		}
		Object.assign(artist.style, { position: 'absolute', left: 0, width: '100%' });
		Object.assign(title.style, { position: 'absolute', left: 0, bottom: 0, width: '100%',
			fontKerning: 'none', textOverflow: 'clip' });
		Object.assign(copyright.style, { position: 'absolute', width: '33%', color: 'rgba(0,0,0,.2980392)', textAlign: 'right' });
		let last = null, lastColor = '', lastOpacity = '', shown = false;
		let fontReady = false, fontCheckAt = -Infinity;
		const docFonts = container.ownerDocument?.fonts;
		if (!docFonts) fontReady = true;
		else {
			docFonts.ready?.then?.(() => { fontCheckAt = -Infinity; });
			docFonts.addEventListener?.('loadingdone', () => { fontCheckAt = -Infinity; });
		}
		function paint(show, elapsed, meta = {}, geometry = {}) {
			if (!show) {
				if (shown) { node.style.display = 'none'; shown = false; }
				return;
			}
			const w = geometry.width || container.clientWidth, h = geometry.height || container.clientHeight;
			if (!(w > 0 && h > 0)) return;
			const s = geometry.scale || (w / h < .5625 ? w / 1080 : Math.sqrt(w * h / (1080 * 1920)));
			const p = elapsed === undefined ? 1 : Math.min(1, Math.max(0, (Number(elapsed) || 0) / WATCH_HUD_REVEAL_DURATION));
			if (!shown) { node.style.display = ''; shown = true; }
			const op = p >= 1 ? '1' : String(watchInOutSine(p));
			if (op !== lastOpacity) { node.style.opacity = op; lastOpacity = op; }
			const color = meta.hudColor || '#fff';
			if (color !== lastColor) {
				left.style.color = color;
				lastColor = color;
			}
			const sideWidth = geometry.pcSideWidth || 0;
			const clip = geometry.hudClip;
			const nativeHud = getPortraitWatchHudGeometry(w, h, s);
			const leftInset = (sideWidth ? 62*s : nativeHud.left) + (clip?.left || 0);
			const rightInset = (sideWidth ? 62*s : nativeHud.right) + (clip?.right || 0);
			const baseline = (sideWidth ? 62*s : nativeHud.bottom) + (clip?.bottom || 0);
			const leftRoom = sideWidth ? Math.max(0, sideWidth - leftInset - 18*s) : w*.46;
			const rightRoom = sideWidth ? Math.max(0, sideWidth - rightInset - 18*s) : w*.33;
			if (!fontReady) {
				const nowMs = performance.now();
				if (nowMs - fontCheckAt > 250) {
					fontCheckAt = nowMs;
					fontReady = docFonts.check('53px "rizline"');
				}
			}
			const ready = fontReady;
			const data = [String(meta.title || ''), String(meta.artist || ''), String(meta.copyright || ''),
				w, h, s, ready, sideWidth, baseline, leftInset, rightInset];
			if (last && data.every((v, i) => v === last[i])) return;
			last = data;
			const maxTitleWidth = Math.min(leftRoom, 491.3633*s);
			left.style.left = leftInset + 'px';
			left.style.bottom = baseline + 'px';
			left.style.width = maxTitleWidth + 'px';
			// Unity aligns each line to its own lower anchor. Unit line-height keeps CSS leading
			// from lifting the ink above the corresponding Unity baseline.
			artist.style.bottom = 65*s + 'px';
			artist.style.fontSize = 24*s + 'px';
			artist.style.lineHeight = '1';
			artist.style.maxWidth = 341.2300*s + 'px';
			title.style.fontSize = fitWatchTitle(container.ownerDocument, data[0], maxTitleWidth/s, 3)*s + 'px';
			title.style.lineHeight = '1';
			copyright.style.fontSize = 24*s + 'px';
			copyright.style.lineHeight = '1';
			copyright.style.right = rightInset + 'px';
			copyright.style.bottom = baseline + 'px';
			copyright.style.width = Math.min(rightRoom,333.10168*s) + 'px';
			title.textContent = data[0];
			artist.textContent = data[1];
			copyright.textContent = data[2];
		}
		return { node, paint, destroy: () => node.remove() };
	}

	// Canvas 版观赏卡使用与网页 SVG 相同的阶段时钟、遮罩和设计坐标。
	function loadExportWatchImage(doc, url, signal, crossOrigin = false) {
		if (!url || signal?.aborted) return Promise.resolve(null);
		return new Promise(resolve => {
			const image = doc.createElement('img');
			const timeout = setTimeout(() => finish(false), 3200);
			function finish(ok) {
				clearTimeout(timeout);
				signal?.removeEventListener('abort', abort);
				image.onload = image.onerror = null;
				if (!ok) image.removeAttribute('src');
				resolve(ok ? image : null);
			}
			const abort = () => finish(false);
			signal?.addEventListener('abort', abort, { once: true });
			if (crossOrigin) image.crossOrigin = 'anonymous';
			image.onload = () => finish(image.naturalWidth > 0);
			image.onerror = () => finish(false);
			image.src = url;
		});
	}

	const watchCircleSources = new WeakMap();
	function getWatchCircleSource(doc) {
		let source = watchCircleSources.get(doc);
		if (!source) {
			source = { image: null, ready: null };
			source.ready = new Promise(resolve => {
				const image = doc.createElement('img');
				const finish = ok => {
					image.onload = image.onerror = null;
					source.image = ok && image.naturalWidth > 0 ? image : null;
					resolve(source.image);
				};
				image.crossOrigin = 'anonymous';
				image.onload = () => finish(true);
				image.onerror = () => finish(false);
				image.src = WATCH_CIRCLE_URL;
			}).catch(() => null);
			watchCircleSources.set(doc, source);
		}
		return source;
	}

	function usablePerfectCircle(image) {
		return image?.naturalWidth === 512 && image?.naturalHeight === 512 ? image : null;
	}

	function waitForExportWatchData(promise, fallback, signal, ms) {
		if (signal?.aborted) return Promise.resolve(fallback);
		return new Promise(resolve => {
			const timer = setTimeout(() => settle(fallback), ms);
			const abort = () => settle(fallback);
			const settle = value => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', abort);
				resolve(value);
			};
			signal?.addEventListener('abort', abort, { once: true });
			promise.then(settle, abort);
		});
	}

	function createExportWatchCanvas(doc, ctx, w, h, metadata, assets, options) {
		const pcWide = !!(options.pcMode && w > h);
		const hudS = options.pcMode ? h / 1080 :
			w / h < .5625 ? w / 1080 : Math.sqrt(w * h / (1080 * 1920));
		const s = pcWide ? Math.sqrt(w * h / (1920 * 1080)) : hudS;
		const cx = w / 2, cy = h / 2;
		const badgeSize = Math.max(1, Math.ceil(454 * s));
		const badge = doc.createElement('canvas');
		const layer = doc.createElement('canvas');
		badge.width = badge.height = layer.width = layer.height = badgeSize;
		const badgeCtx = badge.getContext('2d'), mix = layer.getContext('2d');
		const source = assets.circle, cover = assets.cover, autograph = assets.autograph;
		const fonts = options.hudFonts || '"rizline", "Comfortaa", "Noto Sans SC", "Source Han Sans SC", sans-serif';
		let lastAccent, hasBadge = false, pillCanvas = null;
		const titleSize = fitWatchTitle(doc, metadata.title, 700, 5, true, fonts);
		const artistSize = fitWatchTitle(doc, metadata.artist, 550, 3, true, fonts, 32);
		const defaultPcFieldW = h * GAME_MAX_ASPECT * computePcGmScale(w, h);
		const side = options.pcMode ? Math.max(0, (w - (options.fieldWidth || defaultPcFieldW)) / 2) : 0;
		const leftInset = (side ? 62 : 66.3183) * hudS;
		const rightInset = (side ? 62 : 60.7493) * hudS;
		const baseline = side ? 62*hudS : Math.max(0, .218 * (.5*h - 480*hudS));
		const widthLeft = Math.min(side ? Math.max(0, side - leftInset - 18*hudS) : w*.46, 491.3633*hudS);
		const widthRight = Math.min(side ? Math.max(0, side - rightInset - 18*hudS) : w*.33, 333.10168*hudS);
		const hudTitleSize = options.includeHud && widthLeft > 0 ?
			fitWatchTitle(doc, metadata.title, widthLeft / hudS, 3, false, fonts) : 0;
		const portraitHud = options.includeHud && !options.pcMode
			? createPortraitWatchHudPainter(doc, ctx, w, h, metadata, options.hudFonts) : null;
		const fieldDesigner = metadata.designer;

		function withMask(diameter, paint, alpha = 1) {
			const half = diameter / 2;
			mix.setTransform(1, 0, 0, 1, 0, 0);
			mix.clearRect(0, 0, badgeSize, badgeSize);
			mix.translate(badgeSize / 2, badgeSize / 2);
			mix.scale(badgeSize / 454, badgeSize / 454);
			mix.globalCompositeOperation = 'source-over';
			paint(mix, -half, diameter);
			mix.globalCompositeOperation = 'destination-in';
			mix.drawImage(source, -half, -half, diameter, diameter);
			mix.globalCompositeOperation = 'source-over';
			badgeCtx.globalAlpha = alpha;
			badgeCtx.drawImage(layer, -227, -227, 454, 454);
			badgeCtx.globalAlpha = 1;
		}

		function redrawBadge(accent) {
			if (lastAccent === accent) return;
			lastAccent = accent;
			if (!source || !badgeCtx || !mix) return;
			badgeCtx.setTransform(1, 0, 0, 1, 0, 0);
			badgeCtx.clearRect(0, 0, badgeSize, badgeSize);
			badgeCtx.translate(badgeSize / 2, badgeSize / 2);
			badgeCtx.scale(badgeSize / 454, badgeSize / 454);
			const disc = (diameter, fill, alpha) => withMask(diameter, (target, start, diameter) => {
				target.fillStyle = fill;
				target.fillRect(start, start, diameter, diameter);
			}, alpha);
			disc(451.143, accent);
			disc(453, '#fff', .85882354);
			for (const [diameter, stroke] of [[426, 8], [428, 4]]) {
				badgeCtx.beginPath();
				badgeCtx.arc(0, 0, (diameter - stroke) / 2, 0, Math.PI * 2);
				badgeCtx.lineWidth = stroke;
				badgeCtx.strokeStyle = accent;
				badgeCtx.stroke();
				badgeCtx.strokeStyle = '#fff';
				badgeCtx.globalAlpha = .85882354;
				badgeCtx.stroke();
				badgeCtx.globalAlpha = 1;
			}
			disc(412.4096, '#e7e7eb');
			if (cover) {
				withMask(412.4096, (target, start, diameter) => {
					const side = Math.min(cover.naturalWidth, cover.naturalHeight);
					target.drawImage(cover, (cover.naturalWidth - side) / 2, (cover.naturalHeight - side) / 2,
						side, side, start, start, diameter, diameter);
				});
			}
			hasBadge = true;
		}

		function drawPill(textY, color, alpha) {
			const ps = pcWide ? 0.9 * s : s;
			if (!pillCanvas) {
				pillCanvas = doc.createElement('canvas');
				pillCanvas.width = Math.max(1, Math.ceil(526*ps));
				pillCanvas.height = Math.max(1, Math.ceil(71*ps));
				const pctx = pillCanvas.getContext('2d');
				pctx.setTransform(pillCanvas.width / 526, 0, 0, pillCanvas.height / 71, 0, 0);
				songProgressPill(pctx, 0, 0, 526, 71);
				pctx.fillStyle = color;
				pctx.fill();
				pctx.fillStyle = '#fff';
				pctx.globalAlpha = .6;
				pctx.fill();
				pctx.globalAlpha = 1;
				if (autograph) pctx.drawImage(autograph, 3, 3, 65, 65);
				pctx.font = '26px ' + fonts;
				pctx.textBaseline = 'middle';
				pctx.fillStyle = '#494949';
				pctx.fillText('请观赏', 82, 35.5);
			}
			ctx.globalAlpha = alpha;
			if (pcWide) {
				ctx.drawImage(pillCanvas, w - 541.7 * s, h - 120.2 * s, 526 * ps, 71 * ps);
			} else {
				ctx.drawImage(pillCanvas, cx - 263 * s, textY + 455.5 * s, 526 * s, 71 * s);
			}
		}

		const caption = (text, x, y, size, alpha, align = 'center', fill = '#494949', baseline = 'middle', unit = s) => {
			if (!text || !(alpha > 0)) return;
			ctx.font = size*unit + 'px ' + fonts;
			if ('fontKerning' in ctx) ctx.fontKerning = 'none';
			ctx.globalAlpha = alpha;
			ctx.textAlign = align;
			ctx.textBaseline = baseline;
			ctx.fillStyle = fill;
			ctx.fillText(text, x, y);
		};

		const hudLine = (text, x, bottomAnchorY, pt, alpha, align, fill) => {
			if (!text || !(alpha > 0)) return;
			const em = pt * hudS;
			ctx.font = '400 ' + em + 'px ' + fonts;
			if ('fontKerning' in ctx) ctx.fontKerning = 'none';
			const m = ctx.measureText(text || 'M');
			const A = m.fontBoundingBoxAscent, D = m.fontBoundingBoxDescent;
			const shift = Number.isFinite(A) && Number.isFinite(D) ? (A - D - em) / 2 : -0.16 * em;
			ctx.globalAlpha = alpha;
			ctx.textAlign = align;
			ctx.textBaseline = 'alphabetic';
			ctx.fillStyle = fill;
			ctx.fillText(text, x, bottomAnchorY + shift);
		};

		const hud = (meta, accent, alpha) => {
			if (!(alpha > 0) || !hudTitleSize) return;
			if (portraitHud) return portraitHud(accent, alpha);
			const artistMaxW = Math.min(widthLeft, 341.23 * hudS);
			if (artistMaxW > 0 && meta.artist) {
				ctx.save();
				ctx.beginPath();
				ctx.rect(leftInset, 0, artistMaxW, h);
				ctx.clip();
				hudLine(meta.artist, leftInset, h - baseline - 65 * hudS, 24, alpha, 'left', accent);
				ctx.restore();
			}
			ctx.save();
			ctx.beginPath();
			ctx.rect(leftInset, 0, widthLeft, h);
			ctx.clip();
			hudLine(meta.title, leftInset, h - baseline, hudTitleSize, alpha, 'left', accent);
			ctx.restore();
			if (widthRight > 0 && meta.copyright) {
				ctx.save();
				ctx.beginPath();
				ctx.rect(w - rightInset - widthRight, 0, widthRight, h);
				ctx.clip();
				hudLine(meta.copyright, w - rightInset, h - baseline, 24, alpha, 'right', 'rgba(0,0,0,.2980392)');
				ctx.restore();
			}
		};

		return function paint(phase, elapsed) {
			const startup = phase === 'intro';
			if (!startup && phase !== 'outro') return;
			const { revealTime, fade, approach, rise, y } = watchPhaseFrame(startup, elapsed, s, cy);
			const color = options.getAccent(0) || '#00c0ff';
			const hudColor = options.getAccent(startup ? 0 : undefined) || color;
			ctx.save();
			try {
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.globalCompositeOperation = 'source-over';
				hud(metadata, hudColor, startup ?
					watchInOutSine((revealTime - (WATCH_INTRO - WATCH_HUD_REVEAL_LEAD)) / WATCH_HUD_REVEAL_DURATION) : 1);
				ctx.globalAlpha = startup ? fade : 2*approach-approach*approach;
				ctx.fillStyle = '#fff';
				ctx.fillRect(0, 0, w, h);
				ctx.globalAlpha = 1;
				if (y + 227*s > 0 && y - 227*s < h) {
					redrawBadge(color);
					if (hasBadge) ctx.drawImage(badge, cx-227*s, y-227*s, 454*s, 454*s);
				}
				if (!startup) return;
				const textY = cy - rise;
				const labelAlpha = watchInOutSine((revealTime - .6) / 1.2);
				const detailAlpha = watchInOutSine((revealTime - 1) / 1.2);
				caption('接下来', cx, textY-328.39*s, 42, labelAlpha);
				caption(metadata.title, cx, textY+(316.2998 - 2*titleSize/53)*s, titleSize, detailAlpha);
				caption(metadata.artist, cx, textY+378.9990*s, artistSize, detailAlpha);
				const pillAlpha = detailAlpha * fade;
				if (pillAlpha > 0) drawPill(textY, color, pillAlpha);
				caption(metadata.illustrator && '插画设计：' + metadata.illustrator, 62*s, h-116.25*s, 24, pillAlpha, 'left');
				caption(fieldDesigner && '关卡设计：' + fieldDesigner, 62*s, h-73*s, 24, pillAlpha, 'left');
			} finally { ctx.restore(); }
		};
	}

	class RizPlayer {
		constructor(container) {
			this.container = container;
			this.canvas = container.querySelector('.rizplayer-canvas');
			this.mainCanvas = this.canvas;
			const glProbe = _probeHardwareWebGL();
			this._webglUnavailableReason = glProbe.ok ? '' : glProbe.reason;
			this._renderModePref = readSavedRenderMode();
			this._nativeGl = null;
			if (glProbe.ok && this._renderModePref !== 'canvas') {
				this._nativeGl = createNativeSceneGL(this.canvas, {
					onFail: (_, reason) => { this._webglUnavailableReason = reason; },
					onContextLost: () => { this.handleWebGLContextLost(); }
				});
			}
			this._activeRenderMode = this._nativeGl ? 'webgl' : 'canvas';
			let ctx2d = this._nativeGl ? this._nativeGl.ctxStub : this.canvas?.getContext('2d', { alpha: false });
			if (!ctx2d && this.canvas) {
				const freshCanvas = this.canvas.cloneNode(false);
				this.canvas.parentNode?.replaceChild(freshCanvas, this.canvas);
				this.canvas = freshCanvas;
				this.mainCanvas = freshCanvas;
				ctx2d = freshCanvas.getContext('2d', { alpha: false });
			}
			this.ctx = ctx2d;
			this.overlay = container.querySelector('.rizplayer-overlay');
			this.stage = container.querySelector('.rizplayer-stage');
			this.playBtn = container.querySelector('.rizplayer-play-btn');
			this.loadingDiv = container.querySelector('.rizplayer-loading');
			this.loadingText = this.loadingDiv ? this.loadingDiv.querySelector('span') : null;
			this.loadingDiv?.setAttribute('role', 'status');
			this.bufferingDiv = container.querySelector('.rizplayer-buffering');
			this.header = container.querySelector('.rizplayer-diff-bar');
			this.lockIndicator = container.querySelector('.rizplayer-lock-indicator');

			// 读取节点属性
			this.songName = container.dataset.song || 'Untitled';
			this.mappedChartName = container.dataset.chartName || ''; // 服务器映射后的谱面文件名
			this.mappedAudioName = container.dataset.audioName || ''; // 服务器映射后的音频文件名
			this.chartUrl = container.dataset.chart || '';
			this.audioUrl = container.dataset.audio || '';
			this.assetsPath = container.dataset.assets || '';
			this.hitFxQuality = readHitFxQuality();

			try {
				this.difficulties = JSON.parse(container.dataset.diffs || '["IN"]');
			} catch (e) {
				this.difficulties = ['IN'];
			}

			// mr_/cn_ 项用于启用变体切换，并建立按基础难度（EZ/HD/IN/AT/SP）的映射以防无变体难度 404。
			this.normalDiffs = this.difficulties.filter(d => !/^(mr|cn)[_ ]?[A-Za-z]/i.test(String(d)));
			const mrEntries = [];
			const cnEntries = [];
			for (let i = 0; i < this.difficulties.length; i++) {
				const raw = String(this.difficulties[i]);
				const parsed = this.parseDiff(raw);
				if (parsed.variant === 'mr') mrEntries.push({ raw, base: parsed.base, slot: String(i + 1) });
				else if (parsed.variant === 'cn') cnEntries.push({ raw, base: parsed.base, slot: String(i + 1) });
			}
			this.declaredVariant = mrEntries.length ? 'mr' : (cnEntries.length ? 'cn' : null);
			this.variantEntries = this.declaredVariant === 'mr' ? mrEntries : (this.declaredVariant === 'cn' ? cnEntries : []);
			this.variantBaseMap = new Map();
			for (const entry of this.variantEntries) {
				if (!this.variantBaseMap.has(entry.base)) this.variantBaseMap.set(entry.base, entry);
			}
			this.hasAnomaly = this.declaredVariant !== null && !(this.chartUrl && this.audioUrl);
			if (!this.normalDiffs.length) {
				this.normalDiffs = ['IN'];
			}

			this.currentDiffIndex = this.normalDiffs.length - 1;
			this.speed = parseFloat(container.dataset.speed) || 6.5;
			this.scale = parseFloat(container.dataset.scale) || 1;
			this.ratio = getInitialRatio(container.dataset.ratio, container.dataset.ratioSource);

			// 各难度项的自定义难度栏颜色 (模板参数 colorN)：{"4":"#b76eff"}
			// 键是难度列表中的位置，从 1 开始。
			try {
				this.customDiffColors = JSON.parse(container.dataset.barColors || '{}');
			} catch (e) {
				this.customDiffColors = {};
			}

			// 计算实际流速 (对齐 SettingsControl.get_MappedSpeed)
			{
				const s = Number.isFinite(this.speed) ? this.speed : 6.5;
				this.realSpeed = (((s - 1) / 9) * 7 + 6) / CAMERA_HEIGHT;
			}


			// 播放器状态
			this.pcMode = false;
			this.gameCanvas = null;
			this.gameCtx = null;
			this.chart = null;
			this.audioContext = null;
			this.audioBuffer = null;
			this.audioSource = null;
			this.hitBuffers = {};
			this.hitGainNode = null;
			this._hitLimiter = null;
			this.masterGainNode = null;
			this._seVoicePools = [new Array(10).fill(null), new Array(10).fill(null)];
			this._seVoiceCursors = [0, 0];
			this._audioHitTimeline = null;
			this._audioHitCursor = 0;
			this.masterVolume = 1.0;
			this.playbackRate = 1.0;
			this.hitVolume = 1.0;  // 预览默认打击音音量 (0–1)
			this.exportMode = false;  // 导出时收集打击事件，不播放打击音
			this.exportArtistName = ''; // 导出水印用的艺术家名称
			this.anomalyOn = false;     // 设置抽屉里的异象 (mr) 谱面开关
			this.hitSoundEvents = []; // 导出时收集的打击事件
			this.currentExportTime = 0; // 导出时的当前时间
			this.isPlaying = false;
			this.isPaused = false;
			this.isLocked = false;  // 防止误触的锁屏状态
			this.controlsVisible = true;  // 控制栏可见状态
			this.controlsHideTimeout = null;  // 自动收起控制栏的定时器
			this.startTime = 0;
			this._startCtxTime = 0;
			this.pauseTime = 0;
			this.animationId = null;
			this._isBuffering = false;
			this._bufferCheckTimer = null;
			this.useHtml5Audio = false;
			this.html5Audio = null;
			this.audioDuration = 0;
			this.progressSlider = null;
			this.maxRenderPixelRatio = 3;
			this._wasFullscreen = false;
			this._fullscreenResizeFrame = null;
			this._fullscreenFollowupFrame = null;
			this._fullscreenSettleTimer = null;

			// 渲染对象
			this.canvasInstances = [];
			this.lineInstances = [];
			this.judgedLineDepthPlan = [];
			this.noteInstances = [];
			this.hitEffects = [];
			this._audioHitTimeline = null;
			this._audioHitCursor = 0;

			// 贴图缓存
			this.textures = {};
			this.texturesLoaded = false;

			// 颜色映射
			this.diffColors = {
				'EZ': '#57E4C4',
				'HD': '#FDBA61',
				'IN': '#FE8661',
				'AT': '#4C364B',
				'SP': '#1D3152',
				'MR': '#B76EFF',
				'CN': '#5BC8F5'
			};

			// 初始化
			this.init();
		}

		/**
		 * 按宽高比计算判定线的 Y 偏移
		 * 让判定环 (而不只是判定线) 位于下遮罩之上
		 */
		pinGameCanvasAspect(canvas = this.gameCanvas, outW = this.canvas?.width, outH = this.canvas?.height) {
			if (!canvas) return;
			const gmScale = computePcGmScale(outW, outH);
			pcCanvasGmScale.set(canvas, gmScale);
			nativeFullscreenAspect.set(canvas, GAME_MAX_ASPECT * gmScale);
		}

		getJudgeLineOffset() {
			if (this.pcMode && this.gameCanvas && !pcCanvasGmScale.has(this.gameCanvas)) {
				this.pinGameCanvasAspect(this.gameCanvas);
			}
			const cvs = this.pcMode && this.gameCanvas ? this.gameCanvas : this.canvas;
			return getSceneOriginY(cvs) - JUDGE_WORLD_Y * getSceneUnit(cvs) - cvs.height / 2;
		}

		init() {
			this.bindEvents();
			this.initDiffBar();
			this.probeAnomalyChart();
			this.setRatio(this.ratio);
			this.bindInlineControlsLayout();
			this.bindControlsFocusRetention();
			this.bindPreviewBrightnessSetting();
			this.bindSongProgress();
			this.bindPcParticlesSetting();
			this.preloadRizlineFont();
			this.bindCustomRatioSetting();
			this.bindPreviewFpsSetting();
			this.bindFullscreenModeSetting();
			this.bindRenderModeSetting();
			this.bindWatchSettings();
			this.bindPreplaySettings();
		}

		bindEvents() {
			// 播放按钮
			this.playBtn.addEventListener('click', () => this.load());

			// 检测触屏设备
			this._isTouchDevice = 'ontouchstart' in window;

			this.bindStageContact();
			this.bindLockedChartInput();

			// 混合输入设备也按当前指针类型处理鼠标移动。
			const pointerActivity = event => {
				this.notePreviewPointer(event);
				if (!this.isLocked && event.type === 'pointermove' && event.pointerType === 'mouse') this.showControls();
			};
			this.container.addEventListener('pointermove', pointerActivity, { passive: true });
			this.container.addEventListener('pointerdown', pointerActivity, { passive: true });
			this.container.addEventListener('pointerleave', () => this.clearPreviewCursor(true), { passive: true });
			window.addEventListener('blur', () => this.clearPreviewCursor(true));
			document.addEventListener('visibilitychange', () => { if (document.hidden) this.clearPreviewCursor(true); });

			// 兼容旧缓存纯文本难度栏的回退点击（升级成胶囊后由各按钮独立响应）
			const diffBar = this.container.querySelector('.rizplayer-diff-bar');
			if (diffBar) {
				diffBar.addEventListener('click', (event) => {
					if (event.target.closest('.rizplayer-diff-bar-inner')) return;
					this.switchDifficulty();
				});
			}

			// 点击比例栏循环切换比例
			const ratioCell = this.container.querySelector('.rizplayer-ratio-cell');
			const ratioDiv = this.container.querySelector('.rizplayer-ratio-div');
			this.ratioLabel = ratioDiv;
			if (ratioCell && ratioDiv) {
				ratioCell.addEventListener('click', () => {
					const next = (RATIO_PRESETS.indexOf(this.ratio) + 1) % RATIO_PRESETS.length;
					this.setRatio(RATIO_PRESETS[next]);
				});
			}

			this.bindControlPopups();

			// 异象 (mr) 谱面开关
			const anomalyBtn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (anomalyBtn) {
				anomalyBtn.addEventListener('click', () => this.toggleAnomaly());
			}

			// 混音器：总音量滑块
			const masterVolSlider = this.container.querySelector('.rizplayer-master-vol');
			if (masterVolSlider) {
				masterVolSlider.addEventListener('input', (e) => {
					const vol = parseInt(e.target.value) / 100;
					this.setMasterVolume(vol);
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = e.target.value;
				});
			}

			// 混音器：打击音音量滑块
			const hitVolSlider = this.container.querySelector('.rizplayer-hit-vol');
			if (hitVolSlider) {
				const valSpan = hitVolSlider.nextElementSibling;
				const markupValue = hitVolSlider.defaultValue;
				const previewDefault = String(Math.round(this.hitVolume * 100));
				// 更新旧模板的 50% 占位值，保留另行指定或恢复的滑块值（包括 0%）。
				const templateDefault = !markupValue || Number(markupValue) === 50;
				const restored = hitVolSlider.value;
				if (markupValue && (!templateDefault || restored !== markupValue) &&
					restored !== '' && Number.isFinite(Number(restored))) {
					this.setHitVolume(Number(restored) / 100);
				}
				if (templateDefault) hitVolSlider.defaultValue = previewDefault;
				hitVolSlider.value = String(Math.round(this.hitVolume * 100));
				if (valSpan) valSpan.textContent = hitVolSlider.value;
				hitVolSlider.addEventListener('input', (e) => {
					const volume = parseInt(e.target.value) / 100;
					this.setHitVolume(volume);
					if (valSpan) valSpan.textContent = e.target.value;
				});
			}

			// 混音器：流速滑块
			const speedSlider = this.container.querySelector('.rizplayer-speed-slider');
			if (speedSlider) {
				speedSlider.min = '1';
				speedSlider.max = '10';
				speedSlider.step = '0.1';
				this.updateSpeedUI();
				speedSlider.addEventListener('input', (e) => {
					this.speed = parseFloat(e.target.value);
					{
						const s = Number.isFinite(this.speed) ? this.speed : 6.5;
						this.realSpeed = (((s - 1) / 9) * 7 + 6) / CAMERA_HEIGHT;
					}
					this._aliveLines = this.lineInstances.slice();
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = this.speed;
					if (this.chart && (!this.isPlaying || this.isPaused)) {
						const t = this._progressScrub?.time ?? (this.isPaused ? this.pauseTime : 0);
						this.render(Math.max(0, Number(t) || 0), undefined, false, true);
					}
				});
			}

			// 混音器：播放倍速滑块
			const rateSlider = this.container.querySelector('.rizplayer-rate-slider');
			if (rateSlider) {
				rateSlider.addEventListener('input', (e) => {
					const rate = parseFloat(e.target.value);
					this.setPlaybackRate(rate);
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = rate;
				});
			}

			// 暂停按钮
			const pauseBtn = this.container.querySelector('.rizplayer-pause-btn');
			if (pauseBtn) {
				this._pauseButton = pauseBtn;
				this.updatePauseButton();
				pauseBtn.addEventListener('click', () => this.togglePause());
			}

			// 重新开始按钮
			const restartBtn = this.container.querySelector('.rizplayer-restart-btn');
			if (restartBtn) {
				restartBtn.addEventListener('click', () => this.restart());
			}

			// 全屏按钮
			const fullscreenBtn = this.container.querySelector('.rizplayer-fullscreen-btn');
			if (fullscreenBtn) {
				fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
			}

			// 锁屏按钮
			const lockBtn = this.container.querySelector('.rizplayer-lock-btn');
			if (lockBtn) {
				lockBtn.addEventListener('click', () => this.toggleLock());
			}

			// 解锁按钮 (悬浮，仅锁定时可见)
			const unlockBtn = this.container.querySelector('.rizplayer-unlock-btn');
			if (unlockBtn) {
				this._unlockButton = unlockBtn;
				unlockBtn.addEventListener('click', () => this.toggleLock());
			}

			// 导出按钮
			const exportBtn = this.container.querySelector('.rizplayer-export-btn');
			if (exportBtn) {
				exportBtn.addEventListener('click', () => this.showExportDialog());
			}

			// 进度滑块 (跳转播放位置)
			this.progressSlider = this.container.querySelector('.rizplayer-progress-slider');
			if (this.progressSlider) this.bindProgressSlider();

			// 时间显示元素
			this.timeDisplay = this.container.querySelector('.rizplayer-time');

			// 浏览器可能在全屏舞台稳定前就发出 resize。
			// 除视口和方向事件外，还监听舞台本身。
			const fullscreenChanged = () => {
				if (this._webFullscreen && this.getNativeFullscreenOwner()) this.exitWebFullscreen();
				this.syncOwnedFullscreen();
			};
			document.addEventListener('fullscreenchange', fullscreenChanged);
			document.addEventListener('webkitfullscreenchange', fullscreenChanged);
			const fullscreenViewportChanged = () => {
				this.scheduleFullscreenLayout(true);
				this.scheduleCustomInlineLayout();
				this.scheduleWatchGeometry();
			};
			window.addEventListener('resize', fullscreenViewportChanged);
			window.addEventListener('orientationchange', fullscreenViewportChanged);
			window.visualViewport?.addEventListener('resize', fullscreenViewportChanged);
			window.visualViewport?.addEventListener('scroll', () => {
				if (this._webFullscreen || this.isMobileFillFullscreen()) this.scheduleFullscreenLayout();
				this.scheduleWatchGeometry();
			}, { passive: true });
			window.screen?.orientation?.addEventListener?.('change', fullscreenViewportChanged);
			window.matchMedia?.('(pointer: fine) and (hover: hover)')?.addEventListener?.('change', () => {
				if (this.ratio === 'auto' && !this.isOwnedFullscreen()) this.setRatio('auto');
			});

			// 键盘快捷键 (本播放器悬停、包含焦点，或页面处于全屏时)
			this._keyHandler = (e) => {
				// 只限制播放器自己的快捷键，不接管页面或浏览器的按键。
				if (this.isLocked || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
				const active = document.activeElement;
				const controls = 'button,input,select,textarea,summary,a[href],[role=button],[role=slider],[role=textbox],[role=combobox],[role=listbox],[role=menu],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]';
				const isControl = element => element?.isContentEditable || element?.closest?.(controls);
				if (isControl(active) || isControl(e.target)) return;

				// 全屏时只由实际占用全屏的播放器处理快捷键。
				const fullscreen = this.getFullscreenOwner();
				if (fullscreen ? fullscreen !== this.container :
					!this.container.matches(':hover') && !this.container.contains(active)) return;

				switch (e.key) {
					case ' ':
						e.preventDefault();
						if (!this.chart) {
							this.load();
						} else {
							this.togglePause();
						}
						break;
					case 'ArrowLeft':
						e.preventDefault();
						if (this.chart) {
							const cur = this.getCurrentTime();
							this.seekTo(cur - 5);
							this.showControls();
						}
						break;
					case 'ArrowRight':
						e.preventDefault();
						if (this.chart) {
							const cur = this.getCurrentTime();
							this.seekTo(cur + 5);
							this.showControls();
						}
						break;
					case 'ArrowUp':
						e.preventDefault();
						this.adjustMasterVolume(0.05);
						break;
					case 'ArrowDown':
						e.preventDefault();
						this.adjustMasterVolume(-0.05);
						break;
				}
			};
			document.addEventListener('keydown', this._keyHandler);
		}

		bindProgressSlider() {
			const slider = this.progressSlider;
			const readTime = () => this.watchTimeFromSlider(slider.value);
			const restoreRange = () => {
				slider.value = this.watchFraction(this.getCurrentTime()) * 100;
			};
			slider.addEventListener('pointerdown', (event) => {
				if (this.isLocked || (this._progressScrub && !this._progressScrub.released)) {
					if (event.cancelable) event.preventDefault();
					return;
				}
				if (event.button !== 0 || event.isPrimary === false || !this.chart || !(this.audioDuration > 0)) return;
				const scrub = this.beginProgressScrub({ pointer: event.pointerId, range: true });
				if (!scrub) return;

				// 让浏览器保留原生滑块捕获和拖动；只在此接触期间监听终止。
				const controller = new AbortController();
				const options = { signal: controller.signal, capture: true };
				scrub.controller = controller;
				const finish = () => this.finishProgressScrub(scrub);
				window.addEventListener('pointerup', (up) => {
					if (up.pointerId !== scrub.pointer || scrub.released) return;
					scrub.released = true;
					// 原生 range 的最终 input/change 可以在 pointerup 的默认动作中发出。
					scrub.timer = setTimeout(() => {
						if (this._progressScrub !== scrub) return;
						if (slider.value !== scrub.value) this.previewProgressScrub(readTime(), slider.value);
						finish();
					}, 0);
				}, options);
				const cancel = (end) => {
					if (end.pointerId === scrub.pointer && !scrub.released) {
						scrub.released = true;
						finish();
					}
				};
				window.addEventListener('pointercancel', cancel, options);
				slider.addEventListener('lostpointercapture', cancel, options);
				window.addEventListener('blur', (blur) => {
					if (blur.target === window) finish();
				}, options);
				window.addEventListener('orientationchange', finish, options);
				window.screen?.orientation?.addEventListener?.('change', finish, options);
			});
			slider.addEventListener('keydown', () => {
				this._cancelProgressPointerTail?.();
				this._finishedProgressValue = null;
			});
			slider.addEventListener('input', () => {
				if (!this.chart || !(this.audioDuration > 0)) return;
				if (this.isLocked || this._cancelProgressPointerTail) {
					restoreRange();
					return;
				}
				if (this._progressScrub) {
					if (!this._progressScrub.range) restoreRange();
					else if (slider.value !== this._progressScrub.value) this.previewProgressScrub(readTime(), slider.value);
					return;
				}
				if (this._finishedProgressValue === slider.value) return;
				this._finishedProgressValue = null;
				if (this.watchUsesTimeline()) {
					const value = slider.value;
					const scrub = this.beginProgressScrub({ watchRail: true });
					if (scrub) {
						this.previewProgressScrub(this.watchTimeFromSlider(value), value, scrub);
						this.finishProgressScrub(scrub);
					}
				} else this.seekTo(readTime());
			});
			slider.addEventListener('change', () => {
				if (this._progressScrub?.range && !this.isLocked && slider.value !== this._progressScrub.value) {
					this.previewProgressScrub(readTime(), slider.value);
				}
			});
		}

		beginProgressScrub(contact = {}) {
			const previous = this._progressScrub;
			if (this.isLocked || this.exportMode || !this.chart || !(this.audioDuration > 0) ||
				(previous && !previous.released)) return null;

			// 如果紧接着再次拖动，沿用原播放意图，不在两次接触之间启动音乐。
			const resume = previous?.chart === this.chart ? previous.resume : this.isPlaying && !this.isPaused;
			if (previous) this.finishProgressScrub(previous, true);
			if (contact.range) this._cancelProgressPointerTail?.();
			this._finishedProgressValue = null;
			const watchRail = !!(contact.range || contact.watchRail) && this.watchUsesTimeline();
			const visual = watchRail && this._watchPhase ? { type: this._watchPhase.type, elapsed: this._watchPhase.elapsed } : null;
			const scrub = {
				pointer: contact.pointer, range: contact.range, watchRail, chart: this.chart, visual,
				resume, time: this.getCurrentTime(), value: watchRail ?
					String(this.watchFraction(this.getCurrentTime()) * 100) : this.progressSlider?.value
			};
			this._progressScrub = scrub;
			if (this.isPlaying && !this.isPaused) this.togglePause();
			else this.showControls?.();
			this.cancelWatchPhase();
			this._watchScrubVisual = visual;
			this.cancelPreviewHitSounds();
			this.updateNoteStatesForSeek(scrub.time);
			if (visual) this.paintWatchDisplay();
			return scrub;
		}

		previewProgressScrub(time, value, scrub = this._progressScrub) {
			if (!scrub || this._progressScrub !== scrub || scrub.chart !== this.chart || !Number.isFinite(time)) return;
			time = Math.max(0, Math.min(time, this.audioDuration));
			const point = scrub.watchRail && value != null ? this.watchPointFromSlider(value) : null;
			scrub.visual = this._watchScrubVisual = point?.visual || null;
			if (point) time = point.time;
			this._watchFinished = false;
			if (value == null) {
				value = this.watchFraction(time) * 100;
				if (this.progressSlider) this.progressSlider.value = value;
			}
			scrub.value = String(value);
			const moved = scrub.time !== time;
			scrub.time = this.pauseTime = time;
			this.updateSongProgress(time);
			this.progressSlider?.style.setProperty('--progress', (point ? value : this.watchFraction(time) * 100) + '%');
			if (this.timeDisplay) {
				this.timeDisplay.textContent = `${this.formatTime(time)} / ${this.formatTime(this.audioDuration)}`;
			}
			if (this._progressScrub && point?.visual?.type === 'intro') {
				const renderT = watchIntroSceneTime(point.visual.elapsed);
				this.updateNoteStatesForSeek(renderT);
				this.render(renderT, undefined, false, true);
			} else if (moved) {
				this.updateNoteStatesForSeek(time);
				this.render(time);
			}
			this.paintWatchDisplay();
		}

		finishProgressScrub(scrub, abandoned = false) {
			if (!scrub || this._progressScrub !== scrub) return;
			this._progressScrub = null;
			this._watchScrubVisual = null;
			scrub.controller?.abort();
			if (scrub.timer != null) clearTimeout(scrub.timer);
			if (scrub.range) {
				this._finishedProgressValue = scrub.value;
				if (!scrub.released) this.ignoreProgressPointerTail(scrub.pointer);
			}
			if (abandoned || scrub.chart !== this.chart) return;
			this.pauseTime = scrub.time;
			if (scrub.visual && this.watchOption(scrub.visual.type)) {
				this.beginWatchPhase(scrub.visual.type, { elapsed: scrub.visual.elapsed, paused: !scrub.resume, primeAudio: false });
				return;
			}
			this.paintWatchDisplay();
			if (this._watchOptions && this.watchEligible()) this.updateWatchPlaybackProgress(scrub.time, true);
			if (scrub.resume && this.isPlaying && this.isPaused &&
				(!this.watchUsesTimeline() || scrub.time < this.audioDuration)) {
				this.start();
			} else if (this.useHtml5Audio && this.html5Audio) {
				// 已暂停时只提交一次，不在每次滑动时请求音乐。
				this.html5Audio.currentTime = scrub.time;
			}
			this.showControls?.();
		}

		ignoreProgressPointerTail(pointer) {
			// 失焦、旋转或更换谱面后，旧按压可能仍给原生滑块送来 input。
			this._cancelProgressPointerTail?.();
			const controller = new AbortController();
			let timer;
			const clear = () => {
				controller.abort();
				if (timer != null) clearTimeout(timer);
				if (this._cancelProgressPointerTail === clear) this._cancelProgressPointerTail = null;
			};
			this._cancelProgressPointerTail = clear;
			const terminal = event => {
				if (event.pointerId === pointer && timer == null) timer = setTimeout(clear, 0);
			};
			const options = { signal: controller.signal, capture: true };
			window.addEventListener('pointerup', terminal, options);
			window.addEventListener('pointercancel', terminal, options);
		}

		cancelPreviewHitSounds() {
			if (this._previewHitSources) {
				for (const source of this._previewHitSources) {
					try { source.stop(); } catch (error) {}
				}
				this._previewHitSources.clear();
			}
			if (this._seVoicePools) {
				this._seVoicePools[0].fill(null);
				this._seVoicePools[1].fill(null);
			}
		}

		isLockedChartInputGuarded() {
			return this.isLocked && this.isOwnedFullscreen();
		}

		updateLockedChartInput() {
			// 标记实际画布，不把选择限制传给同一舞台中的控件。
			this.canvas?.classList?.toggle('rizplayer-locked-fullscreen-surface', !!this.isLockedChartInputGuarded());
		}

		bindLockedChartInput() {
			const stopPictureDefault = event => {
				if ((event.target === this.canvas || event.target === this.stage) && this.isLockedChartInputGuarded()) {
					event.preventDefault();
				}
			};
			const bindSurface = surface => {
				surface.addEventListener('contextmenu', stopPictureDefault);
				surface.addEventListener('selectstart', stopPictureDefault);
			};
			if (this.stage) bindSurface(this.stage);
			if (this.canvas && !this.stage?.contains?.(this.canvas)) bindSurface(this.canvas);
		}

		bindStageContact() {
			if (!this.stage) return;
			const swipe = this.bindChartSwipeSurface();
			// 谱面手势不把舞台变成点击按钮，也不添加按钮角色。
			// 保留浏览器原生拖动和双指缩放；
			// 禁止谱面上的浏览器双击缩放，以免与播放器手势冲突。
			this.stage.style?.setProperty('cursor', 'auto', 'important');
			this.canvas.style.setProperty('cursor', 'auto', 'important');
			this.stage.style?.setProperty('touch-action', 'manipulation');
			this.canvas.style.setProperty('touch-action', 'manipulation');
			this.canvas.style.setProperty('-webkit-tap-highlight-color', 'transparent');

			const DOUBLE_MS = 300, MAX_CONTACT_MS = 400;
			const onPicture = event => event.target === this.stage || event.target === this.canvas || event.target === swipe ||
				(this._watchControlsAtEnd && event.target === this.overlay);
			let contact = null, pending = null, timer = null;
			const clearSingle = () => {
				const previous = pending;
				if (timer != null) clearTimeout(timer);
				pending = timer = null;
				return previous;
			};
			const finishDrag = tap => {
				if (!tap?.axis) return;
				try { if (swipe.hasPointerCapture(tap.id)) swipe.releasePointerCapture(tap.id); } catch (_) {}
				this.finishProgressScrub(tap.scrub);
			};
			const cancel = () => {
				const previous = contact;
				contact = null;
				clearSingle();
				finishDrag(previous);
				this.hideGestureLevel();
			};
			this._cancelStageContact = cancel;
			const samePointer = event => contact && event.pointerId === contact.id;
			const moved = event => Math.hypot(event.clientX - contact.x, event.clientY - contact.y) > 10;
			const nearby = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= (a.type === 'mouse' ? 12 : 24);
			const stillCurrent = tap => !this.exportMode && !this.isLocked && this.isPlaying === tap.playing &&
				this.isPaused === tap.paused && this.getFullscreenOwner() === tap.fullscreen;
			const single = tap => {
				if (!stillCurrent(tap) || this._progressScrub) return;
				if (!this.isPlaying) {
					if (this._watchControlsAtEnd && tap.type === 'touch') {
						if (this.controlsVisible) this.hideControls();
						else this.showControls();
					}
					return;
				}
				if (tap.type === 'mouse' && tap.trusted && (!tap.fullscreen || tap.fullscreen === this.container)) {
					this.togglePause();
					return;
				}
				if (this.isPaused || tap.type === 'mouse') return;
				if (this.controlsVisible) this.hideControls();
				else this.showControls();
			};

			// 操作控制按钮或另一播放器时，
			// 不让先前等待中的谱面点按干扰或被误判为双击。
			document.addEventListener('pointerdown', event => {
				if (((contact || pending) && !onPicture(event)) ||
					(contact && event.pointerType === 'touch' && contact.id !== event.pointerId)) cancel();
			}, { capture: true, passive: true });
			window.addEventListener('blur', cancel);
			window.addEventListener('orientationchange', cancel);
			window.screen?.orientation?.addEventListener?.('change', cancel);
			document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });
			const currentDrag = tap => !this.isLocked && !this.exportMode && tap.chart === this.chart &&
				tap.fullscreen === this.getFullscreenOwner() && (!tap.fullscreen || tap.fullscreen === this.container) &&
				(!tap.scrub || this._progressScrub === tap.scrub);
			const dragPreview = (tap, event) => {
				const seconds = tap.scrubTime + (event.clientX - tap.x) / tap.dragWidth * Math.min(this.audioDuration, 30);
				this.previewProgressScrub(seconds, undefined, tap.scrub);
			};
			this.stage.addEventListener('pointerdown', event => {
				if (!event.isPrimary || event.button !== 0 || !onPicture(event) || this.isLocked || this.exportMode) {
					cancel();
					return;
				}
				const fullscreen = this.getFullscreenOwner();
				const canDrag = swipe && event.target === swipe && event.pointerType === 'touch' &&
					this.isPlaying && this.chart && this.audioDuration > 0 && (!fullscreen || fullscreen === this.container);
				const level = canDrag && fullscreen === this.container && this._chartSwipeVertical && !this._progressScrub;
				contact = { id: event.pointerId, x: event.clientX, y: event.clientY, start: event.timeStamp,
					type: event.pointerType, trusted: event.isTrusted, fullscreen, chart: this.chart,
					dragWidth: canDrag ? this._chartSwipeWidth : 0,
					level: level ? (event.clientX < this._chartSwipeCenter ? 'brightness' : 'volume') : null,
					levelHeight: level ? this._chartSwipeLevelHeight : 0 };
			}, { passive: true });
			this.stage.addEventListener('pointermove', event => {
				if (!samePointer(event)) return;
				const tap = contact;
				if (tap.dragWidth) {
					if (!currentDrag(tap)) { cancel(); return; }
					if (!tap.axis) {
						const dx = Math.abs(event.clientX - tap.x);
						const dy = Math.abs(event.clientY - tap.y);
						// 非自有移动全屏保留页面原生竖拖。全屏仍等待明确的轴向意图。
						if (!tap.level && dy >= 10 && dx < dy * 1.4) { cancel(); return; }
						if (dx >= 14 && dx >= dy * 1.4) {
							tap.scrub = this.beginProgressScrub({ pointer: tap.id });
							if (!tap.scrub) { cancel(); return; }
							tap.scrubTime = tap.scrub.time;
							tap.axis = 'seek';
						} else if (tap.level && dy >= 14 && dy >= dx * 1.4 && !this._progressScrub) {
							tap.initialLevel = tap.level === 'brightness' ? (this._gestureBrightness ?? 1) : this.masterVolume;
							tap.axis = 'level';
						} else return;
						clearSingle();
						this.hideGestureLevel();
						try { swipe.setPointerCapture(tap.id); } catch (_) {}
					}
					if (tap.axis === 'seek') dragPreview(tap, event);
					else if (!this._progressScrub) this.previewGestureLevel(tap, event);
					else cancel();
				} else if (moved(event)) cancel();
			}, { passive: true });
			for (const type of ['pointercancel', 'pointerleave', 'lostpointercapture']) {
				this.stage.addEventListener(type, event => {
					// 触点正常抬起后，隐式指针捕获通常会释放。
					// 此时触点已清空，已记录的点按仍有效。
					if (samePointer(event)) cancel();
				}, { passive: true });
			}
			this.stage.addEventListener('pointerup', event => {
				if (!samePointer(event)) return;
				if (contact.axis) {
					const tap = contact;
					contact = null;
					if (!currentDrag(tap)) this.hideGestureLevel();
					else if (tap.axis === 'seek') dragPreview(tap, event);
					else if (!this._progressScrub) {
						this.previewGestureLevel(tap, event);
						this.hideGestureLevel(720);
					}
					finishDrag(tap);
					return;
				}
				const elapsed = event.timeStamp - contact.start;
				const valid = onPicture(event) && event.isPrimary && event.button === 0 &&
					event.pointerType === contact.type && !moved(event) &&
					elapsed >= 0 && elapsed <= MAX_CONTACT_MS && !this.isLocked;
				const trusted = contact.trusted && event.isTrusted;
				contact = null;
				if (!valid) { clearSingle(); return; }

				const previous = clearSingle();
				const tap = {
					type: event.pointerType, x: event.clientX, y: event.clientY, time: event.timeStamp, trusted,
					playing: this.isPlaying, paused: this.isPaused, fullscreen: this.getFullscreenOwner()
				};
				const wait = previous ? tap.time - previous.time : Infinity;
				const pair = previous && stillCurrent(previous) && previous.type === tap.type &&
					wait >= 0 && wait <= DOUBLE_MS && nearby(tap, previous);
				if (pair && tap.type === 'touch' && this.isPlaying) {
					this.togglePause();
					return;
				}
				if (pair && tap.type === 'mouse' && previous.trusted && tap.trusted &&
					(!tap.fullscreen || tap.fullscreen === this.container)) {
					// 在受信任的输入事件内同步请求全屏；
					// 若延后执行，浏览器的瞬时用户激活可能已失效。
					this.toggleFullscreen();
					return;
				}
				if (previous) single(previous);
				pending = tap;
				timer = setTimeout(() => {
					if (pending !== tap) return;
					timer = null;
					// 若附近的第二个触点还未抬起，
					// 等它抬起或取消再决定是否切换控制栏。
					if (contact && contact.type === tap.type && nearby(tap, contact)) return;
					single(clearSingle());
				}, DOUBLE_MS);
			}, { passive: true });
		}


		bindChartSwipeSurface() {
			if (!(navigator.maxTouchPoints > 0 || this._isTouchDevice) ||
				!window.CSS?.supports?.('touch-action', 'pan-y pinch-zoom')) return null;
			// 单独命中播放画面；画布以外的留黑、系统边缘和操作控件不参与拖动。
			const surface = document.createElement('div');
			surface.className = 'rizplayer-chart-swipe-surface';
			surface.setAttribute('aria-hidden', 'true');
			this.stage.appendChild(surface);
			this._chartSwipeSurface = surface;
			this.ensurePreviewBrightnessScrim();

			const hud = document.createElement('div');
			hud.className = 'rizplayer-gesture-hud';
			hud.setAttribute('aria-hidden', 'true');
			const label = document.createElement('span');
			const meter = document.createElement('div');
			meter.className = 'rizplayer-gesture-meter';
			meter.appendChild(document.createElement('i'));
			hud.appendChild(label);
			hud.appendChild(meter);
			this.stage.appendChild(hud);
			this._gestureHud = { hud, label, meter };
			return surface;
		}

		ensurePreviewBrightnessScrim() {
			if (this._gestureScrim || !this.stage) return this._gestureScrim;
			const scrim = document.createElement('div');
			scrim.className = 'rizplayer-gesture-dim';
			scrim.setAttribute('aria-hidden', 'true');
			this.stage.appendChild(scrim);
			this._gestureScrim = scrim;

			const schedule = () => this.scheduleChartSwipeLayout();
			if (typeof ResizeObserver === 'function') {
				this._chartSwipeObserver = new ResizeObserver(schedule);
				this._chartSwipeObserver.observe(this.stage);
				this._chartSwipeObserver.observe(this.canvas);
			}
			window.addEventListener('resize', schedule, { passive: true });
			window.visualViewport?.addEventListener('resize', schedule, { passive: true });
			window.visualViewport?.addEventListener('scroll', schedule, { passive: true });
			schedule();
			return scrim;
		}

		scheduleChartSwipeLayout() {
			if ((!this._chartSwipeSurface && !this._gestureScrim) || this._chartSwipeFrame != null) return;
			this._chartSwipeFrame = requestAnimationFrame(() => {
				this._chartSwipeFrame = null;
				this.layoutChartSwipeSurface();
			});
		}

		layoutChartSwipeSurface() {
			const surface = this._chartSwipeSurface;
			const view = window.visualViewport;
			const canvas = this.getFullscreenContentBox(this.canvas);
			const stage = this.stage.getBoundingClientRect();
			let w = canvas.width, h = canvas.height, x = canvas.x, y = canvas.y;
			// object-fit: contain 的留黑不属于播放画面。
			if (this.canvas.width > 0 && this.canvas.height > 0 && w > 0 && h > 0) {
				const aspect = this.canvas.width / this.canvas.height;
				const cw = Math.min(w, h * aspect), ch = Math.min(h, w / aspect);
				x += (w - cw) / 2; y += (h - ch) / 2;
				w = cw; h = ch;
			}
			const originX = stage.left + (this.stage.clientLeft || 0), originY = stage.top + (this.stage.clientTop || 0);
			const position = (el, left, top, width, height) => {
				for (const [key, v] of Object.entries({ left: left - originX, top: top - originY, width, height })) {
					const px = Math.round(v * 100) / 100 + 'px';
					if (el.style[key] !== px) el.style[key] = px;
				}
			};
			const scrim = this._gestureScrim;
			if (scrim) {
				// PC 播放画面两侧也接收触摸手势，但调光仍只作用于中央谱面。
				const chartWidth = this.pcMode
					? Math.min(w, h * GAME_MAX_ASPECT * computePcGmScale(w, h)) : w;
				const hasBox = chartWidth > 0 && h > 0;
				if (hasBox) position(scrim, x + (w - chartWidth) / 2, y, chartWidth, h);
				const display = hasBox && this._gestureBrightness < 1 ? 'block' : 'none';
				if (scrim.style.display !== display) scrim.style.display = display;
			}
			if (!surface) return;
			const [safeTop, safeRight, safeBottom, safeLeft] = this.readCustomSafeArea();
			// 触屏加鼠标仍可用手指调节；pointerdown 会排除鼠标触点。
			const vertical = this.isOwnedFullscreen() && window.CSS.supports('touch-action', 'pinch-zoom');
			const edge = view?.offsetLeft || 0, rightEdge = edge + (view?.width || window.innerWidth);
			const left = Math.max(x, stage.left, edge + Math.max(24, safeLeft));
			const right = Math.min(x + w, stage.right, rightEdge - Math.max(24, safeRight));
			const rail = getSongProgressRailGeometry(w, h, this.pcMode);
			const railTop = Math.max(canvas.y + rail.y,
				this.isOwnedFullscreen() ? this.container.getBoundingClientRect().top + safeTop + rail.safeY : -Infinity);
			const top = Math.max(y + 20, stage.top, railTop + rail.height + 4);
			const lowerEdge = (view?.offsetTop || 0) + (view?.height || window.innerHeight);
			const bottom = Math.min(y + h, stage.bottom, vertical ? lowerEdge - Math.max(24, safeBottom) : Infinity);
			const enabled = right - left >= 48 && bottom > top && !(view?.scale > 1.01);
			const withLevels = enabled && vertical && bottom - top >= 72;
			if (this._chartSwipeVertical && (!withLevels || this._chartSwipeLevelHeight !== h ||
				this._chartSwipeCenter !== x + w / 2)) this._cancelStageContact?.();
			this._chartSwipeVertical = withLevels;
			this._chartSwipeWidth = enabled ? w : 0;
			this._chartSwipeCenter = x + w / 2;
			this._chartSwipeLevelHeight = h;
			surface.classList.toggle('vertical', withLevels);
			surface.hidden = !enabled;
			if (enabled) position(surface, left, top, right - left, bottom - top);
		}

		bindPreviewBrightnessSetting() {
			const panel = this.container.querySelector('.rizplayer-drawer-panel');
			if (!panel || !this.stage) return;
			const doc = this.container.ownerDocument;
			const row = doc.createElement('div'), label = doc.createElement('span');
			const input = doc.createElement('input'), result = doc.createElement('span');
			row.className = 'rizplayer-mixer-row rizplayer-brightness-setting';
			label.textContent = '亮度';
			input.type = 'range';
			input.className = 'rizplayer-brightness-slider';
			input.min = '30';
			input.max = '100';
			input.step = '1';
			input.setAttribute('aria-label', '谱面亮度');
			input.title = '只调节谱面预览，不改变系统亮度或导出的画面。';
			result.className = 'rizplayer-mixer-val';
			this._previewBrightnessSetting = { input, result };
			row.append(label, input, result);
			const previous = panel.querySelector('.rizplayer-rate-slider')?.closest('.rizplayer-mixer-row') ||
				panel.querySelector('.rizplayer-speed-slider')?.closest('.rizplayer-mixer-row');
			if (previous) previous.after(row);
			else panel.appendChild(row);
			input.addEventListener('input', () => { if (!this.isLocked) this.setPreviewBrightness(input.value); });
			this.setPreviewBrightness(Math.round(100 * (this._gestureBrightness ?? 1)));
		}

		setPreviewBrightness(percent) {
			const numeric = Number(percent);
			if (!Number.isFinite(numeric)) return Math.round(100 * (this._gestureBrightness ?? 1));
			const level = Math.round(Math.max(30, Math.min(100, numeric)));
			this._gestureBrightness = level / 100;
			const setting = this._previewBrightnessSetting;
			if (setting) {
				const text = level + '%';
				if (setting.input.value !== String(level)) setting.input.value = String(level);
				if (setting.input.getAttribute('aria-valuetext') !== text) setting.input.setAttribute('aria-valuetext', text);
				if (setting.result.textContent !== text) setting.result.textContent = text;
			}
			const scrim = this._gestureScrim || (level < 100 && this.ensurePreviewBrightnessScrim());
			if (scrim) {
				scrim.style.opacity = ((100 - level) / 100).toString();
				scrim.classList.toggle('dimmed', level < 100);
				if (level === 100) scrim.style.display = 'none';
				else if (scrim.style.width && scrim.style.height) scrim.style.display = 'block';
				// Geometry follows the active chart independently of touch gesture eligibility.
				this.scheduleChartSwipeLayout();
			}
			return level;
		}

		previewGestureLevel(tap, event) {
			// 约半个谱面高度覆盖完整幅度。方向和左右都只在起手时确定。
			const delta = (tap.y - event.clientY) / Math.max(120, tap.levelHeight * 0.55);
			const percent = Math.round(Math.max(tap.level === 'brightness' ? 0.3 : 0, Math.min(1, tap.initialLevel + delta)) * 100);
			if (percent === tap.lastLevel || tap.volumeUnsupported) return;
			tap.lastLevel = percent;
			const value = percent / 100;
			if (tap.level === 'brightness') {
				this.setPreviewBrightness(percent);
			} else {
				tap.volumeUnsupported = !this.adjustMasterVolume(value - this.masterVolume, true);
			}
			const { hud, label, meter } = this._gestureHud;
			hud.classList.toggle('right', tap.level === 'volume');
			meter.hidden = tap.volumeUnsupported === true;
			meter.style.setProperty('--rizplayer-level', percent + '%');
			label.textContent = tap.volumeUnsupported ? '请用系统音量键' :
				(tap.level === 'brightness' ? '亮度 ' : '音量 ') + percent + '%';
			hud.classList.add('show');
		}

		hideGestureLevel(delay = 0) {
			if (!this._gestureHud) return;
			if (this._gestureHudTimeout != null) clearTimeout(this._gestureHudTimeout);
			this._gestureHudTimeout = null;
			if (delay) {
				this._gestureHudTimeout = setTimeout(() => this.hideGestureLevel(), delay);
			} else this._gestureHud.hud.classList.remove('show');
		}

		getCustomExportFrame(resolution, width, height) {
			const ratio = arguments.length > 1 ? parseCustomRatio(width, height)
				: this.ratio === 'custom' ? this._customDisplayRatio : null;
			return ratio?.error ? ratio : ratio ? getCustomExportFrame(ratio, resolution) : null;
		}

		setCustomRatio(width, height) {
			if (this.exportMode) return { error: '导出期间不能更改预览比例。', side: 'width' };
			const result = parseCustomRatio(width, height);
			if (result.error) return result;
			if (this.ratio !== 'custom' || this._customDisplayRatio?.label !== result.label) {
				this._customDisplayRatio = result;
				this.setRatio('custom');
			}
			return result;
		}

		setRatio(ratio) {
			if (this.exportMode) return;
			const custom = ratio === 'custom' ? this._customDisplayRatio : null;
			if (!RATIO_PRESETS.includes(ratio) && !custom) return;
			this.clearCustomInlineCanvas();
			this.clearNativeFullscreenCanvas();
			this.ratio = ratio;
			if (this.ratioLabel) {
				this.ratioLabel.dataset.ratio = ratio;
				this.ratioLabel.textContent = custom?.label || RATIO_LABELS[ratio];
			}
			if (custom) {
				this.pcMode = false;
				this.canvas.dataset.ratio = 'custom';
				this.scheduleSongProgressLayout();
				if (this.isOwnedFullscreen()) {
					this.updateCanvasForFullscreen(true);
					this.scheduleFullscreenLayout(true);
				} else {
					this.bindCustomInlineCanvas(custom);
				}
				this.syncWatchDisplay();
				return;
			}
			// 电脑内嵌的「填充」使用 PC 版式，但不改实际选项与导出比例。
			const previewRatio = ratio === 'auto' ? (this.isDesktopInlineFill() ? 'pc' : '9:16') : ratio;
			this.canvas.dataset.ratio = previewRatio;
			this.scheduleSongProgressLayout();

			if (previewRatio === 'pc') {
				// PC 模式：在 16:9 画布中居中绘制 9:16 谱面
				this.pcMode = true;
				this.canvas.width = 1920;
				this.canvas.height = 1080;
				this.canvas.style.aspectRatio = '16/9';

				// 创建离屏谱面画布 (9:16)，高分屏桌面启用 DPR 渲染上限 (最高 2560x1440)
				this.ensureGameCanvas();
				const pcDpr = Math.min(this.maxRenderPixelRatio, Math.max(1, Number(window.devicePixelRatio) || 1));
				this.resizePreview(this.canvas.width, this.canvas.height, pcDpr);

				// 设置谱面画布变换
				this.gameCtx.setTransform(1, 0, 0, 1, 0, 0);
				this.gameCtx.translate(this.gameCanvas.width / 2, this.gameCanvas.height / 2 + this.getJudgeLineOffset());
			} else {
				this.pcMode = false;

				const [width, height] = previewRatio.split(':').map(Number);
				this.resizePreview(1920 * width / height, 1920, 1);

				this.canvas.style.aspectRatio = previewRatio.replace(':', '/');

				// 重置变换
				this.ctx.setTransform(1, 0, 0, 1, 0, 0);
				this.ctx.translate(this.canvas.width / 2, this.canvas.height / 2 + this.getJudgeLineOffset());
			}

			this.syncWatchDisplay();

			// 已全屏时也允许切换比例。
			if (this.container && this.isOwnedFullscreen()) {
				this.updateCanvasForFullscreen(true);
				if (ratio === 'auto') this.scheduleFullscreenLayout(true);
				return;
			}
			// 谱面已加载但未播放时，重绘当前画面
			if (this.chart && (this.isPaused || !this.isPlaying)) {
				this.render(this.pauseTime);
			}
		}

		async load({ startPreview = true } = {}) {
			if (startPreview && this.container.isConnected === false) return;
			if (this.loadingController || (!startPreview && this.chart && (this.audioBuffer || this.html5Audio))) return;

			// 从预播放进入加载时关闭同一个菜单，不留下隐形焦点。
			if (this._openControlPopup?.name === 'drawer')
				this.setControlPopup(null, { immediate: true });
			this.playBtn.disabled = true;
			this.playBtn.style.display = 'none';
			if (this.loadingDiv) {
				this.loadingDiv.classList.remove('is-error');
				this.loadingDiv.style.display = 'flex';
			}
			if (this.loadingText) this.loadingText.textContent = '加载谱面和音频...';

			const controller = this.loadingController = new AbortController();
			const signal = controller.signal;
			let preparation;
			if (startPreview && !previewGuidesPrepared) {
				this._pendingPreviewPreparation = controller;
				preparation = prepareGuidesAfterLoadingPaint(this, signal);
			}
			if (this.chart && (this.audioBuffer || this.html5Audio)) {
				const chart = this.chart, audio = this.audioBuffer || this.html5Audio;
				const difficulty = this.normalDiffs[this.currentDiffIndex];
				try {
					if (preparation) {
						await preparation;
						if (signal.aborted || !this.container.isConnected || this.chart !== chart ||
							(this.audioBuffer || this.html5Audio) !== audio ||
							this.normalDiffs[this.currentDiffIndex] !== difficulty) {
							this.playBtn.disabled = false;
							this.playBtn.style.display = '';
							if (this.loadingDiv) this.loadingDiv.style.display = 'none';
							return;
						}
					}
					// 自然结束后沿用已解码的歌曲，但头尾命中状态需要从头建立。
					this.cancelPreviewHitSounds();
					this.initRenderObjects();
					if (this.pauseTime > 0) this.updateNoteStatesForSeek(this.pauseTime);
					this.startLoadedPreview();
				} finally {
					this._pendingPreviewPreparation = null;
					this.loadingController = null;
				}
				return;
			}
			let loadedAudio;
			let reusedAudio = false;
			try {
				if (!this.audioContext) {
					const AudioCtx = window.AudioContext || window.webkitAudioContext;
					try {
						this.audioContext = new AudioCtx({ latencyHint: 0 });
					} catch (_) {
						try {
							this.audioContext = new AudioCtx({ latencyHint: 'interactive' });
						} catch (_2) {
							this.audioContext = new AudioCtx();
						}
					}
				}
				if (!this.texturesLoaded && this.assetsPath) {
					this.loadTextures();
				}
				let earlyChart;
				if (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted') {
					const initDiff = this.normalDiffs[this.currentDiffIndex];
					const url = this.getUrls(initDiff).chart;
					const lookahead = new AbortController();
					signal.addEventListener('abort', () => lookahead.abort(signal.reason), { once: true });
					const request = this.loadPreviewChart(url, lookahead.signal, initDiff);
					request.catch(() => {});
					earlyChart = { url, lookahead, request };
					await this.audioContext.resume();
					signal.throwIfAborted();
				}

				const diff = this.normalDiffs[this.currentDiffIndex];
				const urls = this.getUrls(diff);
				this.syncDiffBarUI();

				if (earlyChart && earlyChart.url !== urls.chart) {
					earlyChart.lookahead.abort();
					earlyChart = null;
				}
				const chartRequest = earlyChart ? earlyChart.request : this.loadPreviewChart(urls.chart, signal, diff);
				let audioRequest;
				if (this.audioBuffer && this._previewDecodedAudioUrl === urls.audio) {
					reusedAudio = true;
					audioRequest = Promise.resolve({ buffer: this.audioBuffer, element: null, duration: this.audioDuration || this.audioBuffer.duration });
				} else {
					audioRequest = this.loadPreviewAudio(urls.audio, signal).then(audio => {
						loadedAudio = audio;
						return audio;
					});
				}
				const [chart, audio] = await Promise.all([chartRequest, audioRequest, this.loadHitSounds(), preparation]);
				signal.throwIfAborted();
				if (startPreview && !this.container.isConnected) throw new Error('Player detached while loading');
				const selected = this.getUrls(this.normalDiffs[this.currentDiffIndex]);
				if (selected.chart !== urls.chart || selected.audio !== urls.audio) {
					throw new Error('Chart selection changed while loading');
				}

				this.chart = chart;
				this.audioBuffer = audio.buffer;
				this._previewDecodedAudioUrl = audio.buffer ? urls.audio : null;
				this.html5Audio = audio.element;
				this.useHtml5Audio = !!audio.element;
				this.audioDuration = audio.duration;
				this.probeAnomalyChart();
				this.initRenderObjects();
				if (startPreview) this.startLoadedPreview();
			} catch (error) {
				const showError = startPreview && !signal.aborted && this.container.isConnected;
				controller.abort();
				if (loadedAudio?.element) {
					loadedAudio.element.removeAttribute('src');
					loadedAudio.element.load();
				}
				this.chart = null;
				if (!reusedAudio) {
					this.audioBuffer = null;
					this._previewDecodedAudioUrl = null;
					this.audioDuration = 0;
				}
				this.html5Audio = null;
				this.useHtml5Audio = false;
				this.updateSongProgress(null);
				this.playBtn.disabled = false;
				this.playBtn.style.display = '';
				if (this.loadingDiv) {
					this.loadingDiv.classList.toggle('is-error', showError);
					this.loadingDiv.style.display = showError ? 'flex' : 'none';
				}
				if (showError && this.loadingText) {
					const msg = String(error?.message || '');
					this.loadingText.textContent = msg.includes('404')
						? '该难度谱面暂未收录或路径不存在 (404)'
						: msg.includes('JSON') || error instanceof SyntaxError
							? '谱面数据解析失败，点击播放重试'
							: '谱面或音频加载失败，点击播放重试';
				}
			} finally {
				this._pendingPreviewPreparation = null;
				this.loadingController = null;
				if (!startPreview) {
					this.playBtn.disabled = false;
					this.playBtn.style.display = '';
					if (this.loadingDiv) this.loadingDiv.style.display = 'none';
				}
			}
		}

		startLoadedPreview(skipIntro = false) {
			if (this.loadingDiv) this.loadingDiv.style.display = 'none';
			this.overlay.classList.add('hidden');
			this.container.querySelector('.rizplayer-controls-wrapper').classList.add('visible');
			this._watchFinished = false;
			this.syncWatchDisplay();
			const skip = skipIntro || this._watchSkipIntroOnce;
			this._watchSkipIntroOnce = false;
			this._watchIntroStarted = false;
			if (!skip && this.pauseTime <= 0 && this.beginWatchPhase('intro')) return;
			if (this.pauseTime === 0) {
				this.pauseTime = -NATIVE_PRE_ROLL_SECONDS;
				this.updateNoteStatesForSeek(this.pauseTime);
			}
			this.start();
		}

		parseRizChartJson(rawText) {
			const text = typeof rawText === 'string' && rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : String(rawText ?? '');
			try {
				return JSON.parse(text);
			} catch (_) {
				// 兼容 Python UnityPy 导出的裸 Infinity / -Infinity / NaN（例如极端机关 AT 谱面）
				const sanitized = text
					.replace(/([:\[,\s])-Infinity(?=[,\]\}\s])/g, '$1-1e308')
					.replace(/([:\[,\s])\+?Infinity(?=[,\]\}\s])/g, '$11e308')
					.replace(/([:\[,\s])-?NaN(?=[,\]\}\s])/g, '$10');
				return JSON.parse(sanitized);
			}
		}

		async _readResponseBytesIdle(response, controller, idleTimeout = 20000) {
			if (!response.body || typeof response.body.getReader !== 'function') {
				const fallbackTimer = setTimeout(() => controller.abort(new Error('Read timeout')), Math.max(60000, idleTimeout * 3));
				try {
					return await response.arrayBuffer();
				} finally {
					clearTimeout(fallbackTimer);
				}
			}
			const reader = response.body.getReader();
			const chunks = [];
			let total = 0;
			let idleTimer = null;
			const armIdle = () => {
				if (idleTimer != null) clearTimeout(idleTimer);
				idleTimer = setTimeout(() => controller.abort(new Error('Read stall timeout')), idleTimeout);
			};
			try {
				armIdle();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (value && value.byteLength > 0) {
						chunks.push(value);
						total += value.byteLength;
						armIdle();
					}
				}
			} finally {
				if (idleTimer != null) clearTimeout(idleTimer);
				try { reader.releaseLock(); } catch (_) {}
			}
			const merged = new Uint8Array(total);
			let offset = 0;
			for (let i = 0; i < chunks.length; i++) {
				merged.set(chunks[i], offset);
				offset += chunks[i].byteLength;
			}
			return merged.buffer;
		}

		async readPreviewAsset(url, signal, read, connectTimeout = 15000, idleTimeout = 20000) {
			signal.throwIfAborted();
			const controller = new AbortController();
			const abort = () => controller.abort(signal.reason);
			signal.addEventListener('abort', abort, { once: true });
			// 预留充足连接时间以容纳网盘 302 签名解析及跳转目标二次 TLS 握手；绝不把正常 302 跳转判为失败
			let timer = setTimeout(() => controller.abort(new Error('Connect timeout')), connectTimeout);
			try {
				const response = await fetch(url, { mode: 'cors', redirect: 'follow', signal: controller.signal });
				clearTimeout(timer);
				timer = null;
				if (!response.ok) throw new Error('HTTP ' + response.status);
				return await read(response, controller, idleTimeout);
			} finally {
				if (timer != null) clearTimeout(timer);
				signal.removeEventListener('abort', abort);
			}
		}

		getCandidateChartUrls(primaryUrl, diffStr) {
			const urls = [primaryUrl];
			if (this.chartUrl && this.audioUrl) return urls;
			const { variant, base } = this.parseDiff(diffStr ?? this.normalDiffs?.[this.currentDiffIndex]);
			const effVariant = variant || (this.anomalyOn && this.declaredVariant ? this.declaredVariant : null);
			const vp = effVariant ? effVariant + '_' : '';
			const names = [];
			if (this.mappedAudioName) names.push(this.mappedAudioName);
			if (this.mappedChartName) names.push(this.mappedChartName.toLowerCase());
			if (this.songName) {
				const safe = this.songName.replace(/[\\/:\*\?"<>\|]/g, '-');
				names.push(encodeURIComponent(safe), encodeURIComponent(safe.replace(/\s+/g, '')));
			}
			for (const name of names) {
				if (!name) continue;
				const cand = 'https://pan.rizwiki.cn/d/chart/' + vp + name + '_' + base + '.json';
				if (!urls.includes(cand)) urls.push(cand);
			}
			return urls;
		}

		async loadSingleChartUrl(url, signal) {
			const parseResp = async (response, controller, idleTimeout) => {
				const bytes = await this._readResponseBytesIdle(response, controller, idleTimeout);
				const text = new TextDecoder('utf-8').decode(bytes);
				const chart = this.parseRizChartJson(text);
				if (!chart || typeof chart !== 'object' || !Array.isArray(chart.lines)) {
					const code = Number(chart?.code);
					const msg = String(chart?.message || '');
					throw new Error((code === 404 || code === 400 || /not\s*found/i.test(msg)) ? 'HTTP 404' : 'Invalid chart JSON');
				}
				return chart;
			};
			const source = new URL(url, document.baseURI);
			if (source.origin === 'https://pan.rizwiki.cn' && !source.search && source.pathname.startsWith('/d/chart/')) {
				const cdnUrl = 'https://rizwiki.guguwo.top/media-cdn/chart/' + source.pathname.slice('/d/chart/'.length);
				try {
					return await this.readPreviewAsset(cdnUrl, signal, parseResp, 15000, 20000);
				} catch (_) {
					signal.throwIfAborted();
				}
				const proxyUrl = new URL(source.href);
				proxyUrl.pathname = proxyUrl.pathname.replace('/d/chart/', '/p/chart/');
				try {
					return await this.readPreviewAsset(proxyUrl.href, signal, parseResp, 15000, 20000);
				} catch (_) {
					signal.throwIfAborted();
				}
			}
			return this.readPreviewAsset(url, signal, parseResp, 15000, 20000);
		}

		async loadPreviewChart(url, signal, diffStr) {
			const candidates = this.getCandidateChartUrls(url, diffStr);
			let lastErr;
			for (let i = 0; i < candidates.length; i++) {
				try {
					const chart = await this.loadSingleChartUrl(candidates[i], signal);
					if (chart && Array.isArray(chart.lines)) return chart;
					throw new Error('Invalid chart JSON');
				} catch (err) {
					signal.throwIfAborted();
					lastErr = err;
				}
			}
			throw lastErr || new Error('Chart load failed');
		}

		async _tryDecodeAudioUrl(targetUrl, signal) {
			const bytes = await this.readPreviewAsset(targetUrl, signal, async (response, controller, idleTimeout) => {
				const ct = String(response.headers?.get('content-type') || '').toLowerCase();
				if (ct.startsWith('application/json') || ct.startsWith('text/html')) {
					throw new Error('Invalid audio content-type: ' + ct);
				}
				return this._readResponseBytesIdle(response, controller, idleTimeout);
			}, 15000, 20000);
			if (bytes.byteLength < 1000) throw new Error('Audio file is too small');
			const buffer = await this.audioContext.decodeAudioData(bytes);
			signal.throwIfAborted();
			return { buffer, element: null, duration: buffer.duration };
		}

		async loadPreviewAudio(url, signal) {
			const source = new URL(url, document.baseURI);
			const isPanDirect = source.origin === 'https://pan.rizwiki.cn' && !source.search && /^\/d\/song\/([^/]+)\.mp3$/.test(source.pathname);
			const audioKey = isPanDirect ? source.pathname.match(/^\/d\/song\/([^/]+)\.mp3$/)?.[1] : null;
			const scriptPath = window.mw?.config?.get('wgScriptPath');
			const backup = audioKey && typeof scriptPath === 'string'
				? scriptPath + '/rest.php/rizplayer/v1/preview-audio/' + audioKey
				: null;

			// 构造网盘直链候选（兼容 Track_mapping 大小写差异）与网盘 /p/ 同源代理候选，严格坚持“网盘优先、Wiki 兜底”
			const panDirectUrls = [url];
			if (audioKey && audioKey !== audioKey.toLowerCase()) {
				const lowerDirect = 'https://pan.rizwiki.cn/d/song/' + audioKey.toLowerCase() + '.mp3';
				if (!panDirectUrls.includes(lowerDirect)) panDirectUrls.push(lowerDirect);
			}
			const panProxyUrls = [];
			if (audioKey) {
				panProxyUrls.push('https://pan.rizwiki.cn/p/song/' + audioKey + '.mp3');
				if (audioKey !== audioKey.toLowerCase()) {
					panProxyUrls.push('https://pan.rizwiki.cn/p/song/' + audioKey.toLowerCase() + '.mp3');
				}
			}

			const cdnAudioUrls = [];
			if (audioKey) {
				cdnAudioUrls.push('https://rizwiki.guguwo.top/media-cdn/song/' + audioKey + '.mp3');
				if (audioKey !== audioKey.toLowerCase()) {
					cdnAudioUrls.push('https://rizwiki.guguwo.top/media-cdn/song/' + audioKey.toLowerCase() + '.mp3');
				}
			}

			// 第 0 层（CDN 优先）：走 EdgeOne /media-cdn/song/ 缓存中转（支持 CORS 与 Range，失败自动回退网盘）
			for (let i = 0; i < cdnAudioUrls.length; i++) {
				const cdnUrl = cdnAudioUrls[i];
				try {
					return await this._tryDecodeAudioUrl(cdnUrl, signal);
				} catch (err) {
					signal.throwIfAborted();
					if (!String(err?.message || '').startsWith('HTTP ')) {
						try {
							return await this.loadStreamingPreviewAudio(cdnUrl, signal);
						} catch (_) {
							signal.throwIfAborted();
						}
					}
				}
			}

			// 第 1 层 & 第 2 层：优先走网盘 /d/song/（带一次 302 跳转）
			// 注意：跨域 fetch({ mode: 'cors' }) 遇到 302 跳转到第三方存储域名时，浏览器规范会将 Origin 置为 null，
			// 若存储节点未返回 Access-Control-Allow-Origin: *，fetch 会报 TypeError，但原生 <audio> 无需 CORS 即可正常跟随 302 直连网盘存储！
			for (let i = 0; i < panDirectUrls.length; i++) {
				const directUrl = panDirectUrls[i];
				let fetchErr = null;
				const skipCorsFetch = isPanDirect && RizPlayer._panDirectCorsBlockedUntil > Date.now();
				if (!skipCorsFetch) {
					try {
						return await this._tryDecodeAudioUrl(directUrl, signal);
					} catch (err) {
						signal.throwIfAborted();
						fetchErr = err;
					}
				}
				const errMsg = String(fetchErr?.message || '');
				// 只要不是网盘明确返回 404，立即用 <audio> 原生跟随网盘 302 跳转（零 Wiki 流量消耗）
				if (errMsg !== 'HTTP 404') {
					try {
						const streamed = await this.loadStreamingPreviewAudio(directUrl, signal);
						if (isPanDirect && fetchErr && !errMsg.startsWith('HTTP ')) {
							// 记录网盘 302 目标未开放跨域 fetch（但 <audio> 跟随 302 正常），10 分钟内免除重复失败的预探测
							RizPlayer._panDirectCorsBlockedUntil = Date.now() + 600000;
						}
						return streamed;
					} catch (_) {
						signal.throwIfAborted();
					}
				}
			}

			// 第 3 层：若网盘 /d/song/ 302 目标被客户端拦截，尝试网盘自身的 /p/song/ 端点（仍不消耗 Wiki 服务器资源）
			for (let i = 0; i < panProxyUrls.length; i++) {
				const proxyUrl = panProxyUrls[i];
				try {
					return await this._tryDecodeAudioUrl(proxyUrl, signal);
				} catch (err) {
					signal.throwIfAborted();
					if (String(err?.message || '') !== 'HTTP 404') {
						try {
							return await this.loadStreamingPreviewAudio(proxyUrl, signal);
						} catch (_) {
							signal.throwIfAborted();
						}
					}
				}
			}

			// 第 4 层（真正兜底）：仅当网盘所有直链 302 与代理均彻底不可用时，才回退到 Wiki 的 preview-audio 接口
			if (backup) {
				try {
					return await this._tryDecodeAudioUrl(backup, signal);
				} catch (_) {
					signal.throwIfAborted();
				}
				return await this.loadStreamingPreviewAudio(backup, signal);
			}
			throw new Error('Audio load failed');
		}

		async loadStreamingPreviewAudio(url, signal) {
			signal.throwIfAborted();
			const element = new Audio();
			element.preload = 'auto';
			element.playsInline = true;
			await new Promise((resolve, reject) => {
				let settleTimer = null;
				const checkBufferedEnough = () => {
					try {
						const buf = element.buffered;
						if (buf && buf.length > 0) {
							const end = buf.end(buf.length - 1);
							const dur = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : Infinity;
							if (end >= Math.min(2.5, dur * 0.5)) return true;
						}
					} catch (_) {}
					return false;
				};
				const finish = error => {
					clearTimeout(timer);
					if (settleTimer != null) clearTimeout(settleTimer);
					signal.removeEventListener('abort', onAbort);
					element.oncanplay = null;
					element.oncanplaythrough = null;
					element.onprogress = null;
					element.onerror = null;
					if (error) {
						element.removeAttribute('src');
						element.load();
						reject(error);
					} else {
						resolve();
					}
				};
				const onAbort = () => finish(signal.reason);
				// 预留 20s 容纳网盘冷启动 302 跳转及首段音频预缓冲
				const timer = setTimeout(() => finish(new Error('Audio timeout')), 20000);
				signal.addEventListener('abort', onAbort, { once: true });
				element.oncanplaythrough = () => finish();
				element.onprogress = () => {
					if (element.readyState >= 3 && checkBufferedEnough()) finish();
				};
				element.oncanplay = () => {
					if (checkBufferedEnough()) {
						finish();
						return;
					}
					if (settleTimer == null) {
						settleTimer = setTimeout(() => finish(), 900);
					}
				};
				element.onerror = () => finish(new Error('Audio playback failed'));
				element.src = url;
				element.load();
			});
			const dur = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : 180;
			return { buffer: null, element, duration: dur };
		}

		parseDiff(diffStr) {
			// "mr_IN13" / "CN_EZ" → {variant, base}；"IN13" / "SP15" → {variant:null, base}
			const s = String(diffStr || '');
			const m = s.match(/^(mr|cn)[_ ]?([A-Za-z]+)/i);
			if (m) {
				return { variant: m[1].toLowerCase(), base: m[2].toUpperCase() };
			}
			const base = s.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() || 'IN';
			return { variant: null, base };
		}

		getDiffColor(diffStr) {
			// 优先使用难度项的自定义颜色 (模板参数 colorN)。
			if (this.customDiffColors && Object.keys(this.customDiffColors).length) {
				const slot = this._colorSlotFor(diffStr);
				if (slot && this.customDiffColors[slot]) return this.customDiffColors[slot];
			}
			const { variant, base } = this.parseDiff(diffStr);
			const effVariant = variant || (this.anomalyOn ? this.declaredVariant : null);
			if (effVariant && this.diffColors[effVariant.toUpperCase()]) {
				return this.diffColors[effVariant.toUpperCase()];
			}
			return this.diffColors[base] || '#ABCDEF';
		}

		_colorSlotFor(diffStr) {
			// 找到 diffStr 对应的 colorN 位置 (从 1 开始)：
			// - 启用异象/CN 时，优先匹配同一基础难度的变体槽位（如 mr_IN13），再回退到首个同变体项
			// - 否则取普通难度的准确位置
			const diffs = this.difficulties || [];
			const { variant, base } = this.parseDiff(diffStr);
			const effVariant = variant || (this.anomalyOn ? this.declaredVariant : null);
			if (effVariant) {
				let firstMatch = null;
				for (let i = 0; i < diffs.length; i++) {
					const parsed = this.parseDiff(diffs[i]);
					if (parsed.variant && parsed.variant.toLowerCase() === effVariant.toLowerCase()) {
						if (firstMatch === null) firstMatch = String(i + 1);
						if (parsed.base === base) return String(i + 1);
					}
				}
				return firstMatch;
			}
			const idx = diffs.indexOf(diffStr);
			return idx >= 0 ? String(idx + 1) : null;
		}

		getVariantLabel() {
			return this.declaredVariant === 'cn' ? '国服谱' : '异象谱';
		}

		getVariantShortPrefix() {
			return this.declaredVariant === 'cn' ? '国服' : '异象';
		}

		hasVariantForDiff(diffStr) {
			if (!this.hasAnomaly) return false;
			if (!this.variantBaseMap || this.variantBaseMap.size === 0) return true;
			return this.variantBaseMap.has(this.parseDiff(diffStr).base);
		}

		findFallbackVariantDiffIndex() {
			for (let i = this.normalDiffs.length - 1; i >= 0; i--) {
				if (this.hasVariantForDiff(this.normalDiffs[i])) return i;
			}
			return this.currentDiffIndex;
		}

		getEffectiveDiffDisplay() {
			const diff = this.normalDiffs[this.currentDiffIndex] || 'IN';
			return (this.anomalyOn && this.hasAnomaly) ? `${this.getVariantShortPrefix()} ${diff}` : diff;
		}

		getEffectiveWatchCreditKey() {
			const diff = this.normalDiffs?.[this.currentDiffIndex];
			if (this.anomalyOn && this.hasAnomaly && this.variantBaseMap) {
				const entry = this.variantBaseMap.get(this.parseDiff(diff).base);
				if (entry?.raw) return watchChartCreditKey(entry.raw);
			}
			return watchChartCreditKey(diff);
		}

		initDiffBar() {
			if (!this.header) return;
			const doc = this.container.ownerDocument || document;
			let inner = this.header.querySelector('.rizplayer-diff-bar-inner');
			if (!inner) {
				// 兼容 MediaWiki 解析缓存中的旧纯文本顶栏，在客户端无感升级为直观胶囊顶栏
				this.header.textContent = '';
				inner = doc.createElement('div');
				inner.className = 'rizplayer-diff-bar-inner';
				const pillsWrap = doc.createElement('div');
				pillsWrap.className = 'rizplayer-diff-pills';
				pillsWrap.setAttribute('role', 'group');
				pillsWrap.setAttribute('aria-label', '谱面难度');
				for (let i = 0; i < this.normalDiffs.length; i++) {
					const pill = doc.createElement('button');
					pill.type = 'button';
					pill.className = 'rizplayer-diff-pill';
					pill.dataset.diffIndex = String(i);
					pill.textContent = this.normalDiffs[i];
					pillsWrap.appendChild(pill);
				}
				inner.appendChild(pillsWrap);
				if (this.hasAnomaly) {
					const vBtn = doc.createElement('button');
					vBtn.type = 'button';
					vBtn.className = 'rizplayer-diff-variant-btn';
					vBtn.dataset.variant = this.declaredVariant || 'mr';
					const ns = 'http://www.w3.org/2000/svg';
					const svg = doc.createElementNS(ns, 'svg');
					svg.setAttribute('viewBox', '0 0 24 24');
					svg.setAttribute('fill', 'currentColor');
					svg.setAttribute('aria-hidden', 'true');
					const path = doc.createElementNS(ns, 'path');
					path.setAttribute('d', 'M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2L12 2z');
					svg.appendChild(path);
					const span = doc.createElement('span');
					span.textContent = this.getVariantLabel();
					vBtn.append(svg, span);
					inner.appendChild(vBtn);
				}
				this.header.appendChild(inner);
			}
			this._diffPills = Array.from(inner.querySelectorAll('.rizplayer-diff-pill'));
			for (const pill of this._diffPills) {
				if (pill.dataset.rizBound) continue;
				pill.dataset.rizBound = '1';
				pill.addEventListener('click', (event) => {
					event.stopPropagation();
					const idx = Number.parseInt(pill.dataset.diffIndex, 10);
					if (Number.isInteger(idx)) this.selectDifficulty(idx);
				});
			}
			this._diffVariantBtn = inner.querySelector('.rizplayer-diff-variant-btn');
			if (this._diffVariantBtn && !this._diffVariantBtn.dataset.rizBound) {
				this._diffVariantBtn.dataset.rizBound = '1';
				this._diffVariantBtn.addEventListener('click', (event) => {
					event.stopPropagation();
					this.toggleAnomaly();
				});
			}
			// 隐藏旧模板抽屉里重复的异象按钮行，避免与顶栏胶囊重复
			const legacyAnomalyBtn = this.container.querySelector('.rizplayer-drawer-panel .rizplayer-anomaly-btn');
			if (legacyAnomalyBtn) {
				const legacyRow = legacyAnomalyBtn.closest('.rizplayer-mixer-row');
				if (legacyRow) legacyRow.style.display = 'none';
				else legacyAnomalyBtn.classList.add('hidden');
			}
			this.syncDiffBarUI();
		}

		syncDiffBarUI() {
			if (!this.header) return;
			const curDiff = this.normalDiffs[this.currentDiffIndex] || 'IN';
			this.header.style.backgroundColor = this.getDiffColor(curDiff);
			this.header.classList.toggle('has-variant', this.hasAnomaly);
			this.header.classList.toggle('is-variant-active', Boolean(this.anomalyOn && this.hasAnomaly));
			if (this._diffPills?.length) {
				const variantLabel = this.getVariantLabel();
				for (let i = 0; i < this._diffPills.length; i++) {
					const pill = this._diffPills[i];
					const idx = Number.parseInt(pill.dataset.diffIndex, 10);
					const nd = this.normalDiffs[idx];
					const active = idx === this.currentDiffIndex;
					const noVar = Boolean(this.anomalyOn && this.hasAnomaly && nd && !this.hasVariantForDiff(nd));
					pill.classList.toggle('active', active);
					pill.classList.toggle('no-variant', noVar);
					pill.setAttribute('aria-pressed', active ? 'true' : 'false');
					if (noVar) pill.title = `该难度无${variantLabel}，点击切回普通谱`;
					else pill.removeAttribute('title');
				}
			} else {
				this.header.textContent = this.getEffectiveDiffDisplay();
			}
			if (this._diffVariantBtn) {
				const active = Boolean(this.anomalyOn && this.hasAnomaly);
				const label = this.getVariantLabel();
				this._diffVariantBtn.hidden = !this.hasAnomaly;
				this._diffVariantBtn.classList.toggle('active', active);
				this._diffVariantBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
				this._diffVariantBtn.title = active ? `当前为${label}，点击切回普通谱` : `切换至${label}`;
			}
		}

		getUrls(diffStr) {
			// 优先使用显式提供的 URL
			if (this.chartUrl && this.audioUrl) {
				return {
					chart: this.chartUrl,
					audio: this.audioUrl
				};
			}

			const { variant, base } = this.parseDiff(diffStr);
			// 当前难度没有变体时，切换开关应用模板声明的 mr 或 cn。
			const effVariant = variant || (this.anomalyOn && this.declaredVariant ? this.declaredVariant : null);

			// 优先使用服务器映射的文件名，否则使用原曲名。
			let chartName, audioName;
			if (this.mappedChartName || this.mappedAudioName) {
				chartName = this.mappedChartName || this.mappedAudioName;
				audioName = this.mappedAudioName || this.mappedChartName;
			} else {
				// 回退到原曲名
				const safeName = this.songName.replace(/[\\/:\*\?"<>\|]/g, '-');
				chartName = encodeURIComponent(safeName);
				audioName = chartName;
			}

			const variantPrefix = effVariant ? effVariant + '_' : '';
			return {
				chart: `https://pan.rizwiki.cn/d/chart/${variantPrefix}${chartName}_${base}.json`,
				audio: `https://pan.rizwiki.cn/d/song/${audioName}.mp3`
			};
		}

		toggleAnomaly() {
			if (!this.hasAnomaly) return;
			const wasPlaying = this.isPlaying && !this.isPaused;
			this.anomalyOn = !this.anomalyOn;

			// 若当前难度（如 Dot-Line 的 SP III）无对应异象谱，自动落到最高阶有效变体难度，避免 404。
			if (this.anomalyOn && !this.hasVariantForDiff(this.normalDiffs[this.currentDiffIndex])) {
				this.currentDiffIndex = this.findFallbackVariantDiffIndex();
			}

			const legacyBtn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (legacyBtn) legacyBtn.classList.toggle('active', this.anomalyOn);
			this.syncDiffBarUI();

			if (this.loadingController) {
				this.loadingController.abort();
				this.loadingController = null;
				this.playBtn.disabled = false;
				this.playBtn.style.display = '';
				if (this.loadingDiv) {
					this.loadingDiv.classList.remove('is-error');
					this.loadingDiv.style.display = 'none';
				}
			} else if (this.loadingDiv?.classList.contains('is-error')) {
				this.loadingDiv.classList.remove('is-error');
				this.loadingDiv.style.display = 'none';
			}
			if (this.chart) {
				this.stop();
				this.releaseChartMemory();
			}
			if (wasPlaying) {
				void this.load();
			}
		}

		probeAnomalyChart() {
			// 仅在声明了 mr_/cn_ 且未显式提供 URL 时启用变体切换（已在 init 阶段立即可见）。
			this.hasAnomaly = this.declaredVariant !== null && !(this.chartUrl && this.audioUrl);
			if (this._diffVariantBtn) {
				this._diffVariantBtn.hidden = !this.hasAnomaly;
			}
			const btn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (btn) {
				if (this._diffVariantBtn || !this.hasAnomaly) btn.classList.add('hidden');
				else btn.classList.remove('hidden');
			}
			this.syncDiffBarUI();
		}

		async loadHitSounds() {
			// 创建打击音音量控制用的 GainNode（串联 0ms 软限幅，对齐原版 1.5x 打击响度）
			if (this.audioContext && !this.hitGainNode) {
				if (!this.masterGainNode) {
					this.masterGainNode = this.audioContext.createGain();
					this.masterGainNode.gain.value = this.masterVolume;
					this.masterGainNode.connect(this.audioContext.destination);
				}
				if (!this._hitLimiter) {
					this._hitLimiter = createZeroLatencySoftClipper(this.audioContext);
					if (this._hitLimiter) this._hitLimiter.output.connect(this.masterGainNode);
				}
				this.hitGainNode = this.audioContext.createGain();
				this.hitGainNode.gain.value = this.hitVolume * NATIVE_HITFX_GAIN_SCALE;
				this.hitGainNode.connect(this._hitLimiter ? this._hitLimiter.input : this.masterGainNode);
			}

			// 1. 先立即解码内嵌无损 WAV（0ms 就绪不阻塞首拍）并裁去前导静音
			const sfx = window.RIZPLAYER_SFX || {};
			const names = ['hit', 'drag'];
			for (let i = 0; i < names.length; i++) {
				if (this.hitBuffers[i]) continue;
				const dataUri = sfx[names[i]];
				if (!dataUri || !this.audioContext) continue;
				try {
					const bin = atob(dataUri.slice(dataUri.indexOf(',') + 1));
					const bytes = new Uint8Array(bin.length);
					for (let j = 0; j < bin.length; j++) {
						bytes[j] = bin.charCodeAt(j);
					}
					const decoded = await this.audioContext.decodeAudioData(bytes.buffer);
					this.hitBuffers[i] = trimAudioBufferLeadingSilence(this.audioContext, decoded);
				} catch (e) {
					// 打击音保持静音
				}
			}

			// 2. 后台升级为与导出同源的原生双声道立体声 WAV（resources/audio/{hit,drag}.wav），不阻塞首拍播放
			if (this.assetsPath && this.audioContext && typeof fetch === 'function' && !this._stereoHitUpgradeStarted) {
				this._stereoHitUpgradeStarted = true;
				const ctx = this.audioContext;
				const base = this.assetsPath;
				names.forEach((sound, idx) => {
					fetch(base + '/audio/' + sound + '.wav')
						.then(res => (res.ok ? res.arrayBuffer() : null))
						.then(ab => (ab && this.audioContext === ctx && ctx.state !== 'closed' ? ctx.decodeAudioData(ab) : null))
						.then(decoded => {
							if (decoded && this.audioContext === ctx && ctx.state !== 'closed') {
								this.hitBuffers[idx] = trimAudioBufferLeadingSilence(ctx, decoded);
							}
						})
						.catch(() => {});
				});
			}
		}

		playHitSound(type, scheduleCtxTime = 0) {
			if (this._watchPhase && !this.exportMode) return;
			// 只处理 Tap、Drag 和 Hold；Drag 使用单独的打击音。
			if (!isPlayableNoteType(type)) return;
			const bufferIndex = type === 1 ? 1 : 0;

			// 导出时收集打击事件，不播放打击音
			if (this.exportMode) {
				this.hitSoundEvents.push({
					time: this.currentExportTime,
					type: bufferIndex  // 音效类型：0=hit，1=drag
				});
				return;
			}

			if (this._progressScrub || this.container.isConnected === false) return;
			const buffer = this.hitBuffers[bufferIndex] || this.hitBuffers[0];

			if (buffer && this.audioContext && this.hitGainNode) {
				const nowCtx = this.audioContext.currentTime;
				const startAt = scheduleCtxTime > nowCtx ? scheduleCtxTime : 0;
				const stopPrevAt = scheduleCtxTime > nowCtx ? scheduleCtxTime : nowCtx;

				// 对齐 SEPlayer::PlaySeWithVolume (0x1D71FCC): 每种音效 10 路轮转声道池，满 10 路按预定时刻优雅顶替最早声道
				const pools = this._seVoicePools ||= [new Array(10).fill(null), new Array(10).fill(null)];
				const cursors = this._seVoiceCursors ||= [0, 0];
				const pool = pools[bufferIndex];
				const slot = cursors[bufferIndex] = (cursors[bufferIndex] + 1) % 10;
				const prev = pool[slot];
				if (prev) {
					try { prev.stop(stopPrevAt); } catch (_) {}
				}

				const source = this.audioContext.createBufferSource();
				source.buffer = buffer;
				source.connect(this.hitGainNode);
				const active = this._previewHitSources ||= new Set();
				active.add(source);
				pool[slot] = source;
				source.onended = () => {
					active.delete(source);
					if (pool[slot] === source) pool[slot] = null;
				};
				source.start(startAt);
			}
		}

		setHitVolume(volume) {
			this.hitVolume = Math.max(0, Math.min(1, volume));
			if (this.hitGainNode) {
				this.hitGainNode.gain.value = this.hitVolume * NATIVE_HITFX_GAIN_SCALE;
			}
		}

		initRenderObjects() {
			this.guideArcGeometry = null; this._glGuideArcGeometry = null;
			this._glJoinedBaseCache = null; this._glJoinedScaledCache = null; this._nativeJoinedGeomCache = null;
			this._nativeNoteDepthPrevious = null;
			this._hasMovingNoteDepth = false;
			this.canvasInstances = [];
			this.lineInstances = [];
			this.judgedLineDepthPlan = [];
			this.noteInstances = [];
			this.hitEffects = [];
			this._audioHitTimeline = null;
			this._audioHitCursor = 0;

			// 尚未加载时加载贴图
			if (!this.texturesLoaded && this.assetsPath) {
				this.loadTextures();
			} else if (!this.exportMode && this.assetsPath && this._hitFxSource?.settled && !this._hitFxSource.current) {
				// 重播时重试此前失败的图集，不阻塞播放，也不重载其他贴图。
				this.selectHitFxSource(normalizeHitFxQuality(this.hitFxQuality));
			}

			// 校验谱面结构
			if (!this.chart.canvasMoves) this.chart.canvasMoves = [];
			if (!this.chart.lines) this.chart.lines = [];
			if (!this.chart.bpmShifts) this.chart.bpmShifts = [];
			applyChartMirror(this.chart, Boolean(this._chartMirrored));

			// 创建 Canvas 实例（按真实 canvasMoves[k].index 索引，兼容稀疏/乱序 ID）并标记单调正流速画布
			this._canvasList = [];
			for (let i = 0; i < this.chart.canvasMoves.length; i++) {
				const move = this.chart.canvasMoves[i];
				const idx = Number.isInteger(move?.index) && move.index >= 0 ? move.index : i;
				const co = new CanvasObject(this, idx, move);
				const sk = co.sK;
				let mono = Boolean(co._speedTimeSorted);
				if (mono && Array.isArray(sk)) {
					for (let k = 0; k < sk.length; k++) {
						const v = Number(sk[k]?.value);
						const fp = Number(sk[k]?.fp);
						if (!(v >= 0) || !Number.isFinite(fp)) { mono = false; break; }
						if (k > 0) {
							const prevFp = Number(sk[k - 1]?.fp);
							const prevV = Number(sk[k - 1]?.value);
							const dt = co.speedTimes[k] - co.speedTimes[k - 1];
							const prevEndFp = prevFp + prevV * dt;
							if (fp < prevFp - 1e-6 || fp < prevEndFp - 1e-4) {
								mono = false;
								break;
							}
						}
					}
				}
				co._monotonicFloor = mono;
				this.canvasInstances[idx] = co;
				this._canvasList.push(co);
			}

			const { base } = this.parseDiff(this.normalDiffs?.[this.currentDiffIndex]);
			const holdProfile = watchHoldJudgeProfile(this.chart, base);
			// 创建判定线实例与音符
			for (let i = 0; i < this.chart.lines.length; i++) {
				const lineInfo = this.chart.lines[i];
				const line = new LineObject(this, i, lineInfo);
				this.lineInstances.push(line);
				line.buildJudgedLineGroups(this.judgedLineDepthPlan);

				// 为该判定线创建支持的音符；跳过未知类型。
				if (lineInfo.notes) {
					for (let j = 0; j < lineInfo.notes.length; j++) {
						const note = lineInfo.notes[j];
						if (!isPlayableNoteType(note?.type)) continue;
						const instance = new NoteObject(this, j, note, lineInfo, this.noteInstances.length, holdProfile, line);
						this.noteInstances.push(instance);
						if (instance.nativeNoteOwner.moving) this._hasMovingNoteDepth = true;
					}
				}
			}
			// 正交相机沿 +Z 观察：远处先画；同一深度保留原来的谱面顺序。
			this.judgedLineDepthPlan.sort((a, b) => (b.depth > a.depth ? 1 : b.depth < a.depth ? -1 : 0) || a.order - b.order);
			for (let i = 0; i < this.judgedLineDepthPlan.length; i++) this.judgedLineDepthPlan[i].depthOrder = i;
			this._activePlanWords = new Uint32Array(Math.ceil((this.judgedLineDepthPlan.length || 1) / 32));
			this._aliveLines = this.lineInstances.slice();
			this._lastLineCompactTick = 0;
			for (let i = 0; i < this.lineInstances.length; i++) {
				const ln = this.lineInstances[i];
				let endT = ln.ringMaxTick || 0;
				if (ln.points?.length) endT = Math.max(endT, ln.points[ln.points.length - 1].time || 0);
				if (ln.lineColor?.length) endT = Math.max(endT, ln.lineColor[ln.lineColor.length - 1].time || 0);
				ln._fastEndTick = endT + 1;
			}
			this._aliveNotes = this.noteInstances.slice();
			this._lastNoteCompactTick = 0;
			const chartDelay = getChartDelaySeconds(this.chart);
			const audioTimeline = [];
			for (let i = 0; i < this.noteInstances.length; i++) {
				const n = this.noteInstances[i];
				if (!n || !isPlayableNoteType(n.info.type)) continue;
				audioTimeline.push({
					timeSec: tickToSeconds(n.info.time, this.chart.bpmShifts, this.chart.bPM) + chartDelay,
					tick: n.info.time,
					type: n.info.type,
					note: n
				});
			}
			audioTimeline.sort((a, b) => (a.timeSec - b.timeSec) || (a.note.emissionIndex - b.note.emissionIndex));
			this._audioHitTimeline = audioTimeline;
			this._audioHitCursor = 0;
			this._prewarmThemeAssets();
		}

		_prewarmThemeAssets() {
			if (this._nativeGl && !this._nativeGl.isLost()) {
				const glr = this._nativeGl;
				if (this.texReady('side')) glr.getSpriteTex(this.textures.side, 'side', false);
				if (this.texReady('NoteBackground')) glr.getSpriteTex(this.textures.NoteBackground, 'NoteBackground', true);
				if (this.texReady('Circle')) glr.getSpriteTex(this.textures.Circle, 'Circle', true);
				if (this.texReady('project_tl_drag')) glr.getSpriteTex(this.textures.project_tl_drag, 'project_tl_drag', true);
				if (this.texReady('Ring_40px')) glr.getSpriteTex(this.textures.Ring_40px, 'Ring_40px', true);
				if (this.texReady('HoldLine512px') && this.textures.HoldLine512px.naturalWidth >= HOLD_STRIP_SOURCE_W && this.textures.HoldLine512px.naturalHeight >= HOLD_STRIP_SOURCE_H) {
					glr.getSpriteTex(this.textures.HoldLine512px, 'HoldLine512x64', false, HOLD_STRIP_SOURCE_W, HOLD_STRIP_SOURCE_H);
				}
				const hfx = this._hitFxSource?.current;
				if (hfx?.high && (hfx.rawImage || hfx.image)) glr.getSpriteTex(hfx.rawImage || hfx.image, 'hitfx_hq_' + hfx.id, true);
				else if (hfx?.image) glr.getSpriteTex(hfx.image, 'hitfx_std', true);
				else if (this.texReady('HitFX')) glr.getSpriteTex(this.textures.HitFX, 'hitfx_std', true);
				const pImg = usablePerfectCircle(this._perfectCircleSource?.image);
				if (pImg) glr.getSpriteTex(pImg, 'perfectCircle', true, 512, 512);
				return;
			}
			if (!this.chart?.themes?.length) return;
			const sideTex = this.texReady('side') ? this.textures.side : null;
			const holdTex = this.texReady('HoldLine512px') ? this.textures.HoldLine512px : null;
			if (!sideTex && !holdTex) return;
			const usedIdx = new Set([0]);
			if (Array.isArray(this.chart.challengeTimes)) {
				for (let i = 0; i < this.chart.challengeTimes.length; i++) {
					usedIdx.add(this._getChallengeThemeIndex(i));
				}
			}
			for (const i of usedIdx) {
				if (i < 0 || i >= this.chart.themes.length) continue;
				const c0 = this._getThemeColorByIndex(i, 0);
				const c1 = this._getThemeColorByIndex(i, 1);
				if (sideTex && c0) tintImgCached(sideTex, c0, sideTex.naturalWidth, sideTex.naturalHeight);
				if (holdTex && c1 && holdTex.naturalWidth >= HOLD_STRIP_SOURCE_W && holdTex.naturalHeight >= HOLD_STRIP_SOURCE_H) {
					getHoldStripLayers(holdTex, c1);
				}
			}
		}

		/**
		 * 按跳转后的时间更新音符状态
		 * 该时间前应已判定的音符标记为命中
		 */
		updateNoteStatesForSeek(time) {
			this._nativeNoteDepthPrevious = null;
			const chartTime = time - getChartDelaySeconds(this.chart);
			const tick = secondsToTick(chartTime, this.chart.bpmShifts, this.chart.bPM);

			// 清理视觉特效
			this.hitEffects = [];

			this._aliveLines = this.lineInstances.slice();
			this._lastLineCompactTick = 0;
			this._aliveNotes = this.noteInstances.slice();
			this._lastNoteCompactTick = 0;
			// 更新各音符的命中状态，同时丢弃之前一轮的动态 Hold 深度与单向激活锁存。
			for (const note of this.noteInstances) {
				note.nativeHoldLocalDepth = null;
				if (tick > note.info.time) {
					// 音符应已命中
					note.isHit = true;
					note.isAudioHit = true;
					note.isPlayHit = true;
					note._nativeActivated = note.info.type === 2;

					// 长按音符另行检查尾部是否也已命中
					if (note.info.type === 2) note.isTailHit = note.isHoldTailDue(tick, chartTime);
				} else {
					// 音符尚未命中
					note.isHit = false;
					note.isAudioHit = false;
					note.isPlayHit = false;
					note.isTailHit = false;
					note._nativeActivated = false;
				}
			}
		}

		start({ preserveControls = false } = {}) {
			if ((!this.exportMode && this.container.isConnected === false) || this._progressScrub || this._watchPhase) return;
			if (this.watchUsesTimeline() && this.pauseTime >= this.audioDuration) return;
			this._watchControlsAtEnd = false;
			this._watchFinished = false;
			this.syncWatchSheetAttributes(null, false);
			const ticket = this._watchPlaybackTicket = { chart: this.chart };
			this._watchLateEnd = null;
			this.resetPreviewFrameClock();

			// 确保 masterGainNode 已创建
			if (this.audioContext && !this.masterGainNode) {
				this.masterGainNode = this.audioContext.createGain();
				this.masterGainNode.gain.value = this.masterVolume;
				this.masterGainNode.connect(this.audioContext.destination);
			}

			this._preRollActive = false;
			// 创建音频源
			if (this.useHtml5Audio && this.html5Audio) {
				// HTML5 Audio 模式。新元素也沿用本播放器已有的试听音量。
				try { this.html5Audio.volume = this.masterVolume; } catch (_) {}
				this.html5Audio.playbackRate = this.playbackRate;
				const element = this.html5Audio;
				element.onended = () => {
					if (this.html5Audio === element && element.ended) this.completePreviewAudio(ticket);
				};
				this.html5Audio.onwaiting = () => {
					if (this.html5Audio === element && !this._preRollActive && this.isPlaying && !this.isPaused) this._enterBuffering();
				};
				this.html5Audio.onplaying = () => {
					if (this.html5Audio === element && this.isPlaying && !this.isPaused) this._exitBuffering();
				};
				if (this.pauseTime < 0) {
					this._preRollActive = true;
					this._preRollWallStart = performance.now();
					this._preRollStartSongTime = this.pauseTime;
					element.pause();
					element.currentTime = 0;
					// 在用户交互手势内静音解锁 HTML5 音频播放权限，确保前滚结束自动起播。
					const wasMuted = element.muted;
					element.muted = true;
					try {
						Promise.resolve(element.play()).then(() => {
							if (this._watchPlaybackTicket === ticket && this._preRollActive && this.html5Audio === element) {
								element.pause();
								element.currentTime = 0;
								element.muted = wasMuted;
							} else if (this.html5Audio === element) {
								element.muted = wasMuted;
							}
						}, () => {
							if (this.html5Audio === element) element.muted = wasMuted;
						});
					} catch (_) {
						element.muted = wasMuted;
					}
				} else {
					element.currentTime = this.pauseTime;
					element.play().catch(() => {
						if (this._watchIntroStarted && this._watchPlaybackTicket === ticket && this.html5Audio === element) {
							this._watchSkipIntroOnce = true;
							this.stop();
						}
					});
				}

				this.audioStartTimestamp = performance.now() / 1000 - this.pauseTime;
			} else if (this.audioBuffer) {
				// Web Audio API 低延迟模式（对齐官方 ProgressControl.ResumeScheduled：负时间前滚精确排程音频起播）
				if (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted') {
					this.audioContext.resume().catch(() => {});
				}
				this.audioSource = this.audioContext.createBufferSource();
				this.audioSource.buffer = this.audioBuffer;
				this.audioSource.playbackRate.value = this.playbackRate;
				this.audioSource.connect(this.previewMusicOutput());
				const nowCtx = this.audioContext.currentTime;
				const preRoll = Math.max(0, -this.pauseTime);
				this.audioSource.start(nowCtx + preRoll / this.playbackRate, Math.max(0, this.pauseTime));

				this.bindBufferEnd(this.audioSource);

				this._startCtxTime = nowCtx;
				this._smoothedOutLat = null;
				this.startTime = nowCtx - this.pauseTime;
			}

			this.isPlaying = true;
			this.isPaused = false;
			if (this.container.isConnected && !this.exportMode) {
				window.dispatchEvent(new Event('rizplayer:play'));
			}
			this.updatePauseButton();

			// 添加 playing 类，启用控制栏自动收起
			this.container.classList.add('playing');
			this.container.classList.remove('paused');
			if (preserveControls) this.carryWatchControls();
			else this.showControls();
			this.updateSongProgress(this.pauseTime);
			this.updateWatchMarkers();
			this.resetPreviewAudioHitSchedule(this.pauseTime, true);

			this.loop();
		}

		bindBufferEnd(source) {
			const ticket = this._watchPlaybackTicket;
			// 停止、跳转或重播时，只让当前音源结束这次播放；若有硬件/蓝牙输出延迟，等尾音真正入耳后再触发收尾。
			source.onended = () => {
				if (this.audioSource !== source) return;
				const outLatMs = Math.round(this.getAudioOutputLatencySeconds() * 1000);
				if (outLatMs > 8 && this.isPlaying && !this.isPaused && !this._watchPhase) {
					setTimeout(() => {
						if (this.audioSource === source) this.completePreviewAudio(ticket);
					}, outLatMs);
				} else {
					this.completePreviewAudio(ticket);
				}
			};
		}

		completePreviewAudio(ticket) {
			if (!ticket || this._watchPlaybackTicket !== ticket || ticket.chart !== this.chart ||
				!this.isPlaying || this.isPaused || this._watchPhase || this._progressScrub) return false;
			if (this.watchOption('outro')) {
				const time = Math.max(0, this.audioDuration);
				if (this.tryNativeWatchOutro(time)) return true;
				const { notesEnd } = this.getExportWatchOutroTiming(time);
				if (notesEnd > time) {
					this._watchLateEnd ||= { ticket, notesEnd, started: performance.now() };
					this._exitBuffering();
					return false;
				}
				// 无法从谱面可靠重建未出现的判定时，仍允许正常结束。
			}
			this.handleWatchNaturalEnd(this.audioDuration);
			return true;
		}

		previewMusicOutput() {
			if (this.masterGainNode && typeof this.audioContext?.createGain === 'function') {
				if (!this._watchMusicGain) {
					this._watchMusicGain = this.audioContext.createGain();
					this._watchMusicGain.connect(this.masterGainNode);
				}
				this._watchMusicGain.gain.value = 1;
				return this._watchMusicGain;
			}
			return this.masterGainNode || this.audioContext.destination;
		}

		tryNativeWatchOutro(time) {
			if (!this.watchOption('outro') || !this._watchPlaybackTicket ||
				!(time > watchOutroAudioGate(this.audioDuration)) || this._watchPhase || this._progressScrub) return false;
			this.advancePreviewJudgements(time);
			if (time < this.getWatchOutroNoteEnds().shortHoldEnd || this.noteInstances?.some(note =>
				(!note.isPlayHit && !note.isHit) || (note.info.type === 2 &&
					Number.isFinite(note.otherInfo[0]) && !note.isTailHit))) return false;
			return this.beginWatchPhase('outro', { naturalEnd: true, sceneTime: time });
		}


		resetPreviewFrameClock() {
			this._previewNextPaintAt = null;
			this._previewLastAudioTime = null;
			this._smoothedOutLat = null;
			this._html5SmoothTime = null;
			this._html5SmoothWall = null;
			this._html5LastRaw = null;
		}

		getSmoothedHtml5Time(nowMs = performance.now()) {
			const el = this.html5Audio;
			if (!el) return 0;
			const raw = Number(el.currentTime) || 0;
			if (el.paused || el.ended || el.seeking || this._isBuffering) {
				this._html5SmoothTime = raw;
				this._html5SmoothWall = nowMs;
				this._html5LastRaw = raw;
				return raw;
			}
			if (this._html5SmoothTime == null || this._html5SmoothWall == null || Math.abs(raw - (this._html5LastRaw ?? raw)) > 0.25) {
				this._html5SmoothTime = raw;
				this._html5SmoothWall = nowMs;
				this._html5LastRaw = raw;
				return raw;
			}
			const dt = Math.max(0, Math.min(0.1, (nowMs - this._html5SmoothWall) / 1000));
			this._html5SmoothWall = nowMs;
			this._html5LastRaw = raw;
			let pred = this._html5SmoothTime + dt * (this.playbackRate || 1);
			const drift = raw - pred;
			if (Math.abs(drift) > 0.045) {
				pred = raw;
			} else {
				pred += drift * 0.25;
			}
			if (pred < this._html5SmoothTime && raw >= this._html5SmoothTime - 0.008) {
				pred = this._html5SmoothTime;
			}
			this._html5SmoothTime = Math.max(0, Math.min(this.audioDuration || Infinity, pred));
			return this._html5SmoothTime;
		}

		getAudioOutputLatencySeconds() {
			const ctx = this.audioContext;
			if (!ctx || this.exportMode) return 0;
			let lat = 0;
			const baseL = Number(ctx.baseLatency);
			const outL = Number(ctx.outputLatency);
			if (Number.isFinite(baseL) && baseL > 0) lat += baseL;
			if (Number.isFinite(outL) && outL > 0) lat += outL;
			if (!(lat > 0) && typeof ctx.getOutputTimestamp === 'function') {
				try {
					const ts = ctx.getOutputTimestamp();
					if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
						const est = ctx.currentTime - (ts.contextTime + Math.max(0, performance.now() - ts.performanceTime) / 1000);
						if (Number.isFinite(est) && est > 0) lat = est;
					}
				} catch (_) {}
			}
			lat = Math.max(0, Math.min(0.4, lat));
			if (this._smoothedOutLat == null || Math.abs(lat - this._smoothedOutLat) > 0.08) {
				this._smoothedOutLat = lat;
			} else {
				this._smoothedOutLat += (lat - this._smoothedOutLat) * 0.15;
			}
			return this._smoothedOutLat;
		}

		resetPreviewAudioHitSchedule(songTimeSec, cancelPlaying = true) {
			if (cancelPlaying) this.cancelPreviewHitSounds();
			const timeline = this._audioHitTimeline;
			if (!timeline || timeline.length === 0) {
				this._audioHitCursor = 0;
				return;
			}
			const targetSec = (Number(songTimeSec) || 0) - 0.005;
			let lo = 0, hi = timeline.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (timeline[mid].timeSec < targetSec) lo = mid + 1;
				else hi = mid;
			}
			this._audioHitCursor = lo;
			for (let i = lo; i < timeline.length; i++) {
				const note = timeline[i].note;
				if (!note.isHit && !note.isPlayHit) {
					note.isAudioHit = false;
				}
			}
		}

		pumpPreviewAudioHits(refSongTime, isHtml5 = false, outLat = 0) {
			if (!this.chart || this.exportMode || this._watchPhase || this._progressScrub) return;
			const ac = this.audioContext;
			const timeline = this._audioHitTimeline;
			if (!ac || ac.state !== 'running' || !timeline || !timeline.length || !(this.hitVolume > 0)) return;

			const rate = Math.max(0.25, this.playbackRate || 1);
			const nowCtx = ac.currentTime;
			const lookAheadCtx = nowCtx + 0.100;
			let cursor = this._audioHitCursor | 0;

			while (cursor < timeline.length) {
				const ev = timeline[cursor];
				const targetCtx = isHtml5
					? (nowCtx + (ev.timeSec - refSongTime) / rate - outLat)
					: (this._startCtxTime + (ev.timeSec - this.pauseTime) / rate);
				if (targetCtx > lookAheadCtx) break;
				cursor++;
				const note = ev.note;
				if (note.isAudioHit || note.isPlayHit || note.isHit || note.isBad) continue;
				note.isAudioHit = true;
				if (targetCtx < nowCtx - 0.030) continue;
				this.playHitSound(ev.type, Math.max(nowCtx, targetCtx));
			}
			this._audioHitCursor = cursor;
		}

		shouldPaintPreviewFrame(timestamp) {
			if (!Number.isFinite(timestamp) || this.exportMode) return true;
			const cap = this.previewFpsCap || (this.isCoarseInputDevice() ? 60 : 120);
			const interval = 1000 / cap;
			// 60 Hz 浏览器的回调时间会略早于限速时钟；避免有空帧却跳到 33ms。
			// 60 帧容差保留；高刷容差最多 2 ms 或四分之一帧，仍按原相位推进。
			const epsilon = cap >= 90 ? Math.min(2, interval / 4) : cap === 60 ? 1.20 : PREVIEW_FRAME_EPSILON_MS;
			let next = this._previewNextPaintAt;
			if (next == null || timestamp + interval * 2 < next) next = timestamp;
			if (timestamp + epsilon < next) return false;
			// 保留相位余量，144Hz 上限 120 帧不会退成每隔一帧。
			this._previewNextPaintAt = next +
				(1 + Math.max(0, Math.floor((timestamp + epsilon - next) / interval))) * interval;
			return true;
		}

		advancePreviewJudgements(time) {
			const chartTime = time - getChartDelaySeconds(this.chart);
			const tick = secondsToTick(chartTime, this.chart.bpmShifts, this.chart.bPM);
			const due = this._previewDueNotes ||= [];
			const notesList = this._aliveNotes || this.noteInstances;
			for (let ni = 0; ni < notesList.length; ni++) {
				const note = notesList[ni];
				if ((!note.isHit && !note.isPlayHit && tick > note.info.time) ||
					(note.info.type === 2 && !note.isTailHit && note.isHoldTailDue(tick, chartTime))) {
					due.push(note);
				}
			}
			let depthScale, depthScene;
			const previousDepth = this._nativeNoteDepthPrevious;
			if (this._hasMovingNoteDepth) {
				depthScale = this.getCameraScale(tick);
				depthScene = getSceneScale(this.pcMode && this.gameCanvas ? this.gameCanvas : this.canvas);
				this._nativeNoteDepthPrevious = { tick, zoom: depthScale, scene: depthScene };
			}
			if (!due.length) return;
			// 跳过的是画布绘制，命中、音效和特效起始仍按每次浏览器回调的音频时间处理。
			const canvas = this.canvas;
			if (this.pcMode && this.gameCanvas) this.canvas = this.gameCanvas;
			try {
				const frameTime = tickToSeconds(tick, this.chart.bpmShifts, this.chart.bPM);
				const scale = depthScale ?? this.getCameraScale(tick);
				const camX = this.getCameraMoveX(tick);
				const canvasList = this._canvasList || this.canvasInstances;
				for (const field of canvasList) {
					if (field) field.update(tick, frameTime, scale, camX);
				}
				for (const note of due) {
					const headScale = note.info.type === 2 ? note.getHoldHeadScale(tick, chartTime) : 1;
					note.rememberNativeHoldDepth(tick, depthScene, previousDepth, headScale);
					note.prepare(tick, scale, headScale, false, chartTime);
				}
			} finally {
				due.length = 0;
				this.canvas = canvas;
			}
		}

		loop(timestamp) {
			if (!this.exportMode && this.container.isConnected === false) {
				this.stopPreviewForPageLeave();
				return;
			}
			if (!this.isPlaying || this.isPaused || this._progressScrub || this._watchPhase) return;

			// 页面恢复后，音频可能已自然结束，但旧的 ended 仍在等待派发。
			// 渲染前认领同一轮结束，稍后到达的事件不会再重播一次。
			if (!this._watchLateEnd && this.watchOption('loop') && this.useHtml5Audio && this.html5Audio?.ended &&
				this.completePreviewAudio(this._watchPlaybackTicket)) return;

			// 缓冲期间继续轮询，不渲染
			if (this._isBuffering) {
				this.resetPreviewFrameClock();
				this.animationId = requestAnimationFrame(now => this.loop(now));
				return;
			}

			let currentTime;
			if (this.useHtml5Audio && this.html5Audio) {
				if (this._preRollActive) {
					const wallNow = performance.now();
					const preTime = this._preRollStartSongTime + Math.max(0, (wallNow - this._preRollWallStart) / 1000) * this.playbackRate;
					const outLat = this.getAudioOutputLatencySeconds();
					if (preTime < 0) {
						this.pumpPreviewAudioHits(preTime, true, outLat);
						currentTime = Math.max(this._preRollStartSongTime, preTime - outLat * this.playbackRate);
					} else {
						this._preRollActive = false;
						this._html5SmoothTime = null;
						const element = this.html5Audio;
						const ticket = this._watchPlaybackTicket;
						element.muted = false;
						element.currentTime = 0;
						element.play().catch(() => {
							if (this._watchIntroStarted && this._watchPlaybackTicket === ticket && this.html5Audio === element) {
								this._watchSkipIntroOnce = true;
								this.stop();
							}
						});
						const mediaTime = this.getSmoothedHtml5Time(timestamp);
						this.pumpPreviewAudioHits(mediaTime, true, outLat);
						currentTime = Math.max(0, mediaTime - outLat * this.playbackRate);
					}
				} else {
					const mediaTime = this.getSmoothedHtml5Time(timestamp);
					const outLat = this.getAudioOutputLatencySeconds();
					this.pumpPreviewAudioHits(mediaTime, true, outLat);
					currentTime = Math.max(0, mediaTime - outLat * this.playbackRate);

					// 前方缓冲不足 2 秒时，暂停并等待缓冲。
					const buf = this.html5Audio.buffered;
					if (buf.length > 0 && currentTime < this.audioDuration - 2) {
						let bufferedAhead = 0;
						for (let i = 0; i < buf.length; i++) {
							if (buf.start(i) <= currentTime && buf.end(i) > currentTime) {
								bufferedAhead = buf.end(i) - currentTime;
								break;
							}
						}
						if (bufferedAhead < 0.5) {
							this._enterBuffering();
							this.html5Audio.pause();
							this._waitForBuffer();
							this.resetPreviewFrameClock();
							this.animationId = requestAnimationFrame(now => this.loop(now));
							return;
						}
					}
				}
			} else {
				// 混音游标按音频上下文推进（前瞻调度把打击音采样级锚定到 WebAudio 硬件时钟），画面游标扣除输出延迟以对齐入耳时刻
				const audioGenTime = this.pauseTime + Math.max(0, this.audioContext.currentTime - this._startCtxTime) * this.playbackRate;
				const outLat = this.getAudioOutputLatencySeconds();
				this.pumpPreviewAudioHits(audioGenTime, false, outLat);
				currentTime = Math.max(this.pauseTime, audioGenTime - outLat * this.playbackRate);
			}

			const late = this._watchLateEnd;
			if (late?.ticket === this._watchPlaybackTicket) {
				currentTime = this.audioDuration + Math.max(0, (performance.now() - late.started) / 1000);
			}
			if (this.tryNativeWatchOutro(currentTime)) return;
			if (late?.ticket === this._watchPlaybackTicket && currentTime > late.notesEnd + .25) {
				// 破损谱面里永远不会出现的音符不能把结束流程卡死。
				this.handleWatchNaturalEnd(currentTime);
				return;
			}
			const delta = this._previewLastAudioTime != null ? currentTime - this._previewLastAudioTime : 0;
			this._previewLastAudioTime = currentTime;
			if (!this.shouldPaintPreviewFrame(timestamp)) {
				this.advancePreviewJudgements(currentTime);
				this.animationId = requestAnimationFrame(now => this.loop(now));
				return;
			}

			this.updateSongProgress(currentTime);

			// 更新进度滑块
			if (this.progressSlider && this.audioDuration > 0) {
				const progress = this.watchFraction(currentTime) * 100;
				this.progressSlider.value = Math.min(100, progress);
				this.progressSlider.style.setProperty('--progress', progress + '%');
			}

			// 更新时间显示
			if (this.timeDisplay && this.audioDuration > 0) {
				const text = `${this.formatTime(currentTime)} / ${this.formatTime(this.audioDuration)}`;
				if (this.timeDisplay.textContent !== text) this.timeDisplay.textContent = text;
			}

			this.render(currentTime, this.exportMode ? undefined : delta);
			if (this._watchHud || this.watchOption('hud')) {
				const revealClock = this.watchOption('intro')
					? Math.max(0, (Number(currentTime) || 0) + WATCH_POST_INTRO_PRE_ROLL) + WATCH_HUD_REVEAL_LEAD
					: Math.max(0, (Number(currentTime) || 0) + NATIVE_PRE_ROLL_SECONDS);
				if (!this._watchHud || !this._watchLayoutCache || revealClock < WATCH_HUD_REVEAL_DURATION + 0.05 || this._watchHudNeedsPaint) {
					this._watchHudNeedsPaint = false;
					this.paintWatchDisplay();
				}
			}

			this.animationId = requestAnimationFrame(now => this.loop(now));
		}

		renderExportChart(time, suppressJudgement = false) {
			this.render(time, undefined, true, suppressJudgement);
		}

		canHardwareExport() {
			if (this._webglUnavailableReason) return false;
			return _probeHardwareWebGL().ok;
		}

		initExportWebGL(width, height) {
			this.destroyExportWebGL();
			if (!(width > 0 && height > 0)) return null;
			let glCanvas;
			if (typeof OffscreenCanvas !== 'undefined') {
				glCanvas = new OffscreenCanvas(width, height);
			} else {
				glCanvas = document.createElement('canvas');
				glCanvas.width = width;
				glCanvas.height = height;
			}
			const glInst = createNativeSceneGL(glCanvas, { preserveDrawingBuffer: false });
			if (!glInst) return null;
			this._exportGl = glInst;
			if (this.texReady('side')) glInst.getSpriteTex(this.textures.side, 'side', false);
			if (this.texReady('NoteBackground')) glInst.getSpriteTex(this.textures.NoteBackground, 'NoteBackground', true);
			if (this.texReady('Circle')) glInst.getSpriteTex(this.textures.Circle, 'Circle', true);
			if (this.texReady('project_tl_drag')) glInst.getSpriteTex(this.textures.project_tl_drag, 'project_tl_drag', true);
			if (this.texReady('Ring_40px')) glInst.getSpriteTex(this.textures.Ring_40px, 'Ring_40px', true);
			if (this.texReady('HoldLine512px') && this.textures.HoldLine512px.naturalWidth >= HOLD_STRIP_SOURCE_W && this.textures.HoldLine512px.naturalHeight >= HOLD_STRIP_SOURCE_H) {
				glInst.getSpriteTex(this.textures.HoldLine512px, 'HoldLine512x64', false, HOLD_STRIP_SOURCE_W, HOLD_STRIP_SOURCE_H);
			}
			const hfx = this._exportHitFxSource !== undefined ? this._exportHitFxSource : this._hitFxSource?.current;
			if (hfx?.high && (hfx.rawImage || hfx.image)) glInst.getSpriteTex(hfx.rawImage || hfx.image, 'hitfx_hq_' + hfx.id, true);
			else if (hfx?.image) glInst.getSpriteTex(hfx.image, 'hitfx_std', true);
			else if (this.texReady('HitFX')) glInst.getSpriteTex(this.textures.HitFX, 'hitfx_std', true);
			const pImg = this._exportPerfectCircle !== undefined ? this._exportPerfectCircle : usablePerfectCircle(this._perfectCircleSource?.image);
			if (pImg) glInst.getSpriteTex(pImg, 'perfectCircle', true, 512, 512);
			return glCanvas;
		}

		destroyExportWebGL() {
			if (this._exportGl) {
				this._exportGl.destroy();
				this._exportGl = null;
			}
		}

		render(time, previewFrameDelta, deferExportWatermark = false, suppressJudgement = false) {
			const glr = this.exportMode
				? (this._exportGl && !this._exportGl.isLost() ? this._exportGl : null)
				: (this._nativeGl && this.canvas === this.mainCanvas && !this._nativeGl.isLost() ? this._nativeGl : null);
			this._activeGl = glr;
			// PC 模式下切到离屏谱面画布尺寸做投影
			let mainCanvas, mainCtx;
			if (this.pcMode && this.gameCanvas) {
				mainCanvas = this.canvas;
				mainCtx = this.ctx;
				this.canvas = this.gameCanvas;
				if (!glr) this.ctx = this.gameCtx;
			}

			const cvs = this.canvas;
			const ctx = this.ctx;
			const chartTime = time - getChartDelaySeconds(this.chart);
			const tick = secondsToTick(chartTime, this.chart.bpmShifts, this.chart.bPM);
			const frameTimeSeconds = tickToSeconds(tick, this.chart.bpmShifts, this.chart.bPM);
			const frameScale = this.getCameraScale(tick);
			this._cameraScaleSteady = this._prevRenderScale === frameScale;
			this._prevRenderScale = frameScale;
			const frameCamX = this.getCameraMoveX(tick);
			nativeCurveFrame(this.nativeCurveFrame ||= {}, cvs, this.speed, this.realSpeed, frameScale, frameCamX);
			const judgeOffset = this.getJudgeLineOffset();

			this.currentTick = tick;

			if (glr) {
				const outCanvas = mainCanvas || cvs;
				const outW = outCanvas.width, outH = outCanvas.height;
				const bgState = this._getRiztimeThemeState(tick);
				const bgBase = bgState.transition
					? this._getThemeColorByIndex(bgState.transition.outsideThemeIndex, 0)
					: this._getThemeColorByIndex(bgState.activeThemeIndex, 0);
				const scaleR = this.pcMode ? (outH / cvs.height) : 1;
				const gameW = this.pcMode ? (cvs.width * scaleR) : outW;
				const gameX = this.pcMode ? ((outW - gameW) / 2) : 0;
				const trans = bgState.transition ? this.getTransitionInfo(tick) : null;
				const bgIn = trans ? this._getThemeColorByIndex(bgState.transition.insideThemeIndex, 0) : null;
				const bgBaseAlpha = bgBase?.a ?? 255;
				const bgInAlpha = bgIn ? (bgIn.a ?? 255) : 255;
				const steadyOut = !trans && bgState.steadyOutsideThemeIndex !== null
					? this._getThemeColorByIndex(bgState.steadyOutsideThemeIndex, 0) : null;
				if (bgBaseAlpha < 255 || (trans && bgInAlpha < 255)) {
					// 对齐官方 level5/level6：Main Camera 清屏为纯白 (1,1,1,0)；
					// Mask/Background (z=800) 为 m_MaskInteraction=0 (None) 全屏绘制，
					// Mask (1)/Background (z=799.9) 为 m_MaskInteraction=1 (VisibleInsideMask) 叠在圆内（进入完成后全屏保持叠加）。
					glr.beginFrame(outW, outH, { r: 255, g: 255, b: 255, a: 255 });
					if (trans) {
						glr.setMaskCircle(outW / 2, (trans.type === 'entering' ? outH : 0), trans.circleR * scaleR);
						glr.setMaskMode(0);
						if (bgBaseAlpha > 0) {
							glr.emitScreenRect(0, 0, outW, outH, glPackColorAlpha(bgBase, 1));
						}
						if (trans.circleR > 0.01 && bgInAlpha > 0) {
							glr.setMaskMode(trans.circleR >= trans.maxRadius - 0.01 ? 0 : 1);
							glr.emitScreenRect(0, 0, outW, outH, glPackColorAlpha(bgIn, 1));
						}
						glr.setMaskMode(0);
					} else {
						glr.setMaskMode(0);
						if (steadyOut && (steadyOut.a ?? 255) > 0) {
							glr.emitScreenRect(0, 0, outW, outH, glPackColorAlpha(steadyOut, 1));
						}
						if (bgBaseAlpha > 0) {
							glr.emitScreenRect(0, 0, outW, outH, glPackColorAlpha(bgBase, 1));
						}
					}
				} else {
					glr.beginFrame(outW, outH, bgBase);
					if (trans) {
						glr.setMaskCircle(outW / 2, (trans.type === 'entering' ? outH : 0), trans.circleR * scaleR);
						if ((bgIn.r !== bgBase.r || bgIn.g !== bgBase.g || bgIn.b !== bgBase.b || bgIn.a !== bgBase.a) && trans.circleR > 0.01) {
							glr.setMaskMode(trans.circleR >= trans.maxRadius - 0.01 ? 0 : 1);
							glr.emitScreenRect(0, 0, outW, outH, glPackColorAlpha(bgIn, 1));
							glr.setMaskMode(0);
						}
					}
				}
				const scX = Math.round(gameX), scW = Math.max(1, Math.round(gameX + gameW) - scX);
				glr.setPlayfieldTransform(scaleR, gameX, gameX + gameW / 2, outH / 2 + judgeOffset * scaleR, this.pcMode, scX, scW);
			} else {
				resetGuideArcScratchFrame();
				// 清空画布
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.clearRect(0, 0, cvs.width, cvs.height);

				// 将绘图原点重置到中心
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.translate(cvs.width / 2, cvs.height / 2 + judgeOffset);

				// 仅竖屏 2D 在当前画布绘底色；PC 2D 的透明离屏 gameCanvas 只绘前景谱面，由 _compositePC 统一铺底，避免半透明双重混合。
				if (!(this.pcMode && mainCanvas)) {
					this.drawBackground(tick);
				}
			}


			// 原版判定线窗口使用谱面画布的 floor，不随视口、相机或播放倍速变化。
			const windowSpeed = this.nativeCurveFrame.speed;
			const windowValid = Number.isFinite(windowSpeed) && windowSpeed > 0;
			const windowAhead = windowValid ? nativeF32(8 / windowSpeed) : NaN;
			const windowBehind = windowValid ? nativeF32(3 / windowSpeed) : NaN;
			const canvasList = this._canvasList || this.canvasInstances;
			for (const canvasObj of canvasList) {
				if (!canvasObj) continue;
				canvasObj.update(tick, frameTimeSeconds, frameScale, frameCamX);
				const floor = windowValid ? canvasObj.nativeJudgedLineFloorAt(tick) : NaN;
				canvasObj.nativeJudgedLineFloor = floor;
				canvasObj.judgedLineMaxFloor = nativeF32(floor + windowAhead);
				canvasObj.judgedLineMinFloor = nativeF32(floor - windowBehind);
			}

			// 判定线的几何只更新一次。曲线与判定环共用同一套位置；
			// 若为这两层各自重算每条判定线，工作量会翻倍。
			const planWords = this._activePlanWords;
			if (planWords) planWords.fill(0);
			const lineFrame = this._lineProjectionFrame ||= {};
			lineFrame.planWords = planWords;
			lineFrame.height = cvs.height;
			lineFrame.topCull = -cvs.height * 1.5;
			lineFrame.fieldWidth = getPlayfieldWidth(cvs);
			lineFrame.sceneScale = getSceneScale(cvs);
			lineFrame.speed = visualFloorSpeed(this);
			lineFrame.floorUnit = lineFrame.height * lineFrame.sceneScale * lineFrame.speed;
			lineFrame.lastRearDepthOrder = -1;
			lineFrame.rejectable = Number.isFinite(lineFrame.topCull) && lineFrame.height > 0
				&& Number.isFinite(lineFrame.sceneScale) && lineFrame.sceneScale > 0
				&& Number.isFinite(lineFrame.speed) && lineFrame.speed > 0
				&& Number.isFinite(frameScale) && frameScale > 0;
			const activeRingLines = this._activeRingLines ||= [];
			activeRingLines.length = 0;
			const fFrameTick = nativeF32(tick);
			const cvsInsts = this.canvasInstances;
			if (!this._aliveLines || this._aliveLines.length > this.lineInstances.length) {
				this._aliveLines = this.lineInstances.slice();
				this._lastLineCompactTick = tick;
			}
			const canCompactLines = !suppressJudgement && windowValid && (!this._lastLineCompactTick || tick >= this._lastLineCompactTick);
			if (canCompactLines) this._lastLineCompactTick = tick;
			else if (this._lastLineCompactTick && tick < this._lastLineCompactTick) {
				this._aliveLines = this.lineInstances.slice();
				this._lastLineCompactTick = tick;
			}
			const linesArr = this._aliveLines;
			let lineWrite = 0;
			for (let li = 0, lLen = linesArr.length; li < lLen; li++) {
				const lineObj = linesArr[li];
				const c0Idx = lineObj._fastC0;
				if (c0Idx >= 0 && windowValid && lineObj.nowAlpha === lineObj.targetAlpha) {
					const c0 = cvsInsts[c0Idx];
					const singleCanvas = lineObj.lineBoundCanvas !== null;
					const cNIdx = lineObj._fastCN;
					const cN = singleCanvas || c0Idx === cNIdx ? c0 : cvsInsts[cNIdx];
					const fMin = singleCanvas ? lineObj.lineBoundFloorMin : lineObj._fastF0;
					const fMax = singleCanvas ? lineObj.lineBoundFloorMax : lineObj._fastFN;
					const belowMin = singleCanvas
						? fMax < c0.judgedLineMinFloor
						: (fMin < c0.judgedLineMinFloor && fMax < cN.judgedLineMinFloor);
					const aboveMax = singleCanvas
						? fMin > c0.judgedLineMaxFloor
						: (fMin > c0.judgedLineMaxFloor && fMax > cN.judgedLineMaxFloor);
					const pastRing = tick > lineObj.ringMaxTick && fFrameTick > lineObj.fRingMaxTick;
					if (belowMin || aboveMax) {
						lineObj._hasVisibleRing = false;
						lineObj._ringGroupActive = false;
						lineObj._nativeOuterVisible = false;
						lineObj.lastAlpha = lineObj.nowAlpha;
						lineObj.activeSegmentCount = 0;
						if (canCompactLines && singleCanvas && belowMin && pastRing && c0._monotonicFloor && tick > lineObj._fastEndTick) {
							continue;
						}
						linesArr[lineWrite++] = lineObj;
						continue;
					}
				}
				lineObj.update(tick, frameScale, lineFrame);
				if (lineObj._hasVisibleRing) activeRingLines.push(lineObj);
				linesArr[lineWrite++] = lineObj;
			}
			if (canCompactLines) linesArr.length = lineWrite;

			// Only TopSideBack participates in the two world-depth cuts.
			this.drawNativeNoteLayer(tick, frameScale, lineFrame.sceneScale,
				previewFrameDelta !== undefined && !this.exportMode, chartTime, lineFrame, suppressJudgement);

			// 第 5 场景中，上遮罩和前下遮罩先于判定环绘制。
			// 边缘贴图按各自的前景顺序绘制。
			this.drawCover(tick);
			for (let i = 0; i < activeRingLines.length; i++) {
				activeRingLines[i].draw(tick, true);
			}
			this.drawSideCovers(tick);

			// 第 6 层：在遮罩之后绘制打击特效 (PC 模式稍后画在主画布上)
			if (!this.pcMode) {
				this.drawHitEffects(chartTime, tick);
			}

			// 导出可以在画面效果处理后再绘制未翻转的曲目信息。
			if (!glr && !deferExportWatermark) this.drawWatermark();

			if (glr) {
				if (this.pcMode && mainCanvas) {
					glr.setScissor(false);
					glr.setMaskMode(0);
					this.drawPCSideParticles(time, tick, mainCanvas.width, mainCanvas.height);
					this.drawHitEffects(chartTime, tick);
					this.canvas = mainCanvas;
					this.ctx = mainCtx;
				}
				glr.endFrame();
				this._activeGl = null;
				if (this.exportMode && !deferExportWatermark && this.ctx && typeof this.ctx.drawImage === 'function' && this.canvas !== glr.canvas) {
					this.ctx.save();
					this.ctx.setTransform(1, 0, 0, 1, 0, 0);
					this.ctx.globalAlpha = 1;
					this.ctx.globalCompositeOperation = 'copy';
					this.ctx.drawImage(glr.canvas, 0, 0);
					this.ctx.restore();
					if (this.pcMode && this.gameCanvas) {
						const fw = this.gameCanvas.width * (this.canvas.height / this.gameCanvas.height);
						this._drawPCWatermark(tick, (this.canvas.width - fw) / 2, fw);
					} else {
						this.drawWatermark();
					}
				}
			} else if (this.pcMode && mainCanvas) {
				this.canvas = mainCanvas;
				this.ctx = mainCtx;
				this._compositePC(tick, chartTime, deferExportWatermark, time);
			}
			if (!this.exportMode && this._songProgressTicks != null) this.updateSongProgressTheme(tick);
			if (!this.exportMode && this._watchHud && !this._watchPhase && this.watchOption('hud')) {
				const dynHud = this.chart?.themes?.length ? this.getDynamicUiThemeColor(tick) : undefined;
				if (dynHud && dynHud !== this._lastLiveWatchHudColor) {
					this._lastLiveWatchHudColor = dynHud;
					this.paintWatchDisplay();
				}
			}
		}

		drawNativeNoteLayer(tick, zoom, scene, livePreview, timeSeconds, lineFrame, suppressJudgement = false) {
			const commands = this._nativeNoteCommands ||= [];
			const pool = this._nativeNoteCommandPool ||= [];
			commands.length = 0;
			const previous = livePreview ? this._nativeNoteDepthPrevious : null;
			const state = this._getRiztimeThemeState(tick);
			const region = state.transition ? this.getTransitionInfo(tick) : null;
			const outside = !!region && region.circleR < region.maxRadius - .01;
			const inside = !!region && region.circleR > .01;
			const rearEvent = !region ? this.rearMaskEventAt(tick) : null;
			const single = !region && rearEvent?.entering ? NOTE_TAP_IN : NOTE_TAP_OUT;
			const materials = this._nativeNoteMaterials ||= {};
			materials.region = outside && inside ? region : null;
			materials.outside = this._getThemeColorByIndex(state.transition?.outsideThemeIndex ?? state.activeThemeIndex, 1);
			materials.inside = this._getThemeColorByIndex(state.transition?.insideThemeIndex ?? state.activeThemeIndex, 1);
			materials.single = region ? (inside && !outside ? materials.inside : materials.outside) :
				(single === NOTE_TAP_IN ? materials.inside : materials.outside);
			const fZoom = nativeF32(zoom);
			let ordinal = 0;
			const push = (note, part, base) => {
				const i = commands.length;
				const cmd = pool[i] ||= {};
				cmd.note = note; cmd.part = part; cmd.ordinal = ordinal++;
				const head = part === NOTE_HOLD_BACK || part === NOTE_HOLD_BLACK || part === NOTE_HOLD_WHITE;
				const offset = head ? nativeF32(NOTE_PART_DEPTH[part] * note.frameNativeHoldHeadScale) : NOTE_PART_DEPTH[part];
				cmd.depth = nativeF32(fZoom * nativeF32(base + offset));
				cmd.cameraDepth = nativeF32(NOTE_CAMERA_Z - cmd.depth);
				commands.push(cmd);
			};
			const alive = this._aliveNotes || this.noteInstances;
			const canCompact = !suppressJudgement && alive === this._aliveNotes && (!this._lastNoteCompactTick || tick >= this._lastNoteCompactTick);
			if (canCompact) this._lastNoteCompactTick = tick;
			else if (this._lastNoteCompactTick && tick < this._lastNoteCompactTick) {
				this._aliveNotes = this.noteInstances.slice();
				this._lastNoteCompactTick = tick;
				for (let ni = 0; ni < this.noteInstances.length; ni++) {
					const n = this.noteInstances[ni];
					n._nativeActivated = n.info.type === 2 && tick > n.info.time;
				}
			}
			const noteFrame = this._noteFrameGeom ||= {};
			noteFrame.cvs = this.canvas;
			noteFrame.floorSpeed = visualFloorSpeed(this);
			noteFrame.nativeSpeed = noteFrame.floorSpeed * CAMERA_HEIGHT;
			noteFrame.height = noteFrame.cvs.height * scene * noteFrame.floorSpeed * zoom;
			noteFrame.width = zoom * getPlayfieldWidth(noteFrame.cvs);
			noteFrame.topCull = -noteFrame.cvs.height * 1.5;
			const activeList = this._aliveNotes || this.noteInstances;
			let writeIdx = 0;
			for (let ni = 0, nLen = activeList.length; ni < nLen; ni++) {
				const note = activeList[ni];
				const isHold = note.info.type === 2;
				const headScale = isHold ? note.getHoldHeadScale(tick, timeSeconds) : 1;
				note.rememberNativeHoldDepth(tick, scene, previous, headScale);
				note.prepare(tick, zoom, headScale, suppressJudgement, timeSeconds, noteFrame);
				if (canCompact) {
					const dead = !isHold
						? (note.isHit && note.isPlayHit && tick > note.info.time + 0.5)
						: (note.isHit && note.isPlayHit && note.isTailHit && !(headScale > 0) &&
							tick > note.otherInfo[0] + 1 && (note.shortHoldTailEffectLateTick === undefined || tick > note.shortHoldTailEffectLateTick + 1));
					if (!dead) activeList[writeIdx++] = note;
				}
				if (!note.frameVisible) continue;
				const owner = note.nativeNoteOwner;
				const local = owner.moving ? (note.nativeHoldLocalDepth ?? nativeMovingNoteLocalDepth(note.info.type, scene, zoom))
					: NOTE_TYPE_DEPTH[note.info.type];
				const base = nativeF32(owner.depth + local);
				if (note.info.type === 2) {
					push(note, NOTE_HOLD_BACK, base);
					note.frameNativeHoldGeometry = note.getHoldBodyGeometry(note.frameCanvas, note.frameY, zoom, tick);
					if (note.frameNativeHoldGeometry) {
						push(note, NOTE_HOLD_EDGE, base);
						push(note, NOTE_HOLD_BODY, base);
					}
					push(note, NOTE_HOLD_BLACK, base);
					push(note, NOTE_HOLD_WHITE, base);
				} else if (note.info.type === 0) {
					push(note, NOTE_TAP_BACK, base);
					if (outside || !region && single === NOTE_TAP_OUT) push(note, NOTE_TAP_OUT, base);
					if (inside || !region && single === NOTE_TAP_IN) push(note, NOTE_TAP_IN, base);
				} else {
					push(note, NOTE_DRAG, base);
				}
			}
			if (canCompact && writeIdx < activeList.length) activeList.length = writeIdx;
			if (livePreview && this._hasMovingNoteDepth) this._nativeNoteDepthPrevious = { tick, zoom, scene };
			commands.sort(compareNativeNoteParts);
			if (lineFrame) this.drawRearDepthLayer(tick, fZoom, region, lineFrame, commands, materials);
			else this.drawNativeNoteRange(commands, materials, 0, commands.length);
		}

		drawJudgedLineRange(tick, start, end) {
			if (start >= end) return;
			const plan = this.judgedLineDepthPlan;
			const words = this._activePlanWords;
			if (!words) {
				for (let i = start; i < end; i++) {
					const group = plan[i], line = group.line;
					if (group.frame === line.judgedlineFrame) line.draw(tick, false, group.begin, group.end);
				}
				return;
			}
			let wIdx = start >>> 5;
			const endWIdx = (end - 1) >>> 5;
			for (; wIdx <= endWIdx; wIdx++) {
				let w = words[wIdx];
				if (w === 0) continue;
				const base = wIdx << 5;
				if (base < start) w &= (~0 << (start - base));
				if (base + 32 > end) {
					const keep = end - base;
					if (keep < 32) w &= ((1 << keep) - 1);
				}
				while (w !== 0) {
					const tz = 31 - Math.clz32(w & -w);
					w &= w - 1;
					const group = plan[base + tz], line = group.line;
					if (group.frame === line.judgedlineFrame) line.draw(tick, false, group.begin, group.end);
				}
			}
		}

		drawNativeNoteRange(commands, materials, start, end) {
			for (let i = start; i < end; i++) {
				const cmd = commands[i];
				cmd.note.drawNativeNotePart(cmd.part, materials);
			}
		}

		rearMaskEventAt(tick) {
			// 对齐官方 Steam PC LevelControl.Start + ChallengeTimeControl.Update + <ChangeTheme>d__14.MoveNext：
			// 1. 预处理 start < 0 -> 0，end - start < 1e-4f -> Infinity（禁用，并在单调游标处停止后续推进）；
			// 2. 同一边界先按谱面顺序压栈所有 start <= t 的挑战区间；
			// 3. 栈顶变化时进入新主题（乱序压入即过期则产生退栈收缩），到期时弹出并连带清理 below.end <= popped.end。
			if (!this._rearMaskTimeline || this._rearMaskTimeline.chart !== this.chart) {
				const challenges = getNormalizedChallengeTimes(this.chart);
				const entries = [];
				const boundarySet = new Set();
				let effectiveStart = -Infinity;
				for (let i = 0; i < challenges.length; i++) {
					const c = challenges[i];
					// 官方 ChallengeTimeControl.Update 单调游标遇 nowBeat < ct.start 即 break；
					// 被 Steam PC LevelControl.Start 置为 float.MaxValue 的退化项会在此停止后续推进。
					if (c.disabled) break;
					const start = c.start, end = c.end;
					// 官方 Update 用单调游标 nowIndex 按数组顺序压栈；遇乱序 start 时随前序项同时入栈。
					const pushAt = Math.max(effectiveStart, start);
					effectiveStart = pushAt;
					entries.push({ idx: i, start, end, pushAt });
					boundarySet.add(pushAt);
					boundarySet.add(end);
				}
				const sortedBoundaries = Array.from(boundarySet).sort((a, b) => a - b);
				const stack = [];
				const events = [];
				let pushCursor = 0;
				let now = -1;
				for (const t of sortedBoundaries) {
					while (pushCursor < entries.length && entries[pushCursor].pushAt <= t) {
						stack.push(entries[pushCursor++]);
					}
					if (stack.length > 0) {
						const top = stack[stack.length - 1];
						if (top.idx !== now) {
							if (top.end > t) {
								events.push({ tick: t, entering: true, index: top.idx, prev: now, next: top.idx });
								now = top.idx;
							} else {
								// start === end 或乱序压入即过期：官方首帧置 now=top 后下一帧即触发退出收缩脉冲。
								const popped = stack.pop();
								while (stack.length > 0 && (popped.end >= stack[stack.length - 1].end || stack[stack.length - 1].end <= t)) {
									stack.pop();
								}
								const next = stack.length > 0 ? stack[stack.length - 1].idx : -1;
								events.push({ tick: t, entering: false, index: popped.idx, prev: popped.idx, next });
								now = next;
							}
						} else if (top.end <= t) {
							const popped = stack.pop();
							while (stack.length > 0 && (popped.end >= stack[stack.length - 1].end || stack[stack.length - 1].end <= t)) {
								stack.pop();
							}
							const next = stack.length > 0 ? stack[stack.length - 1].idx : -1;
							events.push({ tick: t, entering: false, index: popped.idx, prev: popped.idx, next });
							now = next;
						}
					}
				}
				this._rearMaskTimeline = { chart: this.chart, events };
			}
			const events = this._rearMaskTimeline.events;
			let lo = 0, hi = events.length;
			while (lo < hi) {
				const i = (lo + hi) >>> 1;
				if (events[i].tick <= tick) lo = i + 1;
				else hi = i;
			}
			return events[lo - 1];
		}

		saveRearFootprintClip(top, bottom) {
			if (this._activeGl) {
				const outH = this._activeGl.canvas?.height || (this.mainCanvas || this.canvas).height;
				const s = this.pcMode ? (outH / this.canvas.height) : 1;
				this._activeGl.setClipY(top * s, bottom * s);
				return;
			}
			const { ctx, canvas } = this, t = ctx.getTransform();
			ctx.save();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.beginPath();
			ctx.rect(0, top, canvas.width, bottom - top);
			ctx.clip();
			ctx.setTransform(t.a, t.b, t.c, t.d, t.e, t.f);
		}

		_drawRearDepthNegativeZoom(tick, zoom, region, commands, materials) {
			// 对齐官方 CameraControl.SetScale (VA 0x1803CD9E0)：cameraScale < 0 时 Game.localScale.z 为负，
			// judgedLineDepthPlan 按相机空间深度反转为单调递减，且线与音符可能任意交错；
			// 在此低频负缩放分支中，反向收集活跃线组并与已排序的 commands 按真实 cameraDepth 归并绘制。
			const plan = this.judgedLineDepthPlan;
			const words = this._activePlanWords;
			const lines = this._negZoomLines ||= [];
			lines.length = 0;
			if (!words) {
				for (let i = plan.length - 1; i >= 0; i--) {
					const group = plan[i];
					if (group.frame === group.line.judgedlineFrame) lines.push(group);
				}
			} else {
				for (let wIdx = words.length - 1; wIdx >= 0; wIdx--) {
					let w = words[wIdx];
					if (w === 0) continue;
					const base = wIdx << 5;
					while (w !== 0) {
						const hi = 31 - Math.clz32(w);
						w &= ~(1 << hi);
						const idx = base + hi;
						if (idx < plan.length) {
							const group = plan[idx];
							if (group.frame === group.line.judgedlineFrame) lines.push(group);
						}
					}
				}
			}
			const drawMerged = (maxDepth, st) => {
				while (st.li < lines.length || st.ni < commands.length) {
					const lk = st.li < lines.length ? rearLineKey(lines[st.li], zoom) : Infinity;
					const nk = st.ni < commands.length ? commands[st.ni].cameraDepth : Infinity;
					const lOk = lk <= maxDepth;
					const nOk = nk < maxDepth;
					if (!lOk && !nOk) break;
					if (lOk && (!nOk || lk <= nk)) {
						const g = lines[st.li++];
						g.line.draw(tick, false, g.begin, g.end);
					} else {
						const cmd = commands[st.ni++];
						cmd.note.drawNativeNotePart(cmd.part, materials);
					}
				}
			};
			const unit = getSceneUnit(this.canvas);
			const bottom = this.canvas.height;
			const y = Math.max(0, Math.min(bottom, Math.floor(getSceneOriginY(this.canvas) - JUDGE_WORLD_Y * unit - unit / 2)));
			if (y > 0) {
				this.saveRearFootprintClip(0, y);
				drawMerged(Infinity, { li: 0, ni: 0 });
				if (this._activeGl) this._activeGl.clearClipY();
				else this.ctx.restore();
			}
			if (y >= bottom) return;
			this.saveRearFootprintClip(y, bottom);
			const event = this.rearMaskEventAt(tick);
			const outside = region ? region.circleR < region.maxRadius - .01 : !event?.entering;
			const inside = region ? region.circleR > .01 : !outside;
			const split = outside && inside;
			const st = { li: 0, ni: 0 };
			if (split) {
				drawMerged(REAR_OUT_DEPTH, st);
				this._clipOutsideRiztimeMask(this.ctx, region, () =>
					this.paintVerticalCovers(REAR_COVERS, this._getThemeColorByIndex(region.outsideThemeIndex, 0), true));
				drawMerged(REAR_IN_DEPTH, st);
				this._clipToRiztimeMask(this.ctx, region, () =>
					this.paintVerticalCovers(REAR_COVERS, this._getThemeColorByIndex(region.insideThemeIndex, 0), true));
			} else {
				drawMerged(outside || !inside ? REAR_OUT_DEPTH : REAR_IN_DEPTH, st);
				this.drawLineBottomCover(tick, true);
			}
			drawMerged(Infinity, st);
			if (this._activeGl) this._activeGl.clearClipY();
			else this.ctx.restore();
		}

		drawRearDepthLayer(tick, zoom, region, lineFrame, commands, materials) {
			if (zoom < 0) {
				this._drawRearDepthNegativeZoom(tick, zoom, region, commands, materials);
				return;
			}
			const plan = this.judgedLineDepthPlan, endLine = plan.length, endNote = commands.length;
			const lastGroup = plan[lineFrame.lastRearDepthOrder];
			const lastLineKey = lastGroup ? rearLineKey(lastGroup, zoom) : -Infinity;
			const firstNoteKey = endNote ? commands[0].cameraDepth : Infinity;
			// Either material fits the existing order. Do not build a timeline or
			// split geometry on the common frame without a possible crossing.
			if (lastLineKey <= REAR_OUT_DEPTH && firstNoteKey >= REAR_IN_DEPTH) {
				this.drawJudgedLineRange(tick, 0, endLine);
				this.drawLineBottomCover(tick);
				this.drawNativeNoteRange(commands, materials, 0, endNote);
				return;
			}
			const event = this.rearMaskEventAt(tick);
			const outside = region ? region.circleR < region.maxRadius - .01 : !event?.entering;
			const inside = region ? region.circleR > .01 : !outside;
			const split = outside && inside;
			const first = outside || !inside ? REAR_OUT_DEPTH : REAR_IN_DEPTH;
			const last = split ? REAR_IN_DEPTH : first;
			if (lastLineKey <= first && firstNoteKey >= last) {
				this.drawJudgedLineRange(tick, 0, endLine);
				this.drawLineBottomCover(tick);
				this.drawNativeNoteRange(commands, materials, 0, endNote);
				return;
			}

			const firstLine = lastLineKey > first ? rearLineCut(plan, first, zoom) : endLine;
			const splitLine = split && lastLineKey > last ? rearLineCut(plan, last, zoom) : endLine;
			const lastLineCut = split ? splitLine : firstLine;
			const lastNote = firstNoteKey < last ? rearNoteCut(commands, last) : 0;
			const firstNote = split ? (firstNoteKey < first ? rearNoteCut(commands, first) : 0) : lastNote;
			const inversion = (firstNote > 0 && lastLineKey > first) ||
				(split && lastNote > 0 && lastLineKey > last);

			if (inversion) {
				// Only a true line/note bucket inversion needs a second pass.
				// Complementary integer-pixel clips do not double-blend the seam.
				const unit = getSceneUnit(this.canvas);
				const bottom = this.canvas.height;
				const y = Math.max(0, Math.min(bottom, Math.floor(getSceneOriginY(this.canvas) - JUDGE_WORLD_Y * unit - unit / 2)));
				if (y > 0) {
					this.saveRearFootprintClip(0, y);
					this.drawJudgedLineRange(tick, 0, endLine);
					this.drawNativeNoteRange(commands, materials, 0, endNote);
					if (this._activeGl) this._activeGl.clearClipY();
					else this.ctx.restore();
				}
				if (y >= bottom) return;
				this.saveRearFootprintClip(y, bottom);
			}
			this.drawJudgedLineRange(tick, 0, firstLine);
			this.drawNativeNoteRange(commands, materials, 0, firstNote);
			if (split) {
				// Do not coalesce equal palette colors across a depth cut.
				this._clipOutsideRiztimeMask(this.ctx, region, () =>
					this.paintVerticalCovers(REAR_COVERS, this._getThemeColorByIndex(region.outsideThemeIndex, 0), true));
				this.drawJudgedLineRange(tick, firstLine, lastLineCut);
				this.drawNativeNoteRange(commands, materials, firstNote, lastNote);
				this._clipToRiztimeMask(this.ctx, region, () =>
					this.paintVerticalCovers(REAR_COVERS, this._getThemeColorByIndex(region.insideThemeIndex, 0), true));
			} else {
				this.drawLineBottomCover(tick, true);
			}
			this.drawJudgedLineRange(tick, lastLineCut, endLine);
			this.drawNativeNoteRange(commands, materials, lastNote, endNote);
			if (inversion) { if (this._activeGl) this._activeGl.clearClipY(); else this.ctx.restore(); }
		}

		drawHitEffects(time, tick) {
			let color;
			const list = this.hitEffects;
			let hasExpired = false;
			for (let i = list.length - 1; i >= 0; i--) {
				const effect = list[i];
				if (time > effect.startTime + effect.duration) {
					hasExpired = true;
				} else {
					// 本帧普通 HitFX 共用当前的 Riztime 渐变色；BadHit 自取固定灰色。
					effect.draw(time, tick, effect.isBad ? null : (color ??= this.getThemeColor(tick, 2)));
				}
			}
			if (hasExpired) {
				let write = 0;
				for (let i = 0; i < list.length; i++) {
					if (time <= list[i].startTime + list[i].duration) list[write++] = list[i];
				}
				list.length = write;
			}
		}

		_compositePC(tick, time, deferExportWatermark = false, particleTime = time) {
			const ctx = this.ctx;
			const cvs = this.canvas;
			const gc = this.gameCanvas;
			ctx.setTransform(1, 0, 0, 1, 0, 0);

			// 谱面画布到主画布的缩放比例
			const scaleR = cvs.height / gc.height;
			const gameW = gc.width * scaleR;
			const gameX = (cvs.width - gameW) / 2;

			// 1. 侧栏底色与竖屏底色使用相同的过渡几何和叠放顺序。
			this._drawRiztimeBackground(tick, color => {
				ctx.fillStyle = getRGBAString(color);
				ctx.fillRect(0, 0, cvs.width, cvs.height);
			}, {
				canvas: cvs,
				judgeOffset: this.getJudgeLineOffset() * scaleR
			});

			// 2. 将谱面画布叠加到中央
			ctx.drawImage(gc, gameX, 0, gameW, cvs.height);

			// 2.5 Steam 25977441 Level6-ParticlePlayer (LoopPartical Left/Right): 在侧栏绘制环境散景圆粒子
			this.drawPCSideParticles(particleTime, tick, cvs.width, cvs.height);

			// 3. 在主画布绘制打击特效，使其可以延伸到两侧
			// 临时将 this.canvas 指向谱面画布，让特效按谱面尺寸缩放，
			// 但绘图仍走设置了正确变换的主画布 ctx。
			const judgeOffset = this.getJudgeLineOffset();
			const savedCanvas = this.canvas;
			this.canvas = gc; // 特效从 this.canvas 读取 cvs.width 确定缩放
			ctx.save();
			ctx.setTransform(scaleR, 0, 0, scaleR, gameX + gameW / 2, cvs.height / 2 + judgeOffset * scaleR);
			this.drawHitEffects(time, tick);
			ctx.restore();
			this.canvas = savedCanvas;

			// 4. 在 PC 侧栏绘制水印 (仅导出时)
			if (this.exportMode && !deferExportWatermark) {
				this._drawPCWatermark(tick, gameX, gameW);
			}
		}

		/**
		 * 导出 PC 画面时，在侧栏绘制曲名、艺术家和版权信息
		 */
		/**
		 * Steam 25977441 Level6-ParticlePlayer (LoopPartical Left/Right):
		 * 正交相机高 10 wu，左右两侧 (-8.0, -2.84)*gmScale 发射 [30°, 90°] 散景圆粒子（无状态确定性求值）。
		 */
		drawPCSideParticles(time, tick, outW, outH) {
			const pcParticlesOn = this.exportMode
				? (this._exportPcParticles ?? (this._pcParticlesEnabled !== false))
				: (this._pcParticlesEnabled !== false);
			if (!this.pcMode || !pcParticlesOn) return;
			if (!(outW > 0 && outH > 0)) return;
			const gmScale = computePcGmScale(outW, outH);
			if (outW <= outH * GAME_MAX_ASPECT * gmScale + 4) return;
			const color = this.getThemeColor(tick, 2);
			const colorAlpha01 = (color.a ?? 255) / 255;
			if (!(colorAlpha01 > 0)) return;

			const wuPx = outH / CAMERA_HEIGHT;
			const leftX0 = outW / 2 - 8.0 * gmScale * wuPx;
			const rightX0 = outW / 2 + 8.0 * gmScale * wuPx;
			const originY = outH * 0.5 + 2.84 * gmScale * wuPx;
			const t = Math.max(0, (Number(time) || 0) + NATIVE_PRE_ROLL_SECONDS);
			const glr = this._activeGl;
			const ctx = glr ? null : this.ctx;
			if (!glr && !ctx) return;

			let seedBase = this._pcBokehSeed;
			if (seedBase == null) {
				let h = 0x25977441;
				const s = String(this.songName || '');
				for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
				seedBase = this._pcBokehSeed = (h >>> 0) || 0x25977441;
			}
			const hash01 = n => {
				let x = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
				x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
				return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
			};

			const rCol = Math.round(color.r) || 0;
			const gCol = Math.round(color.g) || 0;
			const bCol = Math.round(color.b) || 0;
			const rgbStr = glr ? '' : ('rgb(' + rCol + ',' + gCol + ',' + bCol + ')');
			if (!glr) {
				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.globalCompositeOperation = 'source-over';
				ctx.fillStyle = rgbStr;
			}

			// kind 0: GO=70/72 (rate=3.0/s, startSize=[0.3, 2.0]*gmScale, v0=0.20270538)
			// kind 1: GO=69/67 (rate=1.5/s, startSize=3.0*gmScale, v0=0.54054260)
			const LIFE = 1.5;
			const AT1 = 37779 / 65535;
			const AT2 = 56283 / 65535;
			const MIN_A = 0.0745098069;
			const SPAN_A = 0.2705882490 - MIN_A;

			for (let side = 0; side < 2; side++) {
				const x0 = side === 0 ? leftX0 : rightX0;
				const dirSign = side === 0 ? 1 : -1;
				for (let kind = 0; kind < 2; kind++) {
					const rate = kind === 0 ? 3.0 : 1.5;
					const lookback = kind === 0 ? 5 : 3;
					const v0 = kind === 0 ? 0.2027053833 : 0.5405426025;
					const kMax = Math.floor(t * rate);
					const streamSalt = Math.imul(side * 2 + kind + 1, 0x27d4eb2d) ^ seedBase;
					for (let k = kMax - lookback; k <= kMax; k++) {
						const hSlot = (Math.imul(k, 0x165667b1) ^ streamSalt) | 0;
						const jitter = 0.08 + 0.84 * hash01(hSlot);
						const age = t - (k + jitter) / rate;
						if (!(age > 0 && age < LIFE)) continue;
						const u = age / LIFE;
						let env;
						if (u < AT1) env = u / AT1;
						else if (u <= AT2) env = 1;
						else env = (1 - u) / (1 - AT2);
						const peakA = MIN_A + SPAN_A * hash01(hSlot + 0x9e3779b9);
						const alpha = peakA * env * colorAlpha01;
						if (!(alpha > 0.002)) continue;

						const theta = (Math.PI / 6) + (Math.PI / 3) * hash01(hSlot + 0x517cc1b7);
						const speedWu = (2.0 + hash01(hSlot + 0x85ebca6b)) * gmScale;
						const distPx = speedWu * age * wuPx;
						const cx = x0 + dirSign * Math.cos(theta) * distPx;
						const cy = originY - Math.sin(theta) * distPx;

						const startSizeWu = (kind === 0 ? (0.3 + 1.7 * hash01(hSlot + 0xc2b2ae35)) : 3.0) * gmScale;
						const u2 = u * u, u3 = u2 * u;
						const sizeMul = (2 * u3 - 3 * u2 + 1) * v0 + (u3 - 2 * u2 + u) * 1.3030786514 + (-2 * u3 + 3 * u2);
						const radiusPx = 0.5 * startSizeWu * sizeMul * wuPx;
						if (!(radiusPx > 0.5)) continue;
						if (cx + radiusPx < 0 || cx - radiusPx > outW || cy + radiusPx < 0 || cy - radiusPx > outH) continue;

						if (glr) {
							const aByte = Math.min(255, Math.max(1, Math.round(alpha * 255)));
							glr.emitScreenDisk(cx, cy, radiusPx, glPackRGBA(rCol, gCol, bCol, aByte));
						} else {
							ctx.globalAlpha = alpha;
							ctx.beginPath();
							ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
							ctx.fill();
						}
					}
				}
			}

			if (!glr) {
				ctx.restore();
			}
		}

		_drawPCWatermark(tick, gameX, gameW) {
			const ctx = this.ctx;
			const cvs = this.canvas;
			const panelW = gameX;
			if (panelW < 50) return;

			const effectColorStr = this.getDynamicUiThemeColor(tick);
			const fonts = this._exportSongInfoFonts || WATCH_HUD_FONTS;
			const s = cvs.height / 1080;
			const padding = 62 * s;
			const bottomY = cvs.height - padding;
			const maxLeftW = Math.max(0, panelW - padding - 18 * s);
			const maxRightW = Math.max(0, panelW - padding - 18 * s);
			if (!(maxLeftW > 0)) return;

			ctx.save();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalCompositeOperation = 'source-over';
			ctx.globalAlpha = 1;
			if ('fontKerning' in ctx) ctx.fontKerning = 'none';

			const drawRole = (text, x, anchorBottomY, pt, boxW, align, fill) => {
				if (!text || !(boxW > 0)) return;
				const em = pt * s;
				ctx.save();
				ctx.beginPath();
				ctx.rect(align === 'right' ? x - boxW : x, 0, boxW, cvs.height);
				ctx.clip();
				ctx.font = '400 ' + em + 'px ' + fonts;
				if ('fontKerning' in ctx) ctx.fontKerning = 'none';
				const m = ctx.measureText(text || 'M');
				const A = m.fontBoundingBoxAscent, D = m.fontBoundingBoxDescent;
				const shift = Number.isFinite(A) && Number.isFinite(D) ? (A - D - em) / 2 : -0.16 * em;
				ctx.fillStyle = fill;
				ctx.textAlign = align;
				ctx.textBaseline = 'alphabetic';
				ctx.fillText(text, x, anchorBottomY + shift);
				ctx.restore();
			};

			const artistName = this.exportArtistName || '';
			if (artistName) {
				drawRole(artistName, padding, bottomY - 65 * s, 24, Math.min(maxLeftW, 341.23 * s), 'left', effectColorStr);
			}

			const songText = this.songName || 'Untitled';
			const titleBoxW = Math.min(maxLeftW, 491.3633 * s);
			const titlePt = fitWatchTitle(this.container?.ownerDocument || document, songText, titleBoxW / s, 3, false, fonts);
			drawRole(songText, padding, bottomY, titlePt, titleBoxW, 'left', effectColorStr);

			if (maxRightW > 0) {
				const copyright = this._watchMetadata?.copyright || watchText(this.container?.dataset?.watchCopyright) || '©2026 Pigeon Games';
				drawRole(copyright, cvs.width - padding, bottomY, 24, Math.min(maxRightW, 333.10168 * s), 'right', 'rgba(0,0,0,.2980392)');
			}

			ctx.restore();
		}

		// 相机函数
		getCameraScale(tick) {
			const keys = this.chart.cameraMove?.scaleKeyPoints;
			return (keys?.length ? findValue(tick, keys, 1) : 1) * this.scale;
		}

		getCameraMoveX(tick) {
			if (!this.chart.cameraMove || !this.chart.cameraMove.xPositionKeyPoints) return 0;
			return findValue(tick, this.chart.cameraMove.xPositionKeyPoints, 0);
		}

		getChallengeTimeIndex(tick) {
			const state = this._getRiztimeThemeState(tick);
			return state.activeThemeIndex > 0 ? state.activeThemeIndex : -1;
		}

		_getChallengeThemeIndex(challengeIndex) {
			const themeCount = this.chart?.themes?.length || 0;
			if (themeCount < 2 || challengeIndex < 0) return 0;
			return Math.min(challengeIndex + 1, themeCount - 1);
		}

		_getThemeColorByIndex(themeIndex, colorIndex) {
			const defaults = [
				{ r: 26, g: 26, b: 46, a: 255 },
				{ r: 200, g: 200, b: 200, a: 255 },
				{ r: 200, g: 200, b: 200, a: 255 }
			];
			const fallback = defaults[colorIndex] || defaults[0];
			const themes = this.chart?.themes || [];
			const safeThemeIndex = Math.max(0, Math.min(Number(themeIndex) || 0, themes.length - 1));
			return themes[safeThemeIndex]?.colorsList?.[colorIndex]
				|| themes[0]?.colorsList?.[colorIndex]
				|| fallback;
		}

		_findTopChallengeIndexAt(tick, excludeIndex = -1, enteringIndex = -1) {
			const challengeTimes = getNormalizedChallengeTimes(this.chart);
			let bestIndex = -1;
			let bestStart = -Infinity;

			for (let i = 0; i < challengeTimes.length; i++) {
				const challenge = challengeTimes[i];
				if (challenge.disabled) break;
				if (i === excludeIndex) continue;
				const start = challenge.start;
				const end = challenge.end;
				if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
				// Rizline 的 ChallengeTime 使用左闭右开区间 [start, end)。
				// 到共同结束的 tick 时，先移除所有已结束的层；
				// 退出过渡直接露出仍生效的下一层，或默认主题。
				if (tick < start || tick >= end) continue;

				// 同一 tick 开始的挑战按谱面顺序入栈。
				if (enteringIndex >= 0) {
					const enteringStart = challengeTimes[enteringIndex]?.start;
					if (start === enteringStart && i > enteringIndex) continue;
				}

				if (start > bestStart || (start === bestStart && i > bestIndex)) {
					bestStart = start;
					bestIndex = i;
				}
			}

			return bestIndex;
		}

		/**
		 * 求任意谱面 tick 的 ChallengeTime 栈
		 * 原版把重叠的 ChallengeTime 逐个入栈，
		 * 栈顶结束时回到下层主题。
		 */
		_getRiztimeThemeState(tick) {
			// 同一谱面时刻共用一种遮罩相位，不随预览、拖动或导出的帧率变化。
			if (this._riztimeThemeStateCache
				&& this._riztimeThemeStateCache.chart === this.chart
				&& this._riztimeThemeStateCache.tick === tick) {
				return this._riztimeThemeStateCache.state;
			}

			const event = this.rearMaskEventAt(tick);
			const activeChallengeIndex = event?.next ?? -1;
			const activeThemeIndex = this._getChallengeThemeIndex(activeChallengeIndex);
			let transition = null;
			if (event) {
				const rawTransTime = this.chart.challengeTimes[event.index]?.transTime;
				const transTime = (rawTransTime === undefined || rawTransTime === null) ? 0.5 : Number(rawTransTime);
				if (Number.isFinite(transTime) && transTime > 0) {
					const { bpmShifts, bPM } = this.chart;
					const elapsed = tickToSeconds(tick, bpmShifts, bPM) -
						tickToSeconds(event.tick, bpmShifts, bPM);
					if (elapsed < transTime) {
						transition = {
							type: event.entering ? 'entering' : 'exiting',
							eventTime: event.tick,
							challengeIndex: event.index,
							transTime,
							progress: Math.min(1, Math.max(0, elapsed / transTime))
						};
					}
				}
			}

			if (transition) {
				const challengeThemeIndex = this._getChallengeThemeIndex(transition.challengeIndex);
				const underlyingChallengeIndex = event.entering ? event.prev : event.next;
				const underlyingThemeIndex = this._getChallengeThemeIndex(underlyingChallengeIndex);
				// 进入和退出都使用 InLevel.GetEase 的 2 号缓动。
				const easedForward = getEaseValue(2, transition.progress);
				const easedReverse = getEaseValue(2, 1 - transition.progress);

				if (transition.type === 'entering') {
					transition.fromThemeIndex = underlyingThemeIndex;
					transition.toThemeIndex = challengeThemeIndex;
					transition.outsideThemeIndex = underlyingThemeIndex;
					transition.insideThemeIndex = challengeThemeIndex;
					transition.maskProgress = easedForward;
					transition.colorProgress = easedForward;
				} else {
					transition.fromThemeIndex = challengeThemeIndex;
					transition.toThemeIndex = underlyingThemeIndex;
					transition.outsideThemeIndex = underlyingThemeIndex;
					transition.insideThemeIndex = challengeThemeIndex;
					transition.maskProgress = easedReverse;
					transition.colorProgress = 1 - easedReverse;
				}
			}

			const steadyOutsideThemeIndex = (!transition && event?.entering)
				? this._getChallengeThemeIndex(event.prev) : null;
			const state = { activeChallengeIndex, activeThemeIndex, transition, steadyOutsideThemeIndex };
			this._riztimeThemeStateCache = { chart: this.chart, tick, state };
			return state;
		}


		getThemeColor(tick, colorIndex) {
			const state = this._getRiztimeThemeState(tick);
			if (!state.transition) {
				return this._getThemeColorByIndex(state.activeThemeIndex, colorIndex);
			}

			const fromColor = this._getThemeColorByIndex(state.transition.fromThemeIndex, colorIndex);
			const toColor = this._getThemeColorByIndex(state.transition.toThemeIndex, colorIndex);
			return interpolateColor(fromColor, toColor, state.transition.colorProgress);
		}

		// APK 2.8.0 LevelSelectControl.PlayLevel (cutInColor) & NormalModeInLevelController.InitializeScoring (outSideUiImages):
		// 片头/退场圆章与底部/PC侧栏曲目信息固定使用开局静态不透明歌曲主色，不随 Riztime 变色或继承特效半透明 alpha。
		getStaticSongThemeColor() {
			const c = this.chart?.themes?.length ? this._getThemeColorByIndex(0, 2) : SONG_PROGRESS_THEME_FALLBACK;
			const r = Number.isFinite(c?.r) ? Math.round(c.r) : SONG_PROGRESS_THEME_FALLBACK.r;
			const g = Number.isFinite(c?.g) ? Math.round(c.g) : SONG_PROGRESS_THEME_FALLBACK.g;
			const b = Number.isFinite(c?.b) ? Math.round(c.b) : SONG_PROGRESS_THEME_FALLBACK.b;
			return 'rgb(' + r + ',' + g + ',' + b + ')';
		}

		// APK 2.8.0 ChallengeTimeControl.<ChangeTheme>d__14 & NormalModeInLevelController.SetUiColor (VA 0x1803AD6B0):
		// UI 文本/进度条在进入 Riztime 第 0 帧即切换为 insideTheme[2]，退出过渡结束才切回 outsideTheme[2]，并完整保留 RGBA 透明度。
		getDynamicUiThemeColor(tick = this.currentTick) {
			const safeTick = Number.isFinite(tick) ? tick : 0;
			const c = this.chart?.themes?.length ? this.getUiThemeColor(safeTick) : SONG_PROGRESS_THEME_FALLBACK;
			const r = Number.isFinite(c?.r) ? Math.round(c.r) : SONG_PROGRESS_THEME_FALLBACK.r;
			const g = Number.isFinite(c?.g) ? Math.round(c.g) : SONG_PROGRESS_THEME_FALLBACK.g;
			const b = Number.isFinite(c?.b) ? Math.round(c.b) : SONG_PROGRESS_THEME_FALLBACK.b;
			const a = Number.isFinite(c?.a) ? Math.max(0, Math.min(255, Math.round(c.a))) : 255;
			return a < 255
				? 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255) + ')'
				: 'rgb(' + r + ',' + g + ',' + b + ')';
		}

		// APK 2.8.0 ChallengeTimeControl.<ChangeTheme>d__13 & NormalModeInLevelController.SetUiColor:
		// 进入 Riztime 第 0 帧即切换顶部进度条为 challengeTheme[2]；退出期间圆向屏幕顶边 (0,+5) 收缩，
		// 顶部进度条始终位于圆内，直至退出过渡完成才切回 baseTheme[2]。
		getUiThemeColor(tick) {
			const state = this._getRiztimeThemeState(tick);
			const themeIdx = state.transition ? state.transition.insideThemeIndex : state.activeThemeIndex;
			return this._getThemeColorByIndex(themeIdx, 2);
		}

		/**
		 * 获取进入或退出 Riztime 的过渡信息
		 * 用于确定分色遮罩的圆形边界
		 * @param {number} tick - 当前 tick
		 * @returns {Object|null} 过渡信息；无过渡时为 null
		 */
		getTransitionInfo(tick, options = {}) {
			const state = this._getRiztimeThemeState(tick);
			if (!state.transition) return null;

			const cvs = options.canvas || this.canvas;
			const judgeOffset = options.judgeOffset ?? this.getJudgeLineOffset();
			const entering = state.transition.type === 'entering';
			const centerX = cvs.width / 2;
			// 正交相机垂直覆盖 -5 到 +5 世界单位。
			// 进入时遮罩从 y=-5 开始，退出时从 y=+5 开始。
			const centerY = entering ? cvs.height : 0;
			// 第 5 场景的圆形贴图直径 512px，每世界单位 100px，
			// 在高 10 世界单位的相机中放大 30 倍。PC 两侧沿用谱面缩放。
			const gameCanvas = this.pcMode && this.gameCanvas ? this.gameCanvas : cvs;
			const maxRadius = (512 / 200) * 30 * cvs.height / CAMERA_HEIGHT * getSceneScale(gameCanvas);
			const circleR = maxRadius * state.transition.maskProgress;
			const transformedCenterY = centerY - cvs.height / 2 - judgeOffset;

			return {
				...state.transition,
				themeIndex: state.transition.insideThemeIndex,
				centerX,
				centerY,
				maxRadius,
				circleY: transformedCenterY,
				circleR,
				circleTopEdge: transformedCenterY - circleR,
				circleBottomEdge: transformedCenterY + circleR
			};
		}

		_clipToRiztimeMask(ctx, transitionInfo, drawInside) {
			if (transitionInfo.circleR <= 0.01) return;
			if (transitionInfo.circleR >= transitionInfo.maxRadius - 0.01) {
				drawInside();
				return;
			}
			if (this._activeGl) {
				const prev = this._activeGl.getMaskMode();
				this._activeGl.setMaskMode(1);
				drawInside();
				this._activeGl.setMaskMode(prev);
				return;
			}

			ctx.save();
			const transform = ctx.getTransform();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.beginPath();
			ctx.arc(
				transitionInfo.centerX,
				transitionInfo.centerY,
				transitionInfo.circleR,
				0,
				Math.PI * 2
			);
			ctx.clip();
			ctx.setTransform(
				transform.a,
				transform.b,
				transform.c,
				transform.d,
				transform.e,
				transform.f
			);
			drawInside();
			ctx.restore();
		}

		_clipOutsideRiztimeMask(ctx, transitionInfo, drawOutside) {
			if (transitionInfo.circleR <= 0.01) {
				drawOutside();
				return;
			}
			if (transitionInfo.circleR >= transitionInfo.maxRadius - 0.01) return;
			if (this._activeGl) {
				const prev = this._activeGl.getMaskMode();
				this._activeGl.setMaskMode(-1);
				drawOutside();
				this._activeGl.setMaskMode(prev);
				return;
			}

			ctx.save();
			const transform = ctx.getTransform();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.beginPath();
			ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
			ctx.arc(
				transitionInfo.centerX,
				transitionInfo.centerY,
				transitionInfo.circleR,
				0,
				Math.PI * 2
			);
			ctx.clip('evenodd');
			ctx.setTransform(
				transform.a,
				transform.b,
				transform.c,
				transform.d,
				transform.e,
				transform.f
			);
			drawOutside();
			ctx.restore();
		}

		_drawWithRiztimeColors(tick, colorIndex, draw, options = {}, beforeSplit = null) {
			const state = this._getRiztimeThemeState(tick);
			if (!state.transition) {
				draw(this._getThemeColorByIndex(state.activeThemeIndex, colorIndex));
				return;
			}

			const outsideColor = this._getThemeColorByIndex(
				state.transition.outsideThemeIndex,
				colorIndex
			);
			const insideColor = this._getThemeColorByIndex(
				state.transition.insideThemeIndex,
				colorIndex
			);
			if (outsideColor.r === insideColor.r
				&& outsideColor.g === insideColor.g
				&& outsideColor.b === insideColor.b
				&& outsideColor.a === insideColor.a) {
				draw(outsideColor);
				return;
			}

			const transitionInfo = this.getTransitionInfo(tick, options);
			if (!transitionInfo) {
				draw(outsideColor);
				return;
			}

			// 两块分色区域互斥。若先在全画布画外区再覆盖内区，
			// 不透明背景不会出问题，但半透明遮罩的渐变会叠加两次，
			// 露出遮罩轮廓。
			if (beforeSplit && transitionInfo.circleR > 0.01 &&
				transitionInfo.circleR < transitionInfo.maxRadius - 0.01) beforeSplit();
			this._clipOutsideRiztimeMask(this.ctx, transitionInfo, () => draw(outsideColor));
			this._clipToRiztimeMask(this.ctx, transitionInfo, () => draw(insideColor));
		}

		_drawRiztimeBackground(tick, draw, options) {
			const state = this._getRiztimeThemeState(tick);
			if (!state.transition) {
				const active = this._getThemeColorByIndex(state.activeThemeIndex, 0);
				if ((active?.a ?? 255) < 255) {
					draw({ r: 255, g: 255, b: 255, a: 255 });
					if (state.steadyOutsideThemeIndex !== null) {
						const steadyOut = this._getThemeColorByIndex(state.steadyOutsideThemeIndex, 0);
						if ((steadyOut?.a ?? 255) > 0) draw(steadyOut);
					}
					if ((active?.a ?? 255) > 0) draw(active);
				} else {
					draw(active);
				}
				return;
			}
			const outside = this._getThemeColorByIndex(state.transition.outsideThemeIndex, 0);
			const inside = this._getThemeColorByIndex(state.transition.insideThemeIndex, 0);
			const translucent = (outside?.a ?? 255) < 255 || (inside?.a ?? 255) < 255;
			if (translucent) {
				// 对齐官方 level5/level6：纯白清屏 -> Mask/Background (mask=0) 全屏 -> Mask (1)/Background (mask=1) 圆内叠加。
				draw({ r: 255, g: 255, b: 255, a: 255 });
				if ((outside?.a ?? 255) > 0) draw(outside);
				if ((inside?.a ?? 255) > 0) {
					const transition = this.getTransitionInfo(tick, options);
					if (transition) this._clipToRiztimeMask(this.ctx, transition, () => draw(inside));
				}
				return;
			}

			// 原版的不透明底色铺满画面，再只对内层做圆形遮罩。
			// 圆周抗锯齿像素始终有下层底色，不会漏出透明接缝。
			draw(outside);
			if (outside.r === inside.r && outside.g === inside.g && outside.b === inside.b) return;
			const transition = this.getTransitionInfo(tick, options);
			if (transition) this._clipToRiztimeMask(this.ctx, transition, () => draw(inside));
		}

		drawBackground(tick) {
			const ctx = this.ctx;
			const cvs = this.canvas;

			this._drawRiztimeBackground(tick, color => {
				ctx.save();
				ctx.fillStyle = getRGBAString(color);
				ctx.fillRect(
					-cvs.width / 2,
					-cvs.height / 2 - this.getJudgeLineOffset(),
					cvs.width,
					cvs.height
				);
				ctx.restore();
			});
		}

		drawCover(tick) {
			this.drawVerticalCovers(tick, [{ y: 3.6, top: true }, { y: -3.4, top: false }]);
		}

		drawLineBottomCover(tick, sealOpaqueJoin = false) {
			this.drawVerticalCovers(tick, REAR_COVERS, sealOpaqueJoin);
		}

		// TopSide 和两张底部贴图的厚度都是 1 世界单位。
		drawVerticalCovers(tick, covers, sealOpaqueJoin = false) {
			this._drawWithRiztimeColors(tick, 0, color => this.paintVerticalCovers(covers, color, sealOpaqueJoin));
		}

		paintVerticalCovers(covers, color, sealOpaqueJoin = false) {
			const glr = this._activeGl;
			if (glr) {
				const cvs = this.canvas;
				const unit = getSceneUnit(cvs);
				const originY = getSceneOriginY(cvs);
				const alpha01 = (color.a ?? 255) / 255;
				if (alpha01 <= 0) return;
				const rgbaOpaque = glPackRgbWithAlpha(color, alpha01);
				const rgbaClear = glPackRGBA(color.r || 0, color.g || 0, color.b || 0, 0);
				const sideEntry = this.texReady('side') ? glr.getSpriteTex(this.textures.side, 'side', false) : null;
				for (const cover of covers) {
					const start = originY - cover.y * unit - unit / 2;
					const end = start + unit;
					if (cover.top) {
						if (start > 0) glr.emitQuadTopLeftUV(glr.texWhite, 0, 0, cvs.width, start, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, rgbaOpaque, rgbaOpaque);
					} else {
						const join = sealOpaqueJoin && (color.a ?? 255) === 255 ? Math.floor(end) : end;
						if (join < cvs.height) glr.emitQuadTopLeftUV(glr.texWhite, 0, join, cvs.width, cvs.height, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, rgbaOpaque, rgbaOpaque);
					}
					if (sideEntry) {
						const vTop = cover.top ? 1 : 0, vBot = cover.top ? 0 : 1;
						glr.emitQuadTopLeftUV(sideEntry.tex, 0, start, cvs.width, end, 0, vTop, 1, vTop, 1, vBot, 0, vBot, rgbaOpaque, rgbaOpaque);
					} else {
						glr.emitQuadTopLeftUV(glr.texWhite, 0, start, cvs.width, end, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, cover.top ? rgbaOpaque : rgbaClear, cover.top ? rgbaClear : rgbaOpaque);
					}
				}
				return;
			}
			const { canvas: cvs, ctx } = this;
			const unit = getSceneUnit(cvs);
			const originY = getSceneOriginY(cvs);
			const texture = this.getTintedCover(color);
			ctx.save();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalAlpha = (color.a ?? 255) / 255;
			const opaque = getRGBAString({ ...color, a: 255 });
			const clear = getRGBAString({ ...color, a: 0 });
			for (const cover of covers) {
				const start = originY - cover.y * unit - unit / 2;
				const end = start + unit;
				ctx.fillStyle = opaque;
				if (cover.top) {
					if (start > 0) ctx.fillRect(0, 0, cvs.width, start);
				} else {
					// Only the reordered opaque rear joins overlap a single raster row:
					// do not let the gradient and filler fractional edges expose the note beneath.
					const join = sealOpaqueJoin && (color.a ?? 255) === 255 ? Math.floor(end) : end;
					if (join < cvs.height) ctx.fillRect(0, join, cvs.width, cvs.height - join);
				}
				if (texture) {
					ctx.save();
					ctx.translate(0, cover.top ? end : start);
					if (cover.top) ctx.scale(1, -1);
					ctx.drawImage(texture, 0, 0, cvs.width, unit);
					ctx.restore();
				} else {
					const gradient = ctx.createLinearGradient(0, start, 0, end);
					gradient.addColorStop(0, cover.top ? opaque : clear);
					gradient.addColorStop(1, cover.top ? clear : opaque);
					ctx.fillStyle = gradient;
					ctx.fillRect(0, start, cvs.width, unit);
				}
			}
			ctx.restore();
		}

		drawSideCovers(tick) {
			const glr = this._activeGl;
			if (glr) {
				const cvs = this.canvas;
				const unit = getSceneUnit(cvs);
				const left = cvs.width / 2 - 2.3125 * unit - unit / 2;
				const right = cvs.width - left - unit;
				const sideEntry = this.texReady('side') ? glr.getSpriteTex(this.textures.side, 'side', false) : null;
				this._drawWithRiztimeColors(tick, 0, color => {
					const alpha01 = (color.a ?? 255) / 255;
					if (alpha01 <= 0) return;
					const rgbaOpaque = glPackRgbWithAlpha(color, alpha01);
					const rgbaClear = glPackRGBA(color.r || 0, color.g || 0, color.b || 0, 0);
					if (left > 0) {
						glr.emitQuadTopLeftUV(glr.texWhite, 0, 0, left, cvs.height, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, rgbaOpaque, rgbaOpaque);
						glr.emitQuadTopLeftUV(glr.texWhite, right + unit, 0, right + unit + left, cvs.height, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, rgbaOpaque, rgbaOpaque);
					}
					if (sideEntry) {
						// Left side: x=left is v=1 (opaque), x=left+unit is v=0 (transparent)
						glr.emitQuadTopLeftUV(sideEntry.tex, left, 0, left + unit, cvs.height, 0, 1, 0, 0, 1, 0, 1, 1, rgbaOpaque, rgbaOpaque);
						// Right side: x=right is v=0 (transparent), x=right+unit is v=1 (opaque)
						glr.emitQuadTopLeftUV(sideEntry.tex, right, 0, right + unit, cvs.height, 1, 0, 1, 1, 0, 1, 0, 0, rgbaOpaque, rgbaOpaque);
					} else {
						// Horizontal fallback quads
						glr.emitQuadTopLeftHGrad(glr.texWhite, left, 0, left + unit, cvs.height, rgbaOpaque, rgbaClear);
						glr.emitQuadTopLeftHGrad(glr.texWhite, right, 0, right + unit, cvs.height, rgbaClear, rgbaOpaque);
					}
				});
				return;
			}
			const { canvas: cvs, ctx } = this;
			const unit = getSceneUnit(cvs);
			// 第 5 场景的两侧贴图距中心各 2.3125 场景单位。
			const left = cvs.width / 2 - 2.3125 * unit - unit / 2;
			const right = cvs.width - left - unit;
			this._drawWithRiztimeColors(tick, 0, color => {
				const texture = this.getTintedCover(color);
				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.globalAlpha = (color.a ?? 255) / 255;
				const opaque = getRGBAString({ ...color, a: 255 });
				const clear = getRGBAString({ ...color, a: 0 });
				ctx.fillStyle = opaque;
				if (left > 0) {
					ctx.fillRect(0, 0, left, cvs.height);
					ctx.fillRect(right + unit, 0, left, cvs.height);
				}
				for (const [start, flip] of [[left, true], [right, false]]) {
					if (texture) {
						ctx.save();
						ctx.translate(flip ? start + unit : start, 0);
						ctx.rotate(flip ? Math.PI / 2 : -Math.PI / 2);
						ctx.drawImage(texture, flip ? 0 : -cvs.height, 0, cvs.height, unit);
						ctx.restore();
					} else {
						const gradient = ctx.createLinearGradient(start, 0, start + unit, 0);
						gradient.addColorStop(0, flip ? opaque : clear);
						gradient.addColorStop(1, flip ? clear : opaque);
						ctx.fillStyle = gradient;
						ctx.fillRect(start, 0, unit, cvs.height);
					}
				}
				ctx.restore();
			});
		}

		getTintedCover(color) {
			if (!this.texReady('side')) return null;
			const tex = this.textures.side;
			return tintImgCached(tex, color, tex.naturalWidth, tex.naturalHeight);
		}

		preloadRizlineFont() {
			const doc = this.container?.ownerDocument || document;
			ensureWatchShadowlessStyles(doc);
			const fonts = doc?.fonts;
			if (!fonts?.load) return;
			const sample = (this.songName || 'Rizline') + ' ©2026 Pigeon Games 接下来 请观赏';
			Promise.all([
				fonts.load('400 24px "rizline"', sample),
				fonts.load('400 53px "rizline"', sample)
			]).then(() => {
				if (this._watchHud || this._watchPhase) this.paintWatchDisplay();
			}, () => {});
		}

		async prepareExportSongInfo(artist, signal) {
			const fonts = (this.container?.ownerDocument || document).fonts;
			if (!fonts?.load) return WATCH_HUD_FONTS;
			const sample = [this.songName, artist, '©2026 Pigeon Games 接下来 请观赏 插画设计 关卡设计'].join(' ');
			const load = Promise.resolve().then(() => Promise.all([
				fonts.load('400 24px "rizline"', sample),
				fonts.load('400 53px "rizline"', sample)
			]));
			await waitForExportWatchData(load, null, signal, 8000);
			return WATCH_HUD_FONTS;
		}

		drawWatermark() {
			// 只在导出时画水印；PC 模式改画在两侧。
			if (!this.exportMode || this.pcMode) return;

			const ctx = this.ctx;
			const cvs = this.canvas;
			const width = cvs.width;
			const height = cvs.height;
			if (width > 0 && height > 0) {
				const title = this.songName || 'Untitled', artist = this.exportArtistName || '';
				const copyright = this._watchMetadata?.copyright || watchText(this.container?.dataset?.watchCopyright) || '©2026 Pigeon Games';
				const fonts = this._exportSongInfoFonts || WATCH_HUD_FONTS;
				let slot = portraitHudPainters.get(ctx);
				if (!slot || slot.width !== width || slot.height !== height || slot.title !== title ||
					slot.artist !== artist || slot.copyright !== copyright || slot.fonts !== fonts) {
					const paint = createPortraitWatchHudPainter(this.container?.ownerDocument || document, ctx, width, height,
						{ title, artist, copyright }, fonts);
					portraitHudPainters.set(ctx, slot = { width, height, title, artist, copyright, fonts, paint });
				}
				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.globalCompositeOperation = 'source-over';
				slot.paint(this.getDynamicUiThemeColor(this.currentTick), 1);
				ctx.restore();
				return;
			}
			const scale = width / 360;
			const padding = 15 * scale;

			ctx.save();
			// 重置变换，改用画布绝对坐标。
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalCompositeOperation = 'source-over';
			ctx.globalAlpha = 1;

			const fontFamily = 'rizline, sans-serif';

			// 与原版 uiImages 一致，使用 UI 主题色
			const effectColorStr = this.getDynamicUiThemeColor(this.currentTick);

			// 艺术家名称：左下小字 (曲名上方)
			const artistName = this.exportArtistName || '';
			const bottomY = height - padding;
			ctx.globalAlpha = 0.8;
			if (artistName) {
				ctx.font = `300 ${9 * scale}px ${fontFamily}`;
				ctx.fillStyle = effectColorStr;
				ctx.textAlign = 'left';
				ctx.textBaseline = 'bottom';
				ctx.fillText(artistName, padding, bottomY - 14 * scale);
			}

			// 曲名：左下大字
			ctx.font = `500 ${14 * scale}px ${fontFamily}`;
			ctx.fillStyle = effectColorStr;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'bottom';
			ctx.fillText(this.songName || 'Untitled', padding, bottomY);

			// 版权信息：右下黑色细字
			ctx.font = `100 ${8 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(`©${new Date().getFullYear()} Pigeon Games`, width - padding, bottomY);

			ctx.restore();
		}

		addHitEffect(x, tick, isBad = false, judgementTick = tick, emissionKey = 0, sprayTick = judgementTick, sprayTime) {
			if (this._watchPhase && !this.exportMode) return;
			const gmScale = pcCanvasGmScale.get(this.canvas) ?? 1;
			if (!Number.isFinite(x) || (this.pcMode && this.canvas && Math.abs(x) > GAME_VIEW_EDGE * gmScale * (this.canvas.height / CAMERA_HEIGHT) * (this.scale || 1))) return;
			const frameTime = tickToSeconds(tick, this.chart.bpmShifts, this.chart.bPM);
			const exactTime = sprayTime ?? tickToSeconds(sprayTick, this.chart.bpmShifts, this.chart.bPM);
			const time = Number.isFinite(exactTime) && frameTime >= exactTime && frameTime - exactTime <= 0.05 ? exactTime : frameTime;
			this.hitEffects.push(new HitEffect(this, x, time, tick, isBad, judgementTick, emissionKey, sprayTick, sprayTime));
		}

		setHitFxQuality(value) {
			const previous = normalizeHitFxQuality(this.hitFxQuality);
			if (value !== 'high' && value !== 'standard') return previous;
			this.hitFxQuality = value;
			try { window.localStorage?.setItem(HITFX_QUALITY_PREF, value); } catch (_) {}
			// 初次播放前只记录选择，不提前下载用户没有选中的图集。
			if (value !== previous && (this.texturesLoaded || this._hitFxSource)) this.selectHitFxSource(value);
			return value;
		}

		selectHitFxSource(quality) {
			this._hitFxSourceQuality = quality;
			this._hitFxSource = this.assetsPath ? getHitFxSource(this.assetsPath, quality) : null;
			return this._hitFxSource;
		}

		loadTextures() {
			const basePath = this.assetsPath + '/textures';
			const useVer = typeof location === 'undefined' || location.protocol !== 'file:';
			this.selectHitFxSource(normalizeHitFxQuality(this.hitFxQuality));
			for (const name of TEX_NAMES) {
				const img = new Image();
				this.textures[name] = img;
				const ver = useVer && TEX_VERSIONS[name] ? '?v=' + TEX_VERSIONS[name] : '';
				this._loadTexture(img, basePath + '/' + name + '.png' + ver);
			}
			this.texturesLoaded = true;
			// 观赏动效关闭时也提前异步加载，第一场挑战不必等到命中才开始请求。
			if (!this.exportMode && this.chart?.challengeTimes?.length) this.preparePerfectCirclePreview();
		}

		preparePerfectCirclePreview() {
			return this._perfectCircleSource ||= getWatchCircleSource(this.container?.ownerDocument || document);
		}

		exportCanDrawPerfectSpray(timeline) {
			const chart = this.chart;
			const challenges = getNormalizedChallengeTimes(chart);
			if (!timeline || !challenges.length || !this.noteInstances?.length) return false;
			const { start, fps, bodyFrames, tailFrames, nativeOutro } = timeline;
			const lastJudgeFrame = nativeOutro ? bodyFrames : bodyFrames - 1;
			const lastPaintFrame = bodyFrames + (nativeOutro ? tailFrames : 0) - 1;
			if (lastJudgeFrame < 0 || lastPaintFrame < 0) return false;
			const lastPossibleHit = start + Math.min(lastJudgeFrame / fps, lastPaintFrame / fps - 1 / PERFECT_SPRAY_RATE);
			const chartDelay = getChartDelaySeconds(chart);
			const inRange = tick => {
				if (!Number.isFinite(tick)) return false;
				const time = tickToSeconds(tick, chart.bpmShifts, chart.bPM || 120) + chartDelay;
				return time >= start && time <= lastPossibleHit + 1e-9;
			};
			return this.noteInstances.some(note => (inRange(note.info.time) ||
				(note.info.type === 2 && inRange(note.otherInfo?.[0]))) &&
				challenges.some(c => !c.disabled && c.start < note.info.time && note.info.time <= c.end));
		}

		async prepareExportHitFx(signal, quality = this.hitFxQuality, timeline = null) {
			// 导出在打开保存窗口前选定画质，从第一帧到末帧固定来源。
			if (this._exportPcParticles === undefined) this._exportPcParticles = this._pcParticlesEnabled !== false;
			quality = normalizeHitFxQuality(quality);
			if (signal?.aborted) throw new Error('Export cancelled');
			const previewQuality = normalizeHitFxQuality(this.hitFxQuality);
			const source = !this.assetsPath ? this._hitFxSource
				: quality !== previewQuality ? getHitFxSource(this.assetsPath, quality)
				: this._hitFxSourceQuality === quality && this._hitFxSource &&
					(!this._hitFxSource.settled || this._hitFxSource.current)
					? this._hitFxSource : this.selectHitFxSource(quality);
			let onAbort;
			try {
				const cancelled = signal && new Promise(resolve => {
					onAbort = () => resolve(null);
					if (signal.aborted) onAbort();
					else signal.addEventListener('abort', onAbort, { once: true });
				});
				const circle = this.exportCanDrawPerfectSpray(timeline)
					? waitForExportWatchData(getWatchCircleSource(this.container?.ownerDocument || document).ready, null, signal, 3200) : null;
				const loading = Promise.all([source?.ready ?? null, circle]);
				const chosen = cancelled ? await Promise.race([loading, cancelled]) : await loading;
				if (signal?.aborted) throw new Error('Export cancelled');
				this._exportHitFxSource = chosen[0];
				this._exportPerfectCircle = usablePerfectCircle(chosen[1]);
			} finally {
				if (onAbort) signal.removeEventListener('abort', onAbort);
			}
		}

		clearExportHitFx() {
			this._exportHitFxSource = undefined;
			this._exportPerfectCircle = undefined;
			this._exportPcParticles = undefined;
		}

		/**
		 * 加载贴图，尽量保持使用它的画布可读。
		 * 未获 CORS 许可的跨域 <img> 会使画布不可读，
		 * new VideoFrame() / createImageBitmap() 因而无法导出。
		 * 普通绘制不会报错，
		 * 所以预览正常并不代表能导出。
		 *
		 * 1. 先走 CORS 请求 (crossOrigin 必须先于 src 设置)。
		 *    同源，或资源服务器返回 Access-Control-Allow-Origin，
		 *    都可以让画布保持可读。
		 * 2. 失败后用 fetch() 取文件，再转成 blob: URL。
		 *    资源需要能被 fetch 读取；
		 *    同源请求不必依赖 CORS 响应头。
		 * 3. 最后直接加载：能预览，
		 *    但画布可能不可读，仍不能导出。
		 */
		_loadTexture(img, url) {
			let blobUrl = null;
			const clearHandlers = () => {
				img.onload = img.onerror = null;
				if (blobUrl) {
					URL.revokeObjectURL(blobUrl);
					blobUrl = null;
				}
			};
			// 每个来源只尝试一次，避免缺失或损坏的贴图反复请求。
			const tryDirect = () => {
				clearHandlers();
				img.crossOrigin = null;
				img.src = url;
			};
			const onLoaded = () => {
				clearHandlers();
				if (this.chart && (img === this.textures?.side || img === this.textures?.HoldLine512px)) {
					if (this._prewarmTimer == null) {
						this._prewarmTimer = setTimeout(() => { this._prewarmTimer = null; this._prewarmThemeAssets(); }, 0);
					}
				}
			};
			img.crossOrigin = 'anonymous';
			img.onload = onLoaded;
			img.onerror = () => {
				img.onerror = null;
				fetch(url)
					.then(r => {
						if (!r.ok) throw new Error('HTTP ' + r.status);
						return r.blob();
					})
					.then(blob => {
						blobUrl = URL.createObjectURL(blob);
						img.onerror = tryDirect;
						img.src = blobUrl;
					})
					.catch(tryDirect);
			};
			img.src = url;
		}

		texReady(name) {
			return this.textures[name] && this.textures[name].complete && this.textures[name].naturalWidth > 0;
		}

		updatePauseButton() {
			const button = this._pauseButton;
			if (!button) return;
			const playing = this.isPlaying && !this.isPaused;
			// 保留模板中的两个 SVG，仅切换状态，不写入可能显示为表情符号的字符。
			button.classList.toggle('paused', !playing);
			button.setAttribute('aria-label', playing ? '暂停' : (this.isPaused ? '继续播放' : '播放'));
		}

		togglePause() {
			if (!this.isPlaying) return;
			if (this._watchPhase) {
				const phase = this._watchPhase;
				this.isPaused = !this.isPaused;
				if (phase.raf != null) cancelAnimationFrame(phase.raf);
				phase.raf = phase.last = null;
				if (phase.nativeOutro) this.updateWatchOutroAudioPause(phase, this.isPaused);
				if (!this.isPaused) phase.frame(performance.now());
				this.container.classList.toggle('paused', this.isPaused);
				this.showControls();
				this.updatePauseButton();
				return;
			}

			if (this.isPaused) {
				// 继续播放
				this.start();
			} else {
				// 暂停
				this.isPaused = true;
				this.cancelPreviewHitSounds();
				this._exitBuffering();
				if (this.useHtml5Audio && this.html5Audio) {
					if (this._preRollActive) {
						this.pauseTime = Math.min(0, this._preRollStartSongTime + Math.max(0, (performance.now() - this._preRollWallStart) / 1000) * this.playbackRate);
						this._preRollActive = false;
					} else {
						this.pauseTime = this.html5Audio.currentTime;
					}
					this.html5Audio.pause();
				} else {
					this.pauseTime = Math.max(this.pauseTime, this.pauseTime + Math.max(0, this.audioContext.currentTime - this._startCtxTime - this.getAudioOutputLatencySeconds()) * this.playbackRate);
					if (this.audioSource) {
						this.audioSource.stop();
						this.audioSource = null;
					}
				}
				cancelAnimationFrame(this.animationId);

				this.updateSongProgress(this.pauseTime);
				// 暂停时显示控制栏并保持可见
				this.showControls();
				this.updatePauseButton();
			}
			this.container.classList.toggle('paused', this.isPaused);
		}

		formatTime(seconds) {
			const safe = Math.max(0, Number(seconds) || 0);
			const mins = Math.floor(safe / 60);
			const secs = Math.floor(safe % 60);
			return `${mins}:${secs.toString().padStart(2, '0')}`;
		}

		restart(skipWatchIntro = false) {
			this.cancelWatchPhase();
			if (this.watchEligible() || this.watchOption('loop')) this.cancelPreviewHitSounds();
			this._watchPlaybackTicket = null;
			this._watchFinished = false;
			this.finishProgressScrub(this._progressScrub, true);
			this._cancelStageContact?.();
			// 谱面未加载时先加载
			if (!this.chart) {
				this.load();
				return;
			}

			// 停止当前播放，不显示遮盖层
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.pause();
				this.html5Audio.currentTime = 0;
			} else if (this.audioSource) {
				try {
					this.audioSource.stop();
				} catch (e) {}
				this.audioSource = null;
			}
			if (this.animationId) {
				cancelAnimationFrame(this.animationId);
			}

			// 重置状态
			this._preRollActive = false;
			this.isPlaying = false;
			this.isPaused = false;
			this.pauseTime = 0;
			this._startCtxTime = 0;
			this._exitBuffering();

			// 重新初始化渲染对象
			this.initRenderObjects();

			// 保持遮盖层隐藏，从头播放
			this.overlay.classList.add('hidden');
			if (!skipWatchIntro && this.beginWatchPhase('intro', { showControls: true })) return;
			this.pauseTime = -NATIVE_PRE_ROLL_SECONDS;
			this.updateNoteStatesForSeek(this.pauseTime);
			this.start({ preserveControls: skipWatchIntro });
		}

		seekTo(time) {
			if (!this.chart || this._progressScrub) return;
			this._watchHudNeedsPaint = true;
			this._preRollActive = false;
			this.resetPreviewFrameClock();

			// 把时间限制在有效范围内
			time = Math.max(0, Math.min(time, this.audioDuration));
			const inWatchPhase = !!this._watchPhase;
			const resumeWatch = inWatchPhase && this.isPlaying && !this.isPaused;
			if (inWatchPhase) this.cancelWatchPhase();
			this._watchFinished = false;
			if (inWatchPhase || (this.watchUsesTimeline() && time === this.audioDuration)) {
				if (inWatchPhase) {
					this.isPaused = true;
					this.container.classList.add('paused');
				} else if (!this.isPaused && this.isPlaying) this.togglePause();
				this.pauseTime = time;
				if (this.html5Audio) this.html5Audio.currentTime = time;
				this.updateNoteStatesForSeek(time);
				this.updateWatchPlaybackProgress(time, true);
				if (resumeWatch && time < this.audioDuration) this.start();
				else { this.updatePauseButton(); this.render(time); }
				return;
			}

			// 停止当前音频
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.currentTime = time;
				if (!this.isPaused && this.isPlaying) {
					this.html5Audio.play().catch(() => {});
				}
			} else if (this.audioBuffer) {
				// 停止已有的音源 (如果有)
				if (this.audioSource) {
					try {
						this.audioSource.stop();
					} catch (e) {}
					this.audioSource = null;
				}

				// 播放中则从跳转位置创建新音源
				if (!this.isPaused && this.isPlaying) {
					const nowCtx = this.audioContext.currentTime;
					this.audioSource = this.audioContext.createBufferSource();
					this.audioSource.buffer = this.audioBuffer;
					this.audioSource.playbackRate.value = this.playbackRate;
					this.audioSource.connect(this.previewMusicOutput());
					this.audioSource.start(nowCtx, time);

					this.bindBufferEnd(this.audioSource);
					this.startTime = nowCtx - time;
					this._startCtxTime = nowCtx;
				} else {
					this.startTime = this.audioContext.currentTime - time;
					this._startCtxTime = this.audioContext.currentTime;
				}
			}

			this.pauseTime = time;
			this.updateSongProgress(time);

			// 按跳转位置更新音符状态，不重新初始化
			this.updateNoteStatesForSeek(time);
			this.resetPreviewAudioHitSchedule(time, true);
			if (!this.isPaused && this.isPlaying && !this._watchPhase) {
				this.pumpPreviewAudioHits(time, Boolean(this.useHtml5Audio && this.html5Audio), this.getAudioOutputLatencySeconds());
			}

			// 渲染当前帧
			if (this.isPaused || !this.isPlaying) {
				this.render(time);
			}
		}

		setChartMirrored(wantMirror) {
			const target = Boolean(wantMirror);
			this._chartMirrored = target;
			if (!this.chart) return false;
			const changed = applyChartMirror(this.chart, target);
			if (changed) {
				this.guideArcGeometry = null;
				this._glGuideArcGeometry = null;
				this._glJoinedBaseCache = null;
				this._glJoinedScaledCache = null;
				this._nativeJoinedGeomCache = null;
				if (Array.isArray(this.hitEffects)) {
					for (let i = 0; i < this.hitEffects.length; i++) {
						if (Number.isFinite(this.hitEffects[i]?.x)) this.hitEffects[i].x = -this.hitEffects[i].x;
					}
				}
			}
			return changed;
		}

		releaseChartMemory() {
			if (this.chart) applyChartMirror(this.chart, false);
			this.chart = null;
			this._aliveLines = null;
			this._aliveNotes = null;
			this._activePlanWords = null;
			this.guideArcGeometry = null; this._glGuideArcGeometry = null;
			this._glJoinedBaseCache = null; this._glJoinedScaledCache = null; this._nativeJoinedGeomCache = null;
			this._rearMaskTimeline = null;
			this._riztimeThemeStateCache = null;
			this._watchOutroNoteEnds = null;
			this._nativeNoteDepthPrevious = null;
			this.canvasInstances = [];
			this._canvasList = [];
			this.lineInstances = [];
			this.judgedLineDepthPlan = [];
			this.noteInstances = [];
			this.hitEffects = [];
			this._audioHitTimeline = null;
			this._audioHitCursor = 0;
			if (this._activeRingLines) this._activeRingLines.length = 0;
			if (this._nativeNoteCommands) this._nativeNoteCommands.length = 0;
			releaseSharedRenderCaches(false);
		}

		stopPreviewForPageLeave() {
			if (this.exportMode) return;
			if (this._prewarmTimer != null) {
				clearTimeout(this._prewarmTimer);
				this._prewarmTimer = null;
			}
			this.loadingController?.abort();
			this.cancelPreviewHitSounds();
			this.stop();
			this.releaseChartMemory();
			this.audioBuffer = null;
			this._previewDecodedAudioUrl = null;
			this.audioDuration = 0;
			if (this.html5Audio) {
				try {
					this.html5Audio.onended = this.html5Audio.onwaiting = this.html5Audio.onplaying = null;
					this.html5Audio.removeAttribute('src');
					this.html5Audio.load();
				} catch (_) {}
				this.html5Audio = null;
				this.useHtml5Audio = false;
			}
			if (this.audioContext) {
				try { this.audioContext.close?.(); } catch (_) {}
				this.audioContext = null;
				this.masterGainNode = null;
				this.hitGainNode = null;
				this._hitLimiter = null;
				this._watchMusicGain = null;
				this.hitBuffers = {};
				this._stereoHitUpgradeStarted = false;
			}
		}

		stop(reachedEnd = false, preserveWatchControls = false) {
			this._pendingPreviewPreparation?.abort();
			this._preRollActive = false;
			this.cancelWatchPhase();
			this.cancelPreviewHitSounds();
			this._audioHitCursor = 0;
			this._watchPlaybackTicket = null;
			this._watchLateEnd = null;
			this._watchIntroStarted = false;
			if (!reachedEnd) this._watchFinished = false;
			this._watchHud?.paint(false);
			this.finishProgressScrub(this._progressScrub, true);
			this._cancelStageContact?.();
			this.isPlaying = false;
			this.isPaused = false;
			this.clearPreviewCursor();
			this.updatePauseButton();
			this._exitBuffering();

			this._watchControlsAtEnd = preserveWatchControls;
			this.container.classList.remove('playing');
			if (preserveWatchControls) {
				this.carryWatchControls();
				this.container.classList.toggle('paused', this.controlsVisible);
			} else {
				// 手动停止等旧路径继续允许使用底栏。
				this.container.classList.add('paused');
				this.container.classList.remove('show-controls');
				if (this._controlsWrapper) this._controlsWrapper.inert = this.isLocked;
				this.clearControlsHideTimer();
			}

			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.pause();
				this.html5Audio.currentTime = 0;
			} else if (this.audioSource) {
				try {
					this.audioSource.stop();
				} catch (e) {}
				this.audioSource = null;
			}

			if (this.animationId) {
				cancelAnimationFrame(this.animationId);
			}

			this.pauseTime = 0;
			if (reachedEnd && this._watchFinished) this.updateWatchPlaybackProgress(this.audioDuration, true);
			else this.updateSongProgress(reachedEnd ? this.audioDuration : null);
			if (!reachedEnd && this._watchMarkersGroup) this._watchMarkersGroup.hidden = true;
			this.paintWatchDisplay();
			this.overlay.classList.remove('hidden');
			this.playBtn.disabled = false;
			this.playBtn.style.display = '';
			if (this.loadingDiv) this.loadingDiv.style.display = 'none';
		}

		selectDifficulty(targetIndex) {
			if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= this.normalDiffs.length) return;
			const targetDiff = this.normalDiffs[targetIndex];
			let variantChanged = false;
			if (this.anomalyOn && this.hasAnomaly && !this.hasVariantForDiff(targetDiff)) {
				// 点击无异象谱的难度（如 SP III）时，平滑退回普通谱并选中该难度。
				this.anomalyOn = false;
				variantChanged = true;
			}
			if (targetIndex === this.currentDiffIndex && !variantChanged) return;

			const wasPlaying = this.isPlaying && !this.isPaused;
			this.currentDiffIndex = targetIndex;
			this.syncDiffBarUI();

			if (this.loadingController) {
				this.loadingController.abort();
				this.loadingController = null;
				this.playBtn.disabled = false;
				this.playBtn.style.display = '';
				if (this.loadingDiv) {
					this.loadingDiv.classList.remove('is-error');
					this.loadingDiv.style.display = 'none';
				}
			} else if (this.loadingDiv?.classList.contains('is-error')) {
				this.loadingDiv.classList.remove('is-error');
				this.loadingDiv.style.display = 'none';
			}

			if (this.chart) {
				this.stop();
				this.releaseChartMemory();
			}
			if (wasPlaying) {
				void this.load();
			}
		}

		switchDifficulty() {
			const total = this.normalDiffs.length;
			if (total <= 1) return;
			if (this.anomalyOn && this.hasAnomaly) {
				for (let step = 1; step <= total; step++) {
					const cand = (this.currentDiffIndex + step) % total;
					if (this.hasVariantForDiff(this.normalDiffs[cand])) {
						this.selectDifficulty(cand);
						return;
					}
				}
			}
			this.selectDifficulty((this.currentDiffIndex + 1) % total);
		}


		watchEligible() {
			return !!this._watchSettings && !this.exportMode;
		}

		watchOption(key) {
			if (!this._watchOptions || !this.watchEligible()) return false;
			if (key === 'intro' || key === 'outro') return !this._watchOptions.skip;
			return !!this._watchOptions[key];
		}

		watchUsesTimeline() {
			return this.watchOption('intro') || this.watchOption('outro') || this.watchOption('loop');
		}

		watchTimeline() {
			const audio = this.audioDuration || 0;
			if (!(audio > 0)) return { head: 0, tail: 0, audio: 0, total: 0 };
			const head = this.watchOption('intro') ? WATCH_INTRO : 0;
			const tail = this.watchOption('outro') ? WATCH_OUTRO : 0;
			return { head, tail, audio, total: head + audio + tail };
		}

		watchPointFromSlider(value) {
			const { head, tail, audio, total } = this.watchTimeline();
			const t = Math.max(0, Math.min(100, Number(value) || 0)) / 100 * total;
			if (head > 0 && t < head) return { time: 0, visual: { type: 'intro', elapsed: t } };
			if (tail > 0 && t >= head + audio) return { time: audio, visual: { type: 'outro', elapsed: Math.min(tail, t - head - audio) } };
			return { time: Math.max(0, Math.min(audio, t - head)), visual: null };
		}

		watchTimeFromSlider(value) { return this.watchPointFromSlider(value).time; }

		watchFraction(time) {
			const { head, tail, audio, total } = this.watchTimeline();
			if (!total) return 0;
			const phase = this._watchScrubVisual || this._watchPhase;
			if (phase?.type === 'intro') return Math.min(head, phase.elapsed) / total;
			if (phase?.type === 'outro') return (head + audio + Math.min(tail, phase.elapsed)) / total;
			if (this._watchFinished && time >= audio) return 1;
			return Math.max(0, Math.min(1, (head + Math.max(0, Math.min(time, audio))) / total));
		}

		updateWatchPlaybackProgress(time, setClock = false) {
			this.updateSongProgress(time);
			if (this.progressSlider && this.audioDuration > 0) {
				const pct = this.watchFraction(time) * 100;
				this.progressSlider.value = pct;
				this.progressSlider.style.setProperty('--progress', pct + '%');
			}
			if (setClock && this.timeDisplay && this.audioDuration > 0) {
				const text = this.formatTime(Math.max(0, Math.min(time, this.audioDuration))) +
					' / ' + this.formatTime(this.audioDuration);
				if (this.timeDisplay.textContent !== text) this.timeDisplay.textContent = text;
			}
		}

		bindWatchSettings() {
			const panel = this.container.querySelector('.rizplayer-drawer-panel');
			if (!panel) return;
			const keys = { skip: '跳过片头片尾', mirror: '水平翻转', hud: '底部信息' };
			const preferenceKeys = [...Object.keys(keys), 'loop'];
			const explicitChoices = values => Object.fromEntries(preferenceKeys
				.filter(key => typeof values?.[key] === 'boolean').map(key => [key, values[key]]));
			const optionValue = key => key === 'hud' ? preferences.hud !== false : preferences[key] === true;
			let preferences = {};
			try { preferences = explicitChoices(JSON.parse(window.localStorage?.getItem(WATCH_PREF) || '{}')); } catch (_) {}
			this._watchOptions = {};
			const settings = document.createElement('details');
			settings.className = 'riz-watch-settings';
			settings.hidden = true;
			const title = document.createElement('div');
			title.className = 'riz-watch-drawer-heading';
			const titleText = document.createElement('span'), dismiss = document.createElement('button');
			titleText.textContent = '播放设置';
			dismiss.type = 'button';
			dismiss.className = 'riz-watch-drawer-dismiss';
			dismiss.textContent = '关闭';
			title.append(titleText, dismiss);
			title.hidden = true;
			panel.prepend(title);
			const trigger = document.createElement('summary');
			trigger.textContent = '显示效果';
			const submenu = document.createElement('div');
			submenu.className = 'riz-watch-effects-panel';
			const header = document.createElement('div');
			header.className = 'riz-watch-effects-heading';
			const back = document.createElement('button');
			back.type = 'button';
			back.textContent = '返回';
			const subTitle = document.createElement('span');
			subTitle.textContent = '显示效果';
			header.append(back, subTitle);
			submenu.append(header);
			settings.append(trigger, submenu);
			const close = () => {
				settings.open = false;
				panel.scrollTop = 0;
				trigger.focus({ preventScroll: true });
			};
			back.addEventListener('click', close);
			settings.addEventListener('toggle', () => {
				panel.scrollTop = 0;
				if (settings.open && document.activeElement === trigger) back.focus({ preventScroll: true });
			});
			const group = panel.parentElement;
			const drawerButton = group?.querySelector('.rizplayer-drawer-btn');
			dismiss.addEventListener('click', () => {
				this.setControlPopup(null, { focus: drawerButton, immediate: true });
				group?.classList.remove('open');
				drawerButton?.focus({ preventScroll: true });
			});
			const onDrawer = () => {
				if (!group?.classList.contains('open')) settings.open = false;
				else this.layoutWatchSettings();
			};
			if (typeof MutationObserver === 'function' && group)
				new MutationObserver(onDrawer).observe(group, { attributes: true, attributeFilter: ['class'] });
			drawerButton?.addEventListener('click', () => requestAnimationFrame(onDrawer));
			window.addEventListener('resize', onDrawer);
			window.addEventListener('scroll', event => { if (event.target !== panel) onDrawer(); }, { passive: true, capture: true });
			window.visualViewport?.addEventListener('resize', onDrawer);
			window.visualViewport?.addEventListener('scroll', onDrawer, { passive: true });
			if (typeof ResizeObserver === 'function') {
				const observer = new ResizeObserver(onDrawer);
				observer.observe(this.container);
				if (group) observer.observe(group);
			}
			const write = (input, key) => {
				this._watchOptions[key] = input.checked;
				// 保存明确选择，修改其他设置时不把默认值一起写入。
				preferences[key] = input.checked;
				try { window.localStorage?.setItem(WATCH_PREF, JSON.stringify(preferences)); } catch (_) {}
				window.dispatchEvent(new CustomEvent(WATCH_PREF, { detail: { ...preferences } }));
			};
			const add = (key, text, parent) => {
				const row = document.createElement('label'), input = document.createElement('input');
				row.className = 'riz-watch-option';
				input.type = 'checkbox';
				input.setAttribute('role', 'switch');
				input.dataset.watchOption = key;
				input.checked = this._watchOptions[key] = optionValue(key);
				input.addEventListener('change', () => write(input, key));
				const description = document.createElement('span');
				description.textContent = text;
				row.append(input, description);
				parent.appendChild(row);
				return row;
			};
			panel.appendChild(settings);
			for (const [key, text] of Object.entries(keys)) add(key, text, submenu);
			const loop = add('loop', '循环播放', panel);
			loop.hidden = true;
			const top = this._songProgressSwitch?.closest('label');
			const topSlot = top ? document.createComment('riz-watch-top-progress') : null;
			if (topSlot) top.before(topSlot);
			const renderSetting = this._renderModeSettingWrap || null;
			const renderSlot = renderSetting ? document.createComment('riz-watch-render-mode') : null;
			if (renderSlot) renderSetting.before(renderSlot);
			this._watchSettings = { settings, submenu, loop, top, topSlot, renderSetting, renderSlot, title, panel, group };
			const read = values => {
				preferences = explicitChoices(values);
				for (const input of [...submenu.querySelectorAll('[data-watch-option]'), loop.firstElementChild]) {
					const key = input.dataset.watchOption;
					this._watchOptions[key] = input.checked = optionValue(key);
				}
				this.syncWatchDisplay();
			};
			window.addEventListener(WATCH_PREF, event => read(event.detail));
			window.addEventListener('storage', event => {
				if (event.key !== WATCH_PREF && event.key !== null) return;
				try { read(JSON.parse(event.newValue || '{}')); } catch (_) {}
			});
			const hover = event => event.pointerType === 'mouse' && this.watchEligible();
			let hoverOpened = false;
			let ignoreHoverClick = false;
			trigger.addEventListener('pointerenter', event => {
				if (hover(event) && !settings.open) {
					settings.open = true;
					hoverOpened = true;
					ignoreHoverClick = true;
				}
			});
			trigger.addEventListener('click', event => {
				if (event.detail && ignoreHoverClick && settings.open) event.preventDefault();
				ignoreHoverClick = false;
				hoverOpened = false;
			});
			group?.addEventListener('pointerleave', event => {
				if (!hover(event)) return;
				ignoreHoverClick = false;
				if (hoverOpened && !settings.contains(document.activeElement)) settings.open = false;
				hoverOpened = false;
			});
			settings.addEventListener('keydown', event => {
				if (event.key === 'Escape' && settings.open) {
					event.preventDefault();
					event.stopPropagation();
					close();
				}
			});
			this.watchBindMarkers();
			this.syncWatchDisplay();
			// A paused phase has no paint loop. Observe settled layout independently of audio.
			const invalidateWatchLayout = () => {
				this._watchLayoutCache = null;
				this._watchHudNeedsPaint = true;
				this.scheduleWatchGeometry();
			};
			if (typeof ResizeObserver === 'function') {
				const elements = new Set([this.container, this.stage, this.mainCanvas || this.canvas, this._controlsWrapper]);
				this._watchGeometryObserver = new ResizeObserver(invalidateWatchLayout);
				for (const element of elements) if (element) this._watchGeometryObserver.observe(element);
			}
			window.addEventListener('resize', invalidateWatchLayout, { passive: true });
			window.visualViewport?.addEventListener('resize', invalidateWatchLayout, { passive: true });
			document.addEventListener('fullscreenchange', invalidateWatchLayout, { passive: true });
			document.addEventListener('webkitfullscreenchange', invalidateWatchLayout, { passive: true });
			(this.stage || this.container)?.addEventListener('scroll', invalidateWatchLayout, { passive: true });
		}

		scheduleWatchGeometry() {
			this._watchLayoutCache = null;
			this._watchHudNeedsPaint = true;
			if (this._watchGeometryFrame != null ||
				(!this._watchPhase && !this._watchScrubVisual &&
					(!this._watchHud || (!this.isPlaying && !this.isPaused)))) return;
			this._watchGeometryFrame = requestAnimationFrame(() => {
				this._watchGeometryFrame = null;
				this.paintWatchDisplay();
			});
		}

		layoutWatchSettings() {
			const ui = this._watchSettings, parent = this.container;
			if (!ui || !this.watchEligible()) return;
			const isOpen = !!ui.group?.classList.contains('open');
			if (!isOpen) {
				ui.panel.classList.remove('rizplayer-drawer-sheet', 'riz-watch-drawer-compact', 'riz-watch-drawer-below');
				this._drawerBackdrop?.classList.remove('open');
				this.container.classList.remove('rizplayer-drawer-sheet-open');
				return;
			}
			const player = parent.getBoundingClientRect(), edge = ui.group.getBoundingClientRect();
			const viewport = window.visualViewport;
			const viewWidth = viewport?.width || window.innerWidth || 0;
			const viewHeight = viewport?.height || window.innerHeight || 0;
			const viewLeft = viewport?.offsetLeft || 0, viewTop = viewport?.offsetTop || 0;
			const left = Math.max(player.left, viewLeft);
			const right = Math.min(player.right, viewLeft + viewWidth);
			const top = Math.max(player.top, viewTop);
			const bottom = Math.min(player.bottom, viewTop + viewHeight);
			const upper = Math.min(edge.top, bottom), lower = Math.max(edge.bottom, top);
			const above = Math.max(0, upper - top - 16), below = Math.max(0, bottom - lower - 16);
			// 移动端、触屏窄屏或内嵌上方空间不足 260px 时，切为视口级 Bottom Sheet，彻底脱离容器 overflow:hidden 裁切。
			const useSheet = viewWidth <= 600 || this.isCoarseInputDevice() || (!this.isOwnedFullscreen() && above < 260);
			ui.panel.classList.toggle('rizplayer-drawer-sheet', useSheet);
			this._drawerBackdrop?.classList.toggle('open', useSheet);
			this.container.classList.toggle('rizplayer-drawer-sheet-open', useSheet);
			if (useSheet) {
				ui.panel.classList.remove('riz-watch-drawer-compact', 'riz-watch-drawer-below');
				return;
			}
			const width = Math.min(272, Math.max(0, right - left - 16));
			const wantedRight = Math.min(Math.max(edge.right, left + width + 8), right - 8);
			const space = Math.max(0, bottom - top - 16);
			const compact = Math.max(above, below) < 104 && space >= Math.max(above, below) + 24;
			const down = !compact && this.isOwnedFullscreen() && above < 168 && below > above;
			const offset = compact ? top + 8 - edge.top : down ? lower - edge.bottom : edge.top - upper;
			ui.panel.classList.toggle('riz-watch-drawer-compact', compact);
			ui.panel.classList.toggle('riz-watch-drawer-below', down);
			ui.panel.style.setProperty('--riz-watch-drawer-width', width + 'px');
			ui.panel.style.setProperty('--riz-watch-drawer-space', (compact ? space : down ? below : above) + 'px');
			ui.panel.style.setProperty('--riz-watch-drawer-offset', offset + 'px');
			ui.panel.style.setProperty('--riz-watch-drawer-shift', (edge.right - wantedRight) + 'px');
		}

		watchBindMarkers() {
			if (!this.progressSlider?.parentElement) return;
			const group = document.createElement('div');
			group.className = 'riz-watch-markers';
			group.hidden = true;
			this.progressSlider.parentElement.appendChild(group);
			this._watchMarkers = ['正片开始', '退场开始'].map((label, i) => {
				const button = document.createElement('button');
				button.type = 'button';
				button.hidden = true;
				button.setAttribute('aria-label', label);
				button.className = 'riz-watch-marker';
				group.appendChild(button);
				const activate = () => {
					if (this.isLocked || this._progressScrub || !this.chart || !(this.audioDuration > 0)) return;
					if (!i && this.watchOption('intro')) {
						if (!this.isPlaying) {
							this._watchFinished = false;
							this.initRenderObjects();
							this.pauseTime = 0;
							this.startLoadedPreview(true);
						} else {
							if (this._watchPhase?.type === 'intro' && this.isPaused) this.isPaused = false;
							this.seekTo(0);
							if (this.isPaused) this.togglePause();
						}
					} else if (i && this.watchOption('outro')) {
						this.beginWatchPhase('outro');
					}
				};
				// A click on a marker jumps; a drag starting on the same marker still scrubs.
				let contact = null;
				button.addEventListener('pointerdown', event => {
					if (event.button !== 0 || event.isPrimary === false || this.isLocked || this._progressScrub ||
						!this.chart || !(this.audioDuration > 0)) return;
					event.preventDefault();
					contact = { id: event.pointerId, x: event.clientX, y: event.clientY, drag: false };
					try { button.setPointerCapture(event.pointerId); } catch (_) {}
				});
				const move = (event, pointer) => {
					if (!pointer.drag && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= 7) {
						pointer.drag = true;
						pointer.scrub = this.beginProgressScrub({ pointer: pointer.id, watchRail: true });
					}
					if (!pointer.scrub || this._progressScrub !== pointer.scrub) return;
					const rail = this.progressSlider.getBoundingClientRect(), thumb = 6;
					const pct = Math.max(0, Math.min(100, (event.clientX - rail.left - thumb) / Math.max(1, rail.width - 2*thumb) * 100));
					this.progressSlider.value = pct;
					this.previewProgressScrub(this.watchTimeFromSlider(pct), this.progressSlider.value, pointer.scrub);
				};
				button.addEventListener('pointermove', event => {
					if (contact?.id === event.pointerId) move(event, contact);
				});
				const end = (event, cancelled = false) => {
					if (contact?.id !== event.pointerId) return;
					const pointer = contact;
					contact = null;
					if (!cancelled) move(event, pointer);
					if (pointer.scrub) this.finishProgressScrub(pointer.scrub);
					else if (!pointer.drag && !cancelled) activate();
				};
				button.addEventListener('pointerup', end);
				button.addEventListener('pointercancel', event => end(event, true));
				button.addEventListener('lostpointercapture', event => end(event, true));
				button.addEventListener('click', event => { if (event.detail === 0) activate(); });
				return button;
			});
			this._watchMarkersGroup = group;
			const layout = () => this.layoutWatchMarkers();
			if (typeof ResizeObserver === 'function') {
				const observer = new ResizeObserver(layout);
				observer.observe(this.progressSlider);
				observer.observe(this.progressSlider.parentElement);
			}
			window.addEventListener('resize', layout);
		}

		layoutWatchMarkers() {
			const group = this._watchMarkersGroup, slider = this.progressSlider;
			if (!group || group.hidden) return;
			const rail = slider.getBoundingClientRect(), parent = slider.parentElement.getBoundingClientRect();
			if (!(rail.width > 0 && rail.height > 0)) return;
			const thumbRadius = 6; // 12 CSS px in the range's native slider-thumb rules.
			group.style.setProperty('--riz-watch-markers-left', (rail.left - parent.left + thumbRadius) + 'px');
			const travel = Math.max(0, rail.width - 2*thumbRadius);
			group.style.setProperty('--riz-watch-markers-width', travel + 'px');
			group.style.setProperty('--riz-watch-markers-top', (rail.top - parent.top + rail.height / 2) + 'px');
			for (const [index, name] of [[0, 'intro'], [1, 'outro']]) {
				const button = this._watchMarkers[index];
				const fraction = Number.parseFloat(button.style.getPropertyValue('--riz-marker-position')) / 100;
				const x = button.hidden || !Number.isFinite(fraction) ? -10 : thumbRadius + travel*fraction;
				slider.style.setProperty('--riz-watch-rail-' + name, x + 'px');
			}
		}

		updateWatchMarkers() {
			const group = this._watchMarkersGroup;
			if (!group) return;
			const { head, tail, audio, total } = this.watchTimeline();
			const enabled = !!this.chart && audio > 0 && (head > 0 || tail > 0);
			group.hidden = !enabled;
			const [intro, outro] = this._watchMarkers;
			intro.hidden = !enabled || !head;
			outro.hidden = !enabled || !tail;
			if (!enabled) return;
			intro.style.setProperty('--riz-marker-position', head / total * 100 + '%');
			outro.style.setProperty('--riz-marker-position', (head + audio) / total * 100 + '%');
			this.layoutWatchMarkers();
		}

		syncWatchDisplay() {
			if (!this._watchSettings) return;
			const { settings, submenu, loop, top, topSlot, renderSetting, renderSlot, title } = this._watchSettings;
			const allowed = this.watchEligible();
			settings.hidden = loop.hidden = title.hidden = !allowed;
			if (!allowed) settings.open = false;
			if (top && topSlot?.parentNode) {
				if (allowed && top.parentNode !== submenu) submenu.appendChild(top);
				else if (!allowed && top.parentNode === submenu) topSlot.after(top);
			}
			if (renderSetting && renderSlot?.parentNode) {
				if (allowed && renderSetting.parentNode !== submenu) submenu.appendChild(renderSetting);
				else if (!allowed && renderSetting.parentNode === submenu) renderSlot.after(renderSetting);
			}
			const mirror = this.watchOption('mirror');
			const canvas = this.mainCanvas || this.canvas;
			canvas.classList.remove('riz-watch-mirrored');
			if (this._fillLayout && this.isOwnedFullscreen() && (mirror || this._watchMirror)) {
				this.setFullscreenStyles(canvas, { scale: 'none' });
			}
			this._watchMirror = mirror;
			const mirrorChanged = !this.exportMode && this.setChartMirrored(mirror);
			if (mirrorChanged && this.chart && (!this.isPlaying || this.isPaused)) {
				const t = this.getCurrentTime();
				this.render(Number.isFinite(t) ? t : 0, undefined, false, true);
			}
			const active = this._watchPhase;
			if (active && !this.watchOption(active.type)) {
				this.finishWatchPhase(active);
				return;
			}
			if (allowed && (this.watchOption('outro') || this.watchOption('intro'))) this.prepareWatchMasks();
			if (allowed && (typeof document.readyState === 'string')) {
				this.getWatchMetadata(true);
				this.layoutWatchSettings();
			}
			this.updateWatchMarkers();
			if (this.chart && (this.isPlaying || this._watchFinished)) this.updateWatchPlaybackProgress(this.getCurrentTime());
			this.paintWatchDisplay();
		}

		getExportSongArtist() {
			const platform = this.pcMode ? 'pc' : 'pe';
			const cached = this._watchMetadataByPlatform?.[platform]?.artist || this._watchMetadata?.artist;
			if (cached) return cached;
			const scope = this.container;
			const options = { root: this._watchMetadataRoot, artistOnly: true, platform };
			const localArtist = readWatchMetadata(scope, options).artist;
			return localArtist || loadWatchMetadata(scope, options).then(meta => meta.artist);
		}

		getWatchMetadata(needCover = false) {
			const scope = this.container;
			const platform = this.pcMode ? 'pc' : 'pe';
			const byPlat = this._watchMetadataByPlatform ||= {};
			const byProm = this._watchMetadataPromiseByPlatform ||= {};
			const options = this._watchMetadataRoot ? { root: this._watchMetadataRoot, platform } : { platform };
			const metaCur = byPlat[platform] ||= readWatchMetadata(scope, options);
			this._watchMetadata = metaCur;
			const queueCover = (m) => {
				const url = m?.coverUrl;
				if (url && this._watchCoverEntry?.url !== url) {
					const entry = this._watchCoverEntry = watchPreloadArtwork(scope.ownerDocument, url);
					entry?.promise.then(() => {
						if (this._watchCoverEntry === entry && entry.state === 'ready') this.paintWatchDisplay();
					});
				}
			};
			if (needCover) queueCover(metaCur);
			if (!byProm[platform] && (this.watchOption('hud') || needCover)) {
				byProm[platform] = loadWatchMetadata(scope, options).then(meta => {
					byPlat[platform] = meta;
					if ((this.pcMode ? 'pc' : 'pe') === platform) {
						this._watchMetadata = meta;
						queueCover(meta);
						this.paintWatchDisplay();
					}
				}).catch(() => {});
			}
			return metaCur;
		}

		prepareWatchMasks() {
			if (this._watchMasksPending) return;
			this._watchMasksPending = true;
			const doc = this.container.ownerDocument;
			this._watchMasks = {};
			getWatchCircleSource(doc).ready.then(img => {
				if (!img) return;
				this._watchMasks.circleUrl = WATCH_CIRCLE_URL;
				this.paintWatchDisplay();
			});
		}

		syncWatchSheetAttributes(phase, settledEndCard = false) {
			const el = this.container;
			if (!el) return;
			const active = !!phase || settledEndCard;
			if (active) {
				if (el.dataset.watchActive !== '1') el.dataset.watchActive = '1';
			} else if (el.dataset.watchActive) {
				delete el.dataset.watchActive;
			}
			if (settledEndCard) {
				if (el.dataset.watchEndCard !== '1') el.dataset.watchEndCard = '1';
			} else if (el.dataset.watchEndCard) {
				delete el.dataset.watchEndCard;
			}
			let sheetAlpha = settledEndCard ? 1 : 0;
			if (phase) {
				const sec = Math.max(0, Number(phase.elapsed) || 0);
				if (phase.type === 'intro') {
					const t = Math.max(0, sec - WATCH_INTRO_REVEAL);
					sheetAlpha = 1 - Math.pow(watchClamp((t - 1.3) / 1.2), 4);
				} else if (phase.type === 'outro') {
					const ap = watchClamp(sec / 1.7);
					sheetAlpha = 2 * ap - ap * ap;
				}
			}
			if (sheetAlpha >= 0.4) {
				if (el.dataset.watchSheet !== 'light') el.dataset.watchSheet = 'light';
			} else if (el.dataset.watchSheet) {
				delete el.dataset.watchSheet;
			}
		}

		paintWatchDisplay() {
			const livePhase = this._watchScrubVisual || this._watchPhase;
			const settledEndCard = !livePhase && !this.isPlaying && !this.isPaused &&
				!!this._watchFinished && this.watchOption('outro');
			const phase = livePhase || (settledEndCard ? { type: 'outro', elapsed: WATCH_OUTRO } : null);
			ensureWatchShadowlessStyles(this.container?.ownerDocument);
			this.syncWatchSheetAttributes(livePhase, settledEndCard);
			if (livePhase && this._songProgressEnabled) {
				this.updateSongProgress(livePhase.type === 'intro' ? 0 : this.audioDuration);
			}
			const revealStart = WATCH_INTRO - WATCH_HUD_REVEAL_LEAD;
			const showHud = this.watchOption('hud') && (this.isPlaying || this.isPaused) &&
				(!livePhase || livePhase.type === 'outro' || livePhase.elapsed >= revealStart);
			if (!phase && !showHud) {
				this._watchOverlay?.paint('hidden', 0);
				this._watchHud?.paint(false);
				return;
			}
			const stage = this.stage || this.container;
			const cvs = this.mainCanvas || this.canvas;
			const fsActive = (document.fullscreenElement || document.webkitFullscreenElement) === this.container ? 1 : 0;
			const cacheKey = `${cvs.width}x${cvs.height}|${cvs.clientWidth}x${cvs.clientHeight}|${stage.clientWidth}x${stage.clientHeight}|${this.pcMode ? 1 : 0}|${this._mobileFillOverflowStyles ? 1 : 0}|${fsActive}`;
			let wl = this._watchLayoutCache;
			if (!wl || wl.key !== cacheKey) {
				const box = this.getFullscreenContentBox(cvs);
				const aspect = cvs.width / cvs.height;
				const width = Math.min(box.width, box.height * aspect);
				const height = Math.min(box.height, box.width / aspect);
				if (!(width > 0 && height > 0)) return;
				const anchor = this.getFullscreenContentBox(stage);
				const overlayLeft = box.x + (box.width - width) / 2;
				const overlayTop = box.y + (box.height - height) / 2;
				// Positioned children start at the padding edge, not the content edge.
				const left = overlayLeft - anchor.x + anchor.left + (Number(stage.scrollLeft) || 0);
				const top = overlayTop - anchor.y + anchor.top + (Number(stage.scrollTop) || 0);
				const containerBox = (this.container && stage !== this.container && !this._mobileFillOverflowStyles)
					? this.getFullscreenContentBox(this.container) : null;
				wl = this._watchLayoutCache = { key: cacheKey, box, aspect, width, height, anchor, overlayLeft, overlayTop, left, top, containerBox };
			}
			const { box, aspect, width, height, anchor, overlayLeft, overlayTop, left, top, containerBox } = wl;
			const layout = { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' };
			const geometry = { width, height };
			const wide = this.pcMode && width > height;
			if (wide) {
				// 使用整个 PC 合成画面的外框：HUD 按 1080p 高度匹配，CutIn 按 1920x1080 (match=0.5) 匹配。
				geometry.pcMode = true;
				geometry.scale = height / 1080;
				geometry.introScale = Math.sqrt((width * height) / (1920 * 1080));
				geometry.pcSideWidth = Math.max(0, (width - height * GAME_MAX_ASPECT * computePcGmScale(width, height)) / 2);
			}
			if (showHud) {
				// 内嵌画布可能被播放器裁掉一截。文字按可见边缘落位，片头遮罩仍按原画布画。
				const hudClip = { left: 0, right: 0, bottom: 0 };
				const intersect = rect => {
					if (wide) {
						hudClip.left = Math.max(hudClip.left, rect.x - (rect.left || 0) - overlayLeft);
						hudClip.right = Math.max(hudClip.right, overlayLeft + width - rect.x - rect.width - (rect.right || 0));
					}
					hudClip.bottom = Math.max(hudClip.bottom, overlayTop + height - rect.y - rect.height - (rect.bottom || 0));
				};
				intersect(anchor);
				if (this.container && stage !== this.container && !this._mobileFillOverflowStyles) {
					if (containerBox) intersect(containerBox);
				}
				geometry.hudClip = hudClip;
			}
			const place = node => {
				for (const [property, value] of Object.entries(layout)) {
					if (node.style[property] !== value) node.style[property] = value;
				}
			};
			const meta = this.getWatchMetadata(!!phase || this.watchOption('outro') || this.watchOption('intro'));
			const cover = this._watchCoverEntry;
			const displayMeta = { ...meta, coverUrl: cover?.state === 'ready' ? cover.url : '',
				designer: meta?.chartDesigners?.[this.getEffectiveWatchCreditKey()] || meta?.chartDesigners?.[watchChartCreditKey(this.normalDiffs[this.currentDiffIndex])] };
			const accent = this.chart?.themes?.length ? this.getStaticSongThemeColor() : undefined;
			const introTick = phase?.type === 'intro' && this.chart
				? secondsToTick(watchIntroSceneTime(phase.elapsed) - getChartDelaySeconds(this.chart), this.chart.bpmShifts, this.chart.bPM)
				: this.currentTick;
			const hudAccent = this.chart?.themes?.length
				? this.getDynamicUiThemeColor(introTick)
				: undefined;
			this._lastLiveWatchHudColor = hudAccent;
			if (showHud) {
				if (!this._watchHud) {
					this._watchHud = makeWatchHud(stage);
					if (this._watchOverlay?.node?.parentNode === stage) stage.insertBefore(this._watchHud.node, this._watchOverlay.node);
					const docFonts = stage.ownerDocument?.fonts;
					if (docFonts && !this._watchHudFontHooked) {
						this._watchHudFontHooked = true;
						const markDirty = () => { this._watchHudNeedsPaint = true; };
						docFonts.ready?.then?.(markDirty);
						docFonts.addEventListener?.('loadingdone', markDirty);
					}
				}
				place(this._watchHud.node);
				// 片头至正片使用同一淡入时间轴；暂停、跳转或重绘不重新启动淡入。
				const songTime = this._progressScrub?.time ?? (this.isPaused ? this.pauseTime : this.getCurrentTime());
				const revealTime = phase?.type === 'intro' ? phase.elapsed - revealStart :
					phase?.type === 'outro' ? WATCH_HUD_REVEAL_DURATION :
					this.watchOption('intro')
						? Math.max(0, (Number(songTime) || 0) + WATCH_POST_INTRO_PRE_ROLL) + WATCH_HUD_REVEAL_LEAD
						: Math.max(0, (Number(songTime) || 0) + NATIVE_PRE_ROLL_SECONDS);
				this._watchHud.paint(true, revealTime, { ...meta, hudColor: hudAccent }, geometry);
			} else {
				this._watchHud?.paint(false);
			}
			if (phase) {
				this._watchOverlay ||= makeWatchOverlay(stage);
				place(this._watchOverlay.node);
				this._watchOverlay.paint(phase.type, phase.elapsed,
					{ ...displayMeta, accent }, { ...this._watchMasks, ...geometry });
			} else this._watchOverlay?.paint('hidden', 0);
		}

		beginWatchPhase(type, options = {}) {
			if ((!this.exportMode && this.container.isConnected === false) || !this.watchOption(type) || !this.chart || !(this.audioDuration > 0)) return false;
			this._watchControlsAtEnd = false;
			this.prepareWatchMasks();
			this.cancelWatchPhase();
			this._watchFinished = false;
			const nativeOutro = type === 'outro' && options.naturalEnd === true && Number.isFinite(options.sceneTime);
			const keepTailAudio = nativeOutro && options.sceneTime < this.audioDuration;
			if (!nativeOutro) this.cancelPreviewHitSounds();
			if (this.animationId) cancelAnimationFrame(this.animationId);
			this.animationId = null;
			this._exitBuffering();
			this._watchPlaybackTicket = null;
			this._watchLateEnd = null;
			const source = this.audioSource;
			if (!keepTailAudio) {
				this.audioSource = null;
				if (source) { try { source.stop(); } catch (_) {} }
			} else if (source) source.onended = null;
			const element = this.html5Audio;
			if (element) {
				element.onended = element.onwaiting = element.onplaying = null;
				if (!keepTailAudio) element.pause();
			}
			const limit = type === 'intro' ? WATCH_INTRO : WATCH_OUTRO;
			const initElapsed = Math.max(0, Math.min(limit, options.elapsed || 0));
			const time = type === 'intro' ? watchIntroSceneTime(initElapsed) : this.audioDuration;
			this.pauseTime = time;
			this.getWatchMetadata(true);
			const artwork = this._watchCoverEntry;
			const phase = this._watchPhase = { type, chart: this.chart,
				naturalEnd: type === 'outro' && options.naturalEnd === true,
				nativeOutro, sceneTime: nativeOutro ? options.sceneTime : time,
				elapsed: initElapsed, last: null, raf: null,
				coverWaitUntil: !options.paused && options.primeAudio !== false && type === 'intro' && artwork?.state === 'pending' ?
					performance.now() + 240 : 0 };
			this.hideSongProgress();
			// 预热 WebAudio 硬件输出管线（即使背景乐走 HTML5 Audio 跟随 302，打击音仍走 WebAudio，同样需要保活防首拍滞后）
			if (type === 'intro' && this.audioContext && options.primeAudio !== false) {
				try {
					if (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted') {
						this.audioContext.resume().catch(() => {});
					}
					if (!this._silentWarmBuffer) {
						this._silentWarmBuffer = this.audioContext.createBuffer(1, Math.max(1, Math.round(this.audioContext.sampleRate * 0.05)), this.audioContext.sampleRate);
					}
					const warmSrc = this.audioContext.createBufferSource();
					warmSrc.buffer = this._silentWarmBuffer;
					warmSrc.loop = true;
					warmSrc.connect(this.audioContext.destination);
					warmSrc.start(0);
					phase.warmSrc = warmSrc;
				} catch (_) {}
			}
			// 只给 HTMLAudio 预热权限：静音、立即暂停并归零。真正播放仍在动画结束后开始。
			if (type === 'intro' && element && options.primeAudio !== false) {
				phase.primed = { element, muted: element.muted };
				element.muted = true;
				try {
					element.currentTime = 0;
					Promise.resolve(element.play()).then(() => {
						if (this._watchPhase === phase) {
							element.pause();
							element.currentTime = 0;
						}
					}, () => {});
				} catch (_) {}
			}
			ensureWatchShadowlessStyles(this.container?.ownerDocument);
			this.syncWatchSheetAttributes(phase, false);
			this.isPlaying = true;
			this.isPaused = !!options.paused;
			this.overlay.classList.add('hidden');
			this.container.classList.add('playing');
			this.container.classList.toggle('paused', this.isPaused);
			this.updatePauseButton();
			if (options.showControls || this.isPaused) this.showControls();
			else if (type === 'intro' && !this._openControlPopup) this.hideControls();
			else this.carryWatchControls();
			if (!nativeOutro) {
				this.updateNoteStatesForSeek(time);
				this.render(time);
			}
			this.updateWatchMarkers();
			const frame = now => {
				phase.raf = null;
				if (this._watchPhase !== phase) return;
				if (this.chart !== phase.chart) { this.cancelWatchPhase(); return; }
				if (phase.coverWaitUntil > now && this._watchCoverEntry?.state === 'pending') {
					if (!this.isPaused) phase.raf = requestAnimationFrame(frame);
					return;
				}
				phase.coverWaitUntil = 0;
				if (!this.isPaused && phase.last != null) {
					const dt = Math.max(0, (now - phase.last) / 1000);
					const step = Math.min(dt, Math.max(0, limit - phase.elapsed));
					phase.elapsed += step;
					if (phase.nativeOutro) {
						// 曲尾后继续推进场景时间：镜头、线和已经发出的打击特效不停。
						const rate = this.playbackRate || 1;
						const sourceStep = Math.min(step, Math.max(0, this.audioDuration - phase.sceneTime) / rate);
						phase.sceneTime += sourceStep * rate + step - sourceStep;
					}
				}
				phase.last = now;
				if (phase.nativeOutro) {
					this.applyWatchOutroAudioGain(phase.elapsed);
					this.render(phase.sceneTime, undefined, false, true);
				} else if (phase.type === 'intro') {
					const nextSceneTime = watchIntroSceneTime(phase.elapsed);
					if (nextSceneTime !== phase.sceneTime) {
						phase.sceneTime = nextSceneTime;
						this.pauseTime = nextSceneTime;
						this.render(nextSceneTime, undefined, false, false);
					}
				}
				this.updateWatchPlaybackProgress(Math.max(0, phase.sceneTime), true);
				this.paintWatchDisplay();
				if (phase.elapsed >= limit && !this.isPaused) this.finishWatchPhase(phase);
				else if (!this.isPaused) phase.raf = requestAnimationFrame(frame);
			};
			phase.frame = frame;
			frame(performance.now());
			return true;
		}

		applyWatchOutroAudioGain(elapsed) {
			const fraction = watchOutroMusicGain(elapsed);
			if (this._watchMusicGain) this._watchMusicGain.gain.value = fraction;
			if (this.useHtml5Audio && this.html5Audio) {
				try { this.html5Audio.volume = this.masterVolume * fraction; } catch (_) {}
			}
		}

		updateWatchOutroAudioPause(phase, paused) {
			const element = this.useHtml5Audio && this.html5Audio;
			if (paused) {
				if (element) element.pause();
				else if (this.audioSource) {
					try { this.audioSource.stop(); } catch (_) {}
					this.audioSource = null;
				}
				return;
			}
			if (!(phase.sceneTime < this.audioDuration)) return;
			if (element) {
				if (!element.ended) element.play().catch(() => {});
			} else if (this.audioContext && this.audioBuffer && !this.audioSource) {
				const source = this.audioSource = this.audioContext.createBufferSource();
				source.buffer = this.audioBuffer;
				source.playbackRate.value = this.playbackRate;
				source.connect(this.previewMusicOutput());
				this.applyWatchOutroAudioGain(phase.elapsed);
				source.start(0, phase.sceneTime);
			}
		}

		cancelWatchPhase() {
			const phase = this._watchPhase;
			if (!phase) return null;
			this._watchPhase = null;
			if (phase.raf != null) cancelAnimationFrame(phase.raf);
			if (phase.nativeOutro) {
				this.updateWatchOutroAudioPause(phase, true);
				if (this._watchMusicGain) this._watchMusicGain.gain.value = 1;
				if (this.useHtml5Audio && this.html5Audio) {
					try { this.html5Audio.volume = this.masterVolume; } catch (_) {}
				}
			}
			if (phase.warmSrc) {
				try { phase.warmSrc.stop(); phase.warmSrc.disconnect(); } catch (_) {}
				phase.warmSrc = null;
			}
			if (phase.primed) {
				phase.primed.element.pause();
				phase.primed.element.muted = phase.primed.muted;
			}
			this._watchOverlay?.paint('hidden', 0);
			this.syncWatchSheetAttributes(null, false);
			return phase;
		}

		finishWatchPhase(phase) {
			if (this._watchPhase !== phase) return;
			const paused = this.isPaused;
			this.cancelWatchPhase();
			if (phase.type === 'outro') {
				// 只有正片自然结束产生的退场才有资格继续下一轮。
				if (phase.naturalEnd && this.watchOption('loop')) {
					if (this.beginWatchPhase('intro', { paused, primeAudio: false })) return;
					if (!paused) this.restart(true);
					else {
						// 暂停退场时改为跳过动画，下一轮仍保持暂停。
						this.pauseTime = 0;
						if (this.html5Audio) this.html5Audio.currentTime = 0;
						this.initRenderObjects();
						this.updateWatchPlaybackProgress(0, true);
						this.updateWatchMarkers();
						this.render(0);
					}
					return;
				}
				this._watchFinished = true;
				this.stop(true, true);
				return;
			}
			const handoffTime = watchIntroSceneTime(WATCH_INTRO);
			this.pauseTime = handoffTime;
			this._watchIntroStarted = true;
			if (!paused) this.start({ preserveControls: true });
			else {
				this.updateWatchPlaybackProgress(0, true);
				this.render(handoffTime, undefined, false, true);
			}
		}

		handleWatchNaturalEnd(sceneTime = this.audioDuration) {
			if (this._watchPhase || this._progressScrub) return;
			this._watchPlaybackTicket = null;
			if (this.beginWatchPhase('outro', { naturalEnd: true, sceneTime })) return;
			if (this.watchOption('loop')) this.restart(true);
			else this.stop(true);
		}


		bindFullscreenModeSetting() {
			const panel = this.container.querySelector('.rizplayer-drawer-panel');
			if (!panel) return;
			if (fullscreenMode == null) {
				fullscreenMode = 'system';
				try {
					if (window.localStorage?.getItem(FULLSCREEN_MODE_PREF) === 'web') fullscreenMode = 'web';
				} catch (_) {}
			}
			const row = document.createElement('label');
			const name = document.createElement('span');
			const select = document.createElement('select');
			row.className = 'rizplayer-fullscreen-mode-setting';
			name.textContent = '\u5168\u5c4f\u65b9\u5f0f';
			for (const [value, label] of [
				['system', '\u7cfb\u7edf\u5168\u5c4f\uff08\u9ed8\u8ba4\uff09'],
				['web', '\u7f51\u9875\u5185\u5168\u5c4f']
			]) {
				const option = document.createElement('option');
				option.value = value;
				option.textContent = label;
				select.appendChild(option);
			}
			select.value = fullscreenMode;
			row.append(name, select);
			panel.appendChild(row);
			const updateVisibility = () => { row.hidden = !this.isCoarseInputDevice(); };
			updateVisibility();
			window.matchMedia?.('(pointer: coarse), (hover: none) and (any-pointer: coarse)')?.addEventListener?.('change', updateVisibility);
			select.addEventListener('change', () => {
				fullscreenMode = select.value === 'web' ? 'web' : 'system';
				try { window.localStorage?.setItem(FULLSCREEN_MODE_PREF, fullscreenMode); } catch (_) {}
				window.dispatchEvent(new Event(FULLSCREEN_MODE_CHANGE));
			});
			window.addEventListener(FULLSCREEN_MODE_CHANGE, () => { select.value = fullscreenMode; });
			window.addEventListener('storage', (event) => {
				if (event.key !== FULLSCREEN_MODE_PREF && event.key !== null) return;
				fullscreenMode = event.newValue === 'web' ? 'web' : 'system';
				select.value = fullscreenMode;
			});
		}

		getNativeFullscreenOwner() {
			return document.fullscreenElement || document.webkitFullscreenElement ||
				document.webkitCurrentFullScreenElement || null;
		}

		getFullscreenOwner() {
			return this.getNativeFullscreenOwner() || webFullscreenPlayer?.container || null;
		}

		enterWebFullscreen() {
			if (webFullscreenPlayer || webFullscreenBackPending || this.getNativeFullscreenOwner() ||
				!document.body || !this.container.parentNode || !this.isCoarseInputDevice()) return;
			const container = this.container;
			const rect = container.getBoundingClientRect(), css = window.getComputedStyle(container);
			const slot = document.createElement('div');
			slot.setAttribute('aria-hidden', 'true');
			Object.assign(slot.style, {
				boxSizing: 'border-box', width: rect.width + 'px', maxWidth: '100%',
				height: rect.height + 'px', margin: css.margin, visibility: 'hidden', pointerEvents: 'none'
			});
			const session = {
				slot, focus: document.activeElement, styles: new Map(),
				inertSiblings: [], scrollX: window.scrollX, scrollY: window.scrollY, token: Date.now() + ':' + (++webFullscreenSequence)
			};
			// Remember the original location so fixed positioning cannot be trapped by Wiki ancestors.
			container.before(slot);
			document.body.appendChild(container);
			for (const sibling of document.body.children) {
				if (sibling === container || !('inert' in sibling) || sibling.inert) continue;
				sibling.inert = true;
				session.inertSiblings.push(sibling);
			}
			webFullscreenPlayer = this;
			this._webFullscreen = session;
			container.classList.add('rizplayer-web-fullscreen');
			this.setSavedStyles(session.styles, document.documentElement, {
				'overflow-x': 'hidden', 'overflow-y': 'hidden', 'overscroll-behavior': 'none'
			});
			this.sizeWebFullscreenHost();
			try {
				const state = window.history.state;
				window.history.pushState({
					...(state && typeof state === 'object' && !Array.isArray(state) ? state : {}),
					[FULLSCREEN_MODE_HISTORY]: session.token
				}, '');
				session.hasHistory = true;
			} catch (_) {}
			session.pop = (event) => {
				if (!session.hasHistory || event.state?.[FULLSCREEN_MODE_HISTORY] !== session.token)
					this.exitWebFullscreen(false);
			};
			session.key = (event) => {
				if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
				event.preventDefault();
				this.exitWebFullscreen();
			};
			session.hide = () => this.exitWebFullscreen(false);
			window.addEventListener('popstate', session.pop);
			window.addEventListener('pagehide', session.hide);
			document.addEventListener('keydown', session.key, true);
			this.syncOwnedFullscreen();
			this.showControls();
			if (session.focus && container.contains(session.focus))
				session.focus.focus?.({ preventScroll: true });
		}

		sizeWebFullscreenHost() {
			const session = this._webFullscreen;
			if (!session) return;
			const view = window.visualViewport, focus = document.activeElement;
			const editing = focus?.isContentEditable || focus?.tagName === 'TEXTAREA' ||
				(focus?.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/i.test(focus.type)) ||
				window.navigator?.virtualKeyboard?.boundingRect?.height > 0;
			const { width, height, offsetLeft, offsetTop, scale } = view || {};
			const trusted = !editing && [width, height, offsetLeft, offsetTop, scale].every(Number.isFinite) &&
				Math.abs(scale - 1) <= .01 && width >= 160 && height >= 160 && offsetLeft >= -1 && offsetTop >= -1;
			const rect = trusted ? { width, height, x: Math.max(0, offsetLeft), y: Math.max(0, offsetTop) }
				: session.rect || { width: window.innerWidth, height: window.innerHeight, x: 0, y: 0 };
			if (!(rect.width > 0 && rect.height > 0)) return;
			session.rect = rect;
			this.setSavedStyles(session.styles, this.container, {
				width: rect.width + 'px', height: rect.height + 'px',
				left: rect.x + 'px', top: rect.y + 'px', right: 'auto', bottom: 'auto'
			});
		}

		exitWebFullscreen(useHistory = true) {
			const session = this._webFullscreen;
			if (!session) return;
			const popOwnEntry = useHistory && session.hasHistory &&
				window.history.state?.[FULLSCREEN_MODE_HISTORY] === session.token;
			this._webFullscreen = null;
			if (webFullscreenPlayer === this) webFullscreenPlayer = null;
			window.removeEventListener('popstate', session.pop);
			window.removeEventListener('pagehide', session.hide);
			document.removeEventListener('keydown', session.key, true);
			this.container.classList.remove('rizplayer-web-fullscreen');
			for (const sibling of session.inertSiblings) sibling.inert = false;
			this.restoreSavedStyles(session.styles);
			if (session.slot.parentNode) session.slot.replaceWith(this.container);
			else this.container.remove();
			this.syncOwnedFullscreen();
			if (session.focus?.isConnected) session.focus.focus?.({ preventScroll: true });
			window.scrollTo(session.scrollX, session.scrollY);
			if (popOwnEntry) {
				const release = () => {
					window.removeEventListener('popstate', release);
					window.clearTimeout(watchdog);
					webFullscreenBackPending = false;
				};
				webFullscreenBackPending = true;
				const watchdog = window.setTimeout(release, 750);
				window.addEventListener('popstate', release);
				try { window.history.back(); } catch (_) { release(); }
			}
		}

		isOwnedFullscreen() {
			return this.getFullscreenOwner() === this.container;
		}

		isCoarseInputDevice() {
			return !!window.matchMedia?.('(pointer: coarse), (hover: none) and (any-pointer: coarse)')?.matches;
		}

		syncOwnedFullscreen() {
			const owned = this.isOwnedFullscreen();
			const release = !owned && this._mobileFullscreenLock;
			if (owned === !!this._wasFullscreen && !release) return;

			if (owned !== !!this._wasFullscreen) this.finishProgressScrub(this._progressScrub);
			if (!owned && this._wasFullscreen) this.setControlPopup(null, { immediate: true });
			this._wasFullscreen = owned;
			this.clearPreviewCursor(!owned);
			if (owned && !this.isCoarseInputDevice()) {
				this._previewMouseAt = performance.now();
				this.showControls();
			}
			this.container.classList.toggle('rizplayer-owned-fullscreen', owned);
			this.layoutInlineUnlockButton();
			this._cancelStageContact?.();
			if (release) {
				// 仅结束在移动全屏内建立的锁；内嵌状态中原有的锁不归全屏所有。
				this._mobileFullscreenLock = false;
				this.setLockState(false, true);
			}
			this.updateLockedChartInput?.();
			if (owned) {
				if (this.ratio === 'custom') this.clearCustomInlineCanvas();
				this.restoreSavedStyles(this._inlineControlStyles);
				this._inlineControlStyles = null;
			}
			this.updateCanvasForFullscreen(owned);
			this.scheduleChartSwipeLayout();
			if (owned) this.scheduleFullscreenLayout(true);
			this.scheduleWatchGeometry();
			this.scheduleInlineControlsLayout();
			this.scheduleSongProgressLayout();
		}

		toggleFullscreen() {
			const owner = this.getFullscreenOwner();
			// 不接管别的播放器或页面元素的全屏。
			if (this._webFullscreen) {
				this.exitWebFullscreen();
				return;
			}
			if (owner && owner !== this.container) return;
			if (!owner && fullscreenMode === 'web' && this.isCoarseInputDevice()) {
				this.enterWebFullscreen();
				return;
			}
			const target = owner ? document : this.container;
			const change = owner
				? document.exitFullscreen || document.webkitExitFullscreen || document.webkitCancelFullScreen
				: this.container.requestFullscreen || this.container.webkitRequestFullscreen || this.container.webkitRequestFullScreen;
			if (typeof change !== 'function') return;
			try {
				// 保持在受信任的输入事件内发起请求；只按浏览器确认的元素更新状态。
				// 触屏设备进入标准全屏时请求隐藏导航栏；退出和旧版接口维持原调用。
				const task = !owner && change === this.container.requestFullscreen && this.isCoarseInputDevice()
					? change.call(target, { navigationUI: 'hide' })
					: change.call(target);
				if (task?.then) task.then(() => this.syncOwnedFullscreen(), () => {});
				else this.syncOwnedFullscreen();
			} catch (_) {
				// 浏览器未确认变更，不修改锁定、播放或布局状态。
			}
		}

		ensureGameCanvas() {
			if (!this.gameCanvas) {
				this.gameCanvas = document.createElement('canvas');
				this.gameCtx = this.gameCanvas.getContext('2d');
			}
			this.pinGameCanvasAspect(this.gameCanvas);
		}

		resizePreview(width, height, pixelRatio) {
			const field = this.pcMode && this.gameCanvas ? this.gameCanvas : this.canvas;
			const previous = this._hitFxPreviewBacking;
			const fieldWidthBefore = field.width;
			const fullscreen = !this.exportMode && this.isOwnedFullscreen();
			const sameSize = previous?.width === width && previous.height === height;
			const stableProjection = !this.exportMode && previous?.canvas === this.canvas
				&& previous.field === field && previous.pcMode === this.pcMode
				&& previous.ratio === this.ratio && previous.fullscreen === fullscreen
				&& previous.fieldWidth === fieldWidthBefore && previous.fieldHeight === field.height;
			let reproject = stableProjection && sameSize && previous.pixelRatio !== pixelRatio;
			if (stableProjection && !sameSize && width > 0 && height > 0
				&& previous.width > 0 && previous.height > 0) {
				const a = width * previous.height, b = previous.width * height;
				// 只放宽浮点计算误差，不把实际宽高比变化当作等比缩放。
				reproject = Number.isFinite(a) && Number.isFinite(b)
					&& Math.abs(a - b) <= 4 * Number.EPSILON * Math.max(a, b);
			}
			const scale = Math.min(pixelRatio, Math.sqrt(MAX_PREVIEW_PIXELS / (width * height)));
			let w = Math.max(1, Math.round(width * scale));
			let h = Math.max(1, Math.round(height * scale));
			if (this.ratio === 'custom' && w * h > MAX_PREVIEW_PIXELS) {
				if (w >= h) w = Math.floor(MAX_PREVIEW_PIXELS / h);
				else h = Math.floor(MAX_PREVIEW_PIXELS / w);
			}
			// 给 canvas.width 或 canvas.height 赋值会清空位图并重置绘图上下文。
			if (this.canvas.width !== w) this.canvas.width = w;
			if (this.canvas.height !== h) this.canvas.height = h;
			this.scheduleChartSwipeLayout();
			this.scheduleWatchGeometry();
			if (this.pcMode && this.gameCanvas) {
				const gmScale = computePcGmScale(w, h);
				this.pinGameCanvasAspect(this.gameCanvas, w, h);
				const gameW = Math.max(1, Math.ceil(h * GAME_MAX_ASPECT * gmScale));
				if (this.gameCanvas.height !== h) this.gameCanvas.height = h;
				if (this.gameCanvas.width !== gameW) this.gameCanvas.width = gameW;
			}
			if (!this.exportMode) {
				this._hitFxPreviewBacking = { canvas: this.canvas, field, pcMode: this.pcMode, ratio: this.ratio,
					fullscreen, width, height, pixelRatio, fieldWidth: field.width, fieldHeight: field.height };
				// 像素密度或等比尺寸变化时，保留特效在同一显示区域的位置。
				if (reproject && fieldWidthBefore > 0 && fieldWidthBefore !== field.width) {
					for (const effect of this.hitEffects) {
						if (effect.hitBackingCanvas !== field) continue;
						if (effect.hitBackingWidth !== fieldWidthBefore) {
							effect.hitBackingReferenceWidth = fieldWidthBefore;
							effect.hitBackingReferenceX = effect.x;
						}
						effect.x = effect.hitBackingReferenceX * (field.width / effect.hitBackingReferenceWidth);
						effect.hitBackingWidth = field.width;
					}
				}
			}
		}

		scheduleFullscreenLayout(settle = false) {
			if (!this.isOwnedFullscreen()) return;
			const update = () => {
				if (this.isOwnedFullscreen()) this.updateCanvasForFullscreen(true);
			};
			if (this._fullscreenResizeFrame == null) {
				this._fullscreenResizeFrame = requestAnimationFrame(() => {
					this._fullscreenResizeFrame = null;
					update();
				});
			}
			if (!settle || (this.ratio !== 'auto' && this.ratio !== 'custom')) return;
			if (this._fullscreenFollowupFrame != null) cancelAnimationFrame(this._fullscreenFollowupFrame);
			this._fullscreenFollowupFrame = requestAnimationFrame(() => {
				this._fullscreenFollowupFrame = requestAnimationFrame(() => {
					this._fullscreenFollowupFrame = null;
					update();
				});
			});
			// 兼容漏发最后一次 resize 的应用内浏览器。
			if (this._fullscreenSettleTimer != null) window.clearTimeout(this._fullscreenSettleTimer);
			if (typeof window.setTimeout === 'function') {
				this._fullscreenSettleTimer = window.setTimeout(() => {
					this._fullscreenSettleTimer = null;
					update();
				}, 320);
			}
		}

		bindCustomRatioSetting() {
			const group = this.container.querySelector('.rizplayer-drawer-group');
			const panel = group?.querySelector('.rizplayer-drawer-panel');
			if (!panel) return;
			this._customSettingsGroup = group;
			this._customSettingsPanel = panel;
			this._customSettingsButton = group.querySelector('.rizplayer-drawer-btn');
			const add = (parent, tag, className, text, css) => {
				const el = document.createElement(tag);
				if (className) el.className = className;
				if (text) el.textContent = text;
				if (css) el.style.cssText = css;
				parent.appendChild(el);
				return el;
			};
			const details = add(panel, 'details', 'rizplayer-custom-ratio', '', 'max-width:100%;box-sizing:border-box');
			add(details, 'summary', '', '自定义比例', 'cursor:pointer;line-height:36px;min-height:36px');
			const fields = add(details, 'div', '', '',
				'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:0 0 6px');
			const field = (side, name) => {
				const label = add(fields, 'label', '', name, 'display:flex;flex-direction:column;gap:3px;min-width:0');
				const input = add(label, 'input', 'rizplayer-custom-ratio-' + side, '',
					'width:100%;min-width:0;min-height:36px;box-sizing:border-box;font-size:16px');
				input.type = 'text';
				input.inputMode = 'decimal';
				input.maxLength = 17;
				input.autocomplete = 'off';
				return input;
			};
			const width = field('width', '宽'), height = field('height', '高');
			const apply = add(details, 'button', 'rizplayer-custom-ratio-apply', '应用比例',
				'min-height:36px;width:100%;box-sizing:border-box;cursor:pointer');
			apply.type = 'button';
			const status = add(details, 'div', 'rizplayer-custom-ratio-status', '', 'margin-top:4px;overflow-wrap:anywhere');
			status.setAttribute('role', 'status');
			let edited = false;
			const populate = () => {
				if (edited) return;
				const initial = this._customDisplayRatio?.label || (this.ratio === 'pc' ? '16:9'
					: this.ratio === 'auto' ? '9:16' : this.ratio);
				[width.value, height.value] = initial.split(':');
			};
			const splitPair = input => {
				const pair = input.value.split(/[:：]/);
				if (pair.length !== 2 || !pair[0].trim() || !pair[1].trim()) return;
				width.value = pair[0].trim();
				height.value = pair[1].trim();
			};
			const clearErrors = () => {
				width.removeAttribute('aria-invalid');
				height.removeAttribute('aria-invalid');
				status.textContent = '';
			};
			const commit = () => {
				splitPair(width);
				splitPair(height);
				clearErrors();
				const result = this.setCustomRatio(width.value, height.value);
				if (result.error) {
					const input = result.side === 'height' ? height : width;
					input.setAttribute('aria-invalid', 'true');
					status.textContent = result.error;
					this.scheduleCustomSettingsLayout();
					input.focus({ preventScroll: true });
					return;
				}
				width.value = String(result.width);
				height.value = String(result.height);
				edited = false;
				status.textContent = '已应用 ' + result.label;
				if (document.activeElement === width || document.activeElement === height) apply.focus({ preventScroll: true });
			};
			for (const input of [width, height]) {
				input.addEventListener('input', () => {
					edited = true;
					splitPair(input);
					clearErrors();
				});
				input.addEventListener('keydown', event => {
					if (event.key !== 'Enter' || event.isComposing) return;
					event.preventDefault();
					commit();
				});
			}
			apply.addEventListener('click', commit);
			details.addEventListener('toggle', () => {
				if (details.open) populate();
				this.scheduleCustomSettingsLayout();
			});
			this._customSettingsButton?.addEventListener('click', () => this.scheduleCustomSettingsLayout());
			if (typeof MutationObserver === 'function') {
				this._customSettingsObserver = new MutationObserver(() => this.scheduleCustomSettingsLayout());
				this._customSettingsObserver.observe(group, { attributes: true, attributeFilter: ['class'] });
			}
			const viewport = () => this.scheduleCustomSettingsLayout();
			window.addEventListener('scroll', viewport, { passive: true });
			window.addEventListener('resize', viewport);
			window.visualViewport?.addEventListener('resize', viewport);
			window.visualViewport?.addEventListener('scroll', viewport);
			populate();
		}

		bindRenderModeSetting() {
			const panel = this.container.querySelector('.rizplayer-drawer-panel');
			if (!panel) return;
			const doc = this.container.ownerDocument || document;
			const wrap = doc.createElement('div');
			wrap.className = 'rizplayer-render-mode-setting';
			wrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;padding:4px 0;';

			const row = doc.createElement('label');
			row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px;cursor:pointer;';
			const title = doc.createElement('span');
			title.textContent = '渲染模式';
			const select = doc.createElement('select');
			select.className = 'rizplayer-render-mode-select';
			select.setAttribute('aria-label', '渲染模式');
			select.style.cssText = 'max-width:168px;min-height:26px;font-size:12px;border-radius:4px;padding:2px 6px;';

			const optGl = doc.createElement('option');
			optGl.value = 'webgl';
			optGl.textContent = 'WebGL（默认）';
			const opt2d = doc.createElement('option');
			opt2d.value = 'canvas';
			opt2d.textContent = 'Canvas 2D';
			select.append(optGl, opt2d);
			row.append(title, select);

			const hint = doc.createElement('div');
			hint.className = 'rizplayer-render-mode-hint';
			hint.setAttribute('role', 'status');
			hint.style.cssText = 'font-size:11px;line-height:1.45;opacity:0.78;white-space:normal;word-break:break-word;max-width:236px;';

			wrap.append(row, hint);
			panel.appendChild(wrap);

			this._renderModeSettingWrap = wrap;
			this._renderModeSelect = select;
			this._renderModeOptGl = optGl;
			this._renderModeOpt2d = opt2d;
			this._renderModeHint = hint;

			select.addEventListener('change', () => {
				const wanted = select.value === 'canvas' ? 'canvas' : 'webgl';
				if (wanted === 'webgl' && this._webglUnavailableReason) {
					this.syncRenderModeUI();
					return;
				}
				this._renderModePref = wanted;
				this.applyRenderMode(wanted);
				if (!this._webglUnavailableReason || wanted === 'canvas') {
					try { window.localStorage?.setItem(RENDER_MODE_PREF, wanted); } catch (_) {}
					window.dispatchEvent(new CustomEvent(RENDER_MODE_EVENT, { detail: wanted }));
				}
			});

			window.addEventListener(RENDER_MODE_EVENT, event => {
				const next = event.detail === 'canvas' ? 'canvas' : 'webgl';
				this._renderModePref = next;
				if (next === 'canvas' || !this._webglUnavailableReason) this.applyRenderMode(next);
				else this.syncRenderModeUI();
			});

			window.addEventListener('storage', event => {
				if (event.key !== RENDER_MODE_PREF) return;
				const next = event.newValue === 'canvas' ? 'canvas' : 'webgl';
				this._renderModePref = next;
				if (next === 'canvas' || !this._webglUnavailableReason) this.applyRenderMode(next);
				else this.syncRenderModeUI();
			});

			this.syncRenderModeUI();
		}

		syncRenderModeUI() {
			const select = this._renderModeSelect;
			const optGl = this._renderModeOptGl;
			const opt2d = this._renderModeOpt2d;
			const hint = this._renderModeHint;
			if (!select || !optGl || !opt2d || !hint) return;
			const unavailable = Boolean(this._webglUnavailableReason);
			if (unavailable) {
				optGl.disabled = true;
				optGl.textContent = 'WebGL（不可用）';
				opt2d.textContent = 'Canvas 2D（已回退）';
				select.value = 'canvas';
				select.disabled = true;
				select.title = this._webglUnavailableReason;
				hint.textContent = '无法开启 WebGL：' + this._webglUnavailableReason;
				hint.style.opacity = '0.92';
			} else {
				optGl.disabled = false;
				const apiTag = this._nativeGl?.apiVersion || _probeHardwareWebGL().api || 'WebGL';
				optGl.textContent = apiTag + '（默认）';
				opt2d.textContent = 'Canvas 2D';
				select.disabled = false;
				select.value = this._activeRenderMode === 'webgl' ? 'webgl' : 'canvas';
				select.title = '切换谱面预览的图形渲染后端';
				hint.textContent = this._activeRenderMode === 'webgl'
					? '当前使用 ' + apiTag + ' 硬件加速渲染。'
					: '当前已手动切换为 Canvas 2D 渲染，可随时切回 ' + apiTag + '。';
				hint.style.opacity = '0.72';
			}
		}

		handleWebGLContextLost() {
			if (this.exportMode) return;
			this._webglUnavailableReason = 'WebGL 上下文意外丢失（可能由 GPU 驱动重置或显存不足引起），已自动回退到 Canvas 2D。';
			this.applyRenderMode('canvas');
		}

		replaceMainCanvasElement(oldCanvas) {
			const fresh = oldCanvas.cloneNode(false);
			fresh.width = oldCanvas.width;
			fresh.height = oldCanvas.height;
			oldCanvas.parentNode?.replaceChild(fresh, oldCanvas);
			if (nativeFullscreenAspect.has(oldCanvas)) {
				nativeFullscreenAspect.set(fresh, nativeFullscreenAspect.get(oldCanvas));
				nativeFullscreenAspect.delete(oldCanvas);
			}
			for (const obs of [this._chartSwipeObserver, this._customInlineObserver, this._songProgressObserver]) {
				if (!obs) continue;
				try { obs.unobserve(oldCanvas); } catch (_) {}
				try { obs.observe(fresh); } catch (_) {}
			}
			const wasMain = this.canvas === oldCanvas;
			this.mainCanvas = fresh;
			if (wasMain || !this.pcMode) this.canvas = fresh;
			return fresh;
		}

		applyRenderMode(requestedMode) {
			const target = (requestedMode === 'webgl' && !this._webglUnavailableReason) ? 'webgl' : 'canvas';
			const currentCanvas = this.mainCanvas || this.canvas;
			if (!currentCanvas) {
				this.syncRenderModeUI();
				return false;
			}
			if (target === 'webgl' && this._activeRenderMode === 'webgl' && this._nativeGl && !this._nativeGl.isLost()) {
				this.syncRenderModeUI();
				return true;
			}
			if (target === 'canvas' && this._activeRenderMode === 'canvas' && !this._nativeGl) {
				this.syncRenderModeUI();
				return requestedMode !== 'webgl';
			}

			if (this._nativeGl) {
				try { this._nativeGl.destroy(); } catch (_) {}
				this._nativeGl = null;
			}
			this._activeGl = null;

			let nextCanvas = this.replaceMainCanvasElement(currentCanvas);
			if (target === 'webgl') {
				const glInst = createNativeSceneGL(nextCanvas, {
					onFail: (_, reason) => { this._webglUnavailableReason = reason; },
					onContextLost: () => { this.handleWebGLContextLost(); }
				});
				if (glInst) {
					this._nativeGl = glInst;
					this._activeRenderMode = 'webgl';
					this.ctx = glInst.ctxStub;
					if (this.chart) this._prewarmThemeAssets();
				} else {
					if (!this._webglUnavailableReason) {
						this._webglUnavailableReason = 'WebGL 渲染上下文初始化失败，已自动回退到 Canvas 2D。';
					}
					nextCanvas = this.replaceMainCanvasElement(nextCanvas);
					this._activeRenderMode = 'canvas';
					this.ctx = nextCanvas.getContext('2d', { alpha: false });
				}
			} else {
				this._activeRenderMode = 'canvas';
				this.ctx = nextCanvas.getContext('2d', { alpha: false });
			}

			if (this._activeRenderMode === 'canvas' && this.ctx && typeof this.ctx.setTransform === 'function' && !this.pcMode) {
				this.ctx.setTransform(1, 0, 0, 1, 0, 0);
				this.ctx.translate(nextCanvas.width / 2, nextCanvas.height / 2 + this.getJudgeLineOffset());
			}

			this.syncRenderModeUI();
			if (this.chart && !this.exportMode) {
				const t = this.getCurrentTime();
				this.render(Number.isFinite(t) ? t : 0, undefined, false, true);
			}
			return this._activeRenderMode === requestedMode;
		}

		bindPreviewFpsSetting() {
			const panel = this.container.querySelector('.rizplayer-drawer-panel');
			if (!panel) return;
			const label = document.createElement('label');
			label.className = 'rizplayer-preview-fps-setting';
			const title = document.createElement('span');
			title.textContent = '预览帧率上限';
			const select = document.createElement('select');
			select.className = 'rizplayer-preview-fps';
			select.title = '实际预览帧率不会超过屏幕和浏览器；导出可单独设定帧率';
			const option = (value, text) => {
				const item = document.createElement('option');
				item.value = String(value);
				item.textContent = text;
				select.appendChild(item);
			};
			const pointer = window.matchMedia?.('(pointer: coarse), (hover: none) and (any-pointer: coarse)');
			option(0, this.isCoarseInputDevice() ? '自动（60）' : '自动（120）');
			for (const fps of PREVIEW_FPS_CAPS) option(fps, fps + ' FPS');
			const apply = value => {
				const cap = Number(value);
				this.previewFpsCap = PREVIEW_FPS_CAPS.includes(cap) ? cap : 0;
				select.value = String(this.previewFpsCap);
				this._previewNextPaintAt = null;
			};
			let saved;
			try { saved = window.localStorage?.getItem(PREVIEW_FPS_PREF); } catch (_) {}
			apply(saved);
			select.addEventListener('change', () => {
				apply(select.value);
				try { window.localStorage?.setItem(PREVIEW_FPS_PREF, select.value); } catch (_) {}
				window.dispatchEvent(new CustomEvent(PREVIEW_FPS_EVENT, { detail: select.value }));
			});
			window.addEventListener(PREVIEW_FPS_EVENT, event => apply(event.detail));
			window.addEventListener('storage', event => { if (event.key === PREVIEW_FPS_PREF) apply(event.newValue); });
			pointer?.addEventListener?.('change', () => {
				select.options[0].textContent = this.isCoarseInputDevice() ? '自动（60）' : '自动（120）';
				if (!this.previewFpsCap) this._previewNextPaintAt = null;
			});
			label.append(title, select);
			panel.appendChild(label);
		}

		bindPreplaySettings() {
			const drawer = this._controlPopups?.find(popup => popup.name === 'drawer');
			if (!drawer || !this.playBtn) return;
			const { group, button, panel } = drawer;
			const doc = this.container.ownerDocument;
			const ns = 'http://www.w3.org/2000/svg';
			const icon = (drawing, className) => {
				const svg = doc.createElementNS(ns, 'svg');
				if (className) svg.classList.add(className);
				svg.setAttribute('viewBox', '0 0 24 24');
				svg.setAttribute('aria-hidden', 'true');
				svg.setAttribute('focusable', 'false');
				const path = doc.createElementNS(ns, 'path');
				path.setAttribute('fill', 'none');
				path.setAttribute('stroke', 'currentColor');
				path.setAttribute('stroke-width', '1.8');
				path.setAttribute('stroke-linecap', 'round');
				path.setAttribute('stroke-linejoin', 'round');
				path.setAttribute('d', drawing);
				svg.appendChild(path);
				return svg;
			};
			const caption = doc.createElement('span');
			caption.className = 'rizplayer-preplay-settings-caption';
			caption.textContent = '设置';
			button.append(icon('M4 7h16M4 17h16M9 4v6m6 4v6', 'rizplayer-preplay-settings-icon'), caption);
			const exportAction = doc.createElement('button');
			exportAction.type = 'button';
			exportAction.className = 'rizplayer-settings-export';
			const exportLabel = doc.createElement('span');
			exportLabel.textContent = '导出视频';
			exportAction.append(icon('M12 3v11m-4-4 4 4 4-4M4 15v5h16v-5'), exportLabel,
				icon('m9 6 6 6-6 6', 'rizplayer-settings-export-chevron'));
			exportAction.addEventListener('click', () => {
				if (this.isLocked) return;
				this.setControlPopup(null, { focus: button, immediate: true });
				this.showExportDialog(button);
			});
			this._settingsExport = exportAction;
			if (!this._drawerBackdrop) {
				const backdrop = doc.createElement('div');
				backdrop.className = 'rizplayer-drawer-backdrop';
				backdrop.setAttribute('aria-hidden', 'true');
				backdrop.addEventListener('click', (event) => {
					event.stopPropagation();
					this.setControlPopup(null, { focus: button, immediate: true });
				});
				group.insertBefore(backdrop, panel);
				this._drawerBackdrop = backdrop;
			}
			button.setAttribute('aria-label', '播放设置');
			this.container.classList.add('rizplayer-preplay-settings');
			// 只在普通内嵌菜单内部接管 Esc；不阻止全屏/浏览器的退出。
			group.addEventListener('keydown', event => {
				if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
					this.isOwnedFullscreen() || this._openControlPopup !== drawer) return;
				event.preventDefault();
				this.setControlPopup(null, { focus: button, immediate: true });
				button.focus({ preventScroll: true });
			});
			const label = doc.createElement('label'), text = doc.createElement('span');
			const select = doc.createElement('select');
			label.className = 'rizplayer-hitfx-quality-setting';
			text.textContent = '打击贴图';
			select.className = 'rizplayer-hitfx-quality';
			select.title = '高清或标准打击特效贴图；不改变谱面与画布尺寸。';
			for (const [value, display] of [['high', '高清'], ['standard', '标准']]) {
				const option = doc.createElement('option');
				option.value = value;
				option.textContent = display;
				select.appendChild(option);
			}
			const sync = () => { select.value = this.hitFxQuality === 'standard' ? 'standard' : 'high'; };
			sync();
			select.addEventListener('change', () => {
				if (!this.isLocked) this.setHitFxQuality?.(select.value);
				sync();
			});
			button.addEventListener('click', sync);
			label.append(text, select);
			// 置顶「导出视频」行紧贴标题下方，移动端与播放前第一眼可见不被挤沉底。
			const heading = panel.querySelector('.riz-watch-drawer-heading');
			if (heading) {
				heading.after(exportAction, label);
			} else {
				panel.prepend(exportAction, label);
			}
		}

		notePreviewPointer(event) {
			const onStage = event.pointerType === 'mouse' && this.stage?.contains(event.target) &&
				!event.target.closest?.('button, input, select, textarea, a, label, summary');
			if (!onStage) {
				this.clearPreviewCursor(true);
				return;
			}
			this._previewMouseAt = performance.now();
			this.setPreviewCursorHidden(false);
			this.syncPreviewCursor();
		}

		setPreviewCursorHidden(hidden) {
			if (this._previewCursorHidden === hidden || (!hidden && !this._previewCursorHidden)) return;
			this._previewCursorHidden = hidden;
			for (const node of [this.stage, this.canvas]) node?.style?.setProperty('cursor', hidden ? 'none' : 'auto', 'important');
		}

		clearPreviewCursor(forget = false) {
			if (this._previewCursorTimer != null) clearTimeout(this._previewCursorTimer);
			this._previewCursorTimer = null;
			if (forget) this._previewMouseAt = null;
			this.setPreviewCursorHidden(false);
		}

		syncPreviewCursor() {
			if (!this.isOwnedFullscreen() || this._previewMouseAt == null || this.isPaused || !this.isPlaying ||
				this._openControlPopup || this._progressScrub || document.hidden) {
				this.clearPreviewCursor();
				return;
			}
			if (this._previewCursorTimer != null) return;
			const remaining = this._previewMouseAt + 3000 - performance.now();
			if (remaining <= 0) this.setPreviewCursorHidden(true);
			else this._previewCursorTimer = setTimeout(() => {
				this._previewCursorTimer = null;
				this.syncPreviewCursor();
			}, remaining);
		}

		scheduleCustomSettingsLayout() {
			if (!this._customSettingsPanel || this._customSettingsFrame != null ||
				(this.ratio !== 'custom' && !this._customSettingsStyles)) return;
			this._customSettingsFrame = requestAnimationFrame(() => {
				this._customSettingsFrame = null;
				this.layoutCustomSettings();
			});
		}

		clearCustomSettingsLayout() {
			if (this._customSettingsFrame != null) cancelAnimationFrame(this._customSettingsFrame);
			this._customSettingsFrame = null;
			this.restoreSavedStyles(this._customSettingsStyles);
			this._customSettingsStyles = null;
		}

		layoutCustomSettings() {
			const menu = this._customSettingsPanel, button = this._customSettingsButton;
			if (this.ratio !== 'custom' || this.isOwnedFullscreen() || this.watchEligible() ||
				!button || !this._customSettingsGroup?.classList.contains('open')) {
				this.clearCustomSettingsLayout();
				return;
			}
			const needed = Math.max(menu.scrollHeight || 0, menu.offsetHeight || 0);
			if (!(needed > 0)) return;
			const host = this.container.getBoundingClientRect(), anchor = button.getBoundingClientRect();
			const view = window.visualViewport;
			const viewportTop = view?.offsetTop || 0;
			const viewportBottom = viewportTop + (view?.height || window.innerHeight || 0);
			const above = Math.max(0, anchor.top - viewportTop - 8);
			const below = Math.max(0, viewportBottom - anchor.bottom - 8);
			const fitsCard = needed + 8 <= anchor.top - host.top;
			if (fitsCard && needed <= above) {
				this.clearCustomSettingsLayout();
				return;
			}
			const save = this._customSettingsStyles ||= new Map();
			// 宽画面可能比设置菜单还矮；菜单打开时，
			// 只允许它越过会裁剪的播放器祖先元素，
			// 不为容纳控件拉伸或扭曲谱面。
			for (let el = menu.parentElement; el; el = el.parentElement) {
				const css = window.getComputedStyle(el);
				if (/^(hidden|clip|auto|scroll)$/.test(css.getPropertyValue('overflow-y'))) {
					this.setSavedStyles(save, el, { 'overflow-x': 'visible', 'overflow-y': 'visible' });
				}
				if (el === this.container) break;
			}
			const down = above < Math.min(needed, 132) && below > above;
			const rules = {
				'max-height': Math.max(36, down ? below : above) + 'px',
				'overflow-y': 'auto', 'overscroll-behavior-y': 'contain'
			};
			if (window.getComputedStyle(menu).getPropertyValue('position') === 'absolute') {
				rules.top = down ? 'calc(100% + 6px)' : 'auto';
				rules.bottom = down ? 'auto' : 'calc(100% + 6px)';
			}
			this.setSavedStyles(save, menu, rules);
		}

		bindCustomInlineCanvas(custom) {
			const save = this._customInlineStyles ||= new Map();
			this.setSavedStyles(save, this.canvas, {
				display: 'block', width: 'min(100%, ' + (custom.aspect * 72) + 'vh)', height: 'auto',
				'max-width': '100%', 'max-height': 'none', 'min-width': '0', 'min-height': '0',
				'padding-top': '0', 'padding-right': '0', 'padding-bottom': '0', 'padding-left': '0',
				'border-top-width': '0', 'border-right-width': '0', 'border-bottom-width': '0', 'border-left-width': '0',
				'box-sizing': 'content-box',
				'aspect-ratio': custom.width + ' / ' + custom.height
			});
			if (typeof ResizeObserver === 'function') {
				this._customInlineObserver = new ResizeObserver(() => this.scheduleCustomInlineLayout());
				this._customInlineObserver.observe(this.container);
				if (this.stage) this._customInlineObserver.observe(this.stage);
				this._customInlineObserver.observe(this.canvas);
			}
			this.sizeCustomInlineCanvas();
		}

		clearCustomInlineCanvas() {
			if (this._customInlineFrame != null) cancelAnimationFrame(this._customInlineFrame);
			this._customInlineFrame = null;
			this._customInlineObserver?.disconnect();
			this._customInlineObserver = null;
			this._customInlineLayout = null;
			this.clearCustomSettingsLayout();
			this.restoreSavedStyles(this._customInlineStyles);
			this._customInlineStyles = null;
		}

		scheduleCustomInlineLayout() {
			if (!this._customInlineStyles || this._customInlineFrame != null ||
				this.isOwnedFullscreen()) return;
			this._customInlineFrame = requestAnimationFrame(() => {
				this._customInlineFrame = null;
				if (this._customInlineStyles && !this.isOwnedFullscreen()) this.sizeCustomInlineCanvas();
			});
		}

		sizeCustomInlineCanvas() {
			if (this.exportMode) { this._exportPreviewLayoutDeferred = true; return; }
			const { width, height } = this.getFullscreenContentBox(this.canvas);
			if (!(width > 0 && height > 0)) return;
			const dpr = Math.min(this.maxRenderPixelRatio, Math.max(1, Number(window.devicePixelRatio) || 1));
			const old = this._customInlineLayout;
			if (old && old.width === width && old.height === height && old.dpr === dpr) return;
			this._customInlineLayout = { width, height, dpr };
			nativeFullscreenAspect.set(this.canvas, width / height);
			this.resizePreview(width, height, dpr);
			this.scheduleSongProgressLayout();
			this.scheduleCustomSettingsLayout();
			if (this.chart && (this.isPaused || !this.isPlaying)) this.render(this.pauseTime);
		}

		readCustomSafeArea() {
			if (!this._customSafeAreaProbe && this.container.appendChild) {
				const probe = document.createElement('div');
				probe.setAttribute('aria-hidden', 'true');
				probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;width:0;height:0;' +
					'padding-top:env(safe-area-inset-top,0px);padding-right:env(safe-area-inset-right,0px);' +
					'padding-bottom:env(safe-area-inset-bottom,0px);padding-left:env(safe-area-inset-left,0px)';
				this.container.appendChild(probe);
				this._customSafeAreaProbe = probe;
			}
			const probe = this._customSafeAreaProbe;
			if (!probe) return [0, 0, 0, 0];
			const css = window.getComputedStyle(probe);
			return ['top', 'right', 'bottom', 'left'].map(side =>
				Math.max(0, parseFloat(css.getPropertyValue('padding-' + side)) || 0));
		}

		bindSongProgress() {
			const canvas = this.mainCanvas || this.canvas;
			if (!canvas?.getBoundingClientRect || !this.container.appendChild) return;
			const track = document.createElement('div');
			const fill = document.createElement('div');
			track.className = 'rizplayer-song-progress';
			fill.className = 'rizplayer-song-progress-fill';
			track.setAttribute('role', 'progressbar');
			track.setAttribute('aria-label', '歌曲播放进度');
			track.setAttribute('aria-valuemin', '0');
			track.setAttribute('aria-valuemax', '100');
			const groove = document.createElement('div');
			groove.className = 'riz-song-progress-groove';
			track.style.cssText =
				'position:absolute;left:0;top:0;display:none;box-sizing:border-box;overflow:visible;' +
				'z-index:1;pointer-events:none;border:none;border-radius:999px;' +
				'background:#ffffff;box-shadow:0 1px 3px rgba(0,0,0,.14);';
			groove.style.cssText =
				'position:absolute;inset:1.5px;pointer-events:none;border-radius:999px;overflow:hidden;' +
				'background:#E4E3EE;';
			fill.style.cssText =
				'position:absolute;inset:0;pointer-events:none;border-radius:999px;' +
				'background:#35346E;transform:translateX(-100%);will-change:transform;';
			groove.appendChild(fill);
			track.appendChild(groove);
			this._songProgressGroove = groove;
			// 进度条属于游戏画面，也要随舞台一起裁剪。
			const host = this.stage || this.container;
			host.appendChild(track);
			this._songProgressHost = host;
			this._songProgressTrack = track;
			this._songProgressBar = fill;
			let enabled = true;
			try { enabled = window.localStorage?.getItem(SONG_PROGRESS_PREF) !== 'off'; } catch (_) {}
			this._songProgressEnabled = enabled;
			this.bindSongProgressSetting();

			const queue = () => this.scheduleSongProgressLayout();
			window.addEventListener('resize', queue);
			window.visualViewport?.addEventListener('resize', queue);
			if (typeof ResizeObserver === 'function') {
				this._songProgressObserver = new ResizeObserver(queue);
				this._songProgressObserver.observe(this.container);
				this._songProgressObserver.observe(canvas);
				if (this.stage) this._songProgressObserver.observe(this.stage);
			}
			queue();
		}

		bindSongProgressSetting() {
			const group = this.container.querySelector('.rizplayer-drawer-group');
			const panel = group?.querySelector('.rizplayer-drawer-panel');
			if (panel) {
				const label = document.createElement('label');
				const control = document.createElement('input');
				label.className = 'rizplayer-song-progress-setting';
				label.style.cssText =
					'display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;white-space:nowrap';
				control.className = 'rizplayer-song-progress-switch';
				control.type = 'checkbox';
				control.setAttribute('role', 'switch');
				control.checked = this._songProgressEnabled;
				control.style.cssText = 'accent-color:#767676;flex:0 0 auto';
				label.appendChild(control);
				const text = document.createElement('span');
				text.textContent = '顶部进度条';
				label.appendChild(text);
				panel.appendChild(label);
				this._songProgressSwitch = control;
				control.addEventListener('change', () => {
					this.setSongProgressEnabled(control.checked);
					try { window.localStorage?.setItem(SONG_PROGRESS_PREF, control.checked ? 'on' : 'off'); } catch (_) {}
					// 同页的其他播放器也共享这一设置；
					// 即使存储被拦截，当前播放器仍可切换。
					window.dispatchEvent(new CustomEvent(SONG_PROGRESS_EVENT, { detail: control.checked }));
				});
			}
			window.addEventListener(SONG_PROGRESS_EVENT, event => {
				if (typeof event.detail === 'boolean') this.setSongProgressEnabled(event.detail);
			});
			window.addEventListener('storage', event => {
				if (event.key === SONG_PROGRESS_PREF) this.setSongProgressEnabled(event.newValue !== 'off');
			});
		}

		bindPcParticlesSetting() {
			const PREF = 'rizplayer.pcParticles.v1';
			const EVT = 'rizplayer:pc-particles';
			let enabled = true;
			try { enabled = window.localStorage?.getItem(PREF) !== 'off'; } catch (_) {}
			this._pcParticlesEnabled = enabled;
			const group = this.container.querySelector('.rizplayer-drawer-group');
			const panel = group?.querySelector('.rizplayer-drawer-panel');
			if (panel) {
				const label = document.createElement('label');
				const control = document.createElement('input');
				label.className = 'rizplayer-pc-particles-setting';
				label.style.cssText =
					'display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;white-space:nowrap';
				control.className = 'rizplayer-pc-particles-switch';
				control.type = 'checkbox';
				control.setAttribute('role', 'switch');
				control.checked = this._pcParticlesEnabled;
				control.style.cssText = 'accent-color:#767676;flex:0 0 auto';
				label.appendChild(control);
				const text = document.createElement('span');
				text.textContent = 'PC 两侧氛围粒子';
				label.appendChild(text);
				panel.appendChild(label);
				this._pcParticlesSwitch = control;
				control.addEventListener('change', () => {
					this.setPcParticlesEnabled(control.checked);
					try { window.localStorage?.setItem(PREF, control.checked ? 'on' : 'off'); } catch (_) {}
					window.dispatchEvent(new CustomEvent(EVT, { detail: control.checked }));
				});
			}
			window.addEventListener(EVT, event => {
				if (typeof event.detail === 'boolean') this.setPcParticlesEnabled(event.detail);
			});
			window.addEventListener('storage', event => {
				if (event.key === PREF) this.setPcParticlesEnabled(event.newValue !== 'off');
			});
		}

		setPcParticlesEnabled(enabled) {
			const next = !!enabled;
			if (this._pcParticlesEnabled === next) return;
			this._pcParticlesEnabled = next;
			if (this._pcParticlesSwitch) this._pcParticlesSwitch.checked = next;
			if (!this.exportMode && this.pcMode && this.chart && (!this.isPlaying || this.isPaused)) {
				const t = this._progressScrub?.time ?? (this.isPaused ? this.pauseTime : 0);
				this.render(Math.max(0, Number(t) || 0));
			}
		}

		setSongProgressEnabled(enabled) {
			if (this._songProgressEnabled === enabled) return;
			this._songProgressEnabled = enabled;
			if (this._songProgressSwitch) this._songProgressSwitch.checked = enabled;
			if (enabled) {
				this.updateSongProgress(this._songProgressTime);
				if (this._songProgressTicks != null && Number.isFinite(this.currentTick)) {
					this.updateSongProgressTheme(this.currentTick);
				}
			} else this.hideSongProgress();
		}

		hideSongProgress() {
			const track = this._songProgressTrack;
			if (!track || (this._songProgressTicks == null && track.style.display === 'none')) return;
			this._songProgressTicks = this._songProgressPct = null;
			track.style.display = 'none';
			track.removeAttribute('aria-valuenow');
		}

		scheduleSongProgressLayout() {
			if (!this._songProgressTrack || this._songProgressFrame != null) return;
			this._songProgressFrame = requestAnimationFrame(() => {
				this._songProgressFrame = null;
				this.layoutSongProgress();
			});
		}

		layoutSongProgress() {
			const track = this._songProgressTrack;
			const cvsEl = this.mainCanvas || this.canvas;
			if (!track || !cvsEl) return;
			const box = this.getFullscreenContentBox(cvsEl);
			if (!(box.width > 0 && box.height > 0)) return;
			let cw = box.width, ch = box.height, cx = box.x, cy = box.y;
			if (cvsEl.width > 0 && cvsEl.height > 0) {
				const aspect = cvsEl.width / cvsEl.height;
				const fitW = Math.min(cw, ch * aspect), fitH = Math.min(ch, cw / aspect);
				cx += (cw - fitW) / 2;
				cy += (ch - fitH) / 2;
				cw = fitW;
				ch = fitH;
			}
			const host = this._songProgressHost || this.container;
			const anchor = this.getFullscreenContentBox(host);
			const left = cx - anchor.x + (anchor.left || 0) + (Number(host.scrollLeft) || 0);
			const top = cy - anchor.y + (anchor.top || 0) + (Number(host.scrollTop) || 0);
			const rail = getSongProgressRailGeometry(cw, ch, this.pcMode);
			this._songProgressDesignScale = rail.unit;
			this.paintSongProgressEntry(this._songProgressEntryClock ?? this._songProgressTime, this._songProgressOutroElapsed);
			const full = this.isOwnedFullscreen();
			const containerBox = full && host !== this.container ? this.getFullscreenContentBox(this.container) : null;
			const safeOffset = containerBox
				? containerBox.y - anchor.y + (anchor.top || 0) + (Number(host.scrollTop) || 0)
				: top;
			const px = n => Math.round(n * 100) / 100 + 'px';
			const rimNum = Math.max(0.75, rail.rim);
			const rim = px(rimNum);
			const shadowY = px(Math.max(0.5, rail.unit * 1.2));
			const shadowBlur = px(Math.max(1.5, rail.unit * 4.5));
			const rules = {
				left: px(left + rail.x),
				width: px(rail.width),
				top: full
					? 'max(' + px(top + rail.y) + ', calc(env(safe-area-inset-top, 0px) + ' + px(safeOffset + rail.safeY) + '))'
					: px(top + rail.y),
				height: px(Math.max(4, rail.height)),
				'box-shadow': '0 ' + shadowY + ' ' + shadowBlur + ' rgba(0, 0, 0, .14)'
			};
			for (const [property, value] of Object.entries(rules)) {
				if (track.style.getPropertyValue(property) !== value) track.style.setProperty(property, value);
			}
			if (this._songProgressGroove && this._songProgressGroove.style.inset !== rim) {
				this._songProgressGroove.style.inset = rim;
			}
		}

		paintSongProgressEntry(entryClock, outroElapsed = null) {
			const track = this._songProgressTrack;
			if (!track) return;
			const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
			const { alpha, offset } = songProgressEntry(entryClock, reduced, outroElapsed);
			const shift = Math.round(offset * (this._songProgressDesignScale || 0) * 100) / 100;
			const transform = shift ? 'translateY(' + shift + 'px)' : '';
			const opacity = alpha < 1 ? String(Math.max(0, Math.round(alpha * 10000) / 10000)) : '';
			if (track.style.transform !== transform) track.style.transform = transform;
			if (track.style.opacity !== opacity) track.style.opacity = opacity;
		}

		updateSongProgress(time) {
			const track = this._songProgressTrack;
			if (!track) return;
			this._songProgressTime = time;
			if (!this._songProgressEnabled) return;
			const phase = this._watchScrubVisual || this._watchPhase;
			const introRevealStart = WATCH_INTRO - WATCH_HUD_REVEAL_LEAD;
			if (this._watchFinished || !(this.audioDuration > 0) ||
				(phase && (
					(phase.type === 'intro' && !(phase.elapsed >= introRevealStart)) ||
					(phase.type === 'outro' && phase.elapsed >= SONG_PROGRESS_OUTRO_FADE)
				)) ||
				(!phase && !Number.isFinite(time))) {
				this.hideSongProgress();
				return;
			}
			const effectiveTime = phase?.type === 'intro' ? 0 : (phase?.type === 'outro' ? this.audioDuration : time);
			const entryClock = phase?.type === 'intro'
				? phase.elapsed - introRevealStart
				: (this._progressScrub || (this.isPaused && !(effectiveTime > 0) && effectiveTime >= 0))
					? 1
					: this.watchOption('intro')
						? Math.max(0, effectiveTime + WATCH_POST_INTRO_PRE_ROLL) + WATCH_HUD_REVEAL_LEAD
						: Math.max(0, effectiveTime + NATIVE_PRE_ROLL_SECONDS);
			const outroElapsed = phase?.type === 'outro' ? phase.elapsed : null;
			this._songProgressEntryClock = entryClock;
			this._songProgressOutroElapsed = outroElapsed;
			this.paintSongProgressEntry(entryClock, outroElapsed);

			const fraction = Math.max(0, Math.min(1, effectiveTime / this.audioDuration));
			const ticks = Math.round(fraction * 10000);
			const initial = this._songProgressTicks == null;
			const percent = Math.floor(fraction * 100);
			if (ticks !== this._songProgressTicks) {
				this._songProgressTicks = ticks;
				this._songProgressBar.style.transform = 'translateX(' + ((ticks - 10000) / 100) + '%)';
			}
			if (percent !== this._songProgressPct) {
				this._songProgressPct = percent;
				track.setAttribute('aria-valuenow', String(percent));
			}
			if (initial) {
				const tickAt = Number.isFinite(this.currentTick) ? this.currentTick : (phase?.type === 'intro' ? -1 : 0);
				this.updateSongProgressTheme(tickAt);
				track.style.display = 'block';
				this.layoutSongProgress();
			}
		}

		getSongProgressRailColors(tick) {
			// APK 2.8.0 NormalModeInLevelController.SetUiColor (VA 0x1803AD6B0): 顶部进度条按进入即切、退出收口再切的 UI 主题色更新（含 alpha）。
			const color = this.chart?.themes?.length ? this.getUiThemeColor(tick) : SONG_PROGRESS_THEME_FALLBACK;
			const r = Number.isFinite(color?.r) ? Math.round(color.r) : SONG_PROGRESS_THEME_FALLBACK.r;
			const g = Number.isFinite(color?.g) ? Math.round(color.g) : SONG_PROGRESS_THEME_FALLBACK.g;
			const b = Number.isFinite(color?.b) ? Math.round(color.b) : SONG_PROGRESS_THEME_FALLBACK.b;
			const a = Number.isFinite(color?.a) ? Math.max(0, Math.min(255, Math.round(color.a))) : 255;
			const key = ((((a & 255) << 24) | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255)) >>> 0);
			if (this._songProgressRailColors?.key === key) return this._songProgressRailColors;
			const a01 = a / 255;
			const tintW = 46 * a01;
			const pale = [r, g, b].map(value => Math.round((value * tintW + 255 * (255 - tintW)) / 255));
			return this._songProgressRailColors = {
				key,
				fill: a < 255 ? 'rgba(' + r + ',' + g + ',' + b + ',' + a01 + ')' : 'rgb(' + r + ',' + g + ',' + b + ')',
				track: 'rgb(' + pale.join(',') + ')'
			};
		}

		updateSongProgressTheme(tick) {
			const colors = this.getSongProgressRailColors(tick);
			if (this._songProgressThemeKey === colors.key) return;
			this._songProgressThemeKey = colors.key;
			if (this._songProgressBar) this._songProgressBar.style.backgroundColor = colors.fill;
			const groove = this._songProgressGroove || this._songProgressTrack;
			if (groove) groove.style.backgroundColor = colors.track;
		}

		getWatchOutroNoteEnds() {
			const chart = this.chart;
			const { base } = this.parseDiff(this.normalDiffs?.[this.currentDiffIndex]);
			const cached = this._watchOutroNoteEnds;
			if (cached?.chart === chart && cached?.lines === chart?.lines && cached?.base === base) return cached;
			const profile = watchHoldJudgeProfile(chart || {}, base);
			let lastTick = -Infinity, shortHoldThreshold = -Infinity;
			for (const line of chart?.lines || []) {
				for (const note of line?.notes || []) {
					if (!isPlayableNoteType(note?.type) || !Number.isFinite(note.time)) continue;
					const tail = note.type === 2 ? note.otherInformations?.[0] : null;
					lastTick = Math.max(lastTick, note.time, Number.isFinite(tail) ? tail : -Infinity);
					if (!Number.isFinite(tail)) continue;
					shortHoldThreshold = Math.max(shortHoldThreshold, watchShortHoldThreshold(chart, profile, note.time, tail));
				}
			}
			const chartDelay = getChartDelaySeconds(chart);
			const shortHoldEnd = Number.isFinite(shortHoldThreshold) ? firstWatchTimePastJudgeThreshold(shortHoldThreshold) + chartDelay : -Infinity;
			const authoredEnd = Number.isFinite(lastTick) ? tickToSeconds(lastTick, chart.bpmShifts, chart.bPM) + chartDelay : 0;
			return this._watchOutroNoteEnds = { chart, lines: chart?.lines, base, shortHoldEnd, notesEnd: Math.max(authoredEnd, shortHoldEnd) };
		}

		getExportWatchOutroTiming(duration) {
			return { audioGate: watchOutroAudioGate(duration), notesEnd: this.getWatchOutroNoteEnds().notesEnd };
		}

		getExportWatchDurations() {
			return {
				intro: WATCH_INTRO,
				outro: WATCH_OUTRO,
				preRoll: NATIVE_PRE_ROLL_SECONDS,
				introReveal: WATCH_INTRO_REVEAL,
				introSlide: WATCH_INTRO_SLIDE
			};
		}

		async createExportWatchPainter(ctx, width, height, options = {}) {
			const scope = this.container;
			const doc = scope.ownerDocument || document;
			const chart = this.chart;
			const key = this.getEffectiveWatchCreditKey() || watchChartCreditKey(this.normalDiffs?.[this.currentDiffIndex]);
			const signal = options.signal;
			const platform = options.pcMode ? 'pc' : 'pe';
			const metaOpts = { root: this._watchMetadataRoot, platform };
			const local = readWatchMetadata(scope, metaOpts);
			const select = value => value.title === local.title;
			const byPlat = this._watchMetadataByPlatform?.[platform];
			const cached = byPlat && select(byPlat) ? byPlat : local;
			const hasMetadata = cached.coverUrl && (cached.artist || options.artist === '') &&
				cached.illustrator && (!key || cached.chartDesigners?.[key]);
			const metadata = hasMetadata ? Promise.resolve(cached) :
				waitForExportWatchData(loadWatchMetadata(scope, metaOpts), cached, signal, 4500);
			const circleRequest = signal?.aborted ? null : waitForExportWatchData(getWatchCircleSource(doc).ready, null, signal, 3200);
			const assets = [circleRequest,
				loadExportWatchImage(doc, WATCH_AUTOGRAPH_URL, signal),
				metadata.then(meta => loadExportWatchImage(doc, meta.coverUrl, signal, true))];
			const [meta, [circle, autograph, cover]] = await Promise.all([metadata, Promise.all(assets)]);
			if (signal?.aborted) throw new Error('Export cancelled');
			const display = {
				...meta, title: meta.title || this.songName,
				artist: typeof options.artist === 'string' ? options.artist : meta.artist,
				designer: meta.chartDesigners?.[key]
			};
			return createExportWatchCanvas(doc, ctx, width, height, display, { circle, cover, autograph }, {
				...options,
				getAccent: tick => this.chart === chart && chart?.themes?.length ? (tick === 0 ? this.getStaticSongThemeColor() : this.getDynamicUiThemeColor(tick)) : undefined
			});
		}

		createExportSongProgressPainter(ctx, width, height, options = {}) {
			const isPc = options.pcMode !== undefined ? !!options.pcMode : !!this.pcMode;
			const hasIntro = !!options.hasIntro;
			const { x, y, width: w, height: h, rim, unit } = getSongProgressRailGeometry(width, height, isPc);
			const pad = Math.ceil(Math.max(rim, unit * 8)) + 2;
			const stripX = Math.floor(x) - pad, stripY = Math.floor(y) - pad;
			let strip, stripCtx;
			const draw = (target, px, py, progress) => {
				const colors = this.getSongProgressRailColors(this.currentTick || 0);
				target.save();
				try {
					target.globalAlpha = 1;
					target.globalCompositeOperation = 'source-over';
					target.save();
					target.shadowColor = 'rgba(0, 0, 0, .14)';
					target.shadowOffsetX = 0;
					target.shadowOffsetY = Math.max(0.5, unit * 1.2);
					target.shadowBlur = Math.max(1.5, unit * 4.5);
					songProgressPill(target, px, py, w, h);
					target.fillStyle = '#fff';
					target.fill();
					target.restore();
					const ix = px + rim, iy = py + rim, iw = w - 2 * rim, ih = h - 2 * rim;
					songProgressPill(target, ix, iy, iw, ih);
					target.fillStyle = colors.track;
					target.fill();
					if (progress > 0 && iw > 0 && ih > 0) {
						target.clip();
						songProgressPill(target, ix - (1 - progress) * iw, iy, iw, ih);
						target.fillStyle = colors.fill;
						target.fill();
					}
				} finally {
					target.restore();
				}
			};
			return (fraction, songTime, outroElapsed = null, introElapsed = null) => {
				const entryClock = Number.isFinite(introElapsed)
					? Math.max(0, introElapsed - (WATCH_INTRO - WATCH_HUD_REVEAL_LEAD))
					: hasIntro
						? Math.max(0, (Number.isFinite(songTime) ? songTime : 0) + WATCH_POST_INTRO_PRE_ROLL) + WATCH_HUD_REVEAL_LEAD
						: Math.max(0, (Number.isFinite(songTime) ? songTime : 0) + NATIVE_PRE_ROLL_SECONDS);
				const { alpha, offset } = songProgressEntry(entryClock, false, outroElapsed);
				if (alpha <= 0) return;
				const progress = Math.max(0, Math.min(1, fraction));
				const dy = offset * unit;
				ctx.save();
				try {
					ctx.setTransform(1, 0, 0, 1, 0, 0);
					if (alpha < 1) {
						if (!strip) {
							const sw = Math.ceil(x + w) + pad - stripX;
							const sh = Math.ceil(y + h) + pad - stripY;
							if (typeof OffscreenCanvas !== 'undefined') strip = new OffscreenCanvas(sw, sh);
							else {
								strip = document.createElement('canvas');
								strip.width = sw;
								strip.height = sh;
							}
							stripCtx = strip.getContext('2d');
						}
						stripCtx.clearRect(0, 0, strip.width, strip.height);
						draw(stripCtx, x - stripX, y - stripY, progress);
						ctx.globalAlpha = alpha;
						ctx.globalCompositeOperation = 'source-over';
						ctx.drawImage(strip, stripX, stripY + dy);
					} else draw(ctx, x, y + dy, progress);
				} finally {
					ctx.restore();
				}
			};
		}

		bindControlPopups() {
			const names = ['mixer', 'drawer'];
			this._controlPopups = names.flatMap(name => {
				const group = this.container.querySelector('.rizplayer-' + name + '-group');
				const button = group?.querySelector('.rizplayer-' + name + '-btn');
				const panel = group?.querySelector('.rizplayer-' + name + '-panel');
				if (!button || !panel) return [];
				if (!panel.id) {
					let id;
					do {
						id = 'rizplayer-controls-popup-' + (++controlPopupSequence);
					} while (document.getElementById?.(id));
					panel.id = id;
				}
				button.setAttribute('aria-controls', panel.id);
				return [{ name, group, button, panel }];
			});
			if (!this._controlPopups.length) return;
			const initial = this._controlPopups.find(popup => popup.group.classList.contains('open')) || null;
			for (const popup of this._controlPopups) {
				popup.button.addEventListener('click', () => {
					if (this.isLocked) return;
					this.setControlPopup(this._openControlPopup === popup ? null : popup,
						{ focus: popup.button });
				});
			}
			document.addEventListener('click', event => {
				const popup = this._openControlPopup;
				if (popup && !popup.group.contains(event.target)) this.setControlPopup(null);
			});
			this.setControlPopup(initial);
		}

		setControlPopup(next, { focus = null, immediate = false } = {}) {
			const popups = this._controlPopups;
			if (!popups?.length || (next && this.isLocked)) return;
			const previous = this._openControlPopup;
			this._openControlPopup = next;
			const active = document.activeElement;
			if (previous && previous !== next && previous.panel.contains(active)) {
				// 切换到按钮时把焦点留在该按钮；点外部不抢外部控件的焦点。
				if (focus && !focus.disabled) focus.focus({ preventScroll: true });
				else active?.blur?.();
			}
			// 先关闭旧面板再打开新面板。切换时立即隐藏旧外框，
			// 不让 CSS visibility 的收起动画短暂覆盖新面板。
			for (const popup of popups) {
				if (popup === next) continue;
				popup.group.classList.remove('open');
				popup.button.setAttribute('aria-expanded', 'false');
				popup.panel.inert = true;
				popup.panel.setAttribute('aria-hidden', 'true');
				if (next || immediate) popup.panel.hidden = true;
			}
			if (previous?.name === 'drawer' && previous !== next) {
				this.clearCustomSettingsLayout();
				previous.panel.classList.remove('rizplayer-drawer-sheet', 'riz-watch-drawer-compact', 'riz-watch-drawer-below');
				this._drawerBackdrop?.classList.remove('open');
				this.container.classList.remove('rizplayer-drawer-sheet-open');
			}
			if (next) {
				next.panel.hidden = false;
				next.panel.inert = false;
				next.panel.removeAttribute('aria-hidden');
				next.button.setAttribute('aria-expanded', 'true');
				next.group.classList.add('open');
				if (next.name === 'drawer') this.layoutWatchSettings();
			}
			if (previous !== next && (previous || next)) this.showControls();
		}

		bindControlsFocusRetention() {
			const wrapper = this.container.querySelector('.rizplayer-controls-wrapper');
			if (!wrapper) return;
			this._controlsWrapper = wrapper;
			this._controlsKeyboardFocus = () => !this._controlsPointerFocus && wrapper.contains(document.activeElement);
			wrapper.addEventListener('pointerdown', () => {
				this._controlsPointerFocus = true;
				this.showControls();
			}, { capture: true, passive: true });
			wrapper.addEventListener('keydown', () => {
				this._controlsPointerFocus = false;
				this.showControls();
			});
			wrapper.addEventListener('focusin', () => this.showControls());
			wrapper.addEventListener('focusout', event => {
				if (!wrapper.contains(event.relatedTarget)) {
					this._controlsPointerFocus = false;
					if (this.controlsVisible) this.showControls();
				}
			});
		}

		bindInlineControlsLayout() {
			const wrapper = this.container.querySelector('.rizplayer-controls-wrapper');
			// Wiki 的控制栏是播放器容器直属的覆盖层。
			// 分支站点若让控件处于正常文档流，不改其布局。
			if (!wrapper || wrapper.parentElement !== this.container || !this.timeDisplay) return;
			this._inlineControls = wrapper;
			this._inlineControlRow = wrapper.querySelector('.rizplayer-controls');
			this._inlineControlGroups = wrapper.querySelectorAll('.rizplayer-ctrl-left, .rizplayer-ctrl-right');
			this._toolbarDrawer = wrapper.querySelector('.rizplayer-drawer-group');
			this._toolbarDrawerButton = this._toolbarDrawer?.querySelector('.rizplayer-drawer-btn');
			this._toolbarPanel = this._toolbarDrawer?.querySelector('.rizplayer-drawer-panel');
			if (this._toolbarDrawerButton && this._toolbarPanel) {
				this._toolbarActions = [
					['.rizplayer-export-btn', '导出视频', true],
					['.rizplayer-restart-btn', '重新播放'],
					['.rizplayer-lock-btn', '锁定画面']
				].flatMap(([selector, label, inSettings]) => {
					const source = wrapper.querySelector(selector);
					return source ? [{ source, label, inSettings }] : [];
				});
				this._toolbarDrawerButton.addEventListener('click', () => {
					for (const action of this._toolbarActions) {
						if (action.proxy) action.proxy.disabled = !!action.source.disabled;
					}
				});
			}
			const queue = () => this.scheduleInlineControlsLayout();
			window.addEventListener('resize', queue);
			window.addEventListener('orientationchange', queue);
			window.visualViewport?.addEventListener('resize', queue);
			if (typeof ResizeObserver === 'function') {
				this._inlineControlObserver = new ResizeObserver(queue);
				this._inlineControlObserver.observe(this.container);
				if (this.stage) this._inlineControlObserver.observe(this.stage);
				this._inlineControlObserver.observe(wrapper);
				if (this._inlineControlRow) this._inlineControlObserver.observe(this._inlineControlRow);
			}
			queue();
		}

		scheduleInlineControlsLayout() {
			if (!this._inlineControls || this._inlineControlFrame != null) return;
			this._inlineControlFrame = requestAnimationFrame(() => {
				this._inlineControlFrame = null;
				this.layoutInlineControls();
				this.layoutInlineUnlockButton();
				this.layoutSingleRowToolbar();
			});
		}

		layoutInlineUnlockButton() {
			const button = this._unlockButton;
			if (!button) return;
			const property = '--rizplayer-inline-unlock-shift';
			const anchor = this.isLocked && !this.isOwnedFullscreen() ? button.offsetParent : null;
			let shift = 0;
			if (anchor && anchor !== this.container && this.container.contains(anchor)) {
				const bottom = el => el.getBoundingClientRect().bottom -
					(Number.parseFloat(window.getComputedStyle(el).getPropertyValue('border-bottom-width')) || 0);
				// 窄屏比例栏会占用表格行高度；舞台底边可能比播放器的裁切边还低。
				shift = Math.max(0, bottom(anchor) - bottom(this.container));
			}
			const value = Number.isFinite(shift) && shift > 0.5 ? Math.ceil(shift) + 'px' : '';
			if (button.style.getPropertyValue(property) !== value) {
				if (value) button.style.setProperty(property, value);
				else button.style.removeProperty(property);
			}
		}

		layoutInlineControls() {
			const wrapper = this._inlineControls;
			const { width } = this.container.getBoundingClientRect();
			if (!(width > 0) || width > 400 || this.isOwnedFullscreen()) {
				this.restoreSavedStyles(this._inlineControlStyles);
				this._inlineControlStyles = null;
				return;
			}
			const save = this._inlineControlStyles ||= new Map();
			const css = window.getComputedStyle(wrapper);
			if (css.getPropertyValue('position') !== 'absolute' ||
				wrapper.offsetParent !== this.container || !this.stage) return;
			const stage = this.stage.getBoundingClientRect(), current = wrapper.getBoundingClientRect();
			const edge = this.container.getBoundingClientRect().bottom -
				(Number.parseFloat(window.getComputedStyle(this.container).getPropertyValue('border-bottom-width')) || 0);
			const marginBottom = Number.parseFloat(css.getPropertyValue('margin-bottom')) || 0;
			if (stage.height > 0 && current.height > 0 && Math.abs(stage.bottom - current.bottom) > 1) {
				const bottom = Math.max(0, edge - stage.bottom - marginBottom);
				// 以舞台或卡片底边为准，不用居中的 9:16 画布边缘或另一个视口。
				// 保留原横向偏移。
				this.setSavedStyles(save, wrapper, { top: 'auto', bottom: bottom + 'px' });
			}
		}

		layoutSingleRowToolbar() {
			const row = this._inlineControlRow, wrapper = this._inlineControls;
			if (!row || !/flex/.test(window.getComputedStyle(row).getPropertyValue('display'))) return;
			const available = wrapper.clientWidth;
			if (!available) return; // 折叠或隐藏时不测量，等播放器显示后再量。
			const viewWidth = window.visualViewport?.width || window.innerWidth || available;
			const hideToolbarExport = this.isCoarseInputDevice() || viewWidth <= 600 || available <= 600;
			this.container.classList.toggle('rizplayer-mobile-export-in-drawer', hideToolbarExport);

			const full = this.isOwnedFullscreen();
			const key = [available, row.clientWidth, full, this.isLocked, hideToolbarExport].join(':');
			if (key === this._toolbarFitKey) return;
			this._toolbarFitKey = key;

			const focusedProxy = (this._toolbarActions || []).find(action => action.proxy === document.activeElement)?.proxy;
			this.resetToolbarActions({ keepFocus: true });

			// 按控件分组测量，不依赖每秒抖动的时间文本宽度触发反复吞吐。
			const children = [...row.children];
			const measureNeeded = (gapVal) => {
				let total = 0, count = 0;
				for (const el of children) {
					const width = el.offsetWidth;
					if (!width) continue;
					const css = window.getComputedStyle(el);
					total += width + (parseFloat(css.getPropertyValue('margin-left')) || 0)
						+ (parseFloat(css.getPropertyValue('margin-right')) || 0);
					count++;
				}
				const css = window.getComputedStyle(row);
				return total + gapVal * Math.max(0, count - 1)
					+ (parseFloat(css.getPropertyValue('padding-left')) || 0)
					+ (parseFloat(css.getPropertyValue('padding-right')) || 0);
			};

			if (!hideToolbarExport && available > 600 && measureNeeded(2) <= row.clientWidth) {
				this.restoreSavedStyles(this._toolbarStyles);
				this._toolbarStyles = null;
				return;
			}

			const save = this._toolbarStyles ||= new Map();
			const padding = side => full ? 'max(6px, env(safe-area-inset-' + side + ', 0px))' : '6px';
			this.setSavedStyles(save, wrapper, { 'padding-left': padding('left'), 'padding-right': padding('right') });
			this.setSavedStyles(save, this.timeDisplay, {
				'white-space': 'nowrap', 'flex-shrink': '0', 'font-variant-numeric': 'tabular-nums'
			});
			this.setSavedStyles(save, row, { 'flex-wrap': 'nowrap' });
			for (const group of this._inlineControlGroups) {
				if (/flex/.test(window.getComputedStyle(group).getPropertyValue('display'))) {
					this.setSavedStyles(save, group, {
						'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto',
						'flex-wrap': 'nowrap', width: 'max-content', 'min-width': '0'
					});
				}
			}

			let gap = 3;
			const setGap = value => {
				gap = value;
				this.setSavedStyles(save, row, { 'column-gap': gap + 'px' });
				for (const group of this._inlineControlGroups) {
					if (/flex/.test(window.getComputedStyle(group).getPropertyValue('display'))) {
						this.setSavedStyles(save, group, { 'column-gap': gap + 'px' });
					}
				}
			};
			setGap(3);
			const needed = () => measureNeeded(gap);
			if (needed() > row.clientWidth) setGap(1);
			for (const action of this._toolbarActions || []) {
				if (needed() <= row.clientWidth) break;
				if (!action.source.offsetWidth) continue;
				this.moveToolbarAction(action);
			}
			if (focusedProxy && document.activeElement !== focusedProxy && !focusedProxy.hidden) {
				focusedProxy.focus({ preventScroll: true });
			} else if (focusedProxy?.hidden) {
				this._toolbarDrawerButton?.focus({ preventScroll: true });
			}
		}

		resetToolbarActions({ keepFocus = false } = {}) {
			this.restoreSavedStyles(this._toolbarActionStyles);
			this._toolbarActionStyles = null;
			for (const action of this._toolbarActions || []) {
				if (!action.proxy) continue;
				if (!keepFocus && document.activeElement === action.proxy) this._toolbarDrawerButton?.focus({ preventScroll: true });
				action.proxy.hidden = true;
				action.proxy.style.setProperty('display', 'none', 'important');
			}
		}

		moveToolbarAction(action) {
			// 导出已在两态共用的设置菜单里，窄屏不再插入第二个导出项。
			if (action.inSettings && this._settingsExport) {
				this.setSavedStyles(this._toolbarActionStyles ||= new Map(), action.source, { display: 'none' });
				return;
			}
			if (!action.proxy) {
				const button = document.createElement('button');
				button.type = 'button';
				button.className = 'rizplayer-drawer-overflow-action';
				button.textContent = action.label;
				button.style.cssText = 'box-sizing:border-box;width:100%;min-height:36px;margin:3px 0;' +
					'padding:5px 8px;border:1px solid currentColor;border-radius:5px;' +
					'background:transparent;color:inherit;font:inherit;white-space:nowrap;cursor:pointer';
				button.addEventListener('click', event => {
					event.stopPropagation();
					if (action.source.disabled) {
						button.disabled = true;
						return;
					}
					this.setControlPopup(null, { focus: this._toolbarDrawerButton });
					action.source.click();
				});
				this._toolbarPanel.appendChild(button);
				action.proxy = button;
			}
			this.setSavedStyles(this._toolbarActionStyles ||= new Map(), action.source, { display: 'none' });
			action.proxy.hidden = false;
			action.proxy.disabled = !!action.source.disabled;
			action.proxy.style.removeProperty('display');
		}

		setFullscreenStyles(element, overrides) {
			this.setSavedStyles(this._nativeFullscreenInlineStyle ||= new Map(), element, overrides);
		}

		setSavedStyles(originals, element, overrides) {
			const style = element.style;
			let properties = originals.get(element);
			if (!properties) originals.set(element, properties = new Map());
			for (const [name, value] of Object.entries(overrides)) {
				const oldValue = style.getPropertyValue(name), oldPriority = style.getPropertyPriority(name);
				if (!properties.has(name)) properties.set(name, [oldValue, oldPriority]);
				if (oldValue !== value || oldPriority !== 'important') style.setProperty(name, value, 'important');
			}
		}

		clearNativeFullscreenCanvas() {
			if (this._fullscreenResizeFrame != null) cancelAnimationFrame(this._fullscreenResizeFrame);
			if (this._fullscreenFollowupFrame != null) cancelAnimationFrame(this._fullscreenFollowupFrame);
			if (this._fullscreenSettleTimer != null) window.clearTimeout(this._fullscreenSettleTimer);
			this._fullscreenResizeFrame = this._fullscreenFollowupFrame = this._fullscreenSettleTimer = null;
			this._fullscreenObserver?.disconnect();
			this._fullscreenObserver = null;
			this._fillLayout = null;
			this.clearMobileFillViewport();
			nativeFullscreenAspect.delete(this.canvas);
			if (this.gameCanvas) nativeFullscreenAspect.delete(this.gameCanvas);
			this.restoreSavedStyles(this._nativeFullscreenInlineStyle);
			this._nativeFullscreenInlineStyle = null;
		}

		restoreSavedStyles(originals) {
			for (const [element, properties] of originals || []) {
				for (const [name, [value, priority]] of properties) {
					if (value) element.style.setProperty(name, value, priority);
					else element.style.removeProperty(name);
				}
			}
		}

		getFullscreenContentBox(element) {
			const { width, height, left: x = 0, top: y = 0 } = element.getBoundingClientRect();
			const css = window.getComputedStyle(element);
			const px = name => Number.parseFloat(css.getPropertyValue(name)) || 0;
			const padding = ['top', 'right', 'bottom', 'left'].map(side => px('padding-' + side));
			const border = ['top', 'right', 'bottom', 'left'].map(side => px('border-' + side + '-width'));
			const [top, right, bottom, left] = padding;
			return {
				width: width - left - right - border[1] - border[3],
				height: height - top - bottom - border[0] - border[2],
				top, right, bottom, left,
				x: x + left + border[3], y: y + top + border[0],
				paddingX: x + border[3], paddingY: y + border[0],
				rect: { x, y, width, height }
			};
		}

		isDesktopInlineFill() {
			return !this.isOwnedFullscreen() && !this.isCoarseInputDevice() &&
				!!window.matchMedia?.('(pointer: fine) and (hover: hover)')?.matches;
		}

		isMobileFillFullscreen() {
			return this.ratio === 'auto' && this.isOwnedFullscreen() && this.isCoarseInputDevice();
		}

		getMobileFillViewport(host) {
			if (!this.isMobileFillFullscreen()) return null;
			const view = window.visualViewport, focus = document.activeElement;
			// 双指缩放、输入法和过渡中的无效数据不参与布局。
			// 若全屏容器原本已滞后，则保留最近一次可信的可见区域，避免退回旧方向。
			const editing = focus?.isContentEditable || focus?.tagName === 'TEXTAREA' ||
				(focus?.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/i.test(focus.type)) ||
				window.navigator?.virtualKeyboard?.boundingRect?.height > 0;
			const { width: vw, height: vh, offsetLeft, offsetTop, scale } = view || {};
			const trusted = !editing && [vw, vh, offsetLeft, offsetTop, scale].every(Number.isFinite) &&
				Math.abs(scale - 1) <= .01 && vw >= 160 && vh >= 160 && offsetLeft >= -1 && offsetTop >= -1;
			const rect = trusted ? { width: vw, height: vh, x: offsetLeft, y: offsetTop } : this._mobileFillViewportRect;
			if (!rect) return null;
			const { width, height, x, y } = rect, old = host.rect;
			const dx = x - old.x, dy = y - old.y, dw = width - old.width, dh = height - old.height;
			if ([dx, dy, dx + dw, dy + dh].every(delta => Math.abs(delta) <= 1)) return null;
			const box = { ...host, x: host.x + dx, y: host.y + dy, width: host.width + dw, height: host.height + dh,
				left: host.left + dx, top: host.top + dy };
			if (!(box.width > 0 && box.height > 0)) return null;
			this._mobileFillViewportRect = rect;
			return { box, extendsHost: dx < -1 || dy < -1 || dx + dw > 1 || dy + dh > 1 };
		}

		clearMobileFillViewport() {
			this._mobileFillViewportRect = null;
			this.restoreSavedStyles(this._mobileFillOverflowStyles);
			this._mobileFillOverflowStyles = null;
			this.clearMobileFillControls();
		}

		clearMobileFillControls() {
			if (!this._mobileFillControlStyles) return;
			this.restoreSavedStyles(this._mobileFillControlStyles);
			this._mobileFillControlStyles = null;
			this.scheduleInlineControlsLayout();
		}

		positionMobileFillChrome(host, viewport) {
			if (!viewport) {
				this.clearMobileFillViewport();
				return;
			}
			if (viewport.extendsHost) {
				// 旋转时新可见区域可能比尚未更新的全屏容器宽/高。
				// 仅解除播放器容器的裁剪，不更改全屏容器尺寸或页面布局。
				this.setSavedStyles(this._mobileFillOverflowStyles ||= new Map(), this.container,
					{ 'overflow-x': 'visible', 'overflow-y': 'visible' });
			} else if (this._mobileFillOverflowStyles) {
				this.restoreSavedStyles(this._mobileFillOverflowStyles);
				this._mobileFillOverflowStyles = null;
			}
			const wrapper = this._inlineControls;
			const css = wrapper && window.getComputedStyle(wrapper);
			if (!css || wrapper.offsetParent !== this.container || css.getPropertyValue('position') !== 'absolute') {
				this.clearMobileFillControls();
				return;
			}
			const px = name => Number.parseFloat(css.getPropertyValue(name)) || 0;
			const { box } = viewport, left = box.x - host.paddingX - px('margin-left');
			const right = host.x + host.width + host.right - box.x - box.width - px('margin-right');
			const bottom = host.y + host.height + host.bottom - box.y - box.height - px('margin-bottom');
			const scrollX = Number(this.container.scrollLeft) || 0;
			const scrollY = Number(this.container.scrollTop) || 0;
			this.setSavedStyles(this._mobileFillControlStyles ||= new Map(), wrapper, {
				top: 'auto', bottom: bottom - scrollY + 'px', left: left + scrollX + 'px', right: right - scrollX + 'px',
				width: 'auto'
			});
			this.scheduleInlineControlsLayout();
		}

		sizeNativeFullscreenCanvas(pixelRatio, customAspect = 0) {
			const host = this.getFullscreenContentBox(this.container);
			const viewport = !this._webFullscreen && !customAspect && this.getMobileFillViewport(host);
			this.positionMobileFillChrome(host, viewport);
			const fill = viewport?.box || host;
			if (!(fill.width > 0 && fill.height > 0)) return false;
			const stage = this.stage?.style && this.stage.getBoundingClientRect ? this.stage : this.container;
			const independentBox = {
				position: 'absolute', 'margin-top': '0', 'margin-right': '0', 'margin-bottom': '0', 'margin-left': '0',
				'transition-property': 'none', transform: 'none',
				translate: 'none', rotate: 'none', scale: 'none',
				'min-width': '0', 'min-height': '0', 'max-width': 'none', 'max-height': 'none',
				'aspect-ratio': 'auto', 'box-sizing': 'border-box'
			};
			if (stage !== this.container) {
				// 让舞台脱离按内容收缩并居中的 flex/grid 布局，
				// 避免浏览器界面重现时，旧竖屏框被再次挪动。
				this.setFullscreenStyles(stage, independentBox);
				// Wiki 表格单元格可能构成定位上下文。用其内边距框原点
				// 作坐标基准，不采用它的尺寸或对齐方式。
				const parent = stage.offsetParent || this.container;
				const anchor = parent === this.container ? host : this.getFullscreenContentBox(parent);
				const x = fill.x - anchor.paddingX + (Number(parent.scrollLeft) || 0);
				const y = fill.y - anchor.paddingY + (Number(parent.scrollTop) || 0);
				this.setFullscreenStyles(stage, {
					width: fill.width + 'px', height: fill.height + 'px',
					top: y + 'px', left: x + 'px', right: 'auto', bottom: 'auto'
				});
			}
			if (!this._fullscreenObserver && typeof ResizeObserver === 'function') {
				this._fullscreenObserver = new ResizeObserver(() => {
					if (this.ratio === 'auto' || this.ratio === 'custom') this.scheduleFullscreenLayout();
				});
				this._fullscreenObserver.observe(this.container);
				if (stage !== this.container) this._fullscreenObserver.observe(stage);
			}
			const box = stage === this.container ? fill : this.getFullscreenContentBox(stage);
			if (!(box.width > 0 && box.height > 0)) return false;
			let w = box.width, h = box.height, x = box.left, y = box.top;
			if (customAspect) {
				const [safeTop, safeRight, safeBottom, safeLeft] = this.readCustomSafeArea();
				const insetLeft = Math.max(0, host.paddingX + safeLeft - box.x);
				const insetTop = Math.max(0, host.paddingY + safeTop - box.y);
				const insetRight = Math.max(0, box.x + box.width - (host.x + host.width + host.right - safeRight));
				const insetBottom = Math.max(0, box.y + box.height - (host.y + host.height + host.bottom - safeBottom));
				const usableWidth = w - insetLeft - insetRight;
				const usableHeight = h - insetTop - insetBottom;
				if (!(usableWidth > 0 && usableHeight > 0)) return false;
				h = Math.min(usableHeight, usableWidth / customAspect);
				w = h * customAspect;
				x += insetLeft + (usableWidth - w) / 2;
				y += insetTop + (usableHeight - h) / 2;
			}
			this.setFullscreenStyles(this.canvas, {
				...independentBox, width: w + 'px', height: h + 'px',
				top: y + 'px', left: x + 'px', right: 'auto', bottom: 'auto',
				scale: 'none',
				...(customAspect ? {
					'padding-top': '0', 'padding-right': '0', 'padding-bottom': '0', 'padding-left': '0',
					'border-top-width': '0', 'border-right-width': '0', 'border-bottom-width': '0', 'border-left-width': '0'
				} : {})
			});

			// 按实测画布内容框确定谱面布局，不用 window.innerWidth，
			// 也不用取整后的后备像素。横竖屏只切换实际绘制方式；
			// 宽屏合成时仍保留 "auto" (填充) 选项。
			const { width, height } = this.getFullscreenContentBox(this.canvas);
			if (!(width > 0 && height > 0)) return false;
			const landscape = !customAspect && width > height;
			const old = this._fillLayout;
			if (old && old.width === width && old.height === height && old.pixelRatio === pixelRatio &&
				old.landscape === landscape && this.pcMode === landscape) return false;
			if (old && old.landscape !== landscape && this.isMobileFillFullscreen()) this._cancelStageContact?.();
			this._fillLayout = { width, height, pixelRatio, landscape };
			this.pcMode = landscape;
			if (landscape) {
				this.ensureGameCanvas();
				this.pinGameCanvasAspect(this.gameCanvas, width, height);
			} else if (this.gameCanvas) {
				nativeFullscreenAspect.delete(this.gameCanvas);
				pcCanvasGmScale.delete(this.gameCanvas);
			}
			nativeFullscreenAspect.set(this.canvas, width / height);
			this.resizePreview(width, height, pixelRatio);
			this.syncWatchDisplay();
			return true;
		}

		updateCanvasForFullscreen(isFullscreen) {
			if (isFullscreen && this._webFullscreen) this.sizeWebFullscreenHost();
			if (this.exportMode) { this._exportPreviewLayoutDeferred = true; return; }
			if (!isFullscreen) {
				this.setRatio(this.ratio);
				return;
			}
			this.scheduleSongProgressLayout();
			const pixelRatio = Math.min(this.maxRenderPixelRatio, Math.max(1, Number(window.devicePixelRatio) || 1));
			if (this.ratio === 'auto' || this.ratio === 'custom') {
				const aspect = this.ratio === 'custom' ? this._customDisplayRatio.aspect : 0;
				if (!this.sizeNativeFullscreenCanvas(pixelRatio, aspect)) return;
			} else {
				const [w, h] = this.pcMode ? [16, 9] : this.ratio.split(':').map(Number);
				const aspect = w / h;
				if (this.pcMode) this.ensureGameCanvas();
				const viewport = this._webFullscreen ? this.getFullscreenContentBox(this.container) : null;
				const height = Math.max(1, Math.min(viewport?.height ?? window.innerHeight,
					(viewport?.width ?? window.innerWidth) / aspect));
				this.resizePreview(height * aspect, height, pixelRatio);
			}

			if (this.chart && (this.isPaused || !this.isPlaying)) {
				this.render(this.pauseTime);
			}
		}

		/**
		 * 切换锁屏状态
		 */
		toggleLock() {
			this.setLockState(!this.isLocked);
		}

		setLockState(locked, automatic = false) {
			if (this.isLocked === locked) return;
			const coarse = this.isCoarseInputDevice();
			const focus = coarse || automatic ? null : document.activeElement;
			const unlockBtn = focus ? this.container.querySelector('.rizplayer-unlock-btn') : null;
			this.isLocked = locked;
			if (locked) {
				this.finishProgressScrub(this._progressScrub);
				this.setControlPopup(null, { immediate: true });
			}
			// 按锁定时的实际设备与全屏归属记录，不按日后接入鼠标或键盘重新判定。
			this._mobileFullscreenLock = locked && coarse && this.isOwnedFullscreen();
			this._cancelStageContact?.();
			this.scheduleInlineControlsLayout();

			// 更新界面
			this.container.classList.toggle('locked', this.isLocked);
			this.layoutInlineUnlockButton();
			if (this._controlsWrapper) this._controlsWrapper.inert = this.isLocked;
			this.updateLockedChartInput?.();
			this.syncPreviewCursor();
			if (this._watchPhase?.type === 'intro' || this._watchScrubVisual?.type === 'intro') this.paintWatchDisplay();

			const lockBtn = this.container.querySelector('.rizplayer-lock-btn');
			if (lockBtn) {
				lockBtn.classList.toggle('locked', this.isLocked);
			}

			// 短暂显示状态提示
			if (!automatic && this.lockIndicator) {
				const indicatorSpan = this.lockIndicator.querySelector('span');
				indicatorSpan.textContent = this.isLocked ? '已锁定' : '已解锁';

				this.lockIndicator.classList.add('show');
				setTimeout(() => {
					this.lockIndicator.classList.remove('show');
				}, 1500);
			}

			// 沿用按钮的原生 Tab、回车和空格行为，不新增解锁快捷键。
			if (this.isLocked) {
				const controls = this.container.querySelector('.rizplayer-controls-wrapper');
				if (unlockBtn && focus && controls?.contains(focus)) unlockBtn.focus({ preventScroll: true });
			} else {
				this.showControls();
				if (unlockBtn && focus === unlockBtn) {
					const target = lockBtn && !lockBtn.disabled && lockBtn.getClientRects().length
						? lockBtn : this._toolbarDrawerButton;
					target?.focus({ preventScroll: true });
				}
			}
		}

		/**
		 * 显示控制栏并重置自动收起的时限
		 */
		carryWatchControls() {
			// 自动切换沿用底栏的显隐和原有截止时间，不模拟一次用户输入。
			this.syncPreviewCursor();
			this.controlsVisible = !this.isLocked && this.container.classList.contains('show-controls');
			if (this._controlsWrapper) this._controlsWrapper.inert = !this.controlsVisible;
			if (!this.controlsVisible) this.clearControlsHideTimer();
		}

		showControls() {
			this.syncPreviewCursor();
			if (this.isLocked) return;
			this.controlsVisible = true;
			if (this._watchControlsAtEnd) this.container.classList.add('paused');
			if (this._controlsWrapper) this._controlsWrapper.inert = false;
			if (!this.container.classList.contains('show-controls')) {
				this.container.classList.add('show-controls');
			}
			if ((this.isPlaying || this._watchControlsAtEnd) && !this.isPaused &&
				!this._progressScrub && !this._openControlPopup && !this._controlsKeyboardFocus?.()) {
				// 鼠标移动只延长同一个截止时间，
				// 不为每次高频事件新建定时器。
				this._controlsHideAt = performance.now() + 3000;
				if (this.controlsHideTimeout == null) this.scheduleControlsHide(3000);
			} else {
				this.clearControlsHideTimer();
			}
		}

		scheduleControlsHide(delay) {
			this.controlsHideTimeout = setTimeout(() => {
				this.controlsHideTimeout = null;
				if (this.isLocked || (!this.isPlaying && !this._watchControlsAtEnd) ||
					this.isPaused || this._progressScrub || this._openControlPopup || this._controlsKeyboardFocus?.()) return;
				const remaining = this._controlsHideAt - performance.now();
				if (remaining > 0) this.scheduleControlsHide(remaining);
				else this.hideControls();
			}, delay);
		}

		clearControlsHideTimer() {
			if (this.controlsHideTimeout != null) clearTimeout(this.controlsHideTimeout);
			this.controlsHideTimeout = null;
		}

		/**
		 * 隐藏控制栏，不影响播放
		 */
		hideControls() {
			if (this.isLocked || this._progressScrub || this._openControlPopup || this._controlsKeyboardFocus?.()) return;
			this.clearControlsHideTimer();
			this.controlsVisible = false;
			if (this._watchControlsAtEnd) this.container.classList.remove('paused');
			if (this._controlsWrapper) this._controlsWrapper.inert = true;
			if (this.container.classList.contains('show-controls')) {
				this.container.classList.remove('show-controls');
			}
		}

		_enterBuffering() {
			if (this._isBuffering) return;
			this._isBuffering = true;
			if (this.bufferingDiv) this.bufferingDiv.style.display = 'flex';
		}

		_exitBuffering() {
			if (!this._isBuffering) return;
			this._isBuffering = false;
			if (this.bufferingDiv) this.bufferingDiv.style.display = 'none';
			if (this._bufferCheckTimer) {
				clearTimeout(this._bufferCheckTimer);
				this._bufferCheckTimer = null;
			}
		}

		_waitForBuffer() {
			// 每 500ms 检查一次，前方缓冲达到 2 秒后恢复播放。
			if (this._bufferCheckTimer) clearTimeout(this._bufferCheckTimer);
			this._bufferCheckTimer = setTimeout(() => {
				if (!this._isBuffering || !this.isPlaying || this.isPaused) return;
				if (!this.useHtml5Audio || !this.html5Audio) return;
				if (this.watchOption('loop') && this.html5Audio.ended &&
					this.completePreviewAudio(this._watchPlaybackTicket)) return;

				const cur = this.html5Audio.currentTime;
				const buf = this.html5Audio.buffered;
				let ahead = 0;
				for (let i = 0; i < buf.length; i++) {
					if (buf.start(i) <= cur && buf.end(i) > cur) {
						ahead = buf.end(i) - cur;
						break;
					}
				}
				// 缓冲达到 2 秒或接近曲末时恢复
				if (ahead >= 2 || cur >= this.audioDuration - 2) {
					this._exitBuffering();
					this.html5Audio.play().catch(() => {});
				} else {
					this._waitForBuffer();
				}
			}, 500);
		}

		getCurrentTime() {
			if (this._progressScrub) return this._progressScrub.time;
			if (this._watchPhase) return this._watchPhase.type === 'intro' ? (this._watchPhase.sceneTime ?? -NATIVE_PRE_ROLL_SECONDS) : this.audioDuration;
			if (this._watchFinished) return this.audioDuration;
			if (this.useHtml5Audio && this.html5Audio) {
				if (this._preRollActive) {
					return Math.min(0, this._preRollStartSongTime + Math.max(0, (performance.now() - this._preRollWallStart) / 1000) * this.playbackRate);
				}
				return this.html5Audio.currentTime;
			} else if (this.audioContext && this.isPlaying && !this.isPaused) {
				return Math.max(this.pauseTime, this.pauseTime + Math.max(0, this.audioContext.currentTime - this._startCtxTime - this.getAudioOutputLatencySeconds()) * this.playbackRate);
			}
			return this.pauseTime || 0;
		}

		updateSpeedUI() {
			const slider = this.container.querySelector('.rizplayer-speed-slider');
			if (slider) {
				slider.value = this.speed;
				const valSpan = slider.nextElementSibling;
				if (valSpan) valSpan.textContent = this.speed;
			}
		}

		setMasterVolume(vol, requireMediaVolume = false) {
			const value = Math.max(0, Math.min(1, vol));
			if (this.useHtml5Audio && this.html5Audio) {
				// 部分系统不允许原生媒体元素改音量，不把这种情况显示成已调节。
				try {
					const output = this._watchPhase?.nativeOutro ? value * watchOutroMusicGain(this._watchPhase.elapsed) : value;
					this.html5Audio.volume = output;
					if (requireMediaVolume && Math.abs(this.html5Audio.volume - output) > 0.005) return false;
				} catch (_) { if (requireMediaVolume) return false; }
			}
			this.masterVolume = value;
			if (this.masterGainNode) this.masterGainNode.gain.value = value;
			return true;
		}

		adjustMasterVolume(delta, requireMediaVolume = false) {
			const newVol = Math.max(0, Math.min(1, this.masterVolume + delta));
			if (!this.setMasterVolume(newVol, requireMediaVolume)) return false;
			// 更新混音器滑块界面
			const slider = this.container.querySelector('.rizplayer-master-vol');
			if (slider) {
				slider.value = Math.round(newVol * 100);
				const valSpan = slider.nextElementSibling;
				if (valSpan) valSpan.textContent = Math.round(newVol * 100);
			}
			return true;
		}

		setPlaybackRate(rate) {
			const oldRate = this.playbackRate;
			this.playbackRate = Math.max(0.25, Math.min(2, rate));
			// 先记录当前播放位置，变更倍速后仍可按正确的时间基准计算。
			if (!this._watchPhase && this.isPlaying && !this.isPaused) {
				if (this.useHtml5Audio && this.html5Audio && this._preRollActive) {
					const nowMs = performance.now();
					this._preRollStartSongTime = Math.min(0, this._preRollStartSongTime + Math.max(0, (nowMs - this._preRollWallStart) / 1000) * oldRate);
					this._preRollWallStart = nowMs;
					this.pauseTime = this._preRollStartSongTime;
				} else if (!this.useHtml5Audio && this.audioContext) {
					this.pauseTime = this.pauseTime + (this.audioContext.currentTime - this._startCtxTime) * oldRate;
					this._startCtxTime = this.audioContext.currentTime;
					if (this.pauseTime < 0 && this.audioBuffer) {
						if (this.audioSource) {
							try { this.audioSource.stop(); } catch (_) {}
							this.audioSource = null;
						}
						const source = this.audioSource = this.audioContext.createBufferSource();
						source.buffer = this.audioBuffer;
						source.playbackRate.value = this.playbackRate;
						source.connect(this.previewMusicOutput());
						source.start(this._startCtxTime + (-this.pauseTime) / this.playbackRate, 0);
						this.bindBufferEnd(source);
					}
				}
			}
			if (this.audioSource && this.audioSource.playbackRate) {
				this.audioSource.playbackRate.value = this.playbackRate;
			}
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.playbackRate = this.playbackRate;
			}
			if (!this._watchPhase && this.isPlaying && !this.isPaused) {
				const cur = (this.useHtml5Audio && this.html5Audio)
					? (this._preRollActive ? this._preRollStartSongTime : (Number(this.html5Audio.currentTime) || 0))
					: this.pauseTime;
				this.resetPreviewAudioHitSchedule(cur, true);
				this.pumpPreviewAudioHits(cur, Boolean(this.useHtml5Audio && this.html5Audio), this.getAudioOutputLatencySeconds());
			}
		}

		/**
		 * 显示导出对话框
		 */
		async showExportDialog(opener = null) {
			if (!window.RizPlayerExporter && typeof mw !== 'undefined' && mw.loader?.using) {
				try {
					await mw.loader.using('ext.rizplayer.exporter');
				} catch (err) {
					console.error('[RizPlayer] Failed to load exporter module:', err);
					alert('导出模块加载失败，请稍后重试');
					return;
				}
			}
			const custom = this.ratio === 'custom' ? this._customDisplayRatio : null;
			const supportsCustom = this.exporter
				? this.exporter.supportsCustomAspectRatio === true ||
					this.exporter.constructor?.supportsCustomAspectRatio === true
				: window.RizPlayerExporter?.supportsCustomAspectRatio === true;
			if (custom && !supportsCustom) {
				alert('当前导出模块尚未同步自定义比例，请切换到固定比例再导出。');
				return;
			}
			if (!this.chart) {
				// 详情页直接配置导出，加载谱面和音频但不启动预览。
				if (this.loadingController) return;
				await this.load({ startPreview: false });
				if (!this.chart) return;
			}

			// 与旧固定比例流程一致，加载完成后再初始化模块。
			const Exporter = window.RizPlayerExporter;
			if (!this.exporter && Exporter) {
				this.exporter = new Exporter(this);
			}

			if (this.exporter) {
				// 正在播放时先暂停
				if (this.isPlaying && !this.isPaused) {
					this.togglePause();
				}
				opener?.focus({ preventScroll: true });
				if (custom) {
					this.exporter.showExportDialog({
						customRatio: custom.label,
						getCustomFrame: resolution => getCustomExportFrame(custom, resolution)
					});
				} else {
					this.exporter.showExportDialog();
				}
			} else {
				alert('导出模块未加载，请检查浏览器控制台');
			}
		}
	}

	// ============================================================
	// 6. Canvas 对象
	// 管理画布移动和速度
	// ============================================================

	class CanvasObject {
		constructor(player, index, moveData = null) {
			this.player = player;
			this.index = index;

			// 查找该画布的移动数据
			this.moveData = moveData || player.chart.canvasMoves.find(m => m.index === index) || {
				xPositionKeyPoints: [],
				speedKeyPoints: []
			};

			this.xM = this.moveData.xPositionKeyPoints || [];
			this.sK = this.moveData.speedKeyPoints || [];
			this.speedTimes = new Float64Array(this.sK.length);
			let speedSorted = true;
			for (let i = 0; i < this.sK.length; i++) {
				this.speedTimes[i] = tickToSeconds(
					this.sK[i].time,
					this.player.chart.bpmShifts,
					this.player.chart.bPM
				);
				if (i > 0 && (nativeF32(this.sK[i].time) < nativeF32(this.sK[i - 1].time) || this.speedTimes[i] < this.speedTimes[i - 1])) {
					speedSorted = false;
				}
			}
			this._speedTimeSorted = speedSorted;

			// 重新计算速度关键帧的 floor 位置
			this.recalculateFloorPositions();

			this.x = 0;
			this.fp = 0;
		}

		recalculateFloorPositions() {
			if (this.sK.length === 0) return;

			// 优化：有预计算的 floorPosition 就直接使用 (与原版结构一致)
			// 谱面 JSON 已为速度关键帧给出 floorPosition。
			if (this.sK[0].floorPosition !== undefined) {
				for (let i = 0; i < this.sK.length; i++) {
					this.sK[i].fp = this.sK[i].floorPosition;
				}
				return;
			}

			// 回退：通过积分计算 (旧版行为)
			this.sK[0].fp = 0;
			for (let i = 1; i < this.sK.length; i++) {
				const prev = this.sK[i - 1];
				const curr = this.sK[i];

				const timeDiff = this.speedTimes[i] - this.speedTimes[i - 1];

				curr.fp = prev.fp + prev.value * timeDiff;
			}
		}

		speedToFP(timeSeconds) {
			const len = this.speedTimes.length;
			if (len === 0) return 0;
			if (!this._speedTimeSorted) {
				// 对齐官方 CanvasControl.GetInformations (VA 0x1803CE1D0)：乱序速度关键帧倒序扫描首个 time < t。
				let targetIndex = 0;
				for (let i = len - 1; i >= 0; i--) {
					if (this.speedTimes[i] < timeSeconds) {
						targetIndex = i;
						break;
					}
				}
				const current = this.sK[targetIndex];
				return current.fp + (timeSeconds - this.speedTimes[targetIndex]) * current.value;
			}
			const hint = this._speedCursor | 0;
			if (hint >= 0 && hint < len && (hint === 0 || this.speedTimes[hint] < timeSeconds)) {
				if (hint + 1 >= len || this.speedTimes[hint + 1] >= timeSeconds) {
					const cur = this.sK[hint];
					return cur.fp + (timeSeconds - this.speedTimes[hint]) * cur.value;
				}
				if (hint + 2 >= len || this.speedTimes[hint + 2] >= timeSeconds) {
					this._speedCursor = hint + 1;
					const cur = this.sK[hint + 1];
					return cur.fp + (timeSeconds - this.speedTimes[hint + 1]) * cur.value;
				}
			}
			let lo = 0, hi = len;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (this.speedTimes[mid] < timeSeconds) lo = mid + 1;
				else hi = mid;
			}
			const targetIndex = Math.max(0, lo - 1);
			this._speedCursor = targetIndex;
			const current = this.sK[targetIndex];
			const currentTime = this.speedTimes[targetIndex];
			const timeDelta = timeSeconds - currentTime;

			return current.fp + timeDelta * current.value;
		}

		nativeJudgedLineFloorAt(tick) {
			if (!this.sK.length) return 0;
			const f = nativeF32, t = f(tick);
			let targetIdx = 0;
			if (!this._speedTimeSorted) {
				for (let i = this.sK.length - 1; i >= 0; i--) {
					if (f(this.sK[i].time) < t) { targetIdx = i; break; }
				}
			} else {
				let lo = 0, hi = this.sK.length;
				while (lo < hi) {
					const i = (lo + hi) >>> 1;
					if (f(this.sK[i].time) < t) lo = i + 1;
					else hi = i;
				}
				targetIdx = Math.max(0, lo - 1);
			}
			const key = this.sK[targetIdx], start = f(key.time);
			const { bpmShifts, bPM } = this.player.chart;
			const bpm = f(bPM);
			let elapsed;
			if (bpmShifts.length === 0) {
				elapsed = (t - start) * 60 / bpm;
			} else {
				// 原版先用双精度计算两个时刻，再转为单精度时间差。
				let first = 0;
				while (first + 1 < bpmShifts.length && f(bpmShifts[first + 1].time) <= start) ++first;
				let last = first;
				while (last + 1 < bpmShifts.length && f(bpmShifts[last + 1].time) <= t) ++last;
				const from = bpmShifts[first], to = bpmShifts[last];
				const startSeconds = (start - f(from.time)) / f(from.value) / bpm * 60 + f(from.floorPosition);
				const endSeconds = (t - f(to.time)) / f(to.value) * 60 / bpm + f(to.floorPosition);
				elapsed = endSeconds - startSeconds;
			}
			return f(f(key.fp) + f(f(elapsed) * f(key.value)));
		}

		nativePlacementFloorAt(tick) {
			if (!this.sK.length) return 0;
			// SetNotes 的门限用原版单精度 floor；同一时刻仍取前一个速度点。
			const f = nativeF32;
			const t = f(tick);
			let targetIdx = 0;
			if (!this._speedTimeSorted) {
				for (let i = this.sK.length - 1; i >= 0; i--) {
					if (f(this.sK[i].time) < t) { targetIdx = i; break; }
				}
			} else {
				let lo = 0, hi = this.sK.length;
				while (lo < hi) {
					const i = (lo + hi) >>> 1;
					if (f(this.sK[i].time) < t) lo = i + 1;
					else hi = i;
				}
				targetIdx = Math.max(0, lo - 1);
			}
			const key = this.sK[targetIdx], keyTick = f(key.time);
			const { bpmShifts, bPM } = this.player.chart;
			const elapsed = bpmShifts.length <= 1
				? (t - keyTick) * (60 / (f(bPM) * (bpmShifts.length ? f(bpmShifts[0].value) : 1)))
				: tickToSeconds(t, bpmShifts, bPM) - tickToSeconds(keyTick, bpmShifts, bPM);
			return f(f(key.fp) + f(f(elapsed) * f(key.value)));
		}

		update(tick, timeSeconds, scale, camX) {
			const cvs = this.player.canvas;

			// 计算 x 坐标
			const xValue = findValue(tick, this.xM, 0);
			this.nativeCurveX = nativeF32(nativeF32(xValue) * GAME_SCENE_WIDTH);
			this.x = (xValue - camX) * scale * getPlayfieldWidth(cvs);

			// 计算 floor 位置
			this.fp = this.speedToFP(timeSeconds);
		}
	}

	// ============================================================
	// 7. 判定线对象
	// 绘制带缓动曲线的判定线
	// ============================================================

	const DEFAULT_JUDGED_LINE_COLOR = { r: 200, g: 200, b: 200, a: 255 };

	function sameJudgedLineColor(a, b) {
		// 对 8 位 RGBA，原版归一化色差阈值只允许四个通道完全相同。
		return Number.isInteger(a?.r) && a.r >= 0 && a.r <= 255 && a.r === b?.r
			&& Number.isInteger(a.g) && a.g >= 0 && a.g <= 255 && a.g === b.g
			&& Number.isInteger(a.b) && a.b >= 0 && a.b <= 255 && a.b === b.b
			&& Number.isInteger(a.a) && a.a >= 0 && a.a <= 255 && a.a === b.a;
	}

	// A transparent LineRenderer uses a continuous strip, not overlapping
	// round strokes. Consistent subpath winding blends each renderer once.
	function appendJudgedLineQuad(ctx, ax, ay, anx, any, bx, by, bnx, bny) {
		const x0 = ax + anx, y0 = ay + any, x1 = bx + bnx, y1 = by + bny;
		const x2 = bx - bnx, y2 = by - bny, x3 = ax - anx, y3 = ay - any;
		const q = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
		const r = (x2 - x0) * (y3 - y0) - (y2 - y0) * (x3 - x0);
		if (q <= 0 && r <= 0) {
			ctx.moveTo(x0, y0);
			ctx.lineTo(x1, y1);
			ctx.lineTo(x2, y2);
			ctx.lineTo(x3, y3);
			ctx.closePath();
		} else {
			// A subpixel reversal can fold one triangle of the strip.
			// Keep both faces rather than letting opposite winding erase one.
			ctx.moveTo(x0, y0);
			ctx.lineTo(q > 0 ? x2 : x1, q > 0 ? y2 : y1);
			ctx.lineTo(q > 0 ? x1 : x2, q > 0 ? y1 : y2);
			ctx.closePath();
			ctx.moveTo(x0, y0);
			ctx.lineTo(r > 0 ? x3 : x2, r > 0 ? y3 : y2);
			ctx.lineTo(r > 0 ? x2 : x3, r > 0 ? y2 : y3);
			ctx.closePath();
		}
	}

	function saveJudgedLineCrossSection(mesh, x, y, nx, ny) {
		const i = mesh.num++;
		mesh.xs[i] = x;
		mesh.ys[i] = y;
		mesh.nxs[i] = nx;
		mesh.nys[i] = ny;
	}

	function appendJudgedLinePoint(mesh, x, y, radius) {
		if (!mesh.hasPoint) {
			mesh.hasPoint = true;
			mesh.x = x;
			mesh.y = y;
			return;
		}
		const dx = x - mesh.x, dy = y - mesh.y;
		const length = Math.sqrt(dx * dx + dy * dy);
		if (!(length > 0) || !Number.isFinite(length)) return;
		const nx = -dy / length, ny = dx / length;
		let jx = nx, jy = ny;
		if (mesh.hasEdge) {
			const px = mesh.nx, py = mesh.ny;
			jx = px;
			jy = py;
			const m0 = Math.max(-1e5, Math.min(1e5, -px / py));
			const m1 = Math.max(-1e5, Math.min(1e5, -nx / ny));
			const diff = m0 - m1;
			if (Math.abs(diff) >= 1e-5) {
				const ix = (ny - nx * m1 - py + px * m0) / diff;
				const iy = m0 * (ix - px) + py;
				const dot = px * nx + py * ny;
				const w = Math.max(0, Math.min(1, 100 * (1 - Math.abs(dot))));
				jx += (ix - jx) * w;
				jy += (iy - jy) * w;
				const max = Math.max(1, 3 * Math.min(1, mesh.limitLength / (4 * radius)));
				const magSquared = jx * jx + jy * jy;
				if (magSquared > max * max) {
					const q = max / Math.sqrt(magSquared);
					jx *= q;
					jy *= q;
				}
			}
		}
		saveJudgedLineCrossSection(mesh, mesh.x, mesh.y, radius * jx, radius * jy);
		mesh.limitLength = mesh.hasEdge ? mesh.edgeLength : length;
		mesh.edgeLength = length;
		mesh.hasEdge = true;
		mesh.x = x;
		mesh.y = y;
		mesh.nx = nx;
		mesh.ny = ny;
		mesh.radius = radius;
	}

	function appendJudgedLineCap(ctx, x, y, nx, ny, standalone = true) {
		// Three added vertices per semicircle, at 45-degree intervals.
		const tx = ny, ty = -nx, d = Math.SQRT1_2;
		if (standalone) ctx.moveTo(x + nx, y + ny);
		ctx.lineTo(x + (nx + tx) * d, y + (ny + ty) * d);
		ctx.lineTo(x + tx, y + ty);
		ctx.lineTo(x + (tx - nx) * d, y + (ty - ny) * d);
		ctx.lineTo(x - nx, y - ny);
		if (standalone) ctx.closePath();
	}

	const GUIDE_ALPHA_TOP = [11, 25, 42, 61, 82, 103, 126, 149, 171, 191, 211, 228, 243, 254, 255];
	const GUIDE_ALPHA_BOTTOM = [11, 25, 42, 61, 82, 104, 127, 149, 171, 192, 211, 228, 243, 254, 255];

	const guideTransversePalettes = new WeakMap();

	function guideTransversePaint(ctx, color) {
		let palette = guideTransversePalettes.get(ctx);
		if (!palette) guideTransversePalettes.set(ctx, palette = new Map());
		const key = ((color.r << 24) | (color.g << 16) | (color.b << 8) | color.a) >>> 0;
		if (palette.has(key)) return palette.get(key);
		const gradient = ctx.createLinearGradient(0, -1, 0, 1);
		const prefix = `rgba(${color.r},${color.g},${color.b},`;
		for (let i = 0; i < GUIDE_ALPHA_TOP.length; i++) {
			const at = (i + .5) / 127;
			gradient.addColorStop(at, prefix + color.a * GUIDE_ALPHA_TOP[i] / 65025 + ')');
			gradient.addColorStop(1 - at, prefix + color.a * GUIDE_ALPHA_BOTTOM[i] / 65025 + ')');
		}
		if (palette.size >= 128) palette.delete(palette.keys().next().value);
		palette.set(key, gradient);
		return gradient;
	}

	function fillStraightJudgedLine(ctx, x1, y1, x2, y2, radius, transverseColor = null) {
		const dx = x2 - x1, dy = y2 - y1, length = Math.sqrt(dx * dx + dy * dy);
		if (!(length > 0) || !Number.isFinite(length)) return;
		if (transverseColor && radius > 0) {
			// 把同一条横向渐变映射到直线坐标，颜色不变时避免重复构建色键。
			const ux = dx * radius / length, uy = dy * radius / length;
			ctx.save();
			ctx.transform(ux, uy, -uy, ux, x1, y1);
			ctx.fillStyle = guideTransversePaint(ctx, transverseColor);
			fillStraightJudgedLine(ctx, 0, 0, length / radius, 0, 1);
			ctx.restore();
			return;
		}
		const nx = -dy * radius / length, ny = dx * radius / length;
		ctx.beginPath();
		ctx.moveTo(x1 + nx, y1 + ny);
		ctx.lineTo(x2 + nx, y2 + ny);
		appendJudgedLineCap(ctx, x2, y2, nx, ny, false);
		ctx.lineTo(x1 - nx, y1 - ny);
		appendJudgedLineCap(ctx, x1, y1, -nx, -ny, false);
		ctx.closePath();
		ctx.fill();
	}


	// 直线纵向 RGBA 与横向线纹理相乘后只合成一次，避免抹掉下面已画好的图层。
	let guideStraightLayer;
	function paintGradientStraightGuide(ctx, canvas, x, y, endX, endY, radius, gx, gy, gu, gv, a, b) {
		const dx = endX - x, dy = endY - y, length = Math.hypot(dx, dy);
		if (!(radius > 0 && length > 0) || !Number.isFinite(length + radius)) return false;
		const tr = ctx.getTransform?.();
		if (!tr || typeof ctx.drawImage !== 'function') return false;
		const u = dx / length, v = dy / length;
		const aa = tr.a * u + tr.c * v, ab = tr.b * u + tr.d * v;
		const ba = tr.c * u - tr.a * v, bb = tr.d * u - tr.b * v;
		const det = aa * bb - ab * ba;
		if (!Number.isFinite(det) || det === 0) return false;
		const ex = tr.a * x + tr.c * y + tr.e, ey = tr.b * x + tr.d * y + tr.f;
		const shift = (ba * ey - bb * ex) / det, sw = bb * canvas.width / det, sh = -ba * canvas.height / det;
		const side = (ab * ex - aa * ey) / det, nw = -ab * canvas.width / det, nh = aa * canvas.height / det;
		if (side + Math.max(0, nw) + Math.max(0, nh) < -radius ||
			side + Math.min(0, nw) + Math.min(0, nh) > radius) return true;
		const axisScale = Math.hypot(aa, ab), crossScale = Math.hypot(ba, bb);
		const left = Math.floor(Math.max(-radius, shift + Math.min(0, sw) + Math.min(0, sh) - 2 / axisScale) * axisScale) - 1;
		const right = Math.ceil(Math.min(length + radius, shift + Math.max(0, sw) + Math.max(0, sh) + 2 / axisScale) * axisScale) + 1;
		const w = right - left, h = Math.ceil(4 * radius * crossScale) + 4;
		if (!(w > 0)) return true;
		if (w > 16384 || h > 256 || w * h > 1048576) return false;
		const cross = crossScale * 2, top = radius * cross + 2;
		const lgx = (gx - x) * u + (gy - y) * v, lgy = (gy - y) * u - (gx - x) * v;
		const lgu = (gu - x) * u + (gv - y) * v, lgv = (gv - y) * u - (gu - x) * v;
		const fullLeft = Math.floor(-radius * axisScale) - 1;
		const fullRight = Math.ceil((length + radius) * axisScale) + 1;
		const fullW = fullRight - fullLeft;
		const sx = 0;
		const isFull = left === fullLeft && right === fullRight;
		const canCacheShape = w > 0 && w <= 4096 && h <= 64;
		const cache = (paintGradientStraightGuide._cache ||= new Map());
		let key = null;
		if (canCacheShape) {
			if (isFull) {
				key = w + '|' + h + '|' + left + '|' + length + '|' + radius + '|' + axisScale + '|' + crossScale + '|' + lgx + '|' + lgy + '|' + lgu + '|' + lgv + '|' + a.r + ',' + a.g + ',' + a.b + ',' + a.a + '|' + b.r + ',' + b.g + ',' + b.b + ',' + b.a;
			} else {
				const seenRing = (paintGradientStraightGuide._seenRing ||= new Int32Array(1024));
				const sig = (Math.imul(w, 73856093) ^ Math.imul(left, 19349663) ^ Math.imul((length * 1024) | 0, 83492791) ^ ((a.r << 16) | (b.r << 8) | h)) | 1;
				const slotIdx = (sig >>> 0) & 1023;
				if (seenRing[slotIdx] === sig) {
					key = w + '|' + h + '|' + left + '|' + length + '|' + radius + '|' + axisScale + '|' + crossScale + '|' + lgx + '|' + lgy + '|' + lgu + '|' + lgv + '|' + a.r + ',' + a.g + ',' + a.b + ',' + a.a + '|' + b.r + ',' + b.g + ',' + b.b + ',' + b.a;
				} else {
					seenRing[slotIdx] = sig;
				}
			}
		}
		let layer;
		if (key && cache.has(key)) {
			layer = cache.get(key);
			cache.delete(key); cache.set(key, layer);
			ctx.save();
			ctx.transform(u, v, -v, u, x, y);
			ctx.drawImage(layer, sx, 0, w, h, left / axisScale, -top / cross, w / axisScale, h / cross);
			ctx.restore();
			return true;
		}
		if (key) {
			layer = document.createElement('canvas');
			layer.width = isFull ? fullW : Math.ceil(w / 64) * 64;
			layer.height = isFull ? h : Math.ceil(h / 8) * 8;
			const c = layer.getContext('2d');
			if (!c) return false;
			c.setTransform(axisScale, 0, 0, cross, -left, top);
			// 保留原有渐变在世界坐标轴上的投影，包括阶跃缓动的直段。
			const gradient = c.createLinearGradient(lgx, lgy, lgu, lgv);
			gradient.addColorStop(0, getRGBAString(a));
			gradient.addColorStop(1, getRGBAString(b));
			c.fillStyle = gradient;
			fillStraightJudgedLine(c, 0, 0, length, 0, radius);
			c.globalCompositeOperation = 'destination-in';
			c.scale(radius, radius);
			c.fillStyle = guideTransversePaint(c, GUIDE_MASK_WHITE);
			c.fillRect(left / (axisScale * radius), -top / (cross * radius), w / (axisScale * radius), h / (cross * radius));
			if (cache.size >= 256) cache.delete(cache.keys().next().value);
			cache.set(key, layer);
			ctx.save();
			ctx.transform(u, v, -v, u, x, y);
			ctx.drawImage(layer, sx, 0, w, h, left / axisScale, -top / cross, w / axisScale, h / cross);
			ctx.restore();
			return true;
		}
		const pool = (paintGradientStraightGuide._pool ||= Array.from({ length: 16 }, () => document.createElement('canvas')));
		const slot = (paintGradientStraightGuide._slot = ((paintGradientStraightGuide._slot || 0) + 1) & 15);
		layer = pool[slot];
		if (layer.width < w || layer.width > 16384) layer.width = Math.ceil(w / 64) * 64;
		if (layer.height < h) layer.height = Math.ceil(h / 8) * 8;
		const c = layer.getContext('2d');
		if (!c) return false;
		c.setTransform(1, 0, 0, 1, 0, 0);
		c.clearRect(0, 0, w, h);
		c.save();
		c.setTransform(axisScale, 0, 0, cross, -left, top);
		const gradient = c.createLinearGradient(lgx, lgy, lgu, lgv);
		gradient.addColorStop(0, getRGBAString(a));
		gradient.addColorStop(1, getRGBAString(b));
		c.fillStyle = gradient;
		fillStraightJudgedLine(c, 0, 0, length, 0, radius);
		c.globalCompositeOperation = 'destination-in';
		c.scale(radius, radius);
		c.fillStyle = guideTransversePaint(c, GUIDE_MASK_WHITE);
		c.fillRect(left / (axisScale * radius), -top / (cross * radius), w / (axisScale * radius), h / (cross * radius));
		c.restore();
		ctx.save();
		ctx.transform(u, v, -v, u, x, y);
		ctx.drawImage(layer, 0, 0, w, h, left / axisScale, -top / cross, w / axisScale, h / cross);
		ctx.restore();
		return true;
	}
	const GUIDE_MASK_WHITE = { r: 255, g: 255, b: 255, a: 255 };

	// Prime the guide materials on detached canvases so the real chart never changes.
	let previewGuidesPrepared = false;
	function preparePreviewGuideGradients(player) {
		const output = player.canvas;
		const playfield = player.pcMode && player.gameCanvas || output;
		if (player._nativeGl && !player.exportMode) { previewGuidesPrepared = true; return; }
		if (previewGuidesPrepared || !output.width || !output.height || !playfield.width || !playfield.height) return;
		previewGuidesPrepared = true;
		const canvases = [];
		try {
			const makeContext = (width, height) => {
				const canvas = document.createElement('canvas');
				canvas.width = width;
				canvas.height = height;
				canvases.push(canvas);
				return canvas.getContext('2d');
			};
			const source = makeContext(256, 256), strip = makeContext(300, 150);
			const stage = makeContext(output.width, output.height);
			const field = playfield === output ? stage : makeContext(playfield.width, playfield.height);
			if (!source || !field || !strip || !stage) return;

			// Keep every sample inside the displayed field even on a small or cropped custom viewport.
			const fieldScale = output.height / playfield.height;
			const fieldWidth = playfield.width * fieldScale;
			const fieldX = (output.width - fieldWidth) / 2;
			const scale = Math.min(1, 1 / fieldScale, playfield.width / 256,
				playfield.height / 256, output.width / (256 * fieldScale));
			const left = Math.floor((playfield.width - 256 * scale) / 2);
			const tileTop = Math.floor((playfield.height - 256 * scale) / 2);
			field.setTransform(scale, 0, 0, scale, left, tileTop);

			// Fractional mask edges use the same antialiased rectangle path as the preview.
			source.fillStyle = '#649edd';
			source.fillRect(0, 0, 256, 256);
			source.setTransform(16, 0, 0, 16, 128, 128);
			source.globalCompositeOperation = 'destination-in';
			source.fillStyle = guideTransversePaint(source, GUIDE_MASK_WHITE);
			source.fillRect(-4.17, -1.26, 8.48, 2.53);
			field.drawImage(source.canvas, 0, 0);

			// The short strip is supersampled across its width, just like a fading straight guide.
			const radius = 2.43, length = 129.2, top = 2 * radius + 2;
			strip.setTransform(1, 0, 0, 2, 4, top);
			const along = strip.createLinearGradient(0, 0, length, 0);
			along.addColorStop(0, '#fcae77');
			along.addColorStop(1, 'rgba(252,174,119,0)');
			strip.fillStyle = along;
			fillStraightJudgedLine(strip, 0, 0, length, 0, radius);
			strip.globalCompositeOperation = 'destination-in';
			strip.scale(radius, radius);
			strip.fillStyle = guideTransversePaint(strip, GUIDE_MASK_WHITE);
			strip.fillRect(-4 / radius, -top / (2 * radius), 131 / radius, 14 / (2 * radius));
			field.drawImage(strip.canvas, 0, 0, 131, 14, 8, 176, 131, 7);

			// A direct, clipped guide exercises the transverse gradient on a filled path.
			fillStraightJudgedLine(field, 72.5, 92.25, 72.5, -8972.75, radius,
				{ r: 232, g: 116, b: 123, a: 255 });
			if (field !== stage) stage.drawImage(field.canvas, fieldX, 0, fieldWidth, output.height);

			// The actual PC composite or direct portrait target must produce these pixels.
			const x = Math.max(0, Math.floor(fieldX + left * fieldScale));
			const y = Math.max(0, Math.floor(tileTop * fieldScale));
			const right = Math.min(output.width, Math.ceil(fieldX + (left + 256 * scale) * fieldScale));
			const bottom = Math.min(output.height, Math.ceil((tileTop + 256 * scale) * fieldScale));
			stage.getImageData(x, y, right - x, bottom - y);
		} catch (_) {
			// Preview still works if an offscreen drawing context or readback is unavailable.
		} finally {
			for (const canvas of canvases) canvas.width = 0;
		}
	}

	function prepareGuidesAfterLoadingPaint(player, signal) {
		return new Promise(resolve => {
			let frame;
			const finish = () => {
				if (frame != null) cancelAnimationFrame(frame);
				document.removeEventListener('visibilitychange', visibility);
				signal.removeEventListener('abort', finish);
				if (!signal.aborted && player.container.isConnected) preparePreviewGuideGradients(player);
				resolve();
			};
			const visibility = () => { if (document.hidden) finish(); };
			// A background document can suspend rAF indefinitely. The readback is the barrier in either case.
			if (document.hidden) {
				queueMicrotask(finish);
			} else {
				document.addEventListener('visibilitychange', visibility);
				signal.addEventListener('abort', finish, { once: true });
				frame = requestAnimationFrame(() => { frame = requestAnimationFrame(finish); });
			}
		});
	}

	function getStaticJoinedShapeKey(points, group, speed) {
		if (group._shapeSig && group._shapeSigSpeed === speed) return group._shapeSig;
		const f = nativeF32;
		const parts = [speed, group.nativeCircUV ? 1 : 0];
		for (let i = group.first; i <= group.last; i++) {
			const p = points[i], q = points[i + 1];
			const px = f(f(p.xPosition) * GAME_SCENE_WIDTH), qx = f(f(q.xPosition) * GAME_SCENE_WIDTH);
			const py = f(speed * f(p.fp)), qy = f(speed * f(q.fp));
			if (![px, qx, py, qy].every(Number.isFinite)) return null;
			const stride = nativeCurveStride(nativeSpanLength(px, py, 0, qx, qy, 0), false);
			parts.push(p.easeType, stride, f(qx - px), f(py - qy));
		}
		group._shapeSigSpeed = speed;
		return (group._shapeSig = parts.join('/'));
	}

	function nativeStaticGuidePoints(points, first, last, speed) {
		const f = nativeF32, xs = [], ys = [];
		let x = 0, y = 0;
		for (let i = first; i <= last; i++) {
			const p = points[i], q = points[i + 1];
			const px = f(f(p.xPosition) * GAME_SCENE_WIDTH), qx = f(f(q.xPosition) * GAME_SCENE_WIDTH);
			const py = f(speed * f(p.fp)), qy = f(speed * f(q.fp));
			if (![px, qx, py, qy].every(Number.isFinite)) return null;
			const stride = nativeCurveStride(nativeSpanLength(px, py, 0, qx, qy, 0), false);
			const dx = f(qx - px), dy = f(py - qy); // Canvas: Y 向下
			const table = easeTable[p.easeType] || easeTable[0];
			for (let j = 0; j <= EASE_SAMPLES; j += stride) {
				const t = Math.min(1, Math.max(0, table[j]));
				xs.push(f(x + f(t * dx)));
				ys.push(f(y + f(f(j / EASE_SAMPLES) * dy)));
			}
			// 后一段的所有点都以实际末顶点为原点，保留续段首点。
			x = xs[xs.length - 1];
			y = ys[ys.length - 1];
		}
		return { xs, ys };
	}

	let _guideSecNx = new Float32Array(256), _guideSecNy = new Float32Array(256), _guideSecLen = new Float32Array(256);

	function nativeStaticGuideSections(xs, ys, out = null, width = GAME_LINE_WIDTH) {
		const count = xs.length;
		if (count > _guideSecNx.length) {
			const nextCap = Math.max(count, _guideSecNx.length * 2);
			_guideSecNx = new Float32Array(nextCap);
			_guideSecNy = new Float32Array(nextCap);
			_guideSecLen = new Float32Array(nextCap);
		}
		const nx = _guideSecNx, ny = _guideSecNy, lengths = _guideSecLen, f = nativeF32;
		const radius = width / 2;
		// 保留重复顶点：过短边借用后一条边或上次有效边的方向。
		let lastDx = -1, lastDy = 0, minChordLen = Infinity;
		for (let i = 0; i < count; i++) {
			const k = Math.max(1, i);
			let dx = xs[k] - xs[k - 1], dy = ys[k] - ys[k - 1];
			let ls = dx * dx + dy * dy;
			const length = lengths[i] = f(Math.sqrt(ls));
			if (i && length < minChordLen) minChordLen = length;
			if (ls < 1e-5 && k + 1 < count) {
				dx = xs[k + 1] - xs[k];
				dy = ys[k + 1] - ys[k];
				ls = dx * dx + dy * dy;
			}
			if (ls < 1e-5) {
				dx = lastDx;
				dy = lastDy;
			} else {
				lastDx = dx;
				lastDy = dy;
			}
			const mag = Math.hypot(dx, dy);
			nx[i] = -dy / mag;
			ny[i] = dx / mag;
			if (i && length < 2 * width) {
				// 原版按顺序更新相邻两个法线；下一条短边可再次更新前一个法线。
				const mx = (nx[i - 1] + nx[i]) / 2, my = (ny[i - 1] + ny[i]) / 2;
				const t = Math.max(0, length / width - 1);
				for (let j = i - 1; j <= i; j++) {
					const x = mx + (nx[j] - mx) * t, y = my + (ny[j] - my) * t;
					const mag = Math.hypot(x, y);
					if (mag * mag > 1e-30) {
						nx[j] = x / mag;
						ny[j] = y / mag;
					}
				}
			}
		}

		const nxs = out?.nxs?.length >= count ? out.nxs : new Float32Array(count);
		const nys = out?.nys?.length >= count ? out.nys : new Float32Array(count);
		nxs[0] = nx[1] * radius;
		nys[0] = ny[1] * radius;
		for (let i = 1; i < count - 1; i++) {
			const ax = nx[i], ay = ny[i], bx = nx[i + 1], by = ny[i + 1];
			const m0 = Math.max(-1e5, Math.min(1e5, -ax / ay));
			const m1 = Math.max(-1e5, Math.min(1e5, -bx / by));
			const div = m0 - m1;
			let x = ax, y = ay;
			if (Math.abs(div) >= 1e-5) {
				const ix = (by - bx * m1 - ay + ax * m0) / div;
				const iy = m0 * (ix - ax) + ay;
				const t = Math.min(1, 50 * ((ax - bx) ** 2 + (ay - by) ** 2),
					50 * ((ax + bx) ** 2 + (ay + by) ** 2));
				x += (ix - ax) * t;
				y += (iy - ay) * t;
			}
			const max = Math.max(1, 3 * Math.min(1, lengths[i - 1] / (2 * width)));
			const mag = Math.hypot(x, y);
			const scale = mag > max ? radius * max / mag : radius;
			nxs[i] = x * scale;
			nys[i] = y * scale;
		}
		nxs[count - 1] = nx[count - 1] * radius;
		nys[count - 1] = ny[count - 1] * radius;
		return { nxs, nys, minChordLen };
	}

	function appendNativeStaticGuide(path, mesh, profile = 1) {
		const { xs, ys, nxs, nys } = mesh;
		const last = xs.length - 1;
		for (let i = 1; i <= last; i++) {
			appendJudgedLineQuad(path, xs[i - 1], ys[i - 1], nxs[i - 1] * profile, nys[i - 1] * profile,
				xs[i], ys[i], nxs[i] * profile, nys[i] * profile);
		}
		// 只有整条渲染器的真实首尾加圆帽，续段的接缝不加。
		appendJudgedLineCap(path, xs[0], ys[0], -nxs[0] * profile, -nys[0] * profile);
		appendJudgedLineCap(path, xs[last], ys[last], nxs[last] * profile, nys[last] * profile);
	}

	function judgedLineWindowOverlaps(point, nextPoint, startCanvas, endCanvas) {
		const start = point?.nativeJudgedFloor, end = nextPoint?.nativeJudgedFloor;
		const maxStart = startCanvas?.judgedLineMaxFloor, maxEnd = endCanvas?.judgedLineMaxFloor;
		const minStart = startCanvas?.judgedLineMinFloor, minEnd = endCanvas?.judgedLineMinFloor;
		if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(maxStart)
			|| !Number.isFinite(maxEnd) || !Number.isFinite(minStart) || !Number.isFinite(minEnd)) return null;
		return (start <= maxStart || end <= maxEnd) && (start >= minStart || end >= minEnd);
	}

	class LineObject {
		constructor(player, index, info) {
			this.player = player;
			this.index = index;
			this.info = info;
			this.points = info.linePoints || [];
			this.lineColor = info.lineColor || [];
			this.judgeRingColor = info.judgeRingColor || [];
			this._hasNonZeroRing = Array.isArray(this.judgeRingColor) && this.judgeRingColor.some(
				k => ((k?.startColor?.a ?? 255) > 0) || ((k?.endColor?.a ?? 255) > 0)
			);

			// 优化：记录颜色索引 (与游戏的 nowLineColorIndex / nowColorIndex 一致)
			this.lineColorIndex = { index: 0 };
			this.ringColorIndex = { index: 0 };

			// 优化：判定线静止性检查 (与游戏的 lineIsStatic 一致)
			this.isStatic = info.lineIsStatic || false;

			// 支持连接判定线 (与游戏的 hasEndLine 一致)
			this.hasEndLine = info.hasEndLine || false;
			this.endLineInformation = info.endLineInformation || null;

			// 帧间平滑变量 (与游戏的 LinesGroupInformation 一致)
			this.lastColor = { r: 255, g: 255, b: 255, a: 255 };
			this.nowColor = { r: 255, g: 255, b: 255, a: 255 };
			this.lastAlpha = 1;
			this.nowAlpha = 1;
			this.targetAlpha = 1; // Appear/Disappear 的目标透明度

			// 预计算各端点的 floor 位置
			this.initPointFloorPositions();
			this.initLineFloorBound();

			// 优化：把几何计算与绘制分开
			// 用对象池减轻 GC 压力
			this.segmentPool = [];
			this.activeSegmentCount = 0;
			this.judgedLineGroups = [];
			this.judgedlineFrame = 0;

		}

		buildJudgedLineGroups(plan) {
			const canvases = this.player.canvasInstances;
			const f = nativeF32;
			let previous = null, previousStatic = false, group = null;
			for (let i = 0; i + 1 < this.points.length; i++) {
				const start = this.points[i], end = this.points[i + 1];
				if (!canvases[start.canvasIndex] || !canvases[end.canvasIndex]) {
					previousStatic = false;
					continue;
				}
				const isStatic = start.canvasIndex === end.canvasIndex;
				const merge = previousStatic && isStatic
					&& sameJudgedLineColor(previous.color, start.color)
					&& sameJudgedLineColor(start.color, end.color);
				if (!merge) {
					// 各线段按起点时间定深度；同画布、同色的静态续段沿用上一组深度。
					const depth = f(f(0.6) + f(f(start.time) * f(-1e-5)));
					group = { line: this, depth: Number.isFinite(depth) ? depth : f(0.6),
						order: plan.length, frame: -1, begin: 0, end: 0, first: i, last: i };
					plan.push(group);
				} else if ((previous.easeType === 13 && previous.xPosition !== start.xPosition)
					|| (start.easeType === 14 && start.xPosition !== end.xPosition)) {
					// Zero 把续段的原点留在实际终点；One 的首采样点可能与上一段相隔。
					group.nativeJoin = true;
				}
				group.last = i;
				this.judgedLineGroups[i] = group;
				previous = start;
				previousStatic = isStatic;
			}
			// 无音符的短同色圆弧使用连续网格和横向线纹理，包含同一组内的接缝。
			if (this.points.length >= 2 && this.points.length <= 3 && !this.info.notes?.length) {
				const g = this.judgedLineGroups[0], a = this.points[0];
				if (g?.last === this.points.length - 2 && !g.nativeJoin && a.color?.a === 255 &&
					this.points.every((p, i) => p.canvasIndex === a.canvasIndex &&
						sameJudgedLineColor(p.color, a.color) &&
						(!i || (p.time > this.points[i - 1].time && p.xPosition !== this.points[i - 1].xPosition &&
							(this.points[i - 1].easeType === 15 || this.points[i - 1].easeType === 16))))) {
					g.nativeCircUV = true;
				}
			}
		}

		// 模拟游戏的 Appear/Disappear 逻辑
		appear() { this.targetAlpha = 1; }
		disappear() { this.targetAlpha = 0; }
		
		updateAlpha() {
			if (this.nowAlpha === this.targetAlpha) {
				this.lastAlpha = this.nowAlpha;
				return;
			}
			this.lastAlpha = this.nowAlpha;
			this.nowAlpha = this.lastAlpha + (this.targetAlpha - this.lastAlpha) * 0.2;
			if (Math.abs(this.targetAlpha - this.nowAlpha) < 0.001) {
				this.nowAlpha = this.targetAlpha;
			}
		}

		initPointFloorPositions() {
			for (const point of this.points) {
				// 优化：有预计算的 floorPosition 就直接使用 (与原版 LinePoint 一致)
				// 避免运行时积分速度，也能保持位置精度。
				if (point.floorPosition !== undefined) {
					point.fp = point.floorPosition;
					continue;
				}

				// 回退：从速度事件计算 (旧版行为)
				const canvasObj = this.player.canvasInstances[point.canvasIndex];
				if (canvasObj) {
					const timeSeconds = tickToSeconds(point.time, this.player.chart.bpmShifts, this.player.chart.bPM);
						point.fp = canvasObj.speedToFP(timeSeconds);
				}
			}
			for (const point of this.points) {
				point.nativeJudgedFloor = nativeF32(point.fp);
				point.fTime = nativeF32(point.time);
			}
		}

		initLineFloorBound() {
			this.lineBoundCanvas = null;
			this._fastC0 = -1;
			this._fastCN = -1;
			this.ringMinTick = Infinity;
			this.ringMaxTick = -Infinity;
			this.fRingMinTick = Infinity;
			this.fRingMaxTick = -Infinity;
			for (let i = 0; i + 1 < this.points.length; i++) {
				const t0 = this.points[i].time, t1 = this.points[i + 1].time;
				if (Number.isFinite(t0) && Number.isFinite(t1)) {
					const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
					if (lo < this.ringMinTick) this.ringMinTick = lo;
					if (hi > this.ringMaxTick) this.ringMaxTick = hi;
					const flo = nativeF32(lo), fhi = nativeF32(hi);
					if (flo < this.fRingMinTick) this.fRingMinTick = flo;
					if (fhi > this.fRingMaxTick) this.fRingMaxTick = fhi;
				}
			}
			if (this.points.length < 2) return;
			const pFirst = this.points[0], pLast = this.points[this.points.length - 1];
			if (pFirst.canvasIndex != null && pLast.canvasIndex != null &&
				this.player.canvasInstances[pFirst.canvasIndex] && this.player.canvasInstances[pLast.canvasIndex] &&
				Number.isFinite(pFirst.nativeJudgedFloor) && Number.isFinite(pLast.nativeJudgedFloor) &&
				Number.isFinite(this.ringMinTick) && Number.isFinite(this.ringMaxTick)) {
				this._fastC0 = pFirst.canvasIndex;
				this._fastCN = pLast.canvasIndex;
				this._fastF0 = pFirst.nativeJudgedFloor;
				this._fastFN = pLast.nativeJudgedFloor;
			}
			const index = this.points[0].canvasIndex;
			if (index == null || !this.player.canvasInstances[index]) return;
			let min = Infinity, max = -Infinity;
			for (const point of this.points) {
				if (point.canvasIndex !== index || !Number.isFinite(point.fp)) return;
				min = Math.min(min, point.fp);
				max = Math.max(max, point.fp);
			}
			this.lineBoundFloorMin = min;
			this.lineBoundFloorMax = max;
			this.lineBoundCanvas = index;
		}

		update(tick, scale, frameGeometry) {
			this._hasVisibleRing = false;
			this._ringGroupActive = false;
			this._nativeOuterVisible = false;
			this.updateAlpha();
			const frame = ++this.judgedlineFrame;
			
			// 不可见时跳过计算
			if (this.nowAlpha <= 0.001) {
				this.activeSegmentCount = 0;
				return;
			}

			const cvs = this.player.canvas;
			
			// 中间值仅供当前帧使用，并保留浮点乘法顺序。
			const fieldWidth = frameGeometry?.fieldWidth ?? getPlayfieldWidth(cvs);
			const sceneScale = frameGeometry?.sceneScale ?? getSceneScale(cvs);
			const speed = frameGeometry?.speed ?? visualFloorSpeed(this.player);
			const height = frameGeometry?.height ?? cvs.height;
			const topCull = frameGeometry?.topCull ?? -cvs.height * 1.5;
			// 重置活跃数量，复用对象池
			this.activeSegmentCount = 0;

			const canvases = this.player.canvasInstances;
			const firstPoint = this.points[0], finalPoint = this.points[this.points.length - 1];
			const ringTick = nativeF32(tick);
			const inRingLife = this._hasNonZeroRing && !!(firstPoint && finalPoint &&
				!(firstPoint.fTime > ringTick) && !(ringTick > finalPoint.fTime));
			const activeRingSeg = inRingLife ? findActiveRingSegmentIndex(this.points, tick) : -1;
			const outer = judgedLineWindowOverlaps(firstPoint, finalPoint,
				canvases[firstPoint?.canvasIndex], canvases[finalPoint?.canvasIndex]);
			// 官方 LineControl.SetRing 先做与 SetLineColor 相同的 [-3/speed, +8/speed] 地板窗口检查；窗口外同时隐藏线段与判定环。
			if (outer === false) {
				return;
			}
			this._ringGroupActive = true;
			this._nativeOuterVisible = outer;
			if (outer !== true && frameGeometry?.rejectable && this.lineBoundCanvas !== null) {
				const base = this.player.canvasInstances[this.lineBoundCanvas]?.fp;
				if (Number.isFinite(base)) {
					// 同一画布内的投影在这些正比例下保持单调。沿用每个乘法的顺序
					// 和原有的严格裁剪边界；画面边缘及跨画布的轨迹仍逐段计算。
					const bottom = -(this.lineBoundFloorMin - base) * height * sceneScale * speed * scale;
					if (bottom < topCull) return;
					const top = -(this.lineBoundFloorMax - base) * height * sceneScale * speed * scale;
					if (top > height) return;
				}
			}

			for (let i = 0; i < this.points.length; i++) {
				const point = this.points[i];
				const nextPoint = this.points[i + 1];

				if (!nextPoint) continue;

				const canvasObj = canvases[point.canvasIndex];
				const nextCanvasObj = canvases[nextPoint.canvasIndex];
				if (!canvasObj || !nextCanvasObj) continue;

				let lineVisible = outer;
				const group = this.judgedLineGroups[i];
				if (outer === true) {
					if (group && group.first !== group.last) {
						// 合并多段只生成一个原版渲染器，包围范围到最后一段的端点。
						if (group.windowFrame !== frame) {
							group.windowFrame = frame;
							group.windowVisible = judgedLineWindowOverlaps(
								this.points[group.first], this.points[group.last + 1], canvasObj, nextCanvasObj);
						}
						lineVisible = group.windowVisible;
					} else {
						lineVisible = judgedLineWindowOverlaps(point, nextPoint, canvasObj, nextCanvasObj);
					}
				}
				// 判定环按 LineControl.SetRing 严格仅在当前唯一活动段激活，不按屏幕 Y 投影二次裁剪。
				const ringAtTick = (i === activeRingSeg);
				if (lineVisible === false && !ringAtTick) continue;

				// 确认 fp 已计算
				if (point.fp === undefined) {
					const timeSeconds = tickToSeconds(point.time, this.player.chart.bpmShifts, this.player.chart.bPM);
					point.fp = canvasObj.speedToFP(timeSeconds);
				}
				if (nextPoint.fp === undefined) {
					const timeSeconds = tickToSeconds(nextPoint.time, this.player.chart.bpmShifts, this.player.chart.bPM);
					nextPoint.fp = nextCanvasObj.speedToFP(timeSeconds);
				}

				// 计算位置
				// 注意：即使是静止判定线，y 也会随滚动 (canvasObj.fp) 变化
				const x1 = point.xPosition * scale * fieldWidth + canvasObj.x;
				const y1 = -(point.fp - canvasObj.fp) * height * sceneScale * speed * scale;
				const x2 = nextPoint.xPosition * scale * fieldWidth + nextCanvasObj.x;
				const y2 = -(nextPoint.fp - nextCanvasObj.fp) * height * sceneScale * speed * scale;

				const oldProjectionVisible = !(Math.max(y1, y2) < topCull || Math.min(y1, y2) > height);
				const ringVisible = ringAtTick && (outer === true || (outer === null && oldProjectionVisible));
				// 缺失画布 / floor 数据的旧谱面才退回原有屏幕范围。
				lineVisible ??= oldProjectionVisible;
				if (!lineVisible && !ringVisible) continue;

				// 对象池：有可复用的对象就复用，否则创建
				let seg = this.segmentPool[this.activeSegmentCount];
				if (!seg) {
					seg = {};
					this.segmentPool[this.activeSegmentCount] = seg;
				}

				seg.index = i;
				seg.point = point;
				seg.nextPoint = nextPoint;
				seg.x1 = x1;
				seg.y1 = y1;
				seg.x2 = x2;
				seg.y2 = y2;
				seg.scale = scale;
				seg.lineVisible = lineVisible;
				seg.ringVisible = ringVisible;
				if (ringVisible) {
					this._hasVisibleRing = true;
					seg._cachedRingX = getLineXAtJudge(point, nextPoint, tick, x1, y1, x2, y2);
				}
				if (group && (group.first < group.last || group.nativeCircUV)) {
					seg.joinUnitX = scale * fieldWidth / GAME_SCENE_WIDTH;
					seg.joinFloorUnit = height * sceneScale * speed * scale;
				}

				if (group && lineVisible) {
					if (group.frame !== frame) {
						group.frame = frame;
						group.begin = this.activeSegmentCount;
						if (frameGeometry) {
							const ord = group.depthOrder;
							if (ord > frameGeometry.lastRearDepthOrder) frameGeometry.lastRearDepthOrder = ord;
							if (frameGeometry.planWords) frameGeometry.planWords[ord >>> 5] |= (1 << (ord & 31));
						}
					}
					group.end = this.activeSegmentCount + 1;
				}
				this.activeSegmentCount++;
			}
		}

		// 同画布 L 形静态线：保留接头重复采样点，按原版短弦法线的顺序生成网格。
		// 本路径不把端点相接的不同谱面线合成同一份覆盖率。
		drawNativeRightAngleGuide(ctx, group, seg, next, color, radius) {
			if (!next?.lineVisible || group.last !== group.first + 1 || seg.index !== group.first
				|| next.index !== group.last || !(radius > 0)
				|| seg.point.easeType !== 0 || next.point.easeType !== 0 || color.a !== 255
				|| seg.point.canvasIndex !== next.nextPoint.canvasIndex
				|| seg.x2 !== next.x1 || seg.y2 !== next.y1) return false;
			const a = seg.x2 - seg.x1, b = seg.y2 - seg.y1;
			const c = next.x2 - next.x1, d = next.y2 - next.y1;
			if (!((a && !b && !c && d) || (!a && b && c && !d))) return false;
			if ((Math.abs(a+c) + radius*4) * (Math.abs(b+d) + radius*4) > 262144) return false;
			const cvs0 = this.player.canvas, hw0 = cvs0.width / 2;
			const top0 = -cvs0.height / 2 - this.player.getJudgeLineOffset(), bot0 = top0 + cvs0.height;
			const cullPad = radius * 4 + 4;
			if (Math.max(seg.x1, seg.x2, next.x2) + cullPad < -hw0 || Math.min(seg.x1, seg.x2, next.x2) - cullPad > hw0 ||
				Math.max(seg.y1, seg.y2, next.y2) + cullPad < top0 || Math.min(seg.y1, seg.y2, next.y2) - cullPad > bot0) return true;
			const f = this.player.nativeCurveFrame;
			const cvs = this.player.canvas, cv = this.player.canvasInstances[seg.point.canvasIndex];
			const first = curveStrideForEndpoints(seg.point, seg.nextPoint, f, cv, cv);
			const second = curveStrideForEndpoints(next.point, next.nextPoint, f, cv, cv);
			const unit = cvs.height / CAMERA_HEIGHT;
			const worldWidth = getGuideLineWorldWidth(cvs);
			if (!(unit > 0) || !Number.isFinite(a+b+c+d+unit)) return false;
			// Quantize only the shape cache key at a scale far below a raster sample.
			const key = [Math.round(a*1e6),Math.round(b*1e6),Math.round(c*1e6),Math.round(d*1e6),first,second,unit,worldWidth].join('/');
			let mesh = group.rightAngleMesh;
			if (!mesh || mesh.key !== key) {
				const xs=[], ys=[];
				const append=(x,y,dx,dy,stride)=>{
					for(let j=0;j<=EASE_SAMPLES;j+=stride){
						const t=j/EASE_SAMPLES;
						xs.push((x+t*dx)/unit); ys.push((y+t*dy)/unit);
					}
				};
				append(0,0,a,b,first);
				append(a,b,c,d,second); // explicitly includes the joint twice
				const n = nativeStaticGuideSections(xs, ys, null, worldWidth);
				// Only collapse spans with identical normals and collinear centers, after native join smoothing.
				// Uniform color and a transverse-only texture give the same geometry and UV after the merge.
				const keep=[0];
				for(let j=1;j+1<xs.length;j++){
					const k=keep[keep.length-1], l=j+1;
					const u=xs[j]-xs[k],v=ys[j]-ys[k],x=xs[l]-xs[j],y=ys[l]-ys[j];
					if (u*y !== v*x || u*x+v*y <= 0 ||
						n.nxs[k] !== n.nxs[j] || n.nxs[j] !== n.nxs[l] ||
						n.nys[k] !== n.nys[j] || n.nys[j] !== n.nys[l]) keep.push(j);
				}
				keep.push(xs.length-1);
				mesh=group.rightAngleMesh={key,num:keep.length,radius,
					xs:keep.map(j=>xs[j]*unit),ys:keep.map(j=>ys[j]*unit),
					nxs:keep.map(j=>n.nxs[j]*unit),nys:keep.map(j=>n.nys[j]*unit),
					edges:keep.map(()=>0)};
			}
			ctx.save();
			ctx.globalAlpha = 1;
			const tr=typeof ctx.getTransform==='function' ? ctx.getTransform() : null;
			let ox=seg.x1, oy=seg.y1, cache=null;
			mesh.anglePhaseX=mesh.anglePhaseY=0;
			if (!this.player.exportMode && tr?.a===1 && tr.d===1 && tr.b===0 && tr.c===0) {
				const px=seg.x1+tr.e, py=seg.y1+tr.f;
				const sx=Math.round(px*16)/16, sy=Math.round(py*16)/16;
				const ix=Math.floor(sx), iy=Math.floor(sy);
				mesh.anglePhaseX=sx-ix; mesh.anglePhaseY=sy-iy;
				ox=ix-tr.e; oy=iy-tr.f;
				cache=['qaAngle16',mesh.key,mesh.anglePhaseX,mesh.anglePhaseY,color.r,color.g,color.b].join('/');
			}
			const painted=paintGuideArc(ctx,cvs,mesh,color,color,cache,ox,oy,true);
			ctx.restore();
			return painted;
		}

		drawNativeJoinedGuide(ctx, group, seg, color, halfWidth, top, bottom) {
			const speed = this.player.nativeCurveFrame?.speed;
			const cvs = this.player.canvas;
			const scale = seg.scale;
			const xUnit = seg.joinUnitX ?? (scale * getPlayfieldWidth(cvs) / GAME_SCENE_WIDTH);
			const floorUnit = seg.joinFloorUnit ?? (cvs.height * getSceneScale(cvs) * visualFloorSpeed(this.player) * scale);
			const camUnit = cvs.height / CAMERA_HEIGHT;
			const absXUnit = Math.abs(xUnit), absFloorUnit = Math.abs(floorUnit);
			if (!(speed > 0 && absXUnit > 0 && absFloorUnit > 0 && camUnit > 0) || !Number.isFinite(speed + xUnit + floorUnit + camUnit)) return false;
			if (color.a === 0) return true;
			let geometry = group.nativeGeometry;
			if (!geometry || geometry.speed !== speed) {
				const shapeKey = getStaticJoinedShapeKey(this.points, group, speed);
				const gCache = shapeKey ? (this.player._nativeJoinedGeomCache ||= new Map()) : null;
				geometry = gCache?.get(shapeKey) || null;
				if (!geometry) {
					const mesh = nativeStaticGuidePoints(this.points, group.first, group.last, speed);
					if (!mesh) return false;
					Object.assign(mesh, nativeStaticGuideSections(mesh.xs, mesh.ys));
					let left = Infinity, right = -Infinity, low = Infinity, high = -Infinity;
					for (let i = 0; i < mesh.xs.length; i++) {
						left = Math.min(left, mesh.xs[i]);
						right = Math.max(right, mesh.xs[i]);
						low = Math.min(low, mesh.ys[i]);
						high = Math.max(high, mesh.ys[i]);
					}
					const path = typeof Path2D === 'function' ? new Path2D() : null;
					if (path) appendNativeStaticGuide(path, mesh);
					geometry = { speed, mesh, path, left, right, low, high, shapeKey };
					if (gCache) {
						if (gCache.size >= 512) gCache.delete(gCache.keys().next().value);
						gCache.set(shapeKey, geometry);
					}
				}
				group.nativeGeometry = geometry;
			}

			const anchor = this.points[group.first];
			const x = seg.x1 + (anchor.xPosition - seg.point.xPosition) * (xUnit * GAME_SCENE_WIDTH);
			const y = seg.y1 - (anchor.fp - seg.point.fp) * floorUnit;
			const yUnit = floorUnit / speed;
			const absYUnit = Math.abs(yUnit);
			if (!Number.isFinite(x + y + yUnit)) return false;
			const worldWidth = getGuideLineWorldWidth(cvs);
			const fullWidth = getGuideLineWidth(cvs);
			const widthScale = fullWidth / (GAME_LINE_WIDTH * absXUnit);
			const pad = 1.5 * fullWidth * Math.max(1, absYUnit / absXUnit) + 1;
			const gMinX = Math.min(geometry.left * xUnit, geometry.right * xUnit);
			const gMaxX = Math.max(geometry.left * xUnit, geometry.right * xUnit);
			const gMinY = Math.min(geometry.low * yUnit, geometry.high * yUnit);
			const gMaxY = Math.max(geometry.low * yUnit, geometry.high * yUnit);
			if (x + gMaxX + pad < -halfWidth || x + gMinX - pad > halfWidth
				|| y + gMaxY + pad < top || y + gMinY - pad > bottom) return true;

			const spanW = (geometry.right - geometry.left) * absXUnit + fullWidth * 2;
			const spanH = (geometry.high - geometry.low) * absYUnit + fullWidth * 2;
			const allowRaster2D = color.a === 255 && (group.nativeCircUV || (geometry.mesh.xs.length <= 384 && spanW <= 2048 && spanH <= 2048 && spanW * spanH <= GUIDE_ARC_SINGLE_PIXELS));
			if (allowRaster2D) {
				const sxScale = xUnit / camUnit, syScale = yUnit / camUnit;
				let mesh = geometry.textured;
				if (!mesh || mesh.sxScale !== sxScale || mesh.syScale !== syScale || mesh.camUnit !== camUnit || mesh.worldWidth !== worldWidth) {
					const m = geometry.mesh, nRaw = m.xs.length;
					const wxs = new Float64Array(nRaw), wys = new Float64Array(nRaw);
					for (let k = 0; k < nRaw; k++) { wxs[k] = m.xs[k] * sxScale; wys[k] = m.ys[k] * syScale; }
					const sec = nativeStaticGuideSections(wxs, wys, null, worldWidth);
					const keep = [0];
					for (let j = 1; j + 1 < nRaw; j++) {
						const k = keep[keep.length - 1], l = j + 1;
						const ux = wxs[j] - wxs[k], uy = wys[j] - wys[k], vx = wxs[l] - wxs[j], vy = wys[l] - wys[j];
						if (sec.nxs[k] !== sec.nxs[j] || sec.nxs[j] !== sec.nxs[l] ||
							sec.nys[k] !== sec.nys[j] || sec.nys[j] !== sec.nys[l] ||
							ux * vx + uy * vy <= 0 ||
							Math.abs(ux * vy - uy * vx) > 1e-11 * (ux * ux + uy * uy + vx * vx + vy * vy)) {
							keep.push(j);
						}
					}
					keep.push(nRaw - 1);
					const num = keep.length;
					const sig = geometry.shapeKey || group.order;
					const key = (group.nativeCircUV ? 'staticCircUV|' : 'staticJoin|') + [sxScale, syScale, camUnit, worldWidth, sig].join('/');
					mesh = geometry.textured = { key, num, sxScale, syScale, camUnit, worldWidth, radius: fullWidth / 2,
						xs: keep.map(idx => wxs[idx] * camUnit), ys: keep.map(idx => wys[idx] * camUnit),
						nxs: keep.map(idx => sec.nxs[idx] * camUnit), nys: keep.map(idx => sec.nys[idx] * camUnit),
						edges: keep.map((_, idx) => idx / Math.max(1, num - 1)) };
				}
				const tintedKey = mesh.key + '/' + color.r + '/' + color.g + '/' + color.b;
				ctx.save();
				ctx.globalAlpha = 1;
				const compact = !this.player.exportMode && !group.nativeCircUV;
				const painted = paintGuideArc(ctx, cvs, mesh, color, color, tintedKey, x, y, compact);
				ctx.restore();
				if (painted) return true;
			}

			ctx.save();
			ctx.translate(x, y);
			ctx.scale(xUnit, yUnit);
			if (color.a === 255 && geometry.path) {
				if (geometry.transverseBand?.radius !== widthScale) {
					const outer = new Path2D(), middle = new Path2D(), core = new Path2D();
					appendNativeStaticGuide(outer, geometry.mesh, widthScale);
					appendNativeStaticGuide(middle, geometry.mesh, widthScale * 0.8965);
					appendNativeStaticGuide(core, geometry.mesh, widthScale * 0.845);
					geometry.transverseBand = { radius: widthScale, outer, middle, core };
				}
				const tb = geometry.transverseBand;
				ctx.fillStyle = 'rgb(' + color.r + ',' + color.g + ',' + color.b + ')';
				ctx.globalAlpha = 42 / 255;
				ctx.fill(tb.outer);
				ctx.globalAlpha = 90 / 213;
				ctx.fill(tb.middle);
				ctx.globalAlpha = 1;
				ctx.fill(tb.core);
			} else {
				const effScale = widthScale * 0.8965;
				ctx.globalAlpha = (color.a ?? 255) / 255;
				ctx.fillStyle = 'rgb(' + color.r + ',' + color.g + ',' + color.b + ')';
				if (geometry.path) {
					if (geometry.widthAdjusted?.radius !== effScale) {
						const path = new Path2D();
						appendNativeStaticGuide(path, geometry.mesh, effScale);
						geometry.widthAdjusted = { radius: effScale, path };
					}
					ctx.fill(geometry.widthAdjusted.path);
				} else {
					ctx.beginPath();
					appendNativeStaticGuide(ctx, geometry.mesh, effScale);
					ctx.fill();
				}
			}
			ctx.restore();
			return true;
		}


		drawGlStaticJoinedGroup(glr, group, seg, color, halfWidth, top, bottom) {
			const speed = this.player.nativeCurveFrame?.speed;
			const cvs = this.player.canvas;
			const scale = seg.scale;
			const absScale = Math.abs(scale);
			const xUnit = seg.joinUnitX ?? (scale * getPlayfieldWidth(cvs) / GAME_SCENE_WIDTH);
			const floorUnit = seg.joinFloorUnit ?? (cvs.height * getSceneScale(cvs) * visualFloorSpeed(this.player) * scale);
			const unit = cvs.height / CAMERA_HEIGHT;
			if (!(speed > 0 && Math.abs(xUnit) > 0 && Math.abs(floorUnit) > 0 && unit > 0) || !Number.isFinite(speed + xUnit + floorUnit + unit)) return false;
			if (color.a === 0) return true;

			let basePts = group._glBasePoints;
			if (!basePts || basePts.speed !== speed) {
				const shapeKey = getStaticJoinedShapeKey(this.points, group, speed);
				const baseCache = shapeKey ? (this.player._glJoinedBaseCache ||= new Map()) : null;
				basePts = baseCache?.get(shapeKey) || null;
				if (!basePts) {
					const raw = nativeStaticGuidePoints(this.points, group.first, group.last, speed);
					if (!raw || raw.xs.length < 2) return false;
					let rMinX = Infinity, rMaxX = -Infinity, rMinY = Infinity, rMaxY = -Infinity;
					for (let k = 0; k < raw.xs.length; k++) {
						const x = raw.xs[k], y = raw.ys[k];
						if (x < rMinX) rMinX = x; if (x > rMaxX) rMaxX = x;
						if (y < rMinY) rMinY = y; if (y > rMaxY) rMaxY = y;
					}
					basePts = { speed, shapeKey, xs: raw.xs, ys: raw.ys, rMinX, rMaxX, rMinY, rMaxY };
					if (baseCache) {
						if (baseCache.size >= 512) baseCache.delete(baseCache.keys().next().value);
						baseCache.set(shapeKey, basePts);
					}
				}
				group._glBasePoints = basePts;
				group._glScaledMesh = null;
			}

			const anchor = this.points[group.first];
			const ox = seg.x1 + (anchor.xPosition - seg.point.xPosition) * (xUnit * GAME_SCENE_WIDTH);
			const oy = seg.y1 - (anchor.fp - seg.point.fp) * floorUnit;
			if (!Number.isFinite(ox + oy)) return false;
			const yUnit = floorUnit / speed;
			const worldWidth = getGuideLineWorldWidth(cvs);
			const cullMargin = worldWidth * unit * 3 + 4;
			const bMinX = Math.min(basePts.rMinX * xUnit, basePts.rMaxX * xUnit);
			const bMaxX = Math.max(basePts.rMinX * xUnit, basePts.rMaxX * xUnit);
			const bMinY = Math.min(basePts.rMinY * yUnit, basePts.rMaxY * yUnit);
			const bMaxY = Math.max(basePts.rMinY * yUnit, basePts.rMaxY * yUnit);
			if (ox + bMaxX + cullMargin < -halfWidth ||
				ox + bMinX - cullMargin > halfWidth ||
				oy + bMaxY + cullMargin < top ||
				oy + bMinY - cullMargin > bottom) return true;

			const invScale = scale !== 0 ? 1 / scale : 1;
			const baseSx = (xUnit * invScale) / unit, baseSy = (yUnit * invScale) / unit;
			let uMesh = group._glScaledMesh;
			if (!uMesh || uMesh.baseSx !== baseSx || uMesh.baseSy !== baseSy || uMesh.unit !== unit || uMesh.worldWidth !== worldWidth) {
				const shapeKey = basePts.shapeKey;
				const scaledKey = shapeKey ? (shapeKey + '|' + baseSx + '|' + baseSy + '|' + unit + '|' + worldWidth) : null;
				const scaledCache = scaledKey ? (this.player._glJoinedScaledCache ||= new Map()) : null;
				uMesh = scaledCache?.get(scaledKey) || null;
				if (!uMesh) {
					const rxs = basePts.xs, rys = basePts.ys, nRaw = rxs.length;
					const wxs = new Float64Array(nRaw), wys = new Float64Array(nRaw);
					for (let k = 0; k < nRaw; k++) {
						wxs[k] = rxs[k] * baseSx;
						wys[k] = rys[k] * baseSy;
					}
					const sec = nativeStaticGuideSections(wxs, wys, null, worldWidth);
					const keep = [0];
					for (let j = 1; j + 1 < nRaw; j++) {
						const k = keep[keep.length - 1], l = j + 1;
						const ux = wxs[j] - wxs[k], uy = wys[j] - wys[k];
						const vx = wxs[l] - wxs[j], vy = wys[l] - wys[j];
						if (sec.nxs[k] !== sec.nxs[j] || sec.nxs[j] !== sec.nxs[l] ||
							sec.nys[k] !== sec.nys[j] || sec.nys[j] !== sec.nys[l] ||
							ux * vx + uy * vy <= 0 ||
							Math.abs(ux * vy - uy * vx) > 1e-11 * (ux * ux + uy * uy + vx * vx + vy * vy)) {
							keep.push(j);
						}
					}
					keep.push(nRaw - 1);
					const mLen = keep.length;
					const pxs = new Float32Array(mLen), pys = new Float32Array(mLen);
					const pnxs = new Float32Array(mLen), pnys = new Float32Array(mLen);
					let minX1 = Infinity, maxX1 = -Infinity, minY1 = Infinity, maxY1 = -Infinity;
					for (let i = 0; i < mLen; i++) {
						const idx = keep[i];
						const px = wxs[idx] * unit, py = wys[idx] * unit;
						const nx = sec.nxs[idx] * unit, ny = sec.nys[idx] * unit;
						pxs[i] = px; pys[i] = py; pnxs[i] = nx; pnys[i] = ny;
						if (px < minX1) minX1 = px; if (px > maxX1) maxX1 = px;
						if (py < minY1) minY1 = py; if (py > maxY1) maxY1 = py;
					}
					const built = buildLocalGlTriTemplate(pxs, pys, pnxs, pnys, mLen);
					const pad = worldWidth * unit * 2 + 4;
					uMesh = {
						baseSx, baseSy, unit, worldWidth, mLen,
						pxs, pys, pnxs, pnys,
						tpl: built.tpl, nVerts: built.nVerts,
						minX1, maxX1, minY1, maxY1, pad
					};
					if (scaledCache) {
						if (scaledCache.size >= 512) scaledCache.delete(scaledCache.keys().next().value);
						scaledCache.set(scaledKey, uMesh);
					}
				}
				group._glScaledMesh = uMesh;
			}

			const uMinX = Math.min(uMesh.minX1 * scale, uMesh.maxX1 * scale);
			const uMaxX = Math.max(uMesh.minX1 * scale, uMesh.maxX1 * scale);
			const uMinY = Math.min(uMesh.minY1 * scale, uMesh.maxY1 * scale);
			const uMaxY = Math.max(uMesh.minY1 * scale, uMesh.maxY1 * scale);
			if (ox + uMaxX + uMesh.pad < -halfWidth || ox + uMinX - uMesh.pad > halfWidth ||
				oy + uMaxY + uMesh.pad < top || oy + uMinY - uMesh.pad > bottom) return true;

			const rgba = glPackColorAlpha(color, 1);
			if (Math.abs(scale - 1) < 1e-6) {
				glr.emitLineTemplate(uMesh.tpl, uMesh.nVerts, ox, oy, rgba);
			} else {
				const sign = scale < 0 ? -1 : 1;
				const qScale = sign * Math.max(0.05, Math.round(absScale * 64) / 64);
				let zNorm = uMesh.zoomedNormals;
				if (!zNorm || zNorm.qScale !== qScale) {
					const rxs = basePts.xs, rys = basePts.ys, nRaw = rxs.length;
					const zxs = new Float64Array(nRaw), zys = new Float64Array(nRaw);
					const zxMul = baseSx * qScale, zyMul = baseSy * qScale;
					for (let k = 0; k < nRaw; k++) {
						zxs[k] = rxs[k] * zxMul;
						zys[k] = rys[k] * zyMul;
					}
					const zSec = nativeStaticGuideSections(zxs, zys, null, worldWidth);
					const keep = [0];
					for (let j = 1; j + 1 < nRaw; j++) {
						const k = keep[keep.length - 1], l = j + 1;
						const ux = zxs[j] - zxs[k], uy = zys[j] - zys[k];
						const vx = zxs[l] - zxs[j], vy = zys[l] - zys[j];
						if (zSec.nxs[k] !== zSec.nxs[j] || zSec.nxs[j] !== zSec.nxs[l] ||
							zSec.nys[k] !== zSec.nys[j] || zSec.nys[j] !== zSec.nys[l] ||
							ux * vx + uy * vy <= 0 ||
							Math.abs(ux * vy - uy * vx) > 1e-11 * (ux * ux + uy * uy + vx * vx + vy * vy)) {
							keep.push(j);
						}
					}
					keep.push(nRaw - 1);
					const zLen = keep.length;
					const zpxs = new Float32Array(zLen), zpys = new Float32Array(zLen);
					const zpnxs = new Float32Array(zLen), zpnys = new Float32Array(zLen);
					for (let i = 0; i < zLen; i++) {
						const idx = keep[i];
						zpxs[i] = rxs[idx] * baseSx * unit;
						zpys[i] = rys[idx] * baseSy * unit;
						zpnxs[i] = zSec.nxs[idx] * unit;
						zpnys[i] = zSec.nys[idx] * unit;
					}
					zNorm = uMesh.zoomedNormals = { qScale, zLen, zpxs, zpys, zpnxs, zpnys };
				}
				glr.emitScaledLineTemplate(zNorm.zpxs, zNorm.zpys, zNorm.zpnxs, zNorm.zpnys, zNorm.zLen, scale, ox, oy, rgba);
			}
			return true;
		}

		draw(tick, drawRingsOnly = false, begin = 0, end = this.activeSegmentCount) {
			// 不可见时跳过绘制
			if (this.nowAlpha <= 0.001 || this.activeSegmentCount === 0) return;

			const ctx = this.player.ctx;
			const cvs = this.player.canvas;
			const halfWidth = cvs.width / 2;
			const top = drawRingsOnly ? 0 : -cvs.height / 2 - this.player.getJudgeLineOffset();
			const bottom = top + cvs.height;

			// 大多判定环绘制轮次在当前 tick 没有可画的线段。
			// 等到第一笔实际绘制时，再调整绘图上下文。
			let saved = false;
			let meshOpen = false, lastGroup = null, lastIndex = -1;
			let nativeDrawnGroup = null, attemptedCircGroup = null;
			const padding = drawRingsOnly ? 0 : getGuideLineWidth(cvs) / 2;
			let lineOverride, colorResolved = false, visibleColor;
			const mesh = this.player.judgedLineMesh ||= { xs: [], ys: [], nxs: [], nys: [] };

			for (let i = begin; i < end; i++) {
				const seg = this.segmentPool[i];
				if (drawRingsOnly ? !seg.ringVisible : !seg.lineVisible) continue;
				const { point, nextPoint, x1, y1, x2, y2, scale } = seg;

				if (drawRingsOnly) {
					// 仅绘制判定环
					const glr = this.player._activeGl;
					if (!glr && !saved) {
						ctx.save();
						ctx.globalAlpha = this.nowAlpha;
						saved = true;
					}
					this.drawJudgeRing(ctx, tick, seg);
				} else {
					const group = this.judgedLineGroups[seg.index];
					if (nativeDrawnGroup && nativeDrawnGroup === group) continue;
					const glr = this.player._activeGl;
					if (glr && group && (group.first < group.last || group.nativeCircUV)) {
						if (!colorResolved) {
							colorResolved = true;
							lineOverride = getCurrentGuideColorWithIndex(this.lineColor, tick, this.lineColorIndex);
						}
						const rawCol = this.points[group.first].color || DEFAULT_JUDGED_LINE_COLOR;
						const col = lineOverride ? mixColor(rawCol, lineOverride) : rawCol;
						if (this.drawGlStaticJoinedGroup(glr, group, seg, col, halfWidth, top, bottom)) {
							nativeDrawnGroup = group;
							if (col.a !== 0) visibleColor = col;
							continue;
						}
					}
					if (!glr && !meshOpen && group && !group.nativeJoin && !group.nativeCircUV
						&& seg.index === group.first && group.last === group.first + 1 && i+1 < end) {
						if (!colorResolved) {
							colorResolved = true;
							lineOverride = getCurrentGuideColorWithIndex(this.lineColor, tick, this.lineColorIndex);
						}
						const raw = this.points[group.first].color || DEFAULT_JUDGED_LINE_COLOR;
						const color = lineOverride ? mixColor(raw, lineOverride) : raw;
						if (this.drawNativeRightAngleGuide(ctx, group, seg, this.segmentPool[i+1], color, padding)) {
							nativeDrawnGroup = group;
							visibleColor = color;
							continue;
						}
					}
					if (!glr && group?.nativeCircUV) {
						if (nativeDrawnGroup === group) continue;
						if (attemptedCircGroup !== group) {
							attemptedCircGroup = group;
							if (!colorResolved) {
								colorResolved = true;
								lineOverride = getCurrentGuideColorWithIndex(this.lineColor, tick, this.lineColorIndex);
							}
							const firstColor = this.points[group.first].color;
							const color = lineOverride ? mixColor(firstColor, lineOverride) : firstColor;
							if (this.drawNativeJoinedGuide(ctx, group, seg, color, halfWidth, top, bottom)) {
								nativeDrawnGroup = group;
								if (color.a !== 0) visibleColor = color;
								continue;
							}
						}
					}
					if (!glr && group && group.first < group.last) {
						if (nativeDrawnGroup === group) continue;
						if (meshOpen) {
							this.finishJudgedLineMesh(ctx, mesh, lastIndex === lastGroup.last);
							meshOpen = false;
						}
						if (!colorResolved) {
							colorResolved = true;
							lineOverride = getCurrentGuideColorWithIndex(this.lineColor, tick, this.lineColorIndex);
						}
						const firstColor = this.points[group.first].color;
						const color = lineOverride ? mixColor(firstColor, lineOverride) : firstColor;
						if (this.drawNativeJoinedGuide(ctx, group, seg, color, halfWidth, top, bottom)) {
							nativeDrawnGroup = group;
							if (color.a !== 0) visibleColor = color;
							continue;
						}
					}
					if (Math.max(x1, x2) + padding < -halfWidth || Math.min(x1, x2) - padding > halfWidth
						|| Math.max(y1, y2) + padding < top || Math.min(y1, y2) - padding > bottom) continue;

					// 同一 tick 和绘制区间，两个端点使用同一轨道颜色。
					if (!colorResolved) {
						colorResolved = true;
						lineOverride = getCurrentGuideColorWithIndex(this.lineColor, tick, this.lineColorIndex);
					}
					const c1 = point.color || DEFAULT_JUDGED_LINE_COLOR;
					const c2 = nextPoint.color || DEFAULT_JUDGED_LINE_COLOR;
					if (c1.a === 0 && c2.a === 0) continue;
					const mixedColor1 = lineOverride ? mixColor(c1, lineOverride) : c1;
					const mixedColor2 = lineOverride && c1 !== c2 ? mixColor(c2, lineOverride) :
						(c1 === c2 ? mixedColor1 : c2);
					visibleColor = mixedColor1;
					if (!glr && !saved) {
						ctx.save();
						ctx.globalAlpha = 1;
						saved = true;
					}
					const easeType = point.easeType;
					const merge = !this.player._activeGl && !!group && group.first !== group.last && sameJudgedLineColor(mixedColor1, mixedColor2);
					const dx = x2 - x1;
					const affine = dx === 0 || (easeTable[easeType] || easeTable[0]) === easeTable[0]
						|| easeType === 13 || easeType === 14;
					let stride = 1;
					// 独立的直线不会生成中间顶点；合并的直线仍保留接缝样点。
					if (merge || !affine) {
						const state = this.player.nativeCurveFrame;
						stride = curveStrideForEndpoints(point, nextPoint, state,
							this.player.canvasInstances[point.canvasIndex], this.player.canvasInstances[nextPoint.canvasIndex]);
					}
					if (meshOpen && (!merge || group !== lastGroup || seg.index !== lastIndex + 1
						|| Math.abs(x1 + getEaseValue(easeType, 0) * dx - mesh.x) > 1e-9 || Math.abs(y1 - mesh.y) > 1e-9)) {
						this.finishJudgedLineMesh(ctx, mesh, lastIndex === lastGroup.last);
						meshOpen = false;
					}
					if (merge) {
						if (!meshOpen) {
							this.beginJudgedLineMesh(ctx, mesh, getRGBAString(mixedColor1), seg.index === group.first);
							meshOpen = true;
						}
						this.appendJudgedLineCurve(mesh, point, x1, y1, x2, y2, padding, stride, true);
						lastGroup = group;
						lastIndex = seg.index;
					} else {
						this.drawCurve(ctx, point, x1, y1, x2, y2, mixedColor1, mixedColor2, scale, 1, stride, nextPoint, padding, top, bottom);
					}
				}
			}

			if (meshOpen) this.finishJudgedLineMesh(ctx, mesh, lastIndex === lastGroup.last);
			if (visibleColor) {
				this.lastColor = { ...visibleColor };
				this.nowColor = { ...visibleColor };
			}
			// 仅在绘制保存过上下文时恢复整体 alpha。
			if (saved) ctx.restore();
		}

		drawCurve(ctx, point, x1, y1, x2, y2, color1, color2, scale, fadeAlpha = 1, stride = 1, nextPoint = null, activeRadius, visTop = -Infinity, visBot = Infinity) {
			const glr = this.player._activeGl;
			const easeType = point.easeType;
			const stepHorizontal = (easeType === 13 || easeType === 14) && y1 === y2;
			const degenerate = (x1 === x2 && y1 === y2) || stepHorizontal;
			const dotX = easeType === 14 ? x2 : x1;
			if (glr) {
				const width = activeRadius ?? getGuideLineWidth(this.player.canvas) / 2;
				if (degenerate) {
					if (color1.a === 0 && color2.a === 0) return;
					glr.emitLineDot(dotX, y1, width, color1, fadeAlpha, color2);
					return;
				}
				const dx = x2 - x1;
				const table = easeTable[easeType] || easeTable[0];
				const straight = dx === 0 || table === easeTable[0] || easeType === 13 || easeType === 14;
				if (straight) {
					glr.emitLineStraight(easeType === 14 ? x2 : x1, y1, easeType === 13 ? x1 : x2, y2, width, color1, color2, fadeAlpha, visTop, visBot);
					return;
				}
				if (nextPoint) {
					const cv = this.player.canvasInstances;
					const input = guideArcEndpoints(point, nextPoint, this.player.nativeCurveFrame,
						cv?.[point.canvasIndex], cv?.[nextPoint.canvasIndex]);
					if (input) {
						const scratch = this.player._glDynArcScratch ||= { xs: [], ys: [], nxs: [], nys: [], edges: [] };
						const isStatic = !input.dynamic;
						const fGeom = this.player._lineProjectionFrame;
						const unitDx = isStatic && fGeom ? (nextPoint.xPosition - point.xPosition) * fGeom.fieldWidth : dx;
						const unitDy = isStatic && fGeom ? -(nextPoint.fp - point.fp) * fGeom.floorUnit : (y2 - y1);
						const ox = isStatic ? x1 : 0, oy = isStatic ? y1 : 0;
						const worldWidth = getGuideLineWorldWidth(this.player.canvas);
						const arc = isStatic
							? getGlStaticGuideArc(this.player, table, easeType, stride, unitDx, unitDy, width, input, fGeom ? this.player.nativeCurveFrame.xyScale : input.zoom, worldWidth)
							: (buildGlGuideArcMesh(scratch, table, stride, x1, y1, x2, y2, width, input, worldWidth) ? scratch : null);
						if (arc) {
							let arcScale = 1, customNxs = null, customNys = null;
							if (isStatic && fGeom && Math.abs(scale - 1) >= 1e-6) {
								arcScale = scale;
								const minC = arc.minChordLen1 ?? Infinity;
								if (scale < 0 || minC < 2 * worldWidth || minC * Math.abs(scale) < 2 * worldWidth) {
									const zn = getGlZoomArcNormals(arc, scale);
									customNxs = zn.nxs;
									customNys = zn.nys;
								}
							}
							glr.emitLineArcMesh(arc, ox, oy, color1, color2, isStatic, fadeAlpha, arcScale, visTop, visBot, customNxs, customNys);
							return;
						}
					}
				}
				const mesh = this.player.judgedLineMesh ||= { xs: [], ys: [], nxs: [], nys: [] };
				mesh.hasPoint = mesh.hasEdge = false;
				mesh.num = 0;
				this.appendJudgedLineCurve(mesh, point, x1, y1, x2, y2, width, stride);
				if (mesh.hasEdge) {
					saveJudgedLineCrossSection(mesh, mesh.x, mesh.y, mesh.nx * mesh.radius, mesh.ny * mesh.radius);
					glr.emitLineArcMesh(mesh, 0, 0, color1, color2, false, fadeAlpha, 1, visTop, visBot);
				}
				return;
			}
			const uniform = color1.r === color2.r && color1.g === color2.g &&
				color1.b === color2.b && color1.a === color2.a;
			if (degenerate) {
				// 官方 LineRenderer 对任意重合段及水平阶跃段 (easeType 13/14, y1 === y2) 均绘制两端圆角线帽。
				if (color1.a === 0 && color2.a === 0) return;

				const radius = (activeRadius ?? getGuideLineWidth(this.player.canvas) / 2) * 0.8965;
				const diagonal = radius * Math.SQRT1_2;
				if (activeRadius === undefined) {
					ctx.save();
					ctx.globalAlpha = fadeAlpha;
				}
				if (uniform) {
					ctx.fillStyle = getRGBAString(color1);
					ctx.beginPath();
					ctx.moveTo(dotX + radius, y1);
					ctx.lineTo(dotX + diagonal, y1 + diagonal);
					ctx.lineTo(dotX, y1 + radius);
					ctx.lineTo(dotX - diagonal, y1 + diagonal);
					ctx.lineTo(dotX - radius, y1);
					ctx.lineTo(dotX - diagonal, y1 - diagonal);
					ctx.lineTo(dotX, y1 - radius);
					ctx.lineTo(dotX + diagonal, y1 - diagonal);
					ctx.closePath();
					ctx.fill();
				} else {
					if (color1.a > 0) {
						ctx.fillStyle = getRGBAString(color1);
						ctx.beginPath();
						appendJudgedLineCap(ctx, dotX, y1, 0, -radius, true);
						ctx.fill();
					}
					if (color2.a > 0) {
						ctx.fillStyle = getRGBAString(color2);
						ctx.beginPath();
						appendJudgedLineCap(ctx, dotX, y1, 0, radius, true);
						ctx.fill();
					}
				}
				if (activeRadius === undefined) ctx.restore();
				return;
			}

			const dx = x2 - x1;
			const table = easeTable[easeType] || easeTable[0];
			const width = activeRadius ?? getGuideLineWidth(this.player.canvas) / 2;
			if (dx !== 0 && table !== easeTable[0] && easeType !== 13 && easeType !== 14 && nextPoint) {
				const cv = this.player.canvasInstances;
				const input = guideArcEndpoints(point, nextPoint, this.player.nativeCurveFrame,
					cv?.[point.canvasIndex], cv?.[nextPoint.canvasIndex]);
				if (input) {
					const scratch = this.player.guideArcMesh ||= { xs: [], ys: [], nxs: [], nys: [] };
					const isStatic = !input.dynamic;
					const fGeom = this.player._lineProjectionFrame;
					const useScaledCache = isStatic && fGeom && Math.abs(scale - 1) >= 1e-6;
					const canRasterCache = isStatic && (Math.abs(scale - 1) < 1e-6 || this.player._cameraScaleSteady);
					const key = canRasterCache && guideArcCacheKey(input, easeType, stride, dx, y2-y1, width, color1, color2);
					const ox = isStatic ? x1 : 0, oy = isStatic ? y1 : 0;
					let arc = null;
					if (key && guideArcCache.has(key)) {
						arc = scratch;
					} else if (useScaledCache && scale > 0) {
						const unitDx = (nextPoint.xPosition - point.xPosition) * fGeom.fieldWidth;
						const unitDy = -(nextPoint.fp - point.fp) * fGeom.floorUnit;
						const unitArc = getStaticGuideArc(this.player, scratch, table, easeType, stride, unitDx, unitDy, width, input, this.player.nativeCurveFrame.xyScale);
						if (unitArc && (unitArc.minChordLen1 ?? 0) >= 4 * width && (unitArc.minChordLen1 ?? 0) * scale >= 4 * width) {
							const n = unitArc.num;
							scratch.xs.length = n; scratch.ys.length = n;
							scratch.nxs.length = n; scratch.nys.length = n;
							for (let i = 0; i < n; i++) {
								scratch.xs[i] = unitArc.xs[i] * scale;
								scratch.ys[i] = unitArc.ys[i] * scale;
								scratch.nxs[i] = unitArc.nxs[i];
								scratch.nys[i] = unitArc.nys[i];
							}
							scratch.edges = unitArc.edges;
							scratch.num = n;
							scratch.radius = unitArc.radius;
							scratch._monotonicY = unitArc._monotonicY;
							scratch._localBounds = null;
							scratch._triBuiltLen = 0;
							scratch._colorSig = null;
							arc = scratch;
						} else {
							arc = getStaticGuideArc(this.player, scratch, table, easeType, stride, dx, y2-y1, width, input);
						}
					} else if (isStatic) {
						arc = getStaticGuideArc(this.player, scratch, table, easeType, stride, dx, y2-y1, width, input);
					} else {
						arc = buildGuideArcMesh(scratch, table, stride, x1-ox, y1-oy, x2-ox, y2-oy, width, input) ? scratch : null;
					}
					if (arc) {
						if (activeRadius === undefined) { ctx.save(); ctx.globalAlpha = fadeAlpha; }
						const canvas = this.player.canvas;
						const compactTiles = !this.player.exportMode && canvas.width * canvas.height >= GUIDE_ARC_COMPACT_MIN_PIXELS;
						const painted = paintGuideArc(ctx, canvas, arc, color1, color2, key, ox, oy, compactTiles);
						if (activeRadius === undefined) ctx.restore();
						if (painted) return;
					}
				}
			}
			const straight = dx === 0 || table === easeTable[0] || easeType === 13 || easeType === 14;
			const gx1 = easeType === 14 ? x2 : x1;
			const gx2 = easeType === 13 ? x1 : x2;
			if (straight && !uniform) {
				if (activeRadius === undefined) { ctx.save(); ctx.globalAlpha = fadeAlpha; }
				const painted = paintGradientStraightGuide(ctx, this.player.canvas,
					gx1, y1, gx2, y2, width,
					gx1, y1, gx2, y2, color1, color2);
				if (activeRadius === undefined) ctx.restore();
				if (painted) return;
			}
			let style;
			if (uniform) {
				style = getRGBAString(color1);
			} else {
				// 阶跃缓动 (easeType 13/14) 的渐变轴对齐竖直段自身端点，与 WebGL 及官方一致。
				const gradient = ctx.createLinearGradient(straight ? gx1 : x1, y1, straight ? gx2 : x2, y2);
				gradient.addColorStop(0, getRGBAString(color1));
				gradient.addColorStop(1, getRGBAString(color2));
				style = gradient;
			}
			// 主线绘制已保存上下文；独立调用仍保持原来的恢复语义。
			if (activeRadius === undefined) {
				ctx.save();
				ctx.globalAlpha = fadeAlpha;
			}
			if (straight) {
				ctx.fillStyle = style;
				// 直段可用一次横向渐变采样原横截面；不同颜色的曲线不套用一张直线遮罩。
				fillStraightJudgedLine(ctx, gx1, y1, gx2, y2,
					width, uniform ? color1 : null);
				if (activeRadius === undefined) ctx.restore();
				return;
			}
			const mesh = this.player.judgedLineMesh ||= { xs: [], ys: [], nxs: [], nys: [] };
			this.beginJudgedLineMesh(ctx, mesh, style, true);
			this.appendJudgedLineCurve(mesh, point, x1, y1, x2, y2,
				width, stride);
			this.finishJudgedLineMesh(ctx, mesh, true);
			if (activeRadius === undefined) ctx.restore();
		}

		beginJudgedLineMesh(ctx, mesh, style, beginCap) {
			mesh.hasPoint = mesh.hasEdge = false;
			mesh.num = 0;
			mesh.beginCap = beginCap;
			ctx.fillStyle = style;
			ctx.beginPath();
		}

		appendJudgedLineCurve(mesh, point, x1, y1, x2, y2, radius, stride, joins = false) {
			const dx = x2 - x1, dy = y2 - y1, easeType = point.easeType;
			const table = easeTable[easeType] || easeTable[0];
			const from = getEaseValue(easeType, 0), to = table[EASE_SAMPLES];
			const px = from === 0 ? x1 : from === 1 ? x2 : x1 + from * dx;
			if (!mesh.hasPoint || Math.abs(px - mesh.x) > 1e-9 || Math.abs(y1 - mesh.y) > 1e-9)
				appendJudgedLinePoint(mesh, px, y1, radius);
			const affine = dx === 0 || table === easeTable[0] || easeType === 13 || easeType === 14;
			if (affine && joins) {
				// Retain native-length chords on BOTH sides of a join so its
				// shifted cross-section never tapers an entire straight leg.
				const ex = (to - from) * dx, last = Math.floor((EASE_SAMPLES - 1) / stride) * stride;
				for (let i = stride; i <= last; i += stride) {
					if (i > 2 * stride && i < last - stride) i = last - stride;
					appendJudgedLinePoint(mesh, px + ex * (i / EASE_SAMPLES), y1 + dy * (i / EASE_SAMPLES), radius);
				}
			} else if (!affine) {
				const yStep = dy / EASE_SAMPLES;
				for (let i = stride; i < EASE_SAMPLES; i += stride)
					appendJudgedLinePoint(mesh, x1 + table[i] * dx, y1 + i * yStep, radius);
			}
			appendJudgedLinePoint(mesh, to === 0 ? x1 : to === 1 ? x2 : x1 + to * dx, y2, radius);
		}

		finishJudgedLineMesh(ctx, mesh, endCap) {
			if (!mesh.hasEdge) return;
			const nx = mesh.nx * mesh.radius, ny = mesh.ny * mesh.radius;
			saveJudgedLineCrossSection(mesh, mesh.x, mesh.y, nx, ny);
			const {xs, ys, nxs, nys, num} = mesh;
			const end = num - 1;
			let folded = false;
			for (let i = 1; i < num; i++) {
				const x0 = xs[i - 1] + nxs[i - 1], y0 = ys[i - 1] + nys[i - 1];
				const x1 = xs[i] + nxs[i], y1 = ys[i] + nys[i];
				const x2 = xs[i] - nxs[i], y2 = ys[i] - nys[i];
				const x3 = xs[i - 1] - nxs[i - 1], y3 = ys[i - 1] - nys[i - 1];
				if ((x1 - x0) * (y2 - y0) > (y1 - y0) * (x2 - x0)
					|| (x2 - x0) * (y3 - y0) > (y2 - y0) * (x3 - x0)) {
					folded = true;
					break;
				}
			}
			const eff = 0.8965;
			const enx = nx * eff, eny = ny * eff;
			if (!folded) {
				ctx.moveTo(xs[0] + nxs[0] * eff, ys[0] + nys[0] * eff);
				for (let i = 1; i < num; i++) ctx.lineTo(xs[i] + nxs[i] * eff, ys[i] + nys[i] * eff);
				if (endCap) appendJudgedLineCap(ctx, xs[end], ys[end], enx, eny, false);
				else ctx.lineTo(xs[end] - enx, ys[end] - eny);
				for (let i = end - 1; i >= 0; i--) ctx.lineTo(xs[i] - nxs[i] * eff, ys[i] - nys[i] * eff);
				if (mesh.beginCap) appendJudgedLineCap(ctx, xs[0], ys[0], -nxs[0] * eff, -nys[0] * eff, false);
				ctx.closePath();
			} else {
				for (let i = 1; i < num; i++)
					appendJudgedLineQuad(ctx, xs[i - 1], ys[i - 1], nxs[i - 1] * eff, nys[i - 1] * eff,
						xs[i], ys[i], nxs[i] * eff, nys[i] * eff);
				if (mesh.beginCap) appendJudgedLineCap(ctx, xs[0], ys[0], -nxs[0] * eff, -nys[0] * eff);
				if (endCap) appendJudgedLineCap(ctx, xs[end], ys[end], enx, eny);
			}
			ctx.fill();
		}


		drawJudgeRing(ctx, tick, segment) {
			const glr = this.player._activeGl;
			const { point, nextPoint, x1, y1, x2, y2, scale } = segment;
			const absScale = Math.abs(scale);
			if (!(absScale > 0) || !Number.isFinite(absScale)) return;
			if (glr) {
				const cvs = this.player.canvas;
				const x = segment._cachedRingX !== undefined ? segment._cachedRingX : getLineXAtJudge(point, nextPoint, tick, x1, y1, x2, y2);
				const ringColor = getCurrentJudgeRingColor(this.judgeRingColor, tick, this.ringColorIndex);
				if (!ringColor || ringColor.a === 0) return;
				const ringRadius = 0.5 * ((532 / 100) * (15 / 128)) * absScale * getSceneUnit(cvs);
				const rgba = glPackColorAlpha(ringColor, this.nowAlpha);
				const ringTex = this.player.texReady('Ring_40px') ? glr.getSpriteTex(this.player.textures.Ring_40px, 'Ring_40px', true) : null;
				if (ringTex) glr.emitQuadCentered(ringTex.tex, x - ringRadius, -ringRadius, x + ringRadius, ringRadius, 0, 0, 1, 1, rgba);
				else glr.emitRingStrokeCentered(x, 0, 0.5 * ((472 / 100) * (15 / 128)) * absScale * getSceneUnit(cvs), ((40 / 100) * (15 / 128)) * absScale * getSceneUnit(cvs), rgba);
				return;
			}
			const cvs = this.player.canvas;
			const x = segment._cachedRingX !== undefined ? segment._cachedRingX : getLineXAtJudge(point, nextPoint, tick, x1, y1, x2, y2);
			const y = 0; // 判定线始终在 y=0

			// 通过颜色索引获取判定环颜色
			const ringColor = getCurrentJudgeRingColor(this.judgeRingColor, tick, this.ringColorIndex);

			// 判定环直接使用谱面的环颜色，轨道颜色不参与混合。
			if (!ringColor || ringColor.a === 0) return;

			const ringRadius = 0.5 * JUDGE_RING_WORLD_DIAMETER * absScale * getSceneUnit(cvs);

			ctx.save();
			// 有 Ring_40px.png 就使用该贴图
			if (this.player.texReady('Ring_40px')) {
				ctx.globalAlpha *= ringColor.a / 255;
				const sz = ringRadius * 2;
				const tex = this.player.textures.Ring_40px;
				const rasterSize = Math.min(
					tex.naturalWidth || 512,
					Math.max(128, Math.ceil(sz))
				);
				const tinted = tintImgCached(tex, ringColor, rasterSize, rasterSize);
				ctx.drawImage(tinted, x - sz/2, y - sz/2, sz, sz);
			} else {
				ctx.beginPath();
				ctx.strokeStyle = getRGBAString(ringColor);
				ctx.lineWidth = ((40 / 100) * (15 / 128)) * absScale * getSceneUnit(cvs);
				ctx.arc(x, y, 0.5 * ((472 / 100) * (15 / 128)) * absScale * getSceneUnit(cvs), 0, Math.PI * 2);
				ctx.stroke();
			}
			ctx.restore();
		}
	}

	// ============================================================
	// 8. 音符对象
	// 绘制 Tap、Drag、Hold 音符
	// ============================================================

	class NoteObject {
		constructor(player, index, info, lineInfo, emissionIndex = index, holdProfile, ownerLine = null) {
			this.player = player;
			this.index = index;
			this.emissionIndex = emissionIndex;
			this.info = info;
			this.lineInfo = lineInfo;
			this.ownerLine = ownerLine;
			this.points = lineInfo.linePoints || [];
			this.otherInfo = info.otherInformations || [];
			this.holdTailSeconds = info.type === 2 && Number.isFinite(this.otherInfo[0])
				? tickToSeconds(this.otherInfo[0], player.chart.bpmShifts, player.chart.bPM)
				: null;

			this.isHit = false;
			this.isAudioHit = false;
			this.isPlayHit = false;
			this.isBad = false;
			this.isTailHit = false; // 长按尾部命中标记
			this._nativeActivated = false; // 官方 NoteControl.ActiveNotes 单向激活锁存
			if (this.holdTailSeconds !== null && holdProfile) {
				const gate = watchShortHoldThreshold(player.chart, holdProfile, info.time, this.otherInfo[0]);
				if (Number.isFinite(gate)) {
					this.shortHoldTailEffectTime = firstWatchTimePastJudgeThreshold(gate);
					const dueTick = secondsToTick(this.shortHoldTailEffectTime, player.chart.bpmShifts, player.chart.bPM);
					this.shortHoldTailEffectLateTick = Math.max(this.otherInfo[0], dueTick) + .5;
				}
			}

			// 查找该音符时间点对应的判定线线段（与原版 LevelControl.Start 一致）
			this.nativeNoteOwner = nativeNoteOwner(this.points, info.time);
			this.nativeHoldLocalDepth = null;
			const segment = this.nativeNoteOwner.segmentIndex;
			this.ownerGroup = ownerLine?.judgedLineGroups?.[segment] || null;
			this.foundPoints = this.points.length
				? [this.points[segment], this.points[segment + 1] || this.points[segment]]
				: [null, null];

			// 优先采用谱面预写入的 floorPosition（与原版 LevelControl.Start / SetNotes 一致）
			const canvasObj = player.canvasInstances[this.foundPoints[0]?.canvasIndex];
			if (Number.isFinite(info.floorPosition)) {
				this.fp = info.floorPosition;
			} else if (canvasObj) {
				const timeSeconds = tickToSeconds(info.time, player.chart.bpmShifts, player.chart.bPM);
				this.fp = canvasObj.speedToFP(timeSeconds);
			} else {
				this.fp = 0;
			}

			this.frameVisible = false;
		}

		findPoints(tick) {
			if (this.points.length === 0) return [null, null];
			if (this.points.length === 1) return [this.points[0], this.points[0]];
			const seg = findActiveRingSegmentIndex(this.points, tick);
			return [this.points[seg], this.points[seg + 1]];
		}

		getHitEffectX(hitTick, fallbackX) {
			const [point, nextPoint] = this.findPoints(hitTick);
			const canvas = this.player.canvasInstances[point?.canvasIndex];
			const nextCanvas = this.player.canvasInstances[nextPoint?.canvasIndex];
			if (!canvas || !nextCanvas) return fallbackX;

			const cvs = this.player.canvas;
			const width = getPlayfieldWidth(cvs);
			const sceneScale = getSceneScale(cvs);
			const speed = visualFloorSpeed(this.player);
			const chart = this.player.chart;
			const scaleKeys = chart.cameraMove?.scaleKeyPoints;
			const camXKeys = chart.cameraMove?.xPositionKeyPoints;
			const camScale = (scaleKeys?.length ? findValue(hitTick, scaleKeys, 1) : 1) * this.player.scale;
			const camX = camXKeys?.length ? findValue(hitTick, camXKeys, 0) : 0;
			const hitSec = tickToSeconds(hitTick, chart.bpmShifts, chart.bPM);
			const c1x = (findValue(hitTick, canvas.xM, 0) - camX) * camScale * width;
			const c2x = (findValue(hitTick, nextCanvas.xM, 0) - camX) * camScale * width;
			const c1Cur = canvas._speedCursor;
			const c2Cur = nextCanvas._speedCursor;
			const c1fp = canvas.speedToFP(hitSec);
			const c2fp = nextCanvas.speedToFP(hitSec);
			canvas._speedCursor = c1Cur;
			nextCanvas._speedCursor = c2Cur;
			const x1 = point.xPosition * camScale * width + c1x;
			const x2 = nextPoint.xPosition * camScale * width + c2x;
			const y1 = -(point.fp - c1fp) * cvs.height * sceneScale * speed * camScale;
			const y2 = -(nextPoint.fp - c2fp) * cvs.height * sceneScale * speed * camScale;
			const x = getLineXAtJudge(point, nextPoint, hitTick, x1, y1, x2, y2);
			return Number.isFinite(x) ? x : fallbackX;
		}

		isHoldTailDue(tick, time) {
			return this.shortHoldTailEffectTime === undefined
				? tick > this.otherInfo[0] : time >= this.shortHoldTailEffectTime;
		}

		isNativeOwnerLineVisible() {
			const line = this.ownerLine;
			if (!line) return true;
			const outer = line._nativeOuterVisible;
			if (outer === false) return false;
			if (outer !== true) return true;
			const group = this.ownerGroup;
			const canvases = this.player.canvasInstances;
			if (group && group.first !== group.last) {
				if (group.windowFrame === line.judgedlineFrame) return group.windowVisible !== false;
				const gStart = this.points[group.first], gEnd = this.points[group.last + 1];
				const vis = judgedLineWindowOverlaps(gStart, gEnd, canvases[gStart?.canvasIndex], canvases[gEnd?.canvasIndex]);
				return vis !== false;
			}
			const p0 = this.foundPoints[0], p1 = this.foundPoints[1];
			if (!p0 || !p1) return true;
			const vis = judgedLineWindowOverlaps(p0, p1, canvases[p0.canvasIndex], canvases[p1.canvasIndex]);
			return vis !== false;
		}

		prepare(tick, scale, headScale = this.getHoldHeadScale(tick), suppressJudgement = false, timeSeconds, frameGeom = null) {
			this.frameVisible = false;

			// Tap/Drag 自动判定后不再提交本体；跳转标记的已判定音符也不绘制。
			const isHold = this.info.type === 2;
			if (!isHold && this.isHit) return;

			const shortTail = isHold && this.shortHoldTailEffectTime !== undefined;
			const now = shortTail
				? (timeSeconds ?? tickToSeconds(tick, this.player.chart.bpmShifts, this.player.chart.bPM)) : timeSeconds;
			const tailDue = !suppressJudgement && isHold && !this.isTailHit && this.isHoldTailDue(tick, now);
			// 画面仍按原谱尾点收缩；延迟的尾判定不依赖头部是否还可见。
			if (isHold && !(headScale > 0) && !(shortTail && tailDue)) return;

			const cvs = frameGeom ? frameGeom.cvs : this.player.canvas;

			// 查找判定线当前的位置
			const points = this.foundPoints;
			if (!points[0]) return;

			const canvasObj = this.player.canvasInstances[points[0].canvasIndex];
			const nextCanvasObj = this.player.canvasInstances[points[1]?.canvasIndex];

			if (!canvasObj) return;

			const floorSpeed = frameGeom ? frameGeom.floorSpeed : visualFloorSpeed(this.player);
			const nativeSpeed = frameGeom ? frameGeom.nativeSpeed : (floorSpeed * CAMERA_HEIGHT);
			const height = frameGeom ? frameGeom.height : (cvs.height * getSceneScale(cvs) * floorSpeed * scale);
			const topCull = frameGeom ? frameGeom.topCull : (-cvs.height * 1.5);
			let y = -(this.fp - canvasObj.fp) * height;

			// 对齐官方 NoteControl.ActiveNotes：先检查所属线段 lineInformation.isVisible，再按静态/动态/Hold 分支执行单向激活锁存。
			if (!this._nativeActivated) {
				if (isHold && tick > this.info.time) {
					this._nativeActivated = true;
				} else if (this.isNativeOwnerLineVisible()) {
					if (isHold || !(Number.isFinite(nativeSpeed) && nativeSpeed > 0)) {
						this._nativeActivated = true;
					} else {
						const f = nativeF32;
						const ahead = f(8 / nativeSpeed);
						if (!this.nativeNoteOwner.moving) {
							if (f(ahead + f(canvasObj.fp)) > f(this.fp)) this._nativeActivated = true;
						} else {
							const p0 = points[0], p1 = points[1];
							const c1 = nextCanvasObj ?? canvasObj;
							if (f(ahead + f(canvasObj.fp)) > f(p0.fp) || (p1 && f(ahead + f(c1.fp)) > f(p1.fp))) {
								this._nativeActivated = true;
							}
						}
					}
				}
			}

			if (tick <= this.info.time && !tailDue) {
				if (!this._nativeActivated) return;
				if (!isHold && y < topCull) return;
			}

			const width = frameGeom ? frameGeom.width : (scale * getPlayfieldWidth(cvs));
			const x1 = points[0].xPosition * width + canvasObj.x;
			let x = x1;

			if (points[1] && points[0] !== points[1]) {
				const nextCanvas = nextCanvasObj ?? canvasObj;
				const x2 = points[1].xPosition * width + nextCanvas.x;
				const y1 = -(points[0].fp - canvasObj.fp) * height;
				const y2 = -(points[1].fp - nextCanvas.fp) * height;
				const renderedSpan = y2 - y1;
				// 对齐官方 NoteControl.SetNotes / GetEaseWithProgress：零高水平段 (y1 === y2) 回退至 table[0]。
				const progress = Number.isFinite(renderedSpan) && renderedSpan !== 0
					? (y - y1) / renderedSpan
					: 0;
				x = x1 + getEaseValue(points[0].easeType, progress) * (x2 - x1);
			}

			// 正在按住的 Hold 跟随判定环的同一交点；官方 HoldControl.Update 在线组离开地板窗口时钉回所属段起点 X。
			if (this.info.type === 2 && tick > this.info.time) {
				if (this.ownerLine && this.ownerLine._ringGroupActive === false) {
					x = x1;
				} else {
					const [currentPoint, nextPoint] = this.findPoints(tick);
					const curCanvas = this.player.canvasInstances[currentPoint?.canvasIndex];
					const nextCanvas = this.player.canvasInstances[nextPoint?.canvasIndex];
					if (curCanvas && nextCanvas) {
						const cx1 = currentPoint.xPosition * width + curCanvas.x;
						const cx2 = nextPoint.xPosition * width + nextCanvas.x;
						const cy1 = -(currentPoint.fp - curCanvas.fp) * height;
						const cy2 = -(nextPoint.fp - nextCanvas.fp) * height;
						x = getLineXAtJudge(currentPoint, nextPoint, tick, cx1, cy1, cx2, cy2);
					}
				}
			}

			// 延长的是头部可见时间，不在补帧、延迟回调或冷启时补放旧的 Hold 打击特效。
			const canEmitHit = !suppressJudgement &&
				(this.info.type !== 2 || !(tick >= this.otherInfo[0] + .5));
			// 处理命中状态（官方 NoteJudgeControl 使用严格 > 边界）
			if (canEmitHit && (!isHold || headScale > 0) && !this.isHit && !this.isPlayHit && tick > this.info.time) {
				this.player.addHitEffect(this.getHitEffectX(this.info.time, x), tick, this.isBad, this.info.time, this.emissionIndex * 2);
				if (!this.isBad && !this.isAudioHit) {
					this.player.playHitSound(this.info.type);
				}
				this.isAudioHit = true;
				this.isPlayHit = true;
			}

			// 尾判定不播放音效。短 Hold 以判定门槛而非条身尾点为特效起点。
			if (tailDue && (shortTail || canEmitHit)) {
				const fresh = !shortTail || tick < this.shortHoldTailEffectLateTick ||
					now < this.shortHoldTailEffectTime + .05;
				if (fresh) {
					const tailHitTick = shortTail && Number.isFinite(this.shortHoldTailEffectTime)
						? secondsToTick(this.shortHoldTailEffectTime, this.player.chart.bpmShifts, this.player.chart.bPM)
						: this.otherInfo[0];
					this.player.addHitEffect(this.getHitEffectX(Number.isFinite(tailHitTick) ? tailHitTick : tick, x), tick, false, this.info.time,
						this.emissionIndex * 2 + 1, this.otherInfo[0], this.shortHoldTailEffectTime);
				}
				this.isTailHit = true;
			}
			if (isHold && !(headScale > 0)) return;

			if (tick > this.info.time) {
				if (!suppressJudgement) this.isHit = true;
				// 先生成本次打击特效和音效，再从同一帧移除 Tap/Drag。
				if (!isHold) return;
				y = 0;
			}

			// 在屏幕外则跳过；Hold 需同时检查头部与尾端区间，避免反方向 Hold 头部在 -1.5H 上方时整条漏画。
			if (isHold) {
				if (y < topCull) {
					const holdGeom = this.getHoldBodyGeometry(cvs, y, scale, tick);
					const yEnd = holdGeom ? (y + holdGeom.height) : y;
					if (Math.max(y, yEnd) < topCull) return;
				}
			} else if (y < topCull) {
				return;
			}

			this.frameTick = tick;
			this.frameCanvas = cvs;
			this.frameScale = scale;
			this.frameX = x;
			this.frameY = y;
			this.frameFadeAlpha = 1;
			this.frameNoteType = this.info.type;
			this.frameNativeHoldHeadScale = headScale;
			this.frameVisible = true;
		}

		rememberNativeHoldDepth(tick, scene, previous, headScale) {
			if (!this.nativeNoteOwner.moving || this.info.type !== 2 || this.nativeHoldLocalDepth != null ||
				!(tick > this.info.time) ||
				!Number.isFinite(this.otherInfo[0]) || !((headScale ?? this.getHoldHeadScale(tick)) > 0)) return;
			// 动态 Hold 命中时保留最后已放置的局部 Z，之后继续跟随同一 Game 根缩放。
			// 跳转、首次加载和离线导出没有原始帧历史，以音符起点的镜头缩放重建。
			const placed = previous && previous.tick < this.info.time
				&& this.nativePreviousHoldPlacementAllowed(previous);
			const zoom = placed ? previous.zoom : this.player.getCameraScale(this.info.time);
			this.nativeHoldLocalDepth = nativeMovingNoteLocalDepth(2, placed ? previous.scene : scene, zoom);
		}

		nativePreviousHoldPlacementAllowed(previous) {
			const i = this.nativeNoteOwner.segmentIndex;
			const p0 = this.points[i], p1 = this.points[i + 1];
			const c0 = this.player.canvasInstances[p0?.canvasIndex], c1 = this.player.canvasInstances[p1?.canvasIndex];
			const f = nativeF32;
			const speed = f(this.player.nativeCurveFrame?.speed ?? (visualFloorSpeed(this.player) * CAMERA_HEIGHT));
			if (!c0 || !c1 || !(speed > 0) || !Number.isFinite(speed)) return false;
			const a = f(p0.fp), b = f(p1.fp);
			const x = c0.nativePlacementFloorAt(previous.tick), y = c1.nativePlacementFloorAt(previous.tick);
			if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
			// The two checks are independent: different endpoints may pass each one.
			const front = f(8 / speed), back = f(3 / speed);
			return (a <= f(x + front) || b <= f(y + front)) &&
				(a >= f(x - back) || b >= f(y - back));
		}

		drawNativeNotePart(part, material) {
			const glr = this.player._activeGl;
			if (glr) {
				const { frameCanvas: cvs, frameX: x, frameY: y, frameScale: zoom, frameTick: tick, frameFadeAlpha: alpha } = this;
				if (!(alpha > 0)) return;
				const pl = this.player;
				if (part === NOTE_HOLD_BACK || part === NOTE_HOLD_BLACK || part === NOTE_HOLD_WHITE) {
					const unit = getSceneUnit(cvs) * Math.abs(zoom) * this.frameNativeHoldHeadScale;
					if (!(unit > 0) || !Number.isFinite(unit)) return;
					if (part === NOTE_HOLD_BACK) {
						const r = HOLD_HEAD_BACKGROUND_DIAMETER * unit * 0.5;
						const bgTex = pl.texReady('NoteBackground') ? glr.getSpriteTex(pl.textures.NoteBackground, 'NoteBackground', true) : null;
						if (bgTex) glr.emitQuadCentered(bgTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, glPackRGBA(255, 255, 255, Math.round(255 * alpha)));
						else glr.emitNoteBackgroundCentered(x, y, r, alpha);
					} else {
						const isBlack = part === NOTE_HOLD_BLACK;
						const r = (isBlack ? HOLD_HEAD_BLACK_DIAMETER : HOLD_HEAD_WHITE_DIAMETER) * unit * 0.5;
						const rgba = isBlack ? glPackRGBA(0, 0, 0, Math.round(255 * alpha)) : glPackRGBA(255, 255, 255, Math.round(255 * alpha));
						const cTex = pl.texReady('Circle') ? glr.getSpriteTex(pl.textures.Circle, 'Circle', true) : null;
						if (cTex) glr.emitQuadCentered(cTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, rgba);
						else glr.emitDiskCentered(x, y, r, rgba);
					}
					return;
				}
				if (part === NOTE_HOLD_EDGE || part === NOTE_HOLD_BODY) {
					const g = this.frameNativeHoldGeometry;
					if (!g || !g.height || !(g.holdWidth > 0)) return;
					const rawStrip = this.getHoldStripTexture(g.height, g.holdWidth);
					const stripEntry = rawStrip ? glr.getSpriteTex(rawStrip, 'HoldLine512x64', false, HOLD_STRIP_SOURCE_W, HOLD_STRIP_SOURCE_H) : null;
					const halfW = g.holdWidth * 0.5, edgeW = g.holdWidth * 0.25;
					const yHead = y, yTail = y + g.height, yMid = y + g.height * 0.5;
					if (part === NOTE_HOLD_EDGE) {
						const blk = glPackRGBA(0, 0, 0, Math.round(255 * alpha));
						const lx0 = x - halfW - edgeW, lx1 = x - halfW, rx0 = x + halfW, rx1 = x + halfW + edgeW;
						if (stripEntry) {
							glr.emitQuadCentered(stripEntry.tex, lx0, yTail, lx1, yMid, 0, 0, 1, 1, blk);
							glr.emitQuadCentered(stripEntry.tex, rx0, yTail, rx1, yMid, 0, 0, 1, 1, blk);
							glr.emitQuadCentered(glr.texWhite, lx0, yMid, lx1, yHead, 0.5, 0.5, 0.5, 0.5, blk);
							glr.emitQuadCentered(glr.texWhite, rx0, yMid, rx1, yHead, 0.5, 0.5, 0.5, 0.5, blk);
						} else {
							glr.emitQuadCentered(glr.texWhite, lx0, yHead, lx1, yTail, 0.5, 0.5, 0.5, 0.5, blk);
							glr.emitQuadCentered(glr.texWhite, rx0, yHead, rx1, yTail, 0.5, 0.5, 0.5, 0.5, blk);
						}
					} else {
						pl._drawWithRiztimeColors(tick, 1, color => {
							if (stripEntry) {
								const bodyRgba = glPackColorAlpha(color, alpha);
								glr.emitQuadCentered(stripEntry.tex, x - halfW, yTail, x + halfW, yHead, 0, 0, 1, 1, bodyRgba);
							} else {
								// 无贴图回退对齐 2D 渐变：0% -> 1.0，70% -> 0.8，100% -> 0.0。
								const yMid70 = yHead + (yTail - yHead) * 0.7;
								const cHead = glPackColorAlpha(color, alpha);
								const cMid = glPackColorAlpha(color, alpha * 0.8);
								const cTail = glPackColorAlpha(color, 0);
								glr.emitQuadCenteredVGrad(glr.texWhite, x - halfW, yHead, x + halfW, yMid70, cHead, cMid);
								glr.emitQuadCenteredVGrad(glr.texWhite, x - halfW, yMid70, x + halfW, yTail, cMid, cTail);
							}
						});
					}
					return;
				}
				const unit = getSceneUnit(cvs) * Math.abs(zoom);
				if (!(unit > 0) || !Number.isFinite(unit)) return;
				if (part === NOTE_DRAG) {
					const r = DRAG_SPRITE_WORLD_DIAMETER * unit * 0.5;
					const dTex = pl.texReady('project_tl_drag') ? glr.getSpriteTex(pl.textures.project_tl_drag, 'project_tl_drag', true) : null;
					if (dTex) glr.emitQuadCentered(dTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, glPackRGBA(255, 255, 255, Math.round(253 * alpha)));
					else glr.emitDragNoteCentered(x, y, r, alpha);
					return;
				}
				if (part === NOTE_TAP_BACK) {
					const r = TAP_BACKGROUND_WORLD_DIAMETER * unit * 0.5;
					const bgTex = pl.texReady('NoteBackground') ? glr.getSpriteTex(pl.textures.NoteBackground, 'NoteBackground', true) : null;
					if (bgTex) glr.emitQuadCentered(bgTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, glPackRGBA(255, 255, 255, Math.round(255 * alpha)));
					else glr.emitNoteBackgroundCentered(x, y, r, alpha);
					return;
				}
				const color = part === NOTE_TAP_IN ? material.inside : part === NOTE_TAP_OUT ? material.outside : material.single;
				const r = TAP_CORE_WORLD_DIAMETER * unit * 0.5;
				const cTex = pl.texReady('Circle') ? glr.getSpriteTex(pl.textures.Circle, 'Circle', true) : null;
				const tapRgba = glPackColorAlpha(color, alpha);
				const drawTapCore = () => {
					if (cTex) glr.emitQuadCentered(cTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, tapRgba);
					else glr.emitDiskCentered(x, y, r, tapRgba);
				};
				if (material.region && part === NOTE_TAP_IN) pl._clipToRiztimeMask(null, material.region, drawTapCore);
				else if (material.region && part === NOTE_TAP_OUT) pl._clipOutsideRiztimeMask(null, material.region, drawTapCore);
				else drawTapCore();
				return;
			}
			const { frameCanvas: cvs, frameX: x, frameY: y, frameScale: zoom, frameTick: tick, frameFadeAlpha: alpha } = this;
			const { ctx } = this.player;
			if (part === NOTE_HOLD_BACK || part === NOTE_HOLD_BLACK || part === NOTE_HOLD_WHITE) {
				const name = part === NOTE_HOLD_BACK ? 'background' : part === NOTE_HOLD_BLACK ? 'black' : 'white';
				this.drawNativeHoldHead(ctx, cvs, x, y, zoom, tick, alpha, name, this.frameNativeHoldHeadScale);
			} else if (part === NOTE_HOLD_EDGE || part === NOTE_HOLD_BODY) {
				const g = this.frameNativeHoldGeometry;
				if (part === NOTE_HOLD_EDGE) {
					if (!this.drawUnmaskedHoldEdges(ctx, x, y, g.height, g.holdWidth, alpha))
						this.drawFallbackHoldEdges(ctx, x, y, alpha, g);
				} else {
					this.player._drawWithRiztimeColors(tick, 1, color =>
						this.drawHoldBody(ctx, cvs, x, y, zoom, color, tick, alpha, g, true));
				}
			} else {
				const which = part === NOTE_TAP_BACK ? 'background' : 'core';
				const color = part === NOTE_TAP_IN ? material.inside : part === NOTE_TAP_OUT ? material.outside : material.single;
				const draw = () => {
					ctx.save(); ctx.globalAlpha = alpha;
					this.drawNativeTapDragHead(ctx, cvs, part === NOTE_DRAG ? 1 : 0, x, y, zoom, color, which);
					ctx.restore();
				};
				// Tap 底影和 Drag 不受遮罩影响。Tap 的两个着色圆处在不同的深度。
				if (material.region && part === NOTE_TAP_IN) this.player._clipToRiztimeMask(ctx, material.region, draw);
				else if (material.region && part === NOTE_TAP_OUT) this.player._clipOutsideRiztimeMask(ctx, material.region, draw);
				else draw();
			}
		}

		drawPrepared(drawMode = 'all') {
			if (!this.frameVisible) return;

			const tick = this.frameTick;
			const cvs = this.frameCanvas;
			const scale = this.frameScale;
			const x = this.frameX;
			const y = this.frameY;
			const fadeAlpha = this.frameFadeAlpha;
			const noteType = this.frameNoteType;
			const ctx = this.player.ctx;
			const holdGeometry = noteType === 2 && drawMode !== 'noteHead'
				? this.getHoldBodyGeometry(cvs, y, scale, tick)
				: null;

			if (drawMode === 'holdBody' && !holdGeometry) return;
			if (noteType === 2 && !holdGeometry) {
				this.drawNativeHoldHead(ctx, cvs, x, y, scale, tick, fadeAlpha, 'all', this.frameNativeHoldHeadScale);
				return;
			}

			let holdEdgesDrawn = false;
			const beforeSplit = holdGeometry && this.player._getRiztimeThemeState(tick).transition
				? () => {
					const { height, holdWidth } = holdGeometry;
					holdEdgesDrawn = this.drawUnmaskedHoldEdges(ctx, x, y, height, holdWidth, fadeAlpha);
				}
				: null;
			// 两种材质都取主题中的音符颜色：外部只画外侧，内部只画内侧。
			// Hold 的独立黑边先画一次，不参与这两个互斥遮罩。
			this.player._drawWithRiztimeColors(tick, 1, noteColor => {
				if (holdGeometry) {
					this.drawHoldBody(ctx, cvs, x, y, scale, noteColor, tick, fadeAlpha, holdGeometry, holdEdgesDrawn);
				}

				if (drawMode === 'holdBody' || noteType === 2) return;

				ctx.save();
				ctx.globalAlpha = fadeAlpha;
				if (noteType === 0 || noteType === 1) {
					this.drawNativeTapDragHead(ctx, cvs, noteType, x, y, scale, noteColor);
				}
				ctx.restore();
			}, undefined, beforeSplit);

			if (noteType === 2 && drawMode !== 'holdBody') {
				this.drawNativeHoldHead(ctx, cvs, x, y, scale, tick, fadeAlpha, 'all', this.frameNativeHoldHeadScale);
			}
		}

		drawNativeHoldHead(ctx, canvas, x, y, cameraZoom, tick, fadeAlpha, part = 'all', headScale = this.getHoldHeadScale(tick)) {
			const unit = getSceneUnit(canvas) * Math.abs(cameraZoom) * headScale;
			if (!(unit > 0) || !Number.isFinite(unit) || !(fadeAlpha > 0)) return;

			const player = this.player;
			ctx.save();
			ctx.globalAlpha = fadeAlpha;
			if (part === 'all' || part === 'background') {
				const backgroundWidth = HOLD_HEAD_BACKGROUND_DIAMETER * unit;
				const background = player.texReady('NoteBackground') ? player.textures.NoteBackground : null;
				if (background && canReadHoldHeadTexture(background)) {
					ctx.drawImage(background, x - backgroundWidth/2, y - backgroundWidth/2, backgroundWidth, backgroundWidth);
				} else {
					const rBg = backgroundWidth * 0.5;
					const rBlk = rBg * (464 / 512);
					if (fadeAlpha >= 0.999) {
						this.fillHoldHeadCircle(ctx, x, y, rBg * 2, 'rgba(0,0,0,0.4)');
						this.fillHoldHeadCircle(ctx, x, y, rBlk * 2, 'black');
					} else {
						ctx.beginPath();
						ctx.arc(x, y, rBg, 0, Math.PI * 2);
						ctx.arc(x, y, rBlk, 0, Math.PI * 2, true);
						ctx.fillStyle = 'rgba(0,0,0,0.4)';
						ctx.fill('evenodd');
						this.fillHoldHeadCircle(ctx, x, y, rBlk * 2, 'black');
					}
				}
			}
			if (part !== 'background') {
				const circle = player.texReady('Circle') ? player.textures.Circle : null;
				const white = circle && canReadHoldHeadTexture(circle) ? circle : null;
				if (part !== 'white') {
					const d = HOLD_HEAD_BLACK_DIAMETER * unit;
					const black = white && getHoldHeadBlackCircle(white);
					if (black) ctx.drawImage(black, x - d/2, y - d/2, d, d);
					else this.fillHoldHeadCircle(ctx, x, y, d, 'black');
				}
				if (part !== 'black') {
					const d = HOLD_HEAD_WHITE_DIAMETER * unit;
					if (white) ctx.drawImage(white, x - d/2, y - d/2, d, d);
					else this.fillHoldHeadCircle(ctx, x, y, d, 'white');
				}
			}
			ctx.restore();
		}

		fillHoldHeadCircle(ctx, x, y, diameter, color) {
			ctx.beginPath();
			ctx.arc(x, y, diameter / 2, 0, Math.PI * 2);
			ctx.fillStyle = color;
			ctx.fill();
		}

		drawNativeTapDragHead(ctx, canvas, noteType, x, y, cameraZoom, noteColor, part = 'all') {
			const unit = getSceneUnit(canvas) * Math.abs(cameraZoom);
			if (!(unit > 0) || !Number.isFinite(unit)) return;
			const disk = (r, fill) => {
				if (!(r > 0)) return;
				ctx.beginPath();
				ctx.arc(x, y, r, 0, Math.PI * 2);
				ctx.fillStyle = fill;
				ctx.fill();
			};
			if (noteType === 1) {
				const fullWidth = DRAG_SPRITE_WORLD_DIAMETER * unit;
				const prevAlpha = ctx.globalAlpha;
				ctx.globalAlpha = prevAlpha * (253 / 255);
				if (this.player.texReady('project_tl_drag')) {
					ctx.drawImage(this.player.textures.project_tl_drag, x - fullWidth/2, y - fullWidth/2, fullWidth, fullWidth);
				} else {
					const fullRadius = fullWidth * 0.5;
					const rB = fullRadius * (278 / 512), rW = fullRadius * (196 / 512);
					if (prevAlpha >= 0.999) {
						disk(rB, 'black');
						disk(rW, 'white');
					} else {
						ctx.beginPath();
						ctx.arc(x, y, rB, 0, Math.PI * 2);
						ctx.arc(x, y, rW, 0, Math.PI * 2, true);
						ctx.fillStyle = 'black';
						ctx.fill('evenodd');
						disk(rW, 'white');
					}
				}
				ctx.globalAlpha = prevAlpha;
				return;
			}
			const backgroundWidth = TAP_BACKGROUND_WORLD_DIAMETER * unit;
			const coreWidth = TAP_CORE_WORLD_DIAMETER * unit;
			const rBg = backgroundWidth * 0.5;
			const rBlk = rBg * (464 / 512);
			const rCore = coreWidth * 0.5;
			if (part !== 'core') {
				if (this.player.texReady('NoteBackground')) {
					ctx.drawImage(this.player.textures.NoteBackground, x - rBg, y - rBg, backgroundWidth, backgroundWidth);
				} else if (ctx.globalAlpha >= 0.999) {
					disk(rBg, 'rgba(0,0,0,0.4)');
					disk(rBlk, 'black');
				} else {
					ctx.beginPath();
					ctx.arc(x, y, rBg, 0, Math.PI * 2);
					ctx.arc(x, y, rBlk, 0, Math.PI * 2, true);
					ctx.fillStyle = 'rgba(0,0,0,0.4)';
					ctx.fill('evenodd');
					disk(rBlk, 'black');
				}
			}
			if (part === 'background') return;
			if (this.player.texReady('Circle')) {
				const colorAlpha = (noteColor?.a ?? 255) / 255;
				if (colorAlpha > 0) {
					const tex = this.player.textures.Circle;
					const tintSize = Math.min(tex.naturalWidth || 512, Math.max(64, Math.ceil(coreWidth * 1.5)));
					const tinted = tintImgCached(tex, noteColor, tintSize, tintSize);
					const prevAlpha = ctx.globalAlpha;
					ctx.globalAlpha = prevAlpha * colorAlpha;
					ctx.drawImage(tinted, x - rCore, y - rCore, coreWidth, coreWidth);
					ctx.globalAlpha = prevAlpha;
				}
			} else {
				disk(rCore, getRGBAString(noteColor));
			}
		}

		getHoldBodyGeometry(cvs, y, scale, tick) {
			if (tick > this.otherInfo[0]) return;

			const canvasIndex = this.otherInfo[1] !== undefined ? this.otherInfo[1] : this.foundPoints[0]?.canvasIndex || 0;
			const canvasObj = this.player.canvasInstances[canvasIndex];

			if (!canvasObj) return;

			// 计算结束位置
			const endTime = this.otherInfo[0];
			let endFp;

			// 优化：有预计算的 HoldEndFloorPosition 就直接使用 (索引 2)
			// 与原版 Note.otherInformations 的说明一致：2:HoldEndFloorPosition
			if (this.otherInfo[2] !== undefined) {
				endFp = this.otherInfo[2];
			} else {
				const endTimeSeconds = tickToSeconds(endTime, this.player.chart.bpmShifts, this.player.chart.bPM);
				endFp = canvasObj.speedToFP(endTimeSeconds);
			}

			const endY = (canvasObj.fp - endFp) * cvs.height * getSceneScale(cvs) * visualFloorSpeed(this.player) * scale;
			// 对齐官方 HoldControl.Update (VA 0x1803D2D70)：仅除以 gameSceneCanvas.localScale.x、未除 cameraControl.localScale.x，
			// 因此 Hold 条身随镜头缩放呈 cameraZoom² 二次方变化。
			return {
				height: (endY - y) * scale,
				holdWidth: HOLD_STRIP_WORLD_WIDTH * getSceneUnit(cvs) * Math.abs(scale)
			};
		}

		getHoldStripTexture(height, holdWidth) {
			if (!this.player.texReady('HoldLine512px')) return null;
			const tex = this.player.textures.HoldLine512px;
			return tex.naturalWidth < HOLD_STRIP_SOURCE_W || tex.naturalHeight < HOLD_STRIP_SOURCE_H ||
				!Number.isFinite(height) || !(holdWidth > 0) ? null : tex;
		}

		paintHoldStripEdges(ctx, span, holdWidth, edge) {
			const half = span / 2;
			const edgeWidth = holdWidth / 4;
			const right = holdWidth / 2, left = -right - edgeWidth;
			// 靠头半段纯黑，靠尾半段用同一贴图的透明度。
			ctx.drawImage(edge, left, -span, edgeWidth, half);
			ctx.drawImage(edge, right, -span, edgeWidth, half);
			ctx.fillStyle = 'black';
			ctx.fillRect(left, -half, edgeWidth, half);
			ctx.fillRect(right, -half, edgeWidth, half);
		}

		drawUnmaskedHoldEdges(ctx, x, y, height, holdWidth, fadeAlpha) {
			const tex = this.getHoldStripTexture(height, holdWidth);
			if (!tex) return false;
			if (!height) return true;
			const state = getHoldStripState(tex);
			if (!state) return false;

			ctx.save();
			ctx.translate(x, y);
			if (height > 0) ctx.scale(1, -1);
			ctx.imageSmoothingEnabled = true;
			ctx.globalAlpha = fadeAlpha;
			this.paintHoldStripEdges(ctx, Math.abs(height), holdWidth, state.edge);
			ctx.restore();
			return true;
		}

		drawTexturedHoldBody(ctx, x, y, height, holdWidth, color, fadeAlpha, centerOnly) {
			const tex = this.getHoldStripTexture(height, holdWidth);
			if (!tex) return false;
			if (!height) return true;
			const layers = getHoldStripLayers(tex, color);
			if (!layers) return false;
			const { edge, body } = layers;
			const span = Math.abs(height), bodyLeft = -holdWidth / 2;

			ctx.save();
			ctx.translate(x, y);
			// 锚点仍是音符头。若尾端落在头部下方，按同一头尾关系翻转贴图。
			if (height > 0) ctx.scale(1, -1);
			ctx.imageSmoothingEnabled = true;
			ctx.globalAlpha = fadeAlpha;
			// 没有实际分色时，主体和黑边仍走原来的单次绘制。
			if (!centerOnly) this.paintHoldStripEdges(ctx, span, holdWidth, edge);

			ctx.globalAlpha = fadeAlpha * (color.a / 255);
			ctx.drawImage(body, bodyLeft, -span, holdWidth, span);
			ctx.restore();
			return true;
		}

		drawHoldBody(ctx, cvs, x, y, scale, color, tick, fadeAlpha = 1, geometry = null, centerOnly = false) {
			const holdGeometry = geometry || this.getHoldBodyGeometry(cvs, y, scale, tick);
			if (!holdGeometry) return;
			const { height, holdWidth } = holdGeometry;
			if (this.drawTexturedHoldBody(ctx, x, y, height, holdWidth, color, fadeAlpha, centerOnly)) return;

			// 贴图尚未加载或无法使用时，保留旧版渐变及细描边。
			ctx.save();
			ctx.globalAlpha = fadeAlpha;

			// 创建从音符原色渐变到透明的填充 (颜色不变，alpha 降至 0)
			const colorStr = `rgba(${color.r}, ${color.g}, ${color.b}`;
			const gradient = ctx.createLinearGradient(x, y, x, y + height);
			gradient.addColorStop(0, `${colorStr}, ${color.a / 255})`);
			gradient.addColorStop(0.7, `${colorStr}, ${color.a / 255 * 0.8})`);
			gradient.addColorStop(1, `${colorStr}, 0)`); // 颜色不变，只将 alpha 设为 0

			ctx.fillStyle = gradient;

			// Hold 长条使用矩形，尾部不做圆角
			ctx.fillRect(x - holdWidth / 2, y, holdWidth, height);

			if (!centerOnly) this.paintFallbackHoldEdges(ctx, x, y, holdGeometry);
			ctx.restore();
		}

		drawFallbackHoldEdges(ctx, x, y, alpha, geometry) {
			ctx.save();
			ctx.globalAlpha = alpha;
			this.paintFallbackHoldEdges(ctx, x, y, geometry);
			ctx.restore();
		}

		paintFallbackHoldEdges(ctx, x, y, geometry) {
			const { height, holdWidth } = geometry;
			// 与贴图路径相同：黑边各占中条的四分之一，且只在外侧。
			const half = holdWidth / 2;
			const edgeWidth = holdWidth / 4;
			ctx.fillStyle = 'black';
			ctx.fillRect(x - half - edgeWidth, y, edgeWidth, height);
			ctx.fillRect(x + half, y, edgeWidth, height);
		}

		getHoldHeadScale(tick, timeSeconds) {
			const endTick = this.otherInfo[0];
			if (this.info.type !== 2 || endTick === undefined) return 1;
			const end = this.holdTailSeconds;
			if (!Number.isFinite(end)) return 0;
			if (tick <= endTick) return 1;

			// 成功 Hold 的头部用同一个 0.25 秒 InQuad XYZ 缩放；网页以谱面尾端时间为起点。
			const now = timeSeconds ?? tickToSeconds(tick, this.player.chart.bpmShifts, this.player.chart.bPM);
			if (!Number.isFinite(now) || now >= end + NATIVE_HOLD_HEAD_TAIL_SECONDS) return 0;
			const u = nativeF32(Math.max(0, (now - end) / NATIVE_HOLD_HEAD_TAIL_SECONDS));
			return nativeF32(1 - nativeF32(u * u));
		}
	}

	// ============================================================
	// 9. 打击特效对象
	// 命中音符时的粒子特效
	// ============================================================

	const PERFECT_PARTICLE_LIFETIME = 0.5;
	const PERFECT_SPRAY_RATE = 100;
	const PERFECT_SPRAY_EMISSION_DURATION = 0.05;
	const PERFECT_SPRAY_SCALE = 1.55;
	// 加权速度倍率：先由曲线的时间分量求参数，再读取速度分量。
	function perfectSpeedModifier(progress) {
		if (progress <= 0) return 1;
		if (progress >= 1) return 0;
		const outWeight = 0.07865167409181595;
		const outValue = 1 - 9.493332862854004 * outWeight;
		const inValue = 0.10436490178108215;
		let low = 0;
		let high = 1;
		for (let i = 0; i < 24; i++) {
			const p = (low + high) / 2;
			if (3 * (1 - p) ** 2 * p * outWeight + p ** 3 < progress) low = p;
			else high = p;
		}
		const p = (low + high) / 2;
		const q = 1 - p;
		return q ** 3 + 3 * q * q * p * outValue + 3 * q * p * p * inValue;
	}

	// 原作走 Unity 实际帧步；网页以命中特效的开始时刻为锚点，统一用 60 Hz 参考步。
	// 只按当前年龄读轨迹，不随预览/导出帧率改变步长，也不靠播放过前帧来推进。
	const PERFECT_SPRAY_REFERENCE_STEP = 1 / 60;

	function buildPerfectSprayBirthTimes() {
		const step = PERFECT_SPRAY_REFERENCE_STEP;
		const steps = Math.ceil(PERFECT_SPRAY_EMISSION_DURATION / step);
		const births = [];
		let carry = 0;
		for (let i = 0; i < steps; i++) {
			const start = i * step;
			const end = Math.min((i + 1) * step, PERFECT_SPRAY_EMISSION_DURATION);
			const total = carry + (end - start) * PERFECT_SPRAY_RATE;
			// 帧末若正好达到整数也在本步出生；余下不足一颗的发射量留给下一步。
			const count = Math.floor(total + 1e-9);
			for (let j = 1; j <= count; j++) {
				births.push(Math.min(end, start + (j - carry) / PERFECT_SPRAY_RATE));
			}
			carry = Math.max(0, total - count);
		}
		return births;
	}

	// 首步只走出生后剩余的时间，每步都按步首年龄取速度。
	const perfectSprayReference = buildPerfectSprayBirthTimes().map(birth => {
		const step = PERFECT_SPRAY_REFERENCE_STEP;
		const first = (Math.floor(birth / step + HITFX_PARTICLE_TIME_EPSILON) + 1) * step - birth;
		const offsets = new Float64Array(Math.ceil(PERFECT_PARTICLE_LIFETIME / step) + 2);
		const speeds = new Float64Array(offsets.length - 1);
		let age = 0;
		for (let i = 0; i < speeds.length; i++) {
			const nextAge = Math.min(PERFECT_PARTICLE_LIFETIME, first + i * step);
			speeds[i] = perfectSpeedModifier(age / PERFECT_PARTICLE_LIFETIME);
			offsets[i + 1] = offsets[i] + (nextAge - age) * speeds[i];
			age = nextAge;
		}
		return { birth, first, step, offsets, speeds };
	});

	function createPerfectSprayParticles(judgementTick, emissionKey) {
		// 谱面判定 tick 加音符/头尾索引决定本次起点、方向、速度和大小。不是 Unity 的随机种子。
		// 只用于上喷；普通粒子的序列不共用或消耗此随机状态。
		const key = Math.round(judgementTick * 65536);
		let seed = (Math.imul(key, 0x85EBCA6B) ^ Math.imul(Math.floor(key / 0x100000000), 0xC2B2AE35) ^
			Math.imul(emissionKey + 1, 0x9E3779B1) ^ 0xA511E9B3) || 1;
		const random = () => {
			seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
			return (seed >>> 0) / 0x100000000;
		};
		return perfectSprayReference.map(flight => {
			const angle = (86 + random() * 8) * Math.PI / 180;
			return {
				delay: flight.birth,
				flight,
				xDirection: Math.cos(angle),
				yDirection: -Math.sin(angle),
				speed: 25 + random() * 25,
				diameter: 0.05 + random() * 0.05,
				startRadius: HITFX_MOTION_RADIUS * Math.sqrt(HITFX_MOTION_INNER_RADIUS_SQUARED + (1 - HITFX_MOTION_INNER_RADIUS_SQUARED) * random())
			};
		});
	}

	function perfectSprayTravel(reference, age) {
		if (age <= 0) return 0;
		const { first, step, offsets, speeds } = reference;
		const k = age < first ? 0 : 1 + Math.floor((age - first) / step);
		const stepAge = k ? first + (k - 1) * step : 0;
		return offsets[k] + (age - stepAge) * speeds[k];
	}

	// sharedassets5 粒子 #158 / sharedassets2 #365：按寿命归一化的两键 Hermite 阻力。
	function baseParticleDrag(u) {
		const u2 = u * u, u3 = u2 * u;
		return (2 * u3 - 3 * u2 + 1) * 0.00885009765625
			+ (u3 - 2 * u2 + u) * 24.159265518188477
			+ (3 * u2 - 2 * u3) - (u3 - u2) * 8.176969528198242;
	}

	function buildBaseFlightReference(frameDuration = HITFX_MOTION_FRAME) {
		// 模拟时间由命中时刻锚定；普通步等分为不超过原作 30ms 的子步。
		const step = frameDuration / Math.max(1, Math.ceil(frameDuration / HITFX_MOTION_MAX_STEP));
		const stride = Math.ceil(HITFX_PARTICLE_LIFETIME / step) + 2;
		return Array.from({ length: HITFX_PARTICLE_COUNT }, (_, phase) => {
			const birth = (phase + 1) * HITFX_PARTICLE_INTERVAL;
			const first = (Math.floor(birth / step + HITFX_PARTICLE_TIME_EPSILON) + 1) * step - birth;
			const paths = new Float32Array((HITFX_MOTION_SPEED_BINS + 1) * stride);
			for (let bin = 0; bin <= HITFX_MOTION_SPEED_BINS; bin++) {
				let speed = HITFX_MOTION_SPEED_MIN + bin / HITFX_MOTION_SPEED_BINS * HITFX_MOTION_SPEED_RANGE;
				let age = 0, offset = 0;
				for (let i = 1; i < stride; i++) {
					const nextAge = Math.min(HITFX_PARTICLE_LIFETIME, first + (i - 1) * step);
					const dt = nextAge - age;
					// 新粒子的首步仅取出生后的剩余时间。先更新速度，再用新速度移动。
					speed = Math.max(0, speed - dt * baseParticleDrag(age / HITFX_PARTICLE_LIFETIME) * speed * speed);
					offset += dt * speed;
					paths[bin * stride + i] = offset;
					age = nextAge;
				}
			}
			return { first, step, stride, paths };
		});
	}

	const baseFlightReference = buildBaseFlightReference();

	function baseParticleTravel(reference, age, speed) {
		if (age <= 0) return 0;
		const { first, step, stride, paths } = reference;
		const k = age < first ? 0 : 1 + Math.floor((age - first) / step);
		const leftTime = k ? first + (k - 1) * step : 0;
		const rightTime = Math.min(HITFX_PARTICLE_LIFETIME, first + k * step);
		const t = rightTime > leftTime ? Math.min(1, (age - leftTime) / (rightTime - leftTime)) : 0;
		const bin = Math.max(0, Math.min(HITFX_MOTION_SPEED_BINS,
			(speed - HITFX_MOTION_SPEED_MIN) * HITFX_MOTION_SPEED_BINS / HITFX_MOTION_SPEED_RANGE));
		const firstBin = Math.min(HITFX_MOTION_SPEED_BINS - 1, Math.floor(bin));
		const low = firstBin * stride + k, high = low + stride;
		const slow = paths[low] + t * (paths[low + 1] - paths[low]);
		const fast = paths[high] + t * (paths[high + 1] - paths[high]);
		return slow + (bin - firstBin) * (fast - slow);
	}

	function createBaseHitParticles(judgementTick, emissionKey) {
		// 谱面 tick + 音符/头尾索引固定随机序列，与预览、导出分辨率及帧率无关。
		let seed = (Math.imul(Math.round(judgementTick * 65536), 0x9E3779B1) ^
			Math.imul(emissionKey + 1, 0x85EBCA6B)) || 1;
		const random = () => {
			seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
			return (seed >>> 0) / 0x100000000;
		};
		const particles = Array.from({ length: HITFX_PARTICLE_COUNT }, (_, i) => {
			const angle = random() * Math.PI * 2;
			return {
				delay: (i + 1) * HITFX_PARTICLE_INTERVAL,
				dx: Math.cos(angle), dy: Math.sin(angle),
				diameter: 0.15 + random() * 0.15
			};
		});
		// 在已有角度、直径取样之后再取速度与环形起点，保持原来的确定性形状。
		for (let i = 0; i < particles.length; i++) {
			const p = particles[i];
			p.launchSpeed = HITFX_MOTION_SPEED_MIN + random() * HITFX_MOTION_SPEED_RANGE;
			p.startRadius = HITFX_MOTION_RADIUS * Math.sqrt(HITFX_MOTION_INNER_RADIUS_SQUARED + (1 - HITFX_MOTION_INNER_RADIUS_SQUARED) * random());
			p.flightPhase = i;
		}
		return particles;
	}

	function baseParticleSize(progress) {
		const t = Math.max(0, (progress - HITFX_PARTICLE_SIZE_HOLD) / (1 - HITFX_PARTICLE_SIZE_HOLD));
		const t2 = t * t;
		return Math.max(0, 1 + t2 * (2 * t - 3) + t2 * (t - 1) * (1 - HITFX_PARTICLE_SIZE_HOLD) * HITFX_PARTICLE_SIZE_END_SLOPE);
	}

	const BAD_HITFX_COLOR = { r: 82, g: 82, b: 82, a: 255 };

	class HitEffect {
		constructor(player, x, time, tick, isBad, judgementTick = tick, emissionKey = 0, sprayTick = judgementTick, sprayTime) {
			this.player = player;
			this.x = x;
			this.hitBackingCanvas = player.canvas;
			this.startTime = time;
			this.tick = tick;
			this.duration = HITFX_DURATION;
			this.isBad = Boolean(isBad);

			if (!this.isBad) this.baseParticles = createBaseHitParticles(judgementTick, emissionKey);

			// NoteJudgeControl 将 (start, end] 内的音符归入 Perfect 池（使用 Steam PC 预处理后的 challengeTimes）。
			// 自动播放预览假定挑战保持完成状态。
			const perfect = !this.isBad && getNormalizedChallengeTimes(player.chart).some(challenge =>
				!challenge.disabled && challenge.start < judgementTick && judgementTick <= challenge.end
			);
			if (perfect) {
				if (!player.exportMode && player.assetsPath) player.preparePerfectCirclePreview();
				this.perfectSpray = createPerfectSprayParticles(judgementTick, emissionKey);
				// 预览仍用实际判定回调；逐帧导出用谱面头/尾时刻，避免帧率改变上喷的相位。
				this.perfectSprayStartTime = player.exportMode
					? (sprayTime ?? tickToSeconds(sprayTick, player.chart.bpmShifts, player.chart.bPM))
					: time;
			}
		}

		draw(time, tick, liveColor) {
			const ctx = this.player.ctx;
			const cvs = this.player.canvas;
			// 打击特效独立于谱面根节点，保留显示缩放，不随谱面镜头变焦。
			const scale = this.player.scale;
			let elapsed = time - this.startTime;
			if (elapsed < 0) {
				// 拍数和秒数往返会留下一点浮点误差，只有贴近零的负值算作首帧。
				const slack = 2 * Number.EPSILON * Math.max(1, Math.abs(time), Math.abs(this.startTime));
				if (!Number.isFinite(elapsed) || elapsed < -slack) return;
				elapsed = 0;
			}
			if (elapsed > this.duration) return;

			const color = this.isBad ? BAD_HITFX_COLOR : (liveColor ?? this.player.getThemeColor(tick, 2));
			if (this.baseParticles && elapsed + HITFX_PARTICLE_TIME_EPSILON >= HITFX_PARTICLE_INTERVAL &&
				elapsed < HITFX_PARTICLE_COUNT * HITFX_PARTICLE_INTERVAL + HITFX_PARTICLE_LIFETIME) {
				this.drawParticles(ctx, cvs, scale, elapsed, color);
			}
			if (this.perfectSpray) {
				this.drawPerfectSpray(ctx, cvs, time - this.perfectSprayStartTime, tick, scale);
			}

			this.drawSprite(ctx, cvs, scale, elapsed, color);
		}

		drawSprite(ctx, cvs, scale, elapsed, color) {
			const glr = this.player._activeGl;
			const gmScale = pcCanvasGmScale.get(cvs) ?? 1;
			if (glr) {
				const alpha01 = (color.a ?? 255) / 255;
				if (alpha01 <= 0) return;
				const prefabScale = this.isBad ? BAD_HITFX_PREFAB_SCALE : HITFX_PREFAB_SCALE;
				const spriteSize = HITFX_SPRITE_WORLD_SIZE * prefabScale * (cvs.height / CAMERA_HEIGHT) * gmScale * scale;
				const frame = Math.min(HITFX_FRAME_LAST, HITFX_FRAME_FIRST + Math.floor(elapsed * HITFX_FPS));
				const slot = this.player.exportMode ? this._exportSpriteSource : this._previewSpriteSource;
				const source = slot === undefined
					? (this.player.exportMode && this.player._exportHitFxSource !== undefined
						? this.player._exportHitFxSource : this.player._hitFxSource?.current ?? null)
					: slot;
				if (this.player.exportMode) this._exportSpriteSource = source;
				else this._previewSpriteSource = source;
				const rgba = glPackRgbWithAlpha(color, alpha01);
				if (source?.high) {
					const rect = HITFX_HQ_RECTS[frame];
					if (!rect) return;
					const atlasImg = source.rawImage || source.image;
					const entry = atlasImg ? glr.getSpriteTex(atlasImg, 'hitfx_hq_' + source.id, true) : null;
					if (entry) {
						const [sx, sy, sw, sh, dx, dy] = rect;
						const sScale = spriteSize / HITFX_HQ_TILE;
						const x0 = this.x - spriteSize * 0.5 + dx * sScale;
						const y0 = -spriteSize * 0.5 + dy * sScale;
						glr.emitQuadCentered(entry.tex, x0, y0, x0 + sw * sScale, y0 + sh * sScale,
							sx / HITFX_HQ_WIDTH, sy / HITFX_HQ_HEIGHT, (sx + sw) / HITFX_HQ_WIDTH, (sy + sh) / HITFX_HQ_HEIGHT, rgba);
						return;
					}
				}
				const stdImg = source?.image ?? (this.player.texReady('HitFX') ? this.player.textures.HitFX : null);
				const stdEntry = stdImg ? glr.getSpriteTex(stdImg, 'hitfx_std', true) : null;
				if (stdEntry) {
					const safeFrame = Math.max(HITFX_FRAME_FIRST, Math.min(HITFX_FRAME_LAST, frame));
					const sx = (safeFrame % HITFX_ATLAS_COLUMNS) * HITFX_ATLAS_FRAME_SIZE;
					const sy = Math.floor(safeFrame / HITFX_ATLAS_COLUMNS) * HITFX_ATLAS_FRAME_SIZE;
					const half = spriteSize * 0.5;
					glr.emitQuadCentered(stdEntry.tex, this.x - half, -half, this.x + half, half,
						sx / stdEntry.w, sy / stdEntry.h, (sx + HITFX_ATLAS_FRAME_SIZE) / stdEntry.w, (sy + HITFX_ATLAS_FRAME_SIZE) / stdEntry.h, rgba);
					return;
				}
				const progress = Math.min(1, elapsed / HITFX_FALLBACK_ANIMATION_DURATION);
				glr.emitRingStrokeCentered(this.x, 0, spriteSize * (0.18 + progress * 0.32), Math.max(1, spriteSize * (1 - progress) / 12), glPackColorAlpha(color, 1));
				return;
			}
			// 效果池是独立的世界节点：以正交相机高度与 PC 整画布缩放投影，不吃谱面宽高比或镜头缩放。
			const prefabScale = this.isBad ? BAD_HITFX_PREFAB_SCALE : HITFX_PREFAB_SCALE;
			const spriteSize = HITFX_SPRITE_WORLD_SIZE * prefabScale * (cvs.height / CAMERA_HEIGHT) * gmScale * scale;
			const frame = Math.min(
				HITFX_FRAME_LAST,
				HITFX_FRAME_FIRST + Math.floor(elapsed * HITFX_FPS)
			);

			ctx.save();
			ctx.globalAlpha = (color.a ?? 255) / 255;
			// 已出现的单个特效不会因贴图下载完成而在动画中途变形。
			const slot = this.player.exportMode ? this._exportSpriteSource : this._previewSpriteSource;
			const source = slot === undefined
				? (this.player.exportMode && this.player._exportHitFxSource !== undefined
					? this.player._exportHitFxSource : this.player._hitFxSource?.current ?? null)
				: slot;
			if (this.player.exportMode) this._exportSpriteSource = source;
			else this._previewSpriteSource = source;
			if (source?.high) {
				const tinted = tintHitFxHigh(source, frame, spriteSize, color);
				if (tinted) ctx.drawImage(tinted, this.x - spriteSize / 2, -spriteSize / 2, spriteSize, spriteSize);
			} else if (source || this.player.texReady('HitFX')) {
				const tinted = tintAtlasFrame(source?.image ?? this.player.textures.HitFX, frame, color);
				ctx.drawImage(tinted, this.x - spriteSize / 2, -spriteSize / 2, spriteSize, spriteSize);
			} else {
				// 图集还在加载时，先显示一个小的备用效果。
				const progress = Math.min(1, elapsed / HITFX_FALLBACK_ANIMATION_DURATION);
				// 备用圆环的笔触颜色已含 alpha，不再通过画布透明度重复乘一次。
				ctx.globalAlpha = 1;
				ctx.strokeStyle = getRGBAString(color);
				ctx.lineWidth = Math.max(1, spriteSize * (1 - progress) / 12);
				ctx.beginPath();
				ctx.arc(
					this.x,
					0,
					spriteSize * (0.18 + progress * 0.32),
					0,
					Math.PI * 2
				);
				ctx.stroke();
			}
			ctx.restore();
		}

		drawParticles(ctx, cvs, scale, elapsed, color) {
			const glr = this.player._activeGl;
			const gmScale = pcCanvasGmScale.get(cvs) ?? 1;
			if (glr) {
				const themeAlpha = (color.a ?? 255) / 255;
				if (themeAlpha <= 0) return;
				const unit = (cvs.height / CAMERA_HEIGHT) * HITFX_PREFAB_SCALE * gmScale * scale;
				const cTex = this.player.texReady('Circle') ? glr.getSpriteTex(this.player.textures.Circle, 'Circle', true) : null;
				for (const particle of this.baseParticles) {
					const age = elapsed - particle.delay;
					if (age < -HITFX_PARTICLE_TIME_EPSILON || age >= HITFX_PARTICLE_LIFETIME - HITFX_PARTICLE_TIME_EPSILON) continue;
					const progress = Math.max(0, age / HITFX_PARTICLE_LIFETIME);
					const distance = (particle.startRadius + baseParticleTravel(baseFlightReference[particle.flightPhase], age, particle.launchSpeed)) * unit;
					const x = this.x + distance * particle.dx;
					const y = distance * particle.dy;
					const r = particle.diameter * unit * baseParticleSize(progress) * 0.5;
					if (!(r > 0)) continue;
					const a01 = themeAlpha * Math.min(1, (1 - progress) / (1 - HITFX_PARTICLE_FADE_HOLD));
					if (a01 <= 0) continue;
					const rgba = glPackRgbWithAlpha(color, a01);
					if (cTex) glr.emitQuadCentered(cTex.tex, x - r, y - r, x + r, y + r, 0, 0, 1, 1, rgba);
					else glr.emitDiskCentered(x, y, r, rgba);
				}
				return;
			}
			const themeAlpha = (color.a ?? 255) / 255;
			if (themeAlpha <= 0) return;
			// 普通和 MaxPerfect 的公共粒子继承同一个 1.55：距离和直径都按世界单位投影。
			const unit = (cvs.height / CAMERA_HEIGHT) * HITFX_PREFAB_SCALE * gmScale * scale;
			const tex = this.player.texReady('Circle') ? this.player.textures.Circle : null;
			const raster = HITFX_PARTICLE_TINT_SIZE;
			let tinted;
			ctx.save();
			if (!tex) ctx.fillStyle = `rgb(${color.r||0},${color.g||0},${color.b||0})`;
			for (const particle of this.baseParticles) {
				const age = elapsed - particle.delay;
				if (age < -HITFX_PARTICLE_TIME_EPSILON || age >= HITFX_PARTICLE_LIFETIME - HITFX_PARTICLE_TIME_EPSILON) continue;
				const progress = Math.max(0, age / HITFX_PARTICLE_LIFETIME);
				const distance = (particle.startRadius + baseParticleTravel(baseFlightReference[particle.flightPhase], age, particle.launchSpeed)) * unit;
				const x = this.x + distance * particle.dx;
				const y = distance * particle.dy;
				const d = particle.diameter * unit * baseParticleSize(progress);
				if (d <= 0) continue;
				ctx.globalAlpha = themeAlpha * Math.min(1, (1 - progress) / (1 - HITFX_PARTICLE_FADE_HOLD));
				if (tex) {
					tinted ??= tintHitRegion(tex, 0, 0, tex.naturalWidth, tex.naturalHeight, raster, color);
					ctx.drawImage(tinted, 0, 0, raster, raster, x - d / 2, y - d / 2, d, d);
				} else {
					ctx.beginPath();
					ctx.arc(x, y, d / 2, 0, Math.PI * 2);
					ctx.fill();
				}
			}
			ctx.restore();
		}

		drawPerfectSpray(ctx, cvs, elapsed, tick, scale = this.player.scale) {
			if (!Number.isFinite(elapsed) || elapsed < -HITFX_PARTICLE_TIME_EPSILON) return;
			const color = this.player.getThemeColor(tick, 2);
			const themeAlpha = (color.a ?? 255) / 255;
			if (!(themeAlpha > 0)) return;
			const gmScale = pcCanvasGmScale.get(cvs) ?? 1;
			const pixelsPerUnit = (cvs.height / CAMERA_HEIGHT) * PERFECT_SPRAY_SCALE * gmScale * scale;
			const glr = this.player._activeGl;
			if (glr) {
				const rawImg = this.player.exportMode && this.player._exportPerfectCircle !== undefined
					? this.player._exportPerfectCircle
					: usablePerfectCircle(this.player._perfectCircleSource?.image);
				const pTex = rawImg ? glr.getSpriteTex(rawImg, 'perfectCircle', true, 512, 512) : null;
				for (const particle of this.perfectSpray) {
					const age = elapsed - particle.delay;
					if (age < -HITFX_PARTICLE_TIME_EPSILON || age >= PERFECT_PARTICLE_LIFETIME - HITFX_PARTICLE_TIME_EPSILON) continue;
					const progress = Math.max(0, age / PERFECT_PARTICLE_LIFETIME);
					const travel = perfectSprayTravel(particle.flight, age);
					const distance = (particle.startRadius + particle.speed * travel) * pixelsPerUnit;
					const sizeProgress = Math.max(0, (progress - 0.5004164) / (1 - 0.5004164));
					const square = sizeProgress * sizeProgress;
					const size = Math.max(0, 1 + square * (2 * sizeProgress - 3)
						- square * (sizeProgress - 1) * 4.257264 * (1 - 0.5004164));
					const alpha = Math.min(1, 2 * (1 - progress));
					const x = this.x + particle.xDirection * distance;
					const y = particle.yDirection * distance;
					const radius = size * particle.diameter * pixelsPerUnit * 0.5;
					if (!(radius > 0)) continue;
					const pRgba = glPackColorAlpha(color, alpha);
					if (pTex) glr.emitQuadCentered(pTex.tex, x - radius, y - radius, x + radius, y + radius, 0, 0, 1, 1, pRgba);
					else glr.emitDiskCentered(x, y, radius, pRgba);
				}
				return;
			}
			const tex = this.player.exportMode ? this.player._exportPerfectCircle
				: usablePerfectCircle(this.player._perfectCircleSource?.image);
			const raster = HITFX_PARTICLE_TINT_SIZE;
			let tinted;
			ctx.save();
			if (!tex) ctx.fillStyle = getRGBAString(color);
			for (const particle of this.perfectSpray) {
				const age = elapsed - particle.delay;
				if (age < -HITFX_PARTICLE_TIME_EPSILON || age >= PERFECT_PARTICLE_LIFETIME - HITFX_PARTICLE_TIME_EPSILON) continue;
				const progress = Math.max(0, age / PERFECT_PARTICLE_LIFETIME);
				const travel = perfectSprayTravel(particle.flight, age);
				const distance = (particle.startRadius + particle.speed * travel) * pixelsPerUnit;

				// 粒子生命的前半段，大小和 alpha 都保持不变。
				const sizeProgress = Math.max(0, (progress - 0.5004164) / (1 - 0.5004164));
				const square = sizeProgress * sizeProgress;
				const size = Math.max(0, 1 + square * (2 * sizeProgress - 3)
					- square * (sizeProgress - 1) * 4.257264 * (1 - 0.5004164));
				const alpha = Math.min(1, 2 * (1 - progress));
				const x = this.x + particle.xDirection * distance;
				const y = particle.yDirection * distance;
				const radius = size * particle.diameter * pixelsPerUnit / 2;
				if (!(radius > 0)) continue;
				if (tex) {
					// 着色贴图保留自身 alpha，主题透明度只乘一次。
					tinted ??= tintHitRegion(tex, 0, 0, 512, 512, raster, color);
					ctx.globalAlpha = alpha * themeAlpha;
					ctx.drawImage(tinted, 0, 0, raster, raster, x - radius, y - radius, radius * 2, radius * 2);
				} else {
					ctx.globalAlpha = alpha;
					ctx.beginPath();
					ctx.arc(x, y, radius, 0, Math.PI * 2);
					ctx.fill();
				}
			}
			ctx.restore();
		}
	}

	// ============================================================
	// 10. 初始化
	// 页面加载时初始化所有播放器实例
	// ============================================================

	function initAllPlayers() {
		const containers = document.querySelectorAll('.rizplayer-container:not(.rizplayer-slaved-host)');
		containers.forEach(container => {
			if (!container.rizPlayerInstance) {
				container.rizPlayerInstance = new RizPlayer(container);
			}
		});
	}

	// DOM 就绪后初始化
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initAllPlayers);
	} else {
		initAllPlayers();
	}

	function freeOffscreenCanvas(canvas) {
		if (canvas) {
			canvas.width = 0;
			canvas.height = 0;
		}
	}

	function releaseSharedRenderCaches(includeTextures = true) {
		for (const container of document.querySelectorAll('.rizplayer-container')) {
			const inst = container.rizPlayerInstance;
			if (inst && (inst.exportMode || (inst.isPlaying && !inst.isPaused))) return;
		}
		for (const entry of guideArcCache.values()) freeOffscreenCanvas(entry?.layer);
		guideArcCache.clear();
		guideArcCachePixels = 0;

		for (const tile of guideArcTileCache.values()) freeOffscreenCanvas(tile);
		guideArcTileCache.clear();
		guideArcTilePixels = 0;

		if (paintGradientStraightGuide._cache) {
			for (const layer of paintGradientStraightGuide._cache.values()) freeOffscreenCanvas(layer);
			paintGradientStraightGuide._cache.clear();
		}
		paintGradientStraightGuide._seenRing?.fill(0);
		if (paintGradientStraightGuide._pool) {
			for (const layer of paintGradientStraightGuide._pool) {
				if (layer.width > 1 || layer.height > 1) { layer.width = 1; layer.height = 1; }
			}
		}
		if (guideArcScratch) {
			while (guideArcScratch.canvases.length > 4) freeOffscreenCanvas(guideArcScratch.canvases.pop().canvas);
			for (const item of guideArcScratch.canvases) {
				if (item.canvas.width > 1 || item.canvas.height > 1) { item.canvas.width = 1; item.canvas.height = 1; }
			}
			while (guideArcScratch.tiles.length > 4) freeOffscreenCanvas(guideArcScratch.tiles.pop().canvas);
			for (const item of guideArcScratch.tiles) {
				if (item.canvas.width > 1 || item.canvas.height > 1) { item.canvas.width = 1; item.canvas.height = 1; }
			}
			guideArcScratch.cFrameUsed = 0;
			guideArcScratch.tFrameUsed = 0;
			guideArcScratch.imgData = null;
			guideArcScratch.imgU32 = null;
			guideArcScratch.imgW = 0;
			guideArcScratch.imgH = 0;
			if (guideArcScratch.samples.length > 262144 * 4) {
				guideArcScratch.samples = new Uint32Array(262144 * 4);
			}
		}
		if (packedGuideFallback) freeOffscreenCanvas(packedGuideFallback);

		if (!includeTextures) return;
		for (const glInst of _glActiveInstances) glInst.releaseSpriteTextures();

		for (const canvas of hitFxTints.values()) freeOffscreenCanvas(canvas);
		hitFxTints.clear();
		hitFxTintPixels = 0;
		while (_hitFxFreePool.length) freeOffscreenCanvas(_hitFxFreePool.pop());

		for (const entry of _tintCache.values()) freeOffscreenCanvas(entry?.canvas);
		_tintCache.clear();
		_tintCachePixels = 0;

		for (const entry of _tintRegionCache.values()) freeOffscreenCanvas(entry?.canvas);
		_tintRegionCache.clear();
		if (_tintCanvas.width > 1 || _tintCanvas.height > 1) {
			_tintCanvas.width = 1;
			_tintCanvas.height = 1;
		}
	}

	// 内联导航不会销毁文档；在正文真正替换前停止旧谱面并主动归还离屏画布与音频内存。
	window.addEventListener('rizsoftnav:beforeUnload', () => {
		for (const container of document.querySelectorAll('.rizplayer-container')) {
			container.rizPlayerInstance?.stopPreviewForPageLeave();
		}
		releaseSharedRenderCaches(true);
	});
	window.addEventListener('pagehide', (event) => {
		if (event.persisted) return;
		for (const container of document.querySelectorAll('.rizplayer-container')) {
			container.rizPlayerInstance?.stopPreviewForPageLeave();
		}
		releaseSharedRenderCaches(true);
	});

	if (typeof window !== 'undefined' && !window.__RizOriginalPlayerClass) {
		window.__RizOriginalPlayerClass = RizPlayer;
	}

	window.__rizPlayerMount = function (root) {
		const scope = root || document;
		scope.querySelectorAll('.rizplayer-container:not(.rizplayer-slaved-host)').forEach(function (el) {
			if (!el.rizPlayerInstance) {
				el.rizPlayerInstance = new RizPlayer(el);
			}
		});
	};

	window.__rizPlayerMount(document);

	// 接入 MediaWiki 的内容加载钩子
	if (typeof mw !== 'undefined' && mw.hook) {
		mw.hook('wikipage.content').add(function($content) {
			window.__rizPlayerMount($content && $content[0] ? $content[0] : document);
		});
	}

})();