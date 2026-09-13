/**
 * RizPlayer - MediaWiki
 * 参考(https://github.com/CHCAT1320/ch-rzl)
 *写的很烂请谨慎参考
 * @version 2.0.2
 * @license MIT
 */

(function() {
	'use strict';
	const { pow, sin, cos, PI, sqrt } = Math;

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

	function easeInOutSine(x) {
		return -(cos(PI * x) - 1) / 2;
	}

	// 缓动函数数组
	const easeFuncs = [
		linear,          // 0: Liner (Linear)
		easeInSine,      // 1: InSine
		easeOutSine,     // 2: OutSine
		easeInOutSine,   // 3: InOutSine
		easeInQuad,      // 4: InQuad
		easeOutQuad,     // 5: OutQuad
		easeInOutQuad,   // 6: InOutQuad
		easeInCubic,     // 7: InCubic
		easeOutCubic,    // 8: OutCubic
		easeInOutCubic,  // 9: InOutCubic
		easeInQuart,     // 10: InQuart
		easeOutQuart,    // 11: OutQuart
		easeInOutQuart,  // 12: InOutQuart
		easeZero,        // 13: Zero
		easeOne,         // 14: One
		easeInCirc,      // 15: InCirc
		easeOutCirc,     // 16: OutCirc
		function(x) { return x < 0.5 ? (1 - sqrt(1 - 4*x*x))/2 : (1 + sqrt(1 - pow(2-2*x, 2)))/2; }, // 17: InOutCirc
		easeInQuint      // 18: InQuint
	];

	// 游戏常量
	const GAME_LINE_WIDTH = 0.045;    // LineWidthControl.LineWidth 常量 (世界单位)
	const GAME_VIEW_EDGE = 3.3125;    // X 轴剔除半宽 (来自 NoteJudgeControl)
	const LINE_W_BASE = GAME_LINE_WIDTH * 360 / (GAME_VIEW_EDGE * 2); // 在 360px 画布上约 2.45 px

	// 缓动表 (预计算查表优化)
	// 为性能匹配游戏的 GetEase / EaseInfor 结构
	const EASE_SAMPLES = 1000;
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
		// console.log("缓动表已初始化");
	}

	initEaseTable();

	// 贴图系统 (与模拟器保持一致)
	// 加载游戏贴图以实现精确渲染
	const TEX_NAMES = [
		'NoteBackground','Circle','CircleSplit','project_tl_drag',
		'Ring_40px','side','cross','Soft','Border100','Border110','BorderAP',
		'HoldLine512px','Square','HitFX'
	];

	// 原始 HitFx 动画以 60 FPS 播放 HitFX_00001..HitFX_00040。
	const HITFX_ATLAS_FRAME_SIZE = 256;
	const HITFX_ATLAS_COLUMNS = 7;
	const HITFX_FRAME_FIRST = 1;
	const HITFX_FRAME_LAST = 40;
	const HITFX_FPS = 60;
	const HITFX_DURATION = 2 / 3;
	const HITFX_SIZE_PX = 96;
	const BAD_HITFX_SIZE_PX = 136;
	const HITFX_PARTICLE_LIFETIME = 0.5;

	const _tintCanvas = document.createElement('canvas');
	const _tintCtx = _tintCanvas.getContext('2d');
	const _tintCache = new Map();
	const _tintImageIds = new WeakMap();
	const TINT_CACHE_PIXEL_LIMIT = 4 * 1024 * 1024;
	let _nextTintImageId = 1;
	let _tintCachePixels = 0;
	function tintImg(img, color, w, h) {
		if (_tintCanvas.width !== w) _tintCanvas.width = w;
		if (_tintCanvas.height !== h) _tintCanvas.height = h;
		_tintCtx.clearRect(0, 0, w, h);
		_tintCtx.globalAlpha = 1;
		_tintCtx.globalCompositeOperation = 'source-over';
		_tintCtx.drawImage(img, 0, 0, w, h);
		_tintCtx.globalCompositeOperation = 'source-atop';
		// 始终以完全不透明的方式着色；透明度使用 ctx.globalAlpha
		_tintCtx.fillStyle = `rgb(${color.r||0},${color.g||0},${color.b||0})`;
		_tintCtx.fillRect(0, 0, w, h);
		_tintCtx.globalCompositeOperation = 'source-over';
		return _tintCanvas;
	}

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

		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d');
		ctx.drawImage(img, 0, 0, width, height);
		ctx.globalCompositeOperation = 'source-atop';
		ctx.fillStyle = `rgb(${color.r || 0},${color.g || 0},${color.b || 0})`;
		ctx.fillRect(0, 0, width, height);
		ctx.globalCompositeOperation = 'source-over';

		const pixels = width * height;
		_tintCache.set(key, { canvas, pixels });
		_tintCachePixels += pixels;
		while (_tintCachePixels > TINT_CACHE_PIXEL_LIMIT && _tintCache.size > 1) {
			const oldestKey = _tintCache.keys().next().value;
			const oldest = _tintCache.get(oldestKey);
			_tintCache.delete(oldestKey);
			_tintCachePixels -= oldest.pixels;
		}

		return canvas;
	}

	function tintAtlasFrame(img, frameIndex, color) {
		const frameSize = HITFX_ATLAS_FRAME_SIZE;
		const safeFrame = Math.max(HITFX_FRAME_FIRST, Math.min(HITFX_FRAME_LAST, frameIndex));
		const sx = (safeFrame % HITFX_ATLAS_COLUMNS) * frameSize;
		const sy = Math.floor(safeFrame / HITFX_ATLAS_COLUMNS) * frameSize;

		if (_tintCanvas.width !== frameSize) _tintCanvas.width = frameSize;
		if (_tintCanvas.height !== frameSize) _tintCanvas.height = frameSize;
		_tintCtx.clearRect(0, 0, frameSize, frameSize);
		_tintCtx.globalAlpha = 1;
		_tintCtx.globalCompositeOperation = 'source-over';
		_tintCtx.drawImage(img, sx, sy, frameSize, frameSize, 0, 0, frameSize, frameSize);
		_tintCtx.globalCompositeOperation = 'source-atop';
		_tintCtx.fillStyle = `rgb(${color.r||0},${color.g||0},${color.b||0})`;
		_tintCtx.fillRect(0, 0, frameSize, frameSize);
		_tintCtx.globalCompositeOperation = 'source-over';
		return _tintCanvas;
	}

	function getEaseValue(easeType, progress) {
		// 将进度钳制到 [0,1]
		if (progress <= 0) return 0;
		if (progress >= 1) return 1;
		
		const type = (easeType >= 0 && easeType < easeTable.length) ? easeType : 0;
		const table = easeTable[type];
		
		// 将进度映射为索引
		const pos = progress * EASE_SAMPLES;
		const index = Math.floor(pos);
		const frac = pos - index;
		
		// 在采样点之间做线性插值以保证平滑
		return table[index] + (table[index + 1] - table[index]) * frac;
	}

	// 安全的缓动函数获取器 —— 现在使用查表！
	function getEaseFunc(easeType) {
		return function(progress) {
			return getEaseValue(easeType, progress);
		};
	}

	// 2. 时间换算函数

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

		let prev = bpmShifts[0];
		if (seconds <= prev.floorPosition) {
			return seconds / (60 / (baseBPM * prev.value));
		}

		for (let i = 1; i < bpmShifts.length; i++) {
			const curr = bpmShifts[i];

			if (seconds <= curr.floorPosition) {
				const tickStart = prev.time;
				const tickEnd = curr.time;
				const timeStart = prev.floorPosition;
				const timeEnd = curr.floorPosition;

				const ratio = (seconds - timeStart) / (timeEnd - timeStart);
				return tickStart + ratio * (tickEnd - tickStart);
			}

			prev = curr;
		}

		// 超出最后一个 BPM 变化点
		const last = bpmShifts[bpmShifts.length - 1];
		const extraSeconds = seconds - last.floorPosition;
		const extraTicks = extraSeconds / (60 / (baseBPM * last.value));
		return last.time + extraTicks;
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

		const first = bpmShifts[0];
		if (tick <= first.time) {
			return tick * (60 / (baseBPM * first.value));
		}

		for (let i = 1; i < bpmShifts.length; i++) {
			const curr = bpmShifts[i];
			if (tick <= curr.time) {
				const prev = bpmShifts[i - 1];
				const ratio = (tick - prev.time) / (curr.time - prev.time);
				const secStart = prev.floorPosition;
				const secEnd = curr.floorPosition;
				return secStart + ratio * (secEnd - secStart);
			}
		}

		// 超出最后一个 BPM 变化点
		const last = bpmShifts[bpmShifts.length - 1];
		const extraTicks = tick - last.time;
		const extraSeconds = extraTicks * (60 / (baseBPM * last.value));
		return last.floorPosition + extraSeconds;
	}

	// 3. 取值函数

	/**
	 * 使用二分查找配合缓动，从事件列表中找到对应取值
	 * @param {number} tick - 当前 tick
	 * @param {Array} events - 含 time、value、easeType 的事件数组
	 * @returns {number} 插值后的值
	 */
	function findValue(tick, events) {
		if (!events || events.length === 0) return 0;

		// 只有单个事件的情况
		if (events.length === 1) {
			return tick >= events[0].time ? events[0].value : 0;
		}

		// 超出最后一个事件
		const lastEvent = events[events.length - 1];
		if (tick > lastEvent.time) {
			return lastEvent.value;
		}

		// 二分查找定位区间
		let left = 0;
		let right = events.length - 1;
		let event1 = null;
		let event2 = null;

		while (left <= right) {
			const mid = Math.floor((left + right) / 2);
			const midEvent = events[mid];

			if (midEvent.time === tick) {
				return midEvent.value;
			} else if (midEvent.time < tick) {
				event1 = midEvent;
				left = mid + 1;
			} else {
				event2 = midEvent;
				right = mid - 1;
			}
		}

		if (event1 && event2) {
			const easeFunc = getEaseFunc(event1.easeType || 0);
			const progress = (tick - event1.time) / (event2.time - event1.time);
			const easeValue = easeFunc(progress);
			return event1.value + (event2.value - event1.value) * easeValue;
		}

		return 0;
	}

	// 4. 颜色函数

	/*将颜色对象转换为 RGBA 字符串*/
	function getRGBAString(color) {
		if (!color) return 'rgba(255,255,255,1)';
		const a = (color.a !== undefined ? color.a : 255) / 255;
		return `rgba(${color.r || 0}, ${color.g || 0}, ${color.b || 0}, ${a})`;
	}

	/**
	 * 按 alpha 混合两个颜色
	 * @param {Object} color1 - 基础颜色 {r, g, b, a}
	 * @param {Object} color2 - 叠加颜色 {r, g, b, a}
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

	function isOpaqueWhiteColor(color) {
		return color && color.r === 255 && color.g === 255 && color.b === 255 && (color.a === undefined || color.a === 255);
	}

	/**
	 * 获取指定 tick 处的当前判定线颜色
	 * 不带索引跟踪的基础版本 (用于兼容)
	 */
	function getCurrentLineColor(lineColor, tick) {
		if (!lineColor || !Array.isArray(lineColor) || lineColor.length === 0) {
			return null;
		}

		// 在第一条记录之前 —— 返回第一条记录的 startColor
		if (tick < lineColor[0].time) {
			return lineColor[0].startColor;
		}

		if (lineColor.length === 1) {
			return lineColor[0].startColor;
		}

		if (tick >= lineColor[lineColor.length - 1].time) {
			return lineColor[lineColor.length - 1].startColor;
		}

		// 查找当前颜色段
		for (let i = 0; i < lineColor.length; i++) {
			const segment = lineColor[i];
			const nextSegment = lineColor[i + 1];

			if (!nextSegment || tick < nextSegment.time) {
				// 在段内插值
				if (nextSegment) {
					const duration = nextSegment.time - segment.time;
					// 出于安全将进度钳制到 [0, 1]
					const progress = duration > 0 ? Math.max(0, Math.min(1, (tick - segment.time) / duration)) : 1;
					return interpolateColor(segment.startColor, segment.endColor, progress);
				}
				return segment.endColor;
			}
		}

		return lineColor[0].startColor;
	}

	/**
	 * 带索引跟踪优化的当前判定线颜色获取
	 * 与游戏 LinesGroupInformation.nowColorIndex / nowLineColorIndex 的行为一致
	 * @param {Array} lineColor - 颜色关键点数组
	 * @param {number} tick - 当前 tick
	 * @param {object} indexTracker - 用于跟踪的对象，形如 { index: number }
	 * @returns {object} 颜色对象 { r, g, b, a }
	 */
	function getCurrentLineColorWithIndex(lineColor, tick, indexTracker) {
		if (!lineColor || !Array.isArray(lineColor) || lineColor.length === 0) {
			return null;
		}

		// 在第一条记录之前
		if (tick < lineColor[0].time) {
			indexTracker.index = 0;
			return lineColor[0].startColor;
		}

		// 只有单条记录
		if (lineColor.length === 1) {
			indexTracker.index = 0;
			return lineColor[0].startColor;
		}

		// 超出最后一条记录
		if (tick >= lineColor[lineColor.length - 1].time) {
			indexTracker.index = lineColor.length - 1;
			return lineColor[lineColor.length - 1].startColor;
		}

		// 从跟踪的索引开始搜索 (优化：避免每次都从 0 开始)
		let startIdx = indexTracker.index || 0;
		
		// 若 tick 早于当前索引对应的时间，则重置为从头搜索
		if (startIdx > 0 && lineColor[startIdx].time > tick) {
			startIdx = 0;
		}

		// 从跟踪的索引开始查找当前颜色段
		for (let i = startIdx; i < lineColor.length; i++) {
			const segment = lineColor[i];
			const nextSegment = lineColor[i + 1];

			if (!nextSegment || tick < nextSegment.time) {
				// 更新跟踪的索引
				indexTracker.index = i;
				
				// 在段内插值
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

	/**
	 * 在两个颜色之间插值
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
	 * 带平滑系数地在两个颜色之间做 lerp
	 * 用于帧间颜色平滑 (与游戏 LinesGroupInformation 的行为一致)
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
	 * 根据点颜色与判定线颜色计算混合色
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

	// ============================================================
	// 5. RIZPLAYER 类
	// 播放器主实现
	// ============================================================

	class RizPlayer {
		constructor(container) {
			this.container = container;
			this.canvas = container.querySelector('.rizplayer-canvas');
			this.mainCanvas = this.canvas;
			this.ctx = this.canvas.getContext('2d');
			this.overlay = container.querySelector('.rizplayer-overlay');
			this.stage = container.querySelector('.rizplayer-stage');
			this.playBtn = container.querySelector('.rizplayer-play-btn');
			this.loadingDiv = container.querySelector('.rizplayer-loading');
			this.loadingText = this.loadingDiv ? this.loadingDiv.querySelector('span') : null;
			this.bufferingDiv = container.querySelector('.rizplayer-buffering');
			this.header = container.querySelector('.rizplayer-diff-bar');
			this.lockIndicator = container.querySelector('.rizplayer-lock-indicator');

			// 来自 data 属性的数据
			this.songName = container.dataset.song || 'Untitled';
			this.mappedChartName = container.dataset.chartName || ''; // 服务器映射的谱面文件名
			this.mappedAudioName = container.dataset.audioName || ''; // 服务器映射的音频文件名
			this.chartUrl = container.dataset.chart || '';
			this.audioUrl = container.dataset.audio || '';
			this.assetsPath = container.dataset.assets || '';

			try {
				this.difficulties = JSON.parse(container.dataset.diffs || '["IN"]');
			} catch (e) {
				this.difficulties = ['IN'];
			}

			// mr_/cn_ 条目只作声明 (用于启用变体开关)，不参与难度循环
			this.normalDiffs = this.difficulties.filter(d => !/^(mr|cn)[_ ]?[A-Za-z]/i.test(String(d)));
			const mrDeclared = this.difficulties.some(d => /^mr[_ ]?[A-Za-z]/i.test(String(d)));
			const cnDeclared = this.difficulties.some(d => /^cn[_ ]?[A-Za-z]/i.test(String(d)));
			this.declaredVariant = mrDeclared ? 'mr' : (cnDeclared ? 'cn' : null);
			this.hasAnomaly = this.declaredVariant !== null;
			if (!this.normalDiffs.length) {
				this.normalDiffs = ['IN'];
			}

			this.currentDiffIndex = this.normalDiffs.length - 1;
			this.speed = parseFloat(container.dataset.speed) || 6.5;
			this.scale = parseFloat(container.dataset.scale) || 1;
			this.ratio = container.dataset.ratio || '9:16';

			// 各槽位的自定义难度条颜色 (colorN 模板参数): {"4":"#b76eff"}
			// 键为 difficulties 列表中从 1 开始的位置
			try {
				this.customDiffColors = JSON.parse(container.dataset.barColors || '{}');
			} catch (e) {
				this.customDiffColors = {};
			}

			this.realSpeed = (215 / 32 + this.speed) * (10 / 129);

			// revelationSize —— 控制缩放级别以匹配原游戏的视野
			// 取值小于 1 会显示更多游戏区域 (即缩小)
			// 原游戏显示的范围比我们的默认值更大
			this.revelationSize = 0.93;

			// 状态
			this.pcMode = false;
			this.gameCanvas = null;
			this.gameCtx = null;
			this.chart = null;
			this.audioContext = null;
			this.audioBuffer = null;
			this.audioSource = null;
			this.hitBuffers = {};
			this.hitGainNode = null;
			this.masterGainNode = null;
			this.masterVolume = 1.0;
			this.playbackRate = 1.0;
			this.hitVolume = 0.5;  // 默认打击音音量 (0-1)
			this.exportMode = false;  // 为 true 时收集打击事件而非播放声音
			this.exportArtistName = ''; // 导出覆盖层中显示的曲师名
			this.anomalyOn = false;     // 抽屉中的异象 (mr) 谱面开关
			this.hitSoundEvents = []; // 为导出收集的打击事件
			this.currentExportTime = 0; // 导出过程中的当前时间
			this.isPlaying = false;
			this.isPaused = false;
			this.isLocked = false;  // 锁定屏幕以防误触
			this.controlsVisible = true;  // 控件可见性状态
			this.controlsHideTimeout = null;  // 用于自动隐藏控件的定时器
			this.startTime = 0;
			this._startCtxTime = 0;
			this.pauseTime = 0;
			this._lastRiztimeRenderTime = null;
			this._riztimeRenderLookaheadTicks = 0;
			this.animationId = null;
			this._isBuffering = false;
			this._bufferCheckTimer = null;
			this.useHtml5Audio = false;
			this.html5Audio = null;
			this.audioDuration = 0;
			this.progressSlider = null;
			this.maxRenderPixelRatio = 2;
			this._wasFullscreen = false;
			this._fullscreenResizeFrame = null;

			// 渲染对象
			this.canvasInstances = [];
			this.lineInstances = [];
			this.noteInstances = [];
			this.hitEffects = [];

			// 贴图缓存
			this.textures = {};
			this.texturesLoaded = false;

			// 颜色映射表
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
		 * 根据宽高比计算判定线的 Y 偏移
		 * 让判定线的位置使判定环完全位于下遮罩之上
		 */
		getJudgeLineOffset() {
			const w = (this.pcMode && this.gameCanvas) ? this.gameCanvas.width : this.canvas.width;
			const h = (this.pcMode && this.gameCanvas) ? this.gameCanvas.height : this.canvas.height;
			const aspectRatio = w / h;
			// 9:16 (0.5625) → 1/5, 3:4 (0.75) → 1/7
			const bottomRatio = aspectRatio <= 0.5625 ? 5 : (aspectRatio >= 0.75 ? 7 : 5 + (aspectRatio - 0.5625) / (0.75 - 0.5625) * 2);
			// 判定环半径相对于高度的比例 (近似值)
			const ringRadiusRatio = 0.025;
			// 让判定环 (而不只是判定线) 位于下遮罩之上所需的偏移
			return h * (0.5 - 1 / bottomRatio - ringRadiusRatio);
		}

		init() {
			this.bindEvents();
			this.setRatio(this.ratio);
		}

		bindEvents() {
			// 播放按钮
			this.playBtn.addEventListener('click', () => this.load());

			// 检测触摸设备
			this._isTouchDevice = 'ontouchstart' in window;

			if (this._isTouchDevice) {
				// 移动端：单击切换控件显示，双击切换暂停
				let lastTapTime = 0;
				this.stage.addEventListener('click', (e) => {
					if (this.isLocked) return;
					if (!this.isPlaying) return;
					const now = Date.now();
					if (now - lastTapTime < 300) {
						// 双击 → 切换暂停
						this.togglePause();
						lastTapTime = 0;
					} else {
						// 单击 → 切换控件可见性
						lastTapTime = now;
						setTimeout(() => {
							if (lastTapTime !== 0) {
								if (this.controlsVisible) {
									this.hideControls();
								} else {
									this.showControls();
								}
							}
						}, 300);
					}
				});
			} else {
				// PC：点击画布切换暂停
				this.stage.addEventListener('click', () => {
					if (this.isLocked) return;
					if (this.isPlaying) {
						this.togglePause();
						this.showControls();
					}
				});
			}

			// 鼠标移动时显示控件 (仅 PC)
			this.container.addEventListener('mousemove', () => {
				if (!this.isLocked && !this._isTouchDevice) {
					this.showControls();
				}
			});

			// 点击难度条 → 循环切换难度
			const diffBar = this.container.querySelector('.rizplayer-diff-bar');
			if (diffBar) {
				diffBar.addEventListener('click', () => this.switchDifficulty());
			}

			// 点击比例格 → 循环切换比例
			const ratioCell = this.container.querySelector('.rizplayer-ratio-cell');
			const ratioDiv = this.container.querySelector('.rizplayer-ratio-div');
			if (ratioCell && ratioDiv) {
				const ratios = ['9:16', '3:4', 'pc'];
				const labels = { '9:16': '9:16', '3:4': '3:4', 'pc': 'PC' };
				ratioCell.addEventListener('click', () => {
					const curIdx = ratios.indexOf(this.ratio);
					const nextIdx = (curIdx + 1) % ratios.length;
					const nextRatio = ratios[nextIdx];
					ratioDiv.dataset.ratio = nextRatio;
					ratioDiv.textContent = labels[nextRatio];
					this.setRatio(nextRatio);
				});
			}

			// 混音器按钮点击开合
			const mixerGroup = this.container.querySelector('.rizplayer-mixer-group');
			const mixerBtn = this.container.querySelector('.rizplayer-mixer-btn');
			if (mixerBtn && mixerGroup) {
				mixerBtn.addEventListener('click', (e) => {
					e.stopPropagation();
					mixerGroup.classList.toggle('open');
				});
				// 点击外部时关闭混音器
				document.addEventListener('click', (e) => {
					if (!mixerGroup.contains(e.target)) {
						mixerGroup.classList.remove('open');
					}
				});
			}

			// 设置抽屉开合
			const drawerGroup = this.container.querySelector('.rizplayer-drawer-group');
			const drawerBtn = this.container.querySelector('.rizplayer-drawer-btn');
			if (drawerBtn && drawerGroup) {
				drawerBtn.addEventListener('click', (e) => {
					e.stopPropagation();
					drawerGroup.classList.toggle('open');
				});
				document.addEventListener('click', (e) => {
					if (!drawerGroup.contains(e.target)) {
						drawerGroup.classList.remove('open');
					}
				});
			}

			// 异象 (mr) 谱面开关
			const anomalyBtn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (anomalyBtn) {
				anomalyBtn.addEventListener('click', () => this.toggleAnomaly());
			}

			// 混音器：主音量滑条
			const masterVolSlider = this.container.querySelector('.rizplayer-master-vol');
			if (masterVolSlider) {
				masterVolSlider.addEventListener('input', (e) => {
					const vol = parseInt(e.target.value) / 100;
					this.setMasterVolume(vol);
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = e.target.value;
				});
			}

			// 混音器：打击音量滑条
			const hitVolSlider = this.container.querySelector('.rizplayer-hit-vol');
			if (hitVolSlider) {
				hitVolSlider.addEventListener('input', (e) => {
					const volume = parseInt(e.target.value) / 100;
					this.setHitVolume(volume);
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = e.target.value;
				});
			}

			// 混音器：流速滑条
			const speedSlider = this.container.querySelector('.rizplayer-speed-slider');
			if (speedSlider) {
				speedSlider.addEventListener('input', (e) => {
					this.speed = parseFloat(e.target.value);
					this.realSpeed = (215 / 32 + this.speed) * (10 / 129);
					const valSpan = e.target.nextElementSibling;
					if (valSpan) valSpan.textContent = this.speed;
				});
			}

			// 混音器：速率滑条 (播放速率)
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
				pauseBtn.addEventListener('click', () => this.togglePause());
			}

			// 重开按钮
			const restartBtn = this.container.querySelector('.rizplayer-restart-btn');
			if (restartBtn) {
				restartBtn.addEventListener('click', () => this.restart());
			}

			// 全屏按钮
			const fullscreenBtn = this.container.querySelector('.rizplayer-fullscreen-btn');
			if (fullscreenBtn) {
				fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
			}

			// 锁定按钮
			const lockBtn = this.container.querySelector('.rizplayer-lock-btn');
			if (lockBtn) {
				lockBtn.addEventListener('click', () => this.toggleLock());
			}

			// 解锁按钮 (悬浮，仅在锁定时可见)
			const unlockBtn = this.container.querySelector('.rizplayer-unlock-btn');
			if (unlockBtn) {
				unlockBtn.addEventListener('click', () => this.toggleLock());
			}

			// 导出按钮
			const exportBtn = this.container.querySelector('.rizplayer-export-btn');
			if (exportBtn) {
				exportBtn.addEventListener('click', () => this.showExportDialog());
			}

			// 进度滑条 (跳转)
			this.progressSlider = this.container.querySelector('.rizplayer-progress-slider');
			if (this.progressSlider) {
				this.progressSlider.addEventListener('input', (e) => {
					if (!this.chart || !this.audioDuration) return;
					const seekTime = (parseFloat(e.target.value) / 100) * this.audioDuration;
					this.seekTo(seekTime);
				});
			}

			// 时间显示元素
			this.timeDisplay = this.container.querySelector('.rizplayer-time');

			// 全屏变化监听
			document.addEventListener('fullscreenchange', () => {
				if (document.fullscreenElement === this.container) {
					this._wasFullscreen = true;
					this.updateCanvasForFullscreen(true);
				} else if (this._wasFullscreen && !document.fullscreenElement) {
					this._wasFullscreen = false;
					this.updateCanvasForFullscreen(false);
				}
			});

			// 在方向变化、浏览器 UI 变化或窗口缩放之后，
			// 让后备缓冲与实际的全屏尺寸保持一致。
			window.addEventListener('resize', () => {
				if (document.fullscreenElement !== this.container) return;
				if (this._fullscreenResizeFrame) {
					cancelAnimationFrame(this._fullscreenResizeFrame);
				}
				this._fullscreenResizeFrame = requestAnimationFrame(() => {
					this._fullscreenResizeFrame = null;
					this.updateCanvasForFullscreen(true);
				});
			});

			// 键盘快捷键 (仅当该播放器被聚焦/悬停时)
			this._keyHandler = (e) => {
				// 仅当该容器或其子元素被聚焦，或没有其他输入控件被聚焦时才处理
				const active = document.activeElement;
				const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
				if (isInput) return;

				// 检查该播放器是否为"活动"的那一个 (被悬停或包含焦点)
				if (!this.container.matches(':hover') && !this.container.contains(active) && !document.fullscreenElement) return;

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

		setRatio(ratio) {
			this.ratio = ratio;
			this.canvas.dataset.ratio = ratio;

			if (ratio === 'pc') {
				// PC 模式：16:9 画布，9:16 的游戏区域居中
				this.pcMode = true;
				this.canvas.width = 1920;
				this.canvas.height = 1080;
				this.canvas.style.aspectRatio = '16/9';

				// 创建离屏游戏画布 (9:16)
				if (!this.gameCanvas) {
					this.gameCanvas = document.createElement('canvas');
					this.gameCtx = this.gameCanvas.getContext('2d');
				}
				this.gameCanvas.width = 1080;
				this.gameCanvas.height = 1920;

				// 设置游戏画布的变换
				this.gameCtx.setTransform(1, 0, 0, 1, 0, 0);
				this.gameCtx.translate(this.gameCanvas.width / 2, this.gameCanvas.height / 2 + this.getJudgeLineOffset());
			} else {
				this.pcMode = false;

				// 设置画布分辨率
				const parts = ratio.split(':').map(Number);
				const aspectRatio = parts[0] / parts[1];

				if (aspectRatio >= 1) {
					this.canvas.width = 1080;
					this.canvas.height = Math.round(1080 / aspectRatio);
				} else {
					this.canvas.height = 1920;
					this.canvas.width = Math.round(1920 * aspectRatio);
				}

				this.canvas.style.aspectRatio = ratio.replace(':', '/');

				// 重置变换
				this.ctx.setTransform(1, 0, 0, 1, 0, 0);
				this.ctx.translate(this.canvas.width / 2, this.canvas.height / 2 + this.getJudgeLineOffset());
			}

			// 若谱面已加载但未在播放，则重绘
			if (this.chart && (this.isPaused || !this.isPlaying)) {
				this.render(this.pauseTime);
			}
		}

		async load() {
			this.playBtn.disabled = true;
			this.playBtn.style.display = 'none';
			if (this.loadingDiv) {
				this.loadingDiv.style.display = 'flex';
			}
			if (this.loadingText) {
				this.loadingText.textContent = '加载中...';
			}

			// 检查资源是否已经加载
			if (this.chart && (this.audioBuffer || this.html5Audio)) {
				// 资源已加载，直接开始播放
				this.overlay.classList.add('hidden');
				this.container.querySelector('.rizplayer-controls-wrapper').classList.add('visible');
				this.initRenderObjects();
				this.start();
				return;
			}


			try {
				// 初始化音频上下文
				if (!this.audioContext) {
					this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
				}
				if (this.audioContext.state === 'suspended') {
					await this.audioContext.resume();
				}

			// 确定 URL
			const diffStr = this.normalDiffs[this.currentDiffIndex];
			const urls = this.getUrls(diffStr);

			// 更新难度条颜色
			if (this.header) {
				this.header.style.backgroundColor = this.getDiffColor(diffStr);
				this.header.textContent = diffStr;
			}

			// 加载谱面
			if (this.loadingText) this.loadingText.textContent = '加载谱面...';
			const chartResponse = await fetch(urls.chart);
			if (!chartResponse.ok) {
				throw new Error(`Chart not found: ${chartResponse.status}`);
			}
			this.chart = await chartResponse.json();

			// 自动检测异常 (mr) 谱面是否可用
			this.probeAnomalyChart();

				// 加载音频 (带降级方案)
				if (this.loadingText) this.loadingText.textContent = '加载音频...';
				try {
					const audioResponse = await fetch(urls.audio, { mode: 'cors' });
					if (!audioResponse.ok) {
						throw new Error(`HTTP ${audioResponse.status}`);
					}
					const audioData = await audioResponse.arrayBuffer();
					if (audioData.byteLength < 1000) {
						throw new Error('File too small');
					}
					this.audioBuffer = await this.audioContext.decodeAudioData(audioData);
					this.audioDuration = this.audioBuffer.duration;
					this.useHtml5Audio = false;
			} catch (audioError) {
				this.audioBuffer = null;
				this.useHtml5Audio = true;
					this.html5Audio = new Audio();
					this.html5Audio.src = urls.audio;

					await new Promise((resolve, reject) => {
						const timeout = setTimeout(() => reject(new Error('Audio timeout')), 15000);
						this.html5Audio.oncanplaythrough = () => { clearTimeout(timeout); resolve(); };
						this.html5Audio.onerror = () => {
							clearTimeout(timeout);
							reject(new Error('Audio CORS error. Server needs Access-Control-Allow-Origin header.'));
						};
						this.html5Audio.load();
					});
					this.audioDuration = this.html5Audio.duration || 180; // 兜底 3 分钟
				}

				// 加载打击音效
				if (this.loadingText) this.loadingText.textContent = '加载音效...';
				await this.loadHitSounds();

				// 初始化渲染对象
				this.initRenderObjects();

				// 隐藏覆盖层并开始
				this.overlay.classList.add('hidden');
				this.container.querySelector('.rizplayer-controls-wrapper').classList.add('visible');
				this.start();

		} catch (error) {
			this.playBtn.disabled = false;
			this.playBtn.style.display = '';
			if (this.loadingDiv) this.loadingDiv.style.display = 'none';
		}
	}

		parseDiff(diffStr) {
			// "mr_IN13" / "CN_EZ" -> {variant, base}；"IN13" / "SP15" -> {variant:null, base}
			const s = String(diffStr || '');
			const m = s.match(/^(mr|cn)[_ ]?([A-Za-z]+)/i);
			if (m) {
				return { variant: m[1].toLowerCase(), base: m[2].toUpperCase() };
			}
			const base = s.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() || 'IN';
			return { variant: null, base };
		}

		getDiffColor(diffStr) {
			// 各槽位的自定义颜色 (colorN 模板参数) 优先于默认值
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
			// 解析 diffStr 对应的、从 1 开始计数的 difficulties 槽位 (其 colorN 生效):
			// - 异常/cn 启用时：第一个与生效变体匹配的 mr_/cn_ 条目
			// - 否则：该普通难度在列表中的确切位置
			const diffs = this.difficulties || [];
			const { variant } = this.parseDiff(diffStr);
			const effVariant = variant || (this.anomalyOn ? this.declaredVariant : null);
			if (effVariant) {
				for (let i = 0; i < diffs.length; i++) {
					const v = this.parseDiff(diffs[i]).variant;
					if (v && v.toLowerCase() === effVariant.toLowerCase()) return String(i + 1);
				}
				return null;
			}
			const idx = diffs.indexOf(diffStr);
			return idx >= 0 ? String(idx + 1) : null;
		}

		getUrls(diffStr) {
			// 若提供了显式 URL，则直接使用
			if (this.chartUrl && this.audioUrl) {
				return {
					chart: this.chartUrl,
					audio: this.audioUrl
				};
			}

			const { variant, base } = this.parseDiff(diffStr);
			// 当难度本身不含变体时，变体开关会套用声明的变体 (mr 或 cn)
			const effVariant = variant || (this.anomalyOn && this.declaredVariant ? this.declaredVariant : null);

			// 若服务器提供了映射后的文件名，则使用它，否则使用原始曲名
			let chartName, audioName;
			if (this.mappedChartName || this.mappedAudioName) {
				chartName = this.mappedChartName || this.mappedAudioName;
				audioName = this.mappedAudioName || this.mappedChartName;
			} else {
				// 回退到原始曲名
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
			this.anomalyOn = !this.anomalyOn;
			const btn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (btn) btn.classList.toggle('active', this.anomalyOn);

			// 更新难度条颜色以反映变体状态
			if (this.header) {
				const diffStr = this.normalDiffs[this.currentDiffIndex];
				this.header.style.backgroundColor = this.getDiffColor(diffStr);
			}

			// 停止播放，使下次加载使用新的谱面 (与 switchDifficulty 相同)
			if (this.chart) {
				this.stop();
				this.chart = null;
			}
		}

		probeAnomalyChart() {
			// 仅当 difficulties 中声明了 mr_/cn_ 条目且没有显式 URL 时才显示开关
			const btn = this.container.querySelector('.rizplayer-anomaly-btn');
			if (!btn) return;
			if ((this.chartUrl && this.audioUrl) || !this.hasAnomaly) {
				btn.classList.add('hidden');
			} else {
				btn.classList.remove('hidden');
			}
		}

		async loadHitSounds() {
			// 创建用于控制打击音音量的 gain 节点
			if (this.audioContext && !this.hitGainNode) {
				// 确保 masterGainNode 存在
				if (!this.masterGainNode) {
					this.masterGainNode = this.audioContext.createGain();
					this.masterGainNode.gain.value = this.masterVolume;
					this.masterGainNode.connect(this.audioContext.destination);
				}
				this.hitGainNode = this.audioContext.createGain();
				this.hitGainNode.gain.value = this.hitVolume;
				this.hitGainNode.connect(this.masterGainNode);
			}

			// 解码内嵌的 base64 音效 (无需网络请求，不受 CDN CORS 影响)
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
					this.hitBuffers[i] = await this.audioContext.decodeAudioData(bytes.buffer);
				} catch (e) {
					// 音效保持静音
				}
			}
		}

		playHitSound(type) {
			// 类型：0=tap、1=drag、2=hold
			const bufferIndex = type === 1 ? 1 : 0;

			// 导出模式下收集打击事件而非播放声音
			if (this.exportMode) {
				this.hitSoundEvents.push({
					time: this.currentExportTime,
					type: bufferIndex  // 0=hit、1=drag
				});
				return;
			}

			const buffer = this.hitBuffers[bufferIndex] || this.hitBuffers[0];

			if (buffer && this.audioContext && this.hitGainNode) {
				const source = this.audioContext.createBufferSource();
				source.buffer = buffer;
				source.connect(this.hitGainNode);
				source.start(0);
			}
		}

		setHitVolume(volume) {
			this.hitVolume = Math.max(0, Math.min(1, volume));
			if (this.hitGainNode) {
				this.hitGainNode.gain.value = this.hitVolume;
			}
		}

		initRenderObjects() {
			this.canvasInstances = [];
			this.lineInstances = [];
			this.noteInstances = [];
			this.hitEffects = [];

			// 若尚未加载则加载贴图
			if (!this.texturesLoaded && this.assetsPath) {
				this.loadTextures();
			}

			// 校验谱面结构
			if (!this.chart.canvasMoves) this.chart.canvasMoves = [];
			if (!this.chart.lines) this.chart.lines = [];
			if (!this.chart.bpmShifts) this.chart.bpmShifts = [];

			// 创建画布 (canvasMove) 实例
			for (let i = 0; i < this.chart.canvasMoves.length; i++) {
				this.canvasInstances.push(new CanvasObject(this, i));
			}

			// 创建判定线实例与音符
			for (let i = 0; i < this.chart.lines.length; i++) {
				const lineInfo = this.chart.lines[i];
				this.lineInstances.push(new LineObject(this, i, lineInfo));

				// 为该判定线创建音符
				if (lineInfo.notes) {
					for (let j = 0; j < lineInfo.notes.length; j++) {
						this.noteInstances.push(new NoteObject(this, j, lineInfo.notes[j], lineInfo));
					}
				}
			}
		}

		/**
		 * 根据跳转时间更新音符状态
		 * 将本应已被判定的音符标记为已命中
		 */
		updateNoteStatesForSeek(time) {
			const tick = secondsToTick(time, this.chart.bpmShifts, this.chart.bPM);

			// 清空视觉效果
			this.hitEffects = [];

			// 逐个更新音符的命中状态
			for (const note of this.noteInstances) {
				if (tick >= note.info.time) {
					// 该音符此时应已被命中
					note.isHit = true;
					note.isPlayHit = true;

					// 对长按音符，还要检查尾部是否也已命中
					if (note.info.type === 2 && note.otherInfo[0] !== undefined) {
						if (tick >= note.otherInfo[0]) {
							note.isTailHit = true;
						} else {
							note.isTailHit = false;
						}
					}
				} else {
					// 该音符尚未被命中
					note.isHit = false;
					note.isPlayHit = false;
					note.isTailHit = false;
				}
			}
		}

		start() {
			// 原始协程在绘制每个过渡帧之前会先按 Time.deltaTime 推进。
			// 因此每次开始播放时都要重置我们的帧前瞻量。
			this._lastRiztimeRenderTime = null;
			this._riztimeRenderLookaheadTicks = 0;

			// 确保 masterGainNode 存在
			if (this.audioContext && !this.masterGainNode) {
				this.masterGainNode = this.audioContext.createGain();
				this.masterGainNode.gain.value = this.masterVolume;
				this.masterGainNode.connect(this.audioContext.destination);
			}

			// 创建音频源
			if (this.useHtml5Audio && this.html5Audio) {
				// HTML5 Audio 模式
				this.html5Audio.currentTime = this.pauseTime;
				this.html5Audio.playbackRate = this.playbackRate;
				this.html5Audio.play().catch(() => {});

				this.html5Audio.onended = () => {
					if (this.isPlaying && !this.isPaused) {
						this.stop();
					}
				};
				this.html5Audio.onwaiting = () => this._enterBuffering();
				this.html5Audio.onplaying = () => this._exitBuffering();

				this.audioStartTimestamp = performance.now() / 1000 - this.pauseTime;
			} else if (this.audioBuffer) {
				// Web Audio API 模式
				this.audioSource = this.audioContext.createBufferSource();
				this.audioSource.buffer = this.audioBuffer;
				this.audioSource.playbackRate.value = this.playbackRate;
				this.audioSource.connect(this.masterGainNode);
				this.audioSource.start(0, this.pauseTime);

				this.audioSource.onended = () => {
					if (this.isPlaying && !this.isPaused) {
						this.stop();
					}
				};

				// 记录起始时原始的上下文时间；音频位置 = pauseTime + (ctxNow - _startCtxTime) * playbackRate
				this._startCtxTime = this.audioContext.currentTime;
				this.startTime = this.audioContext.currentTime - this.pauseTime;
			}

			this.isPlaying = true;
			this.isPaused = false;

			// 添加 playing class 以支持自动隐藏控件
			this.container.classList.add('playing');
			this.container.classList.remove('paused');
			this.showControls(); // 先显示控件，随后自动隐藏

			this.loop();
		}

		loop() {
			if (!this.isPlaying) return;

			// 若正在缓冲，则保持轮询但不渲染
			if (this._isBuffering) {
				this.animationId = requestAnimationFrame(() => this.loop());
				return;
			}

			let currentTime;
			if (this.useHtml5Audio && this.html5Audio) {
				currentTime = this.html5Audio.currentTime;

				// 主动缓冲检查：若前方缓冲不足 2 秒，则暂停并缓冲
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
						this.animationId = requestAnimationFrame(() => this.loop());
						return;
					}
				}
			} else {
				// 考虑 playbackRate：音频按 速率 × 实际时间 推进
				currentTime = this.pauseTime + (this.audioContext.currentTime - this._startCtxTime) * this.playbackRate;
			}

			// 更新进度滑条
			if (this.progressSlider && this.audioDuration > 0) {
				const progress = (currentTime / this.audioDuration) * 100;
				this.progressSlider.value = Math.min(100, progress);
				this.progressSlider.style.setProperty('--progress', progress + '%');
			}

			// 更新时间显示
			if (this.timeDisplay && this.audioDuration > 0) {
				this.timeDisplay.textContent = `${this.formatTime(currentTime)} / ${this.formatTime(this.audioDuration)}`;
			}

			this.render(currentTime);

			this.animationId = requestAnimationFrame(() => this.loop());
		}

		render(time) {
			// PC 模式下切换到离屏游戏画布进行渲染
			let mainCanvas, mainCtx;
			if (this.pcMode && this.gameCanvas) {
				mainCanvas = this.canvas;
				mainCtx = this.ctx;
				this.canvas = this.gameCanvas;
				this.ctx = this.gameCtx;
			}

			const cvs = this.canvas;
			const ctx = this.ctx;
			const tick = secondsToTick(time, this.chart.bpmShifts, this.chart.bPM);
			const frameTimeSeconds = tickToSeconds(tick, this.chart.bpmShifts, this.chart.bPM);
			const frameScale = this.getCameraScale(tick);
			const frameCamX = this.getCameraMoveX(tick);

			// Unity 的 ChallengeTime 协程会在求值 OutSine 之前先加上当前帧的 delta。
			// 如果只看音频时间戳，最后一个未完成的圆会停留在画面上，然后在区间
			// 边界处突然跳到已完成的主题 (在帧率较低的 Wiki 页面上尤其明显)。
			// 这里只把过渡进度按实测的一帧渲染量向前推进，以匹配该行为。
			// (仅推进过渡进度，不改变其它任何量。)
			let transitionLookaheadTicks = 0;
			if (this.isPlaying && !this.isPaused
				&& Number.isFinite(this._lastRiztimeRenderTime)) {
				const frameDelta = time - this._lastRiztimeRenderTime;
				if (frameDelta > 0 && frameDelta <= 0.5) {
					const nextFrameTick = secondsToTick(
						time + frameDelta,
						this.chart.bpmShifts,
						this.chart.bPM
					);
					transitionLookaheadTicks = Math.max(0, nextFrameTick - tick);
				}
			}
			this._lastRiztimeRenderTime = time;
			this._riztimeRenderLookaheadTicks = transitionLookaheadTicks;
			this.currentTick = tick;

			// 清空画布
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(0, 0, cvs.width, cvs.height);

			// 将变换重置为居中
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.translate(cvs.width / 2, cvs.height / 2 + this.getJudgeLineOffset());

			// 绘制背景 (全屏，不裁剪)
			this.drawBackground(tick);

			// 计算裁剪区域：从顶部 1/8 到底部 5/6
			const clipTop = -cvs.height / 2 - this.getJudgeLineOffset() + cvs.height / 8;
			const clipBottom = cvs.height / 2 - this.getJudgeLineOffset() - cvs.height / 6;
			const clipHeight = clipBottom - clipTop;

			// 保存裁剪边界，供边缘淡出效果使用
			this.clipTop = clipTop;
			this.clipBottom = clipBottom;

			// 更新画布 (canvasMove) 实例
			for (const canvasObj of this.canvasInstances) {
				canvasObj.update(tick, frameTimeSeconds, frameScale, frameCamX);
			}

			// 判定线的几何只更新一次。曲线与判定环共用同一套位置；
			// 若为这两层各自重算每条判定线，工作量会翻倍。
			for (const lineObj of this.lineInstances) {
				lineObj.update(tick, frameScale);
			}

			// 第 1 层：绘制判定线 (仅曲线，不含判定环)
			for (const lineObj of this.lineInstances) {
				lineObj.draw(tick, false);
			}

			// 第 1.5 层：判定线的侧边遮罩 (宽度 8%)
			this.drawSideCovers(tick, 0.08);
			this.drawLineBottomCover(tick);

			// 第 2 层：绘制长按音符的柱体 (位于判定环下方)
			for (const noteObj of this.noteInstances) {
				noteObj.prepare(tick, frameScale);
				noteObj.drawPrepared('holdBody');
			}

			// 第 3 层：绘制判定环 (位于长按柱体之上、音符头之下)
			for (const lineObj of this.lineInstances) {
				lineObj.draw(tick, true);
			}

			// 第 4 层：绘制音符头 (最上层)
			for (const noteObj of this.noteInstances) {
				noteObj.drawPrepared('noteHead');
			}

			// 第 4.5 层：音符的侧边遮罩 (宽度 3%)
			this.drawSideCovers(tick, 0.015);

			// 第 5 层：绘制遮罩 (上/下)
			this.drawCover(tick);

			// 第 6 层：在遮罩之后绘制打击特效 (PC 模式跳过 —— 稍后绘制到主画布上)
			if (!this.pcMode) {
				for (let i = this.hitEffects.length - 1; i >= 0; i--) {
					const effect = this.hitEffects[i];
					if (time > effect.startTime + effect.duration) {
						this.hitEffects.splice(i, 1);
					} else {
						effect.draw(time, tick);
					}
				}
			}

			// 绘制水印 (不参与裁剪)
			this.drawWatermark();

			// PC 模式下把游戏画布合成到主画布上
			if (this.pcMode && mainCanvas) {
				this.canvas = mainCanvas;
				this.ctx = mainCtx;
				this._compositePC(tick, time);
			}
		}

		_compositePC(tick, time) {
			const ctx = this.ctx;
			const cvs = this.canvas;
			const gc = this.gameCanvas;
			ctx.setTransform(1, 0, 0, 1, 0, 0);

			// 从游戏画布到主画布的缩放比例
			const scaleR = cvs.height / gc.height;
			const gameW = gc.width * scaleR;
			const gameX = (cvs.width - gameW) / 2;

			// 1. 绘制与竖屏游戏画布相同的双主题遮罩。
			// 保持只有一套遮罩几何，可避免游戏区域与侧边面板之间出现接缝。
			this._drawWithRiztimeColors(tick, 0, color => {
				ctx.fillStyle = getRGBAString(color);
				ctx.fillRect(0, 0, cvs.width, cvs.height);
			}, {
				canvas: cvs,
				judgeOffset: this.getJudgeLineOffset() * scaleR
			});

			// 2. 将游戏画布居中叠加
			ctx.drawImage(gc, gameX, 0, gameW, cvs.height);

			// 3. 在主画布上绘制打击特效 (这样它们可以溢出到侧边面板)
			// 临时把 this.canvas 指向 gameCanvas，使特效缩放基于游戏尺寸计算，
			// 而 ctx 仍是带有正确变换的主画布 ctx
			const judgeOffset = this.getJudgeLineOffset();
			const savedCanvas = this.canvas;
			this.canvas = gc; // 特效用它读取 cvs.width 来做缩放
			ctx.save();
			ctx.setTransform(scaleR, 0, 0, scaleR, gameX + gameW / 2, cvs.height / 2 + judgeOffset * scaleR);
			for (let i = this.hitEffects.length - 1; i >= 0; i--) {
				const effect = this.hitEffects[i];
				if (time > effect.startTime + effect.duration) {
					this.hitEffects.splice(i, 1);
				} else {
					effect.draw(time, tick);
				}
			}
			ctx.restore();
			this.canvas = savedCanvas;

			// 4. 在侧边面板上绘制 PC 水印 (仅在导出模式下)
			if (this.exportMode) {
				this._drawPCWatermark(tick, gameX, gameW);
			}
		}

		/**
		 * 导出时在 PC 侧边面板上绘制曲名、曲师、版权信息
		 */
		_drawPCWatermark(tick, gameX, gameW) {
			const ctx = this.ctx;
			const cvs = this.canvas;
			const panelW = gameX; // 每个侧边面板的宽度
			if (panelW < 50) return; // 太窄

			const effectColor = this.getThemeColor(tick, 2);
			const effectColorStr = getRGBAString(effectColor);
			const fontFamily = 'rizline, sans-serif';
			const scale = cvs.height / 1080;
			const padding = 60 * scale;
			const bottomY = cvs.height - padding;

			ctx.save();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalCompositeOperation = 'source-over';

			// 左侧面板：曲师名 + 曲名 (左下角)
			const artistName = this.exportArtistName || '';
			ctx.globalAlpha = 0.8;
			if (artistName) {
				ctx.font = `300 ${36 * scale}px ${fontFamily}`;
				ctx.fillStyle = effectColorStr;
				ctx.textAlign = 'left';
				ctx.textBaseline = 'bottom';
				ctx.fillText(artistName, padding, bottomY - 60 * scale);
			}
			ctx.font = `500 ${52 * scale}px ${fontFamily}`;
			ctx.fillStyle = effectColorStr;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'bottom';
			const songText = this.songName || 'Untitled';
			const maxTextW = panelW - padding * 2;
			ctx.fillText(songText, padding, bottomY, maxTextW);

			// 右侧面板：版权信息 (右下角)
			ctx.font = `300 ${28 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(`©${new Date().getFullYear()} Pigeon Games`, cvs.width - padding, bottomY);

			ctx.restore();
		}

		// 相机相关函数
		getCameraScale(tick) {
			if (!this.chart.cameraMove || !this.chart.cameraMove.scaleKeyPoints) return 1;
			return findValue(tick, this.chart.cameraMove.scaleKeyPoints) * this.revelationSize * this.scale;
		}

		getCameraMoveX(tick) {
			if (!this.chart.cameraMove || !this.chart.cameraMove.xPositionKeyPoints) return 0;
			return findValue(tick, this.chart.cameraMove.xPositionKeyPoints);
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
			const challengeTimes = this.chart?.challengeTimes || [];
			let bestIndex = -1;
			let bestStart = -Infinity;

			for (let i = 0; i < challengeTimes.length; i++) {
				if (i === excludeIndex) continue;
				const challenge = challengeTimes[i];
				const start = Number(challenge.start);
				const end = Number(challenge.end);
				if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
				// Rizline 把 ChallengeTime 视为 [start, end)。在共享的结束 tick 处，
				// 所有已过期的层都必须已经出栈，这样退出过渡才会直接露出仍然存活
				// 的那一层 (或默认主题)。
				if (tick < start || tick >= end) continue;

				// start 相同 (同一 tick 开始) 的 Challenge 按谱面顺序入栈。
				if (enteringIndex >= 0) {
					const enteringStart = Number(challengeTimes[enteringIndex]?.start);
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
		 * 解析任意谱面 tick 处的 ChallengeTime 栈。
		 * 原游戏会把相互重叠的 ChallengeTime 入栈，并在栈顶条目结束时
		 * 回落到其下方的主题。
		 */
		_getRiztimeThemeState(tick) {
			const lookaheadTicks = Math.max(
				0,
				Number(this._riztimeRenderLookaheadTicks) || 0
			);
			if (this._riztimeThemeStateCache
				&& this._riztimeThemeStateCache.chart === this.chart
				&& this._riztimeThemeStateCache.tick === tick
				&& this._riztimeThemeStateCache.lookaheadTicks === lookaheadTicks) {
				return this._riztimeThemeStateCache.state;
			}

			const challengeTimes = this.chart?.challengeTimes || [];
			const activeChallengeIndex = this._findTopChallengeIndexAt(tick);
			const activeThemeIndex = this._getChallengeThemeIndex(activeChallengeIndex);
			let transition = null;

			const considerTransition = candidate => {
				if (!transition
					|| candidate.eventTime > transition.eventTime
					|| (candidate.eventTime === transition.eventTime && candidate.priority > transition.priority)
					|| (candidate.eventTime === transition.eventTime
						&& candidate.priority === transition.priority
						&& candidate.challengeIndex > transition.challengeIndex)) {
					transition = candidate;
				}
			};

			for (let i = 0; i < challengeTimes.length; i++) {
				const challenge = challengeTimes[i];
				const start = Number(challenge.start);
				const end = Number(challenge.end);
				const transTime = Number(challenge.transTime);
				if (!Number.isFinite(start) || !Number.isFinite(end)
					|| !Number.isFinite(transTime) || transTime <= 0) continue;

				// 当播放跨过终点时，保留一帧越过边界的渲染。
				// 游戏协程会先绘制一帧被钳制到 100% 的画面，之后才
				// 提交稳态主题。
				if (tick >= start && tick < start + transTime + lookaheadTicks) {
					considerTransition({
						type: 'entering',
						priority: 2,
						eventTime: start,
						challengeIndex: i,
						transTime,
						progress: Math.max(0, Math.min(
							1,
							(tick + lookaheadTicks - start) / transTime
						))
					});
				}

				if (tick >= end && tick < end + transTime + lookaheadTicks) {
					considerTransition({
						type: 'exiting',
						priority: 1,
						eventTime: end,
						challengeIndex: i,
						transTime,
						progress: Math.max(0, Math.min(
							1,
							(tick + lookaheadTicks - end) / transTime
						))
					});
				}
			}

			if (transition) {
				const challengeThemeIndex = this._getChallengeThemeIndex(transition.challengeIndex);
				const underlyingChallengeIndex = this._findTopChallengeIndexAt(
					transition.eventTime,
					transition.challengeIndex,
					transition.type === 'entering' ? transition.challengeIndex : -1
				);
				const underlyingThemeIndex = this._getChallengeThemeIndex(underlyingChallengeIndex);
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

			const state = { activeChallengeIndex, activeThemeIndex, transition };
			this._riztimeThemeStateCache = { chart: this.chart, tick, lookaheadTicks, state };
			return state;
		}

		/**
		 * 计算靠近顶部边缘的元素的淡出 alpha
		 * 左右边缘的淡出由侧边遮罩 (side.png) 处理
		 */
		getEdgeFadeAlpha(y) {
			const cvs = this.canvas;
			const fadeDistance = 6 * (cvs.width / 360);

			let alpha = 1;

			// 顶部边缘淡出
			if (this.clipTop !== undefined) {
				if (y < this.clipTop + fadeDistance) {
					const dist = y - this.clipTop;
					if (dist < 0) return 0;
					alpha = Math.min(alpha, dist / fadeDistance);
				}
			}

			return alpha;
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

		/**
		 * 获取 Riztime 进入/退出动画的过渡信息
		 * 用于确定分色遮罩填充所需的圆形边缘位置
		 * @param {number} tick - 当前 tick
		 * @returns {Object|null} 过渡信息；若不在过渡中则返回 null
		 */
		getTransitionInfo(tick, options = {}) {
			const state = this._getRiztimeThemeState(tick);
			if (!state.transition) return null;

			const cvs = options.canvas || this.canvas;
			const judgeOffset = options.judgeOffset ?? this.getJudgeLineOffset();
			const entering = state.transition.type === 'entering';
			const centerX = cvs.width / 2;
			const centerY = entering
				? cvs.height / 2 + judgeOffset + 150 * (cvs.height / 640)
				: 0;
			// Unity 会把 ChallengeTime 的遮罩缩放到 30 倍。
			// 它在满缩放下的可见圆半径可达 1680 单位；此前把精灵半尺寸 840 当作
			// 最终半径，导致前后紧挨着的 Riztime 在前一个圆尚未覆盖整个视口时
			// 就露出了下一个主题。
			let originalMaxRadius = 1680 * (cvs.height / 640);
			let farthestX = Math.max(centerX, cvs.width - centerX);
			let farthestY = Math.max(centerY, cvs.height - centerY);
			let maxRadius = Math.max(originalMaxRadius, Math.hypot(farthestX, farthestY) + 2);

			// PC 模式下，竖屏游戏画布会被缩放到更宽的主画布上。
			// 两个半径都基于主画布推导，好让圆形边缘恰好落在
			// 游戏区域与侧边面板的分界处。
			if (this.pcMode && this.gameCanvas && this.mainCanvas && cvs === this.gameCanvas) {
				const scaleToMain = this.mainCanvas.height / this.gameCanvas.height;
				const mainJudgeOffset = judgeOffset * scaleToMain;
				const mainCenterY = entering
					? this.mainCanvas.height / 2 + mainJudgeOffset + 150 * (this.mainCanvas.height / 640)
					: 0;
				originalMaxRadius = 1680 * (this.mainCanvas.height / 640);
				farthestX = this.mainCanvas.width / 2;
				farthestY = Math.max(mainCenterY, this.mainCanvas.height - mainCenterY);
				maxRadius = Math.max(originalMaxRadius, Math.hypot(farthestX, farthestY) + 2) / scaleToMain;
			}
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

		_drawWithRiztimeColors(tick, colorIndex, draw, options = {}) {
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

			// 让两个区域互不重叠。
			// 把外部区域铺满整个画布、再把内部区域叠上去，对不透明背景是可行的，
			// 但对透明的遮罩渐变会重复合成并露出模板痕迹。
			this._clipOutsideRiztimeMask(this.ctx, transitionInfo, () => draw(outsideColor));
			this._clipToRiztimeMask(this.ctx, transitionInfo, () => draw(insideColor));
		}

		drawBackground(tick) {
			const ctx = this.ctx;
			const cvs = this.canvas;

			this._drawWithRiztimeColors(tick, 0, color => {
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
			this.drawCoverTopBottom(tick);
		}

		drawSideCovers(tick, widthPercent) {
			if (!this.texReady('side')) return;
			const ctx = this.ctx;
			const cvs = this.canvas;
			const sideW = Math.round(cvs.width * widthPercent);
			if (sideW < 1) return;

			this._drawWithRiztimeColors(tick, 0, maskCol => {
				// 用 ChallengeTime 遮罩该侧对应的颜色给 side.png 着色。
				const tex = this.textures.side;
				const tinted = tintImgCached(tex, maskCol, tex.naturalWidth, tex.naturalHeight);

				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);

				// side.png：alpha 沿 Y 轴渐变 (0=顶部透明，255=底部不透明)
				// 左侧：顺时针旋转 90° → 左边缘不透明，向中心渐透明
				ctx.save();
				ctx.translate(sideW, 0);
				ctx.rotate(Math.PI / 2);
				ctx.drawImage(tinted, 0, 0, tex.naturalWidth, tex.naturalHeight, 0, 0, cvs.height, sideW);
				ctx.restore();

				// 右侧：旋转 -90° → 右边缘不透明，向中心渐透明
				ctx.save();
				ctx.translate(cvs.width - sideW, 0);
				ctx.rotate(-Math.PI / 2);
				ctx.drawImage(tinted, 0, 0, tex.naturalWidth, tex.naturalHeight, -cvs.height, 0, cvs.height, sideW);
				ctx.restore();

				ctx.restore();
			});
		}

		drawLineBottomCover(tick) {
			const ctx = this.ctx;
			const cvs = this.canvas;

			this._drawWithRiztimeColors(tick, 0, maskCol => {
				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);

				// 下遮罩顶部 = 判定线 Y + 判定环半径 + 一个小偏移
				const judgeLineY = cvs.height / 2 + this.getJudgeLineOffset();
				const ringRadiusPx = 16 * (cvs.width / 360);
				const coverTop = judgeLineY + ringRadiusPx;

				ctx.fillStyle = getRGBAString(maskCol);
				ctx.fillRect(0, coverTop, cvs.width, cvs.height - coverTop);
				ctx.restore();
			});
		}

		drawCoverTopBottom(tick) {
			const ctx = this.ctx;
			const cvs = this.canvas;

			this._drawWithRiztimeColors(tick, 0, maskCol => {
				const maskColStr = getRGBAString(maskCol);
				const maskColClear = getRGBAString({ ...maskCol, a: 0 });

				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);

				// 结构：[实心填充] [渐变边缘] [可见区域] [渐变边缘] [实心填充]
				const gradH = cvs.height * 0.10;
				const topSolid = cvs.height * 0.09;
				const judgeLineY = cvs.height / 2 + this.getJudgeLineOffset();
				const ringRadiusPx = 16 * (cvs.width / 360);
				const botGradTop = judgeLineY + ringRadiusPx;

				// 顶部：实心填充 + 渐变边缘
				ctx.fillStyle = maskColStr;
				ctx.fillRect(0, 0, cvs.width, topSolid);
				const topGrad = ctx.createLinearGradient(0, topSolid, 0, topSolid + gradH);
				topGrad.addColorStop(0, maskColStr);
				topGrad.addColorStop(1, maskColClear);
				ctx.fillStyle = topGrad;
				ctx.fillRect(0, topSolid, cvs.width, gradH);

				// 底部：渐变边缘 + 实心填充
				const botGradH = 80;
				const botGrad = ctx.createLinearGradient(0, botGradTop, 0, botGradTop + botGradH);
				botGrad.addColorStop(0, maskColClear);
				botGrad.addColorStop(1, maskColStr);
				ctx.fillStyle = botGrad;
				ctx.fillRect(0, botGradTop, cvs.width, botGradH);
				ctx.fillStyle = maskColStr;
				ctx.fillRect(0, botGradTop + botGradH, cvs.width, cvs.height - botGradTop - botGradH);

				ctx.restore();
			});
		}

		drawWatermark() {
			// 仅在导出模式下绘制该覆盖层；PC 模式下水印画在侧边面板上
			if (!this.exportMode || this.pcMode) return;

			const ctx = this.ctx;
			const cvs = this.canvas;
			const width = cvs.width;
			const height = cvs.height;
			const scale = width / 360;
			const padding = 15 * scale;

			ctx.save();
			// 将变换重置为绝对画布坐标
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalCompositeOperation = 'source-over';
			ctx.globalAlpha = 1;

			const fontFamily = 'rizline, sans-serif';

			// 从主题中取打击特效颜色 (与 tap 打击特效相同)
			const tick = this.currentTick || 0;
			const effectColor = this.getThemeColor(tick, 2);
			const effectColorStr = getRGBAString(effectColor);

			// 曲师名 —— 左下角，字号较小 (位于曲名上方)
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

			// 曲名 —— 左下角，字号较大
			ctx.font = `500 ${14 * scale}px ${fontFamily}`;
			ctx.fillStyle = effectColorStr;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'bottom';
			ctx.fillText(this.songName || 'Untitled', padding, bottomY);

			// 版权信息 —— 右下角，极细的黑色文字
			ctx.font = `100 ${8 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(`©${new Date().getFullYear()} Pigeon Games`, width - padding, bottomY);

			ctx.restore();
		}

		addHitEffect(x, tick, isBad = false) {
			const time = tickToSeconds(tick, this.chart.bpmShifts, this.chart.bPM);
			this.hitEffects.push(new HitEffect(this, x, time, tick, isBad));
		}

		loadTextures() {
			const basePath = this.assetsPath + '/textures';
			for (const name of TEX_NAMES) {
				const img = new Image();
				this.textures[name] = img;
				this._loadTexture(img, basePath + '/' + name + '.png');
			}
			this.texturesLoaded = true;
		}

		/**
		 * 加载贴图，同时不污染绘制它的画布。
		 *
		 * 绘制未使用 CORS 抓取的跨域 <img> 会污染画布，进而导致视频导出失败：
		 * new VideoFrame() / createImageBitmap() 会拒绝被污染的源。渲染本身不受
		 * 影响 (污染是静默发生的)，这正是播放看起来正常、导出却坏掉的原因。
		 *
		 * 1. 带 CORS 请求 (crossOrigin 必须在 src 之前设置)：对同源 URL，以及会
		 *    返回 Access-Control-Allow-Origin 的资源主机而言是干净的。
		 *
		 * 2. 若失败，则用 fetch() 取文件并使用 blob: URL：对任何可抓取
		 *    (同源 / 支持 CORS) 的资源都是干净的，同源时无需任何响应头。
		 *
		 * 3. 最后手段：普通加载 —— 渲染正常，但会污染画布
		 *    (导出仍会失败，与此修复之前一样)。
		 */
		_loadTexture(img, url) {
			img.crossOrigin = 'anonymous';
			img.onerror = () => {
				fetch(url)
					.then(r => {
						if (!r.ok) throw new Error('HTTP ' + r.status);
						return r.blob();
					})
					.then(blob => { img.src = URL.createObjectURL(blob); })
					.catch(() => {
						img.crossOrigin = null;
						img.src = url;
					});
			};
			img.src = url;
		}

		texReady(name) {
			return this.textures[name] && this.textures[name].complete && this.textures[name].naturalWidth > 0;
		}

		togglePause() {
			if (!this.isPlaying) return;

			if (this.isPaused) {
				// 恢复播放
				this.start();
			} else {
				// 暂停
				this.isPaused = true;
				this._exitBuffering();
				if (this.useHtml5Audio && this.html5Audio) {
					this.pauseTime = this.html5Audio.currentTime;
					this.html5Audio.pause();
				} else {
					this.pauseTime = this.pauseTime + (this.audioContext.currentTime - this._startCtxTime) * this.playbackRate;
					if (this.audioSource) {
						this.audioSource.stop();
						this.audioSource = null;
					}
				}
				cancelAnimationFrame(this.animationId);

				// 暂停时显示控件 (并保持其可见)
				if (this.controlsHideTimeout) {
					clearTimeout(this.controlsHideTimeout);
				}
				this.showControls();
			}

			// 通过 CSS class 更新按钮图标
			const btn = this.container.querySelector('.rizplayer-pause-btn');
			if (btn) {
				btn.classList.toggle('paused', this.isPaused);
			}
			this.container.classList.toggle('paused', this.isPaused);
		}

		formatTime(seconds) {
			const mins = Math.floor(seconds / 60);
			const secs = Math.floor(seconds % 60);
			return `${mins}:${secs.toString().padStart(2, '0')}`;
		}

		restart() {
			// 若谱面尚未加载，则先加载
			if (!this.chart) {
				this.load();
				return;
			}

			// 停止当前播放，但不显示覆盖层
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
			this.isPlaying = false;
			this.isPaused = false;
			this.pauseTime = 0;
			this._startCtxTime = 0;
			this._exitBuffering();

			// 重新初始化渲染对象
			this.initRenderObjects();

			// 保持覆盖层隐藏并重新开始
			this.overlay.classList.add('hidden');
			this.start();

			// 更新暂停按钮
			const btn = this.container.querySelector('.rizplayer-pause-btn');
			if (btn) btn.textContent = '⏸';
		}

		seekTo(time) {
			if (!this.chart) return;
			this._lastRiztimeRenderTime = null;
			this._riztimeRenderLookaheadTicks = 0;

			// 将时间钳制到有效范围内
			time = Math.max(0, Math.min(time, this.audioDuration));

			// 停止当前音频
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.currentTime = time;
				if (!this.isPaused && this.isPlaying) {
					this.html5Audio.play().catch(() => {});
				}
			} else if (this.audioBuffer) {
				// 若存在旧音频源则停止
				if (this.audioSource) {
					try {
						this.audioSource.stop();
					} catch (e) {}
					this.audioSource = null;
				}

				// 若正在播放，则在跳转位置新建音频源
				if (!this.isPaused && this.isPlaying) {
					this.audioSource = this.audioContext.createBufferSource();
					this.audioSource.buffer = this.audioBuffer;
					this.audioSource.playbackRate.value = this.playbackRate;
					this.audioSource.connect(this.masterGainNode || this.audioContext.destination);
					this.audioSource.start(0, time);

					this.audioSource.onended = () => {
						if (this.isPlaying && !this.isPaused) {
							this.stop();
						}
					};
				}

				this.startTime = this.audioContext.currentTime - time;
				this._startCtxTime = this.audioContext.currentTime;
			}

			this.pauseTime = time;

			// 根据跳转位置更新音符状态 (不要重新初始化)
			this.updateNoteStatesForSeek(time);

			// 渲染当前帧
			if (this.isPaused || !this.isPlaying) {
				this.render(time);
			}
		}

		stop() {
			this.isPlaying = false;
			this.isPaused = false;
			this._lastRiztimeRenderTime = null;
			this._riztimeRenderLookaheadTicks = 0;
			this._exitBuffering();

			// 移除 playing class 但保留 paused，使控件保持可见
			this.container.classList.remove('playing');
			this.container.classList.add('paused');
			this.container.classList.remove('show-controls');

			// 清除隐藏定时器
			if (this.controlsHideTimeout) {
				clearTimeout(this.controlsHideTimeout);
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
			this.overlay.classList.remove('hidden');
			this.playBtn.disabled = false;
			this.playBtn.style.display = '';
			if (this.loadingDiv) this.loadingDiv.style.display = 'none';
		}

		switchDifficulty() {
			this.currentDiffIndex = (this.currentDiffIndex + 1) % this.normalDiffs.length;
			const newDiff = this.normalDiffs[this.currentDiffIndex];

			// 更新难度条
			if (this.header) {
				this.header.style.backgroundColor = this.getDiffColor(newDiff);
				this.header.textContent = newDiff;
			}

			// 若谱面已加载则重新加载
			if (this.chart) {
				this.stop();
				this.chart = null;
			}
		}

		toggleFullscreen() {
			if (document.fullscreenElement) {
				document.exitFullscreen();
			} else {
				this.container.requestFullscreen().catch(() => {});
			}
		}

		updateCanvasForFullscreen(isFullscreen) {
			if (isFullscreen) {
				const screenWidth = Math.max(1, window.innerWidth);
				const screenHeight = Math.max(1, window.innerHeight);
				const screenRatio = screenWidth / screenHeight;
				const pixelRatio = Math.min(
					this.maxRenderPixelRatio,
					Math.max(1, Number(window.devicePixelRatio) || 1)
				);
				let cssWidth;
				let cssHeight;

				if (this.pcMode) {
					// PC 模式：主画布按 16:9 铺满屏幕
					const targetRatio = 16 / 9;
					if (screenRatio > targetRatio) {
						cssHeight = screenHeight;
						cssWidth = screenHeight * targetRatio;
					} else {
						cssWidth = screenWidth;
						cssHeight = screenWidth / targetRatio;
					}
					this.canvas.width = Math.round(cssWidth * pixelRatio);
					this.canvas.height = Math.round(cssHeight * pixelRatio);

					// 在 4K/高 DPI 尺寸下，竖屏游戏缓冲必须随主画布一起增大；
					// 否则它会在 PC 合成过程中被拉伸放大。
					if (this.gameCanvas) {
						const gameHeight = Math.max(1920, this.canvas.height);
						this.gameCanvas.height = gameHeight;
						this.gameCanvas.width = Math.round(gameHeight * 9 / 16);
					}
				} else {
					const parts = this.ratio.split(':').map(Number);
					const aspectRatio = parts[0] / parts[1];

					if (screenRatio > aspectRatio) {
						cssHeight = screenHeight;
						cssWidth = screenHeight * aspectRatio;
					} else {
						cssWidth = screenWidth;
						cssHeight = screenWidth / aspectRatio;
					}
					this.canvas.width = Math.round(cssWidth * pixelRatio);
					this.canvas.height = Math.round(cssHeight * pixelRatio);
				}
			} else {
				// 恢复原比例
				this.setRatio(this.ratio);
				return;
			}

			// 重置变换
			if (this.pcMode && this.gameCanvas) {
				this.gameCtx.setTransform(1, 0, 0, 1, 0, 0);
				this.gameCtx.translate(this.gameCanvas.width / 2, this.gameCanvas.height / 2 + this.getJudgeLineOffset());
			} else {
				this.ctx.setTransform(1, 0, 0, 1, 0, 0);
				this.ctx.translate(this.canvas.width / 2, this.canvas.height / 2 + this.getJudgeLineOffset());
			}

			// 调整画布尺寸会清空其后备缓冲。播放暂停时立即重绘；
			// 正在播放时会在下一个动画帧重绘。
			if (this.chart && (this.isPaused || !this.isPlaying)) {
				this.render(this.pauseTime);
			}
		}

		/**
		 * 切换锁定状态
		 */
		toggleLock() {
			this.isLocked = !this.isLocked;

			// 更新 UI
			this.container.classList.toggle('locked', this.isLocked);

			const lockBtn = this.container.querySelector('.rizplayer-lock-btn');
			if (lockBtn) {
				lockBtn.classList.toggle('locked', this.isLocked);
			}

			// 短暂显示提示
			if (this.lockIndicator) {
				const indicatorSpan = this.lockIndicator.querySelector('span');
				indicatorSpan.textContent = this.isLocked ? '已锁定' : '已解锁';

				this.lockIndicator.classList.add('show');
				setTimeout(() => {
					this.lockIndicator.classList.remove('show');
				}, 1500);
			}

			// 若为解锁则显示控件
			if (!this.isLocked) {
				this.showControls();
			}
		}

		/**
		 * 显示控件并重置隐藏定时器
		 */
		showControls() {
			if (this.isLocked) return;

			this.controlsVisible = true;
			this.container.classList.add('show-controls');

			// 清除已有的定时器
			if (this.controlsHideTimeout) {
				clearTimeout(this.controlsHideTimeout);
			}

			// 若正在播放且未暂停，则 3 秒后自动隐藏
			if (this.isPlaying && !this.isPaused) {
				this.controlsHideTimeout = setTimeout(() => {
					this.hideControls();
				}, 3000);
			}
		}

		/**
		 * 隐藏控件
		 */
		hideControls() {
			if (this.isLocked) return;

			this.controlsVisible = false;
			this.container.classList.remove('show-controls');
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
			// 每 500ms 轮询一次，直到前方缓冲达到 2 秒以上，然后恢复播放
			if (this._bufferCheckTimer) clearTimeout(this._bufferCheckTimer);
			this._bufferCheckTimer = setTimeout(() => {
				if (!this._isBuffering || !this.isPlaying || this.isPaused) return;
				if (!this.useHtml5Audio || !this.html5Audio) return;

				const cur = this.html5Audio.currentTime;
				const buf = this.html5Audio.buffered;
				let ahead = 0;
				for (let i = 0; i < buf.length; i++) {
					if (buf.start(i) <= cur && buf.end(i) > cur) {
						ahead = buf.end(i) - cur;
						break;
					}
				}
				// 若缓冲达到 2 秒以上或已接近曲目末尾，则恢复播放
				if (ahead >= 2 || cur >= this.audioDuration - 2) {
					this._exitBuffering();
					this.html5Audio.play().catch(() => {});
				} else {
					this._waitForBuffer();
				}
			}, 500);
		}

		getCurrentTime() {
			if (this.useHtml5Audio && this.html5Audio) {
				return this.html5Audio.currentTime;
			} else if (this.audioContext && this.isPlaying && !this.isPaused) {
				return this.pauseTime + (this.audioContext.currentTime - this._startCtxTime) * this.playbackRate;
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

		setMasterVolume(vol) {
			this.masterVolume = Math.max(0, Math.min(1, vol));
			if (this.masterGainNode) {
				this.masterGainNode.gain.value = this.masterVolume;
			}
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.volume = this.masterVolume;
			}
		}

		adjustMasterVolume(delta) {
			const newVol = Math.max(0, Math.min(1, this.masterVolume + delta));
			this.setMasterVolume(newVol);
			// 更新混音器滑条的 UI
			const slider = this.container.querySelector('.rizplayer-master-vol');
			if (slider) {
				slider.value = Math.round(newVol * 100);
				const valSpan = slider.nextElementSibling;
				if (valSpan) valSpan.textContent = Math.round(newVol * 100);
			}
		}

		setPlaybackRate(rate) {
			const oldRate = this.playbackRate;
			this.playbackRate = Math.max(0.25, Math.min(2, rate));
			// 记录当前播放位置，使速率变化后时间公式仍然正确
			if (this.isPlaying && !this.isPaused && !this.useHtml5Audio && this.audioContext) {
				this.pauseTime = this.pauseTime + (this.audioContext.currentTime - this._startCtxTime) * oldRate;
				this._startCtxTime = this.audioContext.currentTime;
			}
			if (this.audioSource && this.audioSource.playbackRate) {
				this.audioSource.playbackRate.value = this.playbackRate;
			}
			if (this.useHtml5Audio && this.html5Audio) {
				this.html5Audio.playbackRate = this.playbackRate;
			}
		}

		/**
		 * 显示导出对话框
		 */
		async showExportDialog() {
			if (!this.chart) {
				// 自动加载谱面与音频，然后暂停以便配置导出
				await this.load();
				if (!this.chart) return;
				// 用暂停代替停止 —— 保持覆盖层隐藏，使导出对话框可见
				if (this.isPlaying && !this.isPaused) {
					this.togglePause();
				}
			}

			// 若导出器不存在则初始化
			if (!this.exporter && window.RizPlayerExporter) {
				this.exporter = new window.RizPlayerExporter(this);
			}

			if (this.exporter) {
				// 若正在播放则暂停
				if (this.isPlaying && !this.isPaused) {
					this.togglePause();
				}
				this.exporter.showExportDialog();
			} else {
				alert('导出模块未加载，请检查浏览器控制台');
			}
		}
	}

	// ============================================================
	// 6. CANVAS OBJECT 类
	// 管理画布的移动与流速
	// ============================================================

	class CanvasObject {
		constructor(player, index) {
			this.player = player;
			this.index = index;

			// 查找该画布对应的移动数据
			this.moveData = player.chart.canvasMoves.find(m => m.index === index) || {
				xPositionKeyPoints: [],
				speedKeyPoints: []
			};

			this.xM = this.moveData.xPositionKeyPoints || [];
			this.sK = this.moveData.speedKeyPoints || [];
			const firstXTick = Number(this.xM[0]?.time);
			const firstSpeedTick = Number(this.sK[0]?.time);
			const activationTicks = [firstXTick, firstSpeedTick].filter(Number.isFinite);
			this.activationTick = activationTicks.length
				? Math.min(...activationTicks)
				: -Infinity;
			this.speedTimes = new Float64Array(this.sK.length);
			for (let i = 0; i < this.sK.length; i++) {
				this.speedTimes[i] = tickToSeconds(
					this.sK[i].time,
					this.player.chart.bpmShifts,
					this.player.chart.bPM
				);
			}

			// 重新计算流速关键点的 floorPosition
			this.recalculateFloorPositions();

			this.x = 0;
			this.fp = 0;
		}

		recalculateFloorPositions() {
			if (this.sK.length === 0) return;

			// 优化：若已有预计算的 floorPosition 则直接使用 (与游戏的结构一致)
			// 谱面 JSON 中已为流速关键点带着显式的 floorPosition
			if (this.sK[0].floorPosition !== undefined) {
				for (let i = 0; i < this.sK.length; i++) {
					this.sK[i].fp = this.sK[i].floorPosition;
				}
				return;
			}

			// 回退方案：由积分计算得出 (旧版行为)
			this.sK[0].fp = 0;
			for (let i = 1; i < this.sK.length; i++) {
				const prev = this.sK[i - 1];
				const curr = this.sK[i];

				const timeDiff = this.speedTimes[i] - this.speedTimes[i - 1];

				curr.fp = prev.fp + prev.value * timeDiff;
			}
		}

		speedToFP(timeSeconds) {
			if (this.sK.length === 0) return 0;

			// 找到不晚于该时间的最后一个关键点。旧实现会在每个渲染帧
			// 扫描并重新换算每一个事件。
			let left = 0;
			let right = this.speedTimes.length - 1;
			let targetIndex = 0;
			while (left <= right) {
				const mid = (left + right) >> 1;
				if (this.speedTimes[mid] <= timeSeconds) {
					targetIndex = mid;
					left = mid + 1;
				} else {
					right = mid - 1;
				}
			}

			const current = this.sK[targetIndex];
			const currentTime = this.speedTimes[targetIndex];
			const timeDelta = timeSeconds - currentTime;

			return current.fp + timeDelta * current.value;
		}

		update(tick, timeSeconds, scale, camX) {
			const cvs = this.player.canvas;

			// 计算 x 坐标
			const xValue = findValue(tick, this.xM);
			this.x = (xValue - camX) * scale * cvs.width;

			// 计算 floorPosition
			this.fp = this.speedToFP(timeSeconds);
		}
	}

	// ============================================================
	// 7. LINE OBJECT 类
	// 绘制带缓动曲线的判定线
	// ============================================================

	class LineObject {
		constructor(player, index, info) {
			this.player = player;
			this.index = index;
			this.info = info;
			this.points = info.linePoints || [];
			this.lineColor = info.lineColor || [];
			this.judgeRingColor = info.judgeRingColor || [];

			// 优化：索引跟踪器 (与游戏的 nowLineColorIndex / nowColorIndex 一致)
			this.lineColorIndex = { index: 0 };
			this.ringColorIndex = { index: 0 };

			// 优化：判定线静止性检查 (与游戏的 lineIsStatic 一致)
			this.isStatic = info.lineIsStatic || false;

			// 连接线支持 (与游戏的 hasEndLine 一致)
			this.hasEndLine = info.hasEndLine || false;
			this.endLineInformation = info.endLineInformation || null;

			// 帧间平滑变量 (与游戏的 LinesGroupInformation 一致)
			this.lastColor = { r: 255, g: 255, b: 255, a: 255 };
			this.nowColor = { r: 255, g: 255, b: 255, a: 255 };
			this.lastAlpha = 1;
			this.nowAlpha = 1;
			this.targetAlpha = 1; // Appear/Disappear 的控制目标值

			// 预先计算各点的 floorPosition
			this.initPointFloorPositions();

			// 优化：把计算与绘制分离
			// 使用对象池以降低 GC 压力
			this.segmentPool = [];
			this.activeSegmentCount = 0;
		}

		// 模拟游戏的 Appear/Disappear 逻辑
		appear() { this.targetAlpha = 1; }
		disappear() { this.targetAlpha = 0; }
		
		updateAlpha() {
			// 将当前 alpha 平滑插值到目标 alpha (lerp 系数 0.2)
			this.lastAlpha = this.nowAlpha;
			this.nowAlpha = this.lastAlpha + (this.targetAlpha - this.lastAlpha) * 0.2;
			
			// 足够接近时直接吸附到目标值，避免浮点无穷逼近
			if (Math.abs(this.targetAlpha - this.nowAlpha) < 0.001) {
				this.nowAlpha = this.targetAlpha;
			}
		}

		initPointFloorPositions() {
			for (const point of this.points) {
				// 优化：若已有预计算的 floorPosition 则直接使用 (与游戏的 LinePoint 结构一致)
				// 这样可避免运行时做昂贵的流速积分，并保证精度
				if (point.floorPosition !== undefined) {
					point.fp = point.floorPosition;
					continue;
				}

				// 回退方案：由流速事件计算得出 (旧版行为)
				const canvasObj = this.player.canvasInstances[point.canvasIndex];
				if (canvasObj) {
					const timeSeconds = tickToSeconds(point.time, this.player.chart.bpmShifts, this.player.chart.bPM);
					point.fp = canvasObj.speedToFP(timeSeconds);
				}
			}
		}

		update(tick, scale) {
			this.updateAlpha();
			
			// 若不可见则跳过计算
			if (this.nowAlpha <= 0.001) {
				this.activeSegmentCount = 0;
				return;
			}

			const cvs = this.player.canvas;
			
			// 重置活动计数 (复用池)
			this.activeSegmentCount = 0;

			for (let i = 0; i < this.points.length; i++) {
				const point = this.points[i];
				const nextPoint = this.points[i + 1];

				if (!nextPoint) continue;

				const canvasObj = this.player.canvasInstances[point.canvasIndex];
				const nextCanvasObj = this.player.canvasInstances[nextPoint.canvasIndex];

				if (!canvasObj || !nextCanvasObj) continue;

				// 确保 fp 已计算 (安全检查)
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
				const x1 = point.xPosition * scale * cvs.width + canvasObj.x;
				const y1 = -(point.fp - canvasObj.fp) * cvs.height * this.player.realSpeed * scale;
				const x2 = nextPoint.xPosition * scale * cvs.width + nextCanvasObj.x;
				const y2 = -(nextPoint.fp - nextCanvasObj.fp) * cvs.height * this.player.realSpeed * scale;

				// 剔除屏幕外的线段
				if (Math.max(y1, y2) < -cvs.height * 1.5) continue;
				if (Math.min(y1, y2) > cvs.height) continue;

				// 对象池：复用已有对象或新建一个
				let seg = this.segmentPool[this.activeSegmentCount];
				if (!seg) {
					seg = {};
					this.segmentPool[this.activeSegmentCount] = seg;
				}

				seg.point = point;
				seg.nextPoint = nextPoint;
				seg.x1 = x1;
				seg.y1 = y1;
				seg.x2 = x2;
				seg.y2 = y2;
				seg.scale = scale;
				
				this.activeSegmentCount++;
			}
		}

		draw(tick, drawRingsOnly = false) {
			// 不可见时跳过
			if (this.nowAlpha <= 0.001 || this.activeSegmentCount === 0) return;

			const ctx = this.player.ctx;
			
			// 应用判定线的整体 alpha
			ctx.save();
			ctx.globalAlpha = this.nowAlpha;

			for (let i = 0; i < this.activeSegmentCount; i++) {
				const seg = this.segmentPool[i];
				const { point, nextPoint, x1, y1, x2, y2, scale } = seg;

				if (drawRingsOnly) {
					// 只绘制判定环
					if (point.time === nextPoint.time) {
						const duration = 0.4;
						if (tick >= point.time && tick < point.time + duration) {
							const progress = (tick - point.time) / duration;
							this.drawInstantLineRings(ctx, tick, point, x1, x2, progress, scale);
						}
					} else if (tick >= point.time && tick < nextPoint.time) {
						this.drawJudgeRing(ctx, tick, point, nextPoint, x1, x2, scale);
					}
				} else {
					// 计算混合色 —— 使用该点自身的时间以获得稳定的颜色
					// 使用索引跟踪优化以提升性能

					// 1. 带跟踪地获取当前判定线颜色 (两端使用同一颜色，与模拟器一致)
					let currentLineColor = getCurrentLineColorWithIndex(this.lineColor, tick, this.lineColorIndex);

					// 2. 与点颜色混合 (若 point.color 缺失则使用默认灰色)
					const defaultColor = { r: 200, g: 200, b: 200, a: 255 };
					let mixedColor1;
					const c1 = point.color || defaultColor;
					const c2 = nextPoint.color || defaultColor;
					if (currentLineColor) {
						mixedColor1 = mixColor(c1, currentLineColor);
					} else {
						mixedColor1 = { ...c1 };
					}

					// 3. 第二个端点也使用同一 lineColor (与模拟器一致)
					let mixedColor2;
					if (currentLineColor) {
						mixedColor2 = mixColor(c2, currentLineColor);
					} else {
						mixedColor2 = { ...c2 };
					}
					
					// 已移除帧间颜色平滑 (与模拟器保持一致)
					this.lastColor = { ...mixedColor1 };
					this.nowColor = { ...mixedColor1 };

					// 绘制曲线 (不做边缘淡出 —— 边缘淡出由遮罩处理)
					this.drawCurve(ctx, point, x1, y1, x2, y2, mixedColor1, mixedColor2, scale);
				}
			}

			// 恢复整体 alpha
			ctx.restore();
		}

		drawCurve(ctx, point, x1, y1, x2, y2, color1, color2, scale, fadeAlpha = 1) {
			// 跳过零长度的线
			if (x1 === x2 && y1 === y2) return;

			const cvs = this.player.canvas;
			const easeFunc = getEaseFunc(point.easeType || 0);

			ctx.save();
			ctx.globalAlpha = fadeAlpha;
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			ctx.beginPath();
			ctx.moveTo(x1, y1);

			// 带缓动地绘制曲线
			const steps = 16;
			for (let t = 1 / steps; t <= 1; t += 1 / steps) {
				const easeValue = easeFunc(t);
				const x = x1 + easeValue * (x2 - x1);
				const y = y1 + t * (y2 - y1);
				ctx.lineTo(x, y);
			}

			// 线宽最小 0.5px，以保证细线可见
			// 使用游戏常量做精确的宽度缩放
			ctx.lineWidth = Math.max(0.5, LINE_W_BASE * scale * (cvs.width / 360));

			// 大多数谱面线段两端颜色相同。此时纯色描边在像素上完全一致，
			// 还能避免每帧都分配一个渐变对象。
			if (color1.r === color2.r && color1.g === color2.g
				&& color1.b === color2.b && color1.a === color2.a) {
				ctx.strokeStyle = getRGBAString(color1);
			} else {
				const gradient = ctx.createLinearGradient(x1, y1, x2, y2);
				gradient.addColorStop(0, getRGBAString(color1));
				gradient.addColorStop(1, getRGBAString(color2));
				ctx.strokeStyle = gradient;
			}

			ctx.stroke();
			ctx.restore();
		}

		drawJudgeRing(ctx, tick, point, nextPoint, x1, x2, scale) {
			const cvs = this.player.canvas;
			const easeFunc = getEaseFunc(point.easeType || 0);

			const progress = (tick - point.time) / (nextPoint.time - point.time);
			const easeValue = easeFunc(Math.max(0, Math.min(1, progress)));
			const x = x1 + easeValue * (x2 - x1);
			const y = 0; // 判定线始终位于 y=0

			// 带索引跟踪优化地获取判定环颜色
			let ringColor = getCurrentLineColorWithIndex(this.judgeRingColor, tick, this.ringColorIndex);

			// 若未找到 (例如数组为空) 则回退
			if (!ringColor) {
				ringColor = getCurrentLineColor(this.judgeRingColor, tick);
			}

			if (ringColor) {
				const currentLineColor = getCurrentLineColorWithIndex(this.lineColor, tick, this.lineColorIndex);
				if (currentLineColor && !(ringColor.a === 0 && isOpaqueWhiteColor(currentLineColor))) {
					ringColor = mixColor(ringColor, currentLineColor);
				}
			} else {
				return;
			}

			if (ringColor.a === 0) return;

			const ringRadius = 16 * scale * (cvs.width / 360);

			ctx.save();
			ctx.globalAlpha = ringColor.a / 255;
			// 若有 Ring_40px.png 贴图则使用它
			if (this.player.texReady('Ring_40px')) {
				const sz = ringRadius * 2;
				const tex = this.player.textures.Ring_40px;
				const rasterSize = Math.min(
					tex.naturalWidth || 512,
					Math.max(128, Math.ceil(sz))
				);
				const tinted = tintImg(tex, ringColor, rasterSize, rasterSize);
				ctx.drawImage(tinted, x - sz/2, y - sz/2, sz, sz);
			} else {
				ctx.beginPath();
				ctx.strokeStyle = getRGBAString(ringColor);
				const baseWidth = LINE_W_BASE;
				ctx.lineWidth = baseWidth * 2 * scale * (cvs.width / 360);
				ctx.arc(x, y, ringRadius, 0, Math.PI * 2);
				ctx.stroke();
			}
			ctx.restore();
		}

		drawInstantLineRings(ctx, tick, point, x1, x2, progress, scale) {
			const cvs = this.player.canvas;
			const y = 0;

			let ringColor = getCurrentLineColor(this.judgeRingColor, tick);
			if (ringColor) {
				const currentLineColor = getCurrentLineColor(this.lineColor, tick);
				if (currentLineColor && !(ringColor.a === 0 && isOpaqueWhiteColor(currentLineColor))) {
					ringColor = mixColor(ringColor, currentLineColor);
				}
			} else {
				return;
			}

			if (ringColor.a === 0) return;

			const alpha = Math.max(0, 1 - progress);
			const ringRadius = 16 * scale * (cvs.width / 360);
			// 单个判定环沿判定线移动 (与模拟器一致)
			const x = x1 + progress * (x2 - x1);

			ctx.save();
			ctx.globalAlpha = alpha;
			if (this.player.texReady('Ring_40px')) {
				const sz = ringRadius * 2;
				const tex = this.player.textures.Ring_40px;
				const rasterSize = Math.min(
					tex.naturalWidth || 512,
					Math.max(128, Math.ceil(sz))
				);
				const tinted = tintImg(tex, ringColor, rasterSize, rasterSize);
				ctx.drawImage(tinted, x - sz/2, y - sz/2, sz, sz);
			} else {
				const baseWidth = LINE_W_BASE;
				ctx.strokeStyle = getRGBAString(ringColor);
				ctx.lineWidth = baseWidth * 2 * scale * (cvs.width / 360);
				ctx.beginPath();
				ctx.arc(x, y, ringRadius, 0, Math.PI * 2);
				ctx.stroke();
			}
			ctx.restore();
		}
	}

	// ============================================================
	// 8. NOTE OBJECT 类
	// 绘制音符 (单击、滑动、长按)
	// ============================================================

	class NoteObject {
		constructor(player, index, info, lineInfo) {
			this.player = player;
			this.index = index;
			this.info = info;
			this.lineInfo = lineInfo;
			this.points = lineInfo.linePoints || [];
			this.otherInfo = info.otherInformations || [];

			this.isHit = false;
			this.isPlayHit = false;
			this.isBad = false;
			this.isTailHit = false; // 长按尾部命中标志

			// 查找该音符时间点对应的判定线关键点
			this.foundPoints = this.findPoints(info.time);

			// 计算 floorPosition
			const canvasObj = player.canvasInstances[this.foundPoints[0]?.canvasIndex];
			this.activationTick = Number.isFinite(canvasObj?.activationTick)
				? canvasObj.activationTick
				: -Infinity;
			if (canvasObj) {
				const timeSeconds = tickToSeconds(info.time, player.chart.bpmShifts, player.chart.bPM);
				this.fp = canvasObj.speedToFP(timeSeconds);
			} else {
				this.fp = info.floorPosition || 0;
			}

			// 长按柱体长度平滑 (与游戏的 NoteInformation.lastFrameHoldLineLength 一致)
			this.lastHoldLineLength = 0;
			this.frameVisible = false;
		}

		findPoints(tick) {
			if (this.points.length === 0) return [null, null];

			let targetIndex = 0;
			for (let i = 0; i < this.points.length; i++) {
				if (this.points[i].time <= tick) {
					targetIndex = i;
				} else {
					break;
				}
			}

			return [
				this.points[targetIndex],
				this.points[targetIndex + 1] || this.points[targetIndex]
			];
		}

		prepare(tick, scale) {
			this.frameVisible = false;

			// 在游戏中，CanvasMove 对象在其首个移动事件之前并不存在。
			// 在此之前隐藏它们的音符，可避免谱面开头出现未来音符挤在 x=0 的问题
			// (例如 Crush Alcohol 的 tick 0-16)。
			if (tick < this.activationTick) return;

			// drawMode：'all' = 全部，'holdBody' = 仅长按柱体，'noteHead' = 仅音符头
			// 若已命中则跳过 (长按音符除外) —— 另加 0.3s 淡出 (与模拟器一致)
			if (this.isHit && tick > this.info.time && this.info.type !== 2) {
				const past = tick - this.info.time;
				if (past > 0.3) return;
			}

			// 对长按音符，若已超过结束时间则跳过
			if (this.info.type === 2 && this.otherInfo[0] !== undefined) {
				if (tick >= this.otherInfo[0] + 0.5) return;
			}

			const cvs = this.player.canvas;

			// 查找判定线当前的位置
			const points = this.foundPoints;
			if (!points[0]) return;

			const canvasObj = this.player.canvasInstances[points[0].canvasIndex];
			const nextCanvasObj = this.player.canvasInstances[points[1]?.canvasIndex];

			if (!canvasObj) return;

			// 带缓动地计算 x 坐标
			const x1 = points[0].xPosition * scale * cvs.width + canvasObj.x;
			let x = x1;

			if (points[1] && points[0] !== points[1]) {
				const x2 = points[1].xPosition * scale * cvs.width + (nextCanvasObj?.x ?? canvasObj.x);
				const timeDiff = points[1].time - points[0].time;

				if (timeDiff > 0) {
					const progress = (this.info.time - points[0].time) / timeDiff;
					const easeFunc = getEaseFunc(points[0].easeType || 0);
					x = x1 + easeFunc(Math.max(0, Math.min(1, progress))) * (x2 - x1);
				}
			}

			// 对正在按住的长按音符，跟随判定线的当前位置
			if (this.info.type === 2 && tick >= this.info.time) {
				const currentPoints = this.findPoints(tick);
				if (currentPoints[0] && currentPoints[1]) {
					const curCanvas = this.player.canvasInstances[currentPoints[0].canvasIndex];
					const nextCanvas = this.player.canvasInstances[currentPoints[1].canvasIndex];

					if (curCanvas && nextCanvas) {
						const cx1 = currentPoints[0].xPosition * scale * cvs.width + curCanvas.x;
						const cx2 = currentPoints[1].xPosition * scale * cvs.width + nextCanvas.x;
						const timeDiff = currentPoints[1].time - currentPoints[0].time;

						if (timeDiff > 0) {
							const progress = (tick - currentPoints[0].time) / timeDiff;
							const easeFunc = getEaseFunc(currentPoints[0].easeType || 0);
							x = cx1 + easeFunc(Math.max(0, Math.min(1, progress))) * (cx2 - cx1);
						}
					}
				}
			}

			// 计算 y 坐标
			let y = -(this.fp - canvasObj.fp) * cvs.height * this.player.realSpeed * scale;

			// 处理命中状态
			if (!this.isHit && !this.isPlayHit && tick >= this.info.time) {
				this.player.addHitEffect(x, tick, this.isBad);
				if (!this.isBad) {
					this.player.playHitSound(this.info.type);
				}
				this.isPlayHit = true;
			}

			// 处理长按尾部的打击特效 (仅有视觉效果，不播放声音)
			if (this.info.type === 2 && !this.isTailHit) {
				const endTime = this.otherInfo[0];
				if (endTime !== undefined && tick >= endTime) {
					this.player.addHitEffect(x, tick, false);
					this.isTailHit = true;
				}
			}

			if (tick >= this.info.time) {
				this.isHit = true;
				// 命中后所有音符类型都停留在判定线 (y=0) 上
				y = 0;
			}

			// 若在屏幕外则跳过
			if (y < -cvs.height * 1.5) return;

			// 计算边缘淡出 alpha (仅顶部边缘；左右由侧边遮罩处理)
			let fadeAlpha = this.player.getEdgeFadeAlpha(y);
			// Tap/Drag 命中后 0.3s 淡出 (与模拟器一致)
			if (this.isHit && this.info.type !== 2) {
				const past = tick - this.info.time;
				fadeAlpha *= Math.max(0, 1 - past / 0.3);
			}
			if (fadeAlpha <= 0) return;

			this.frameTick = tick;
			this.frameCanvas = cvs;
			this.frameScale = scale;
			this.frameX = x;
			this.frameY = y;
			this.frameFadeAlpha = fadeAlpha;
			this.frameNoteType = this.info.type;
			this.frameVisible = true;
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

			// 原始 ChallengeTime 使用独立的 noteOutside/noteInside 材质。
			// 让两种固定颜色都经过同一套屏幕空间遮罩，这样跨越边界的音符或
			// 长按音符就会在像素级别被切开。
			this.player._drawWithRiztimeColors(tick, 1, noteColor => {
				if (holdGeometry) {
					this.drawHoldBody(ctx, cvs, x, y, scale, noteColor, tick, fadeAlpha, holdGeometry);
				}

				if (drawMode === 'holdBody') return;

				// 根据类型绘制音符头 (纹理支持与模拟器一致)
				const baseRadius = noteType === 1 ? 15 : 12; // Drag=0.6/0.48*12=15，Tap/Hold=12
				const noteRadius = baseRadius * scale * this.getHoldHeadScale(tick) * (cvs.width / 360);

				ctx.save();
				ctx.globalAlpha = fadeAlpha;

				if (noteType === 1) {
					// 滑动 (DRAG)：使用 project_tl_drag.png 贴图
					if (this.player.texReady('project_tl_drag')) {
						const sz = noteRadius * 2;
						ctx.drawImage(this.player.textures.project_tl_drag, x - sz/2, y - sz/2, sz, sz);
					} else {
						ctx.beginPath(); ctx.arc(x, y, noteRadius, 0, Math.PI * 2);
						ctx.fillStyle = 'black'; ctx.fill();
						ctx.beginPath(); ctx.arc(x, y, noteRadius * 0.62, 0, Math.PI * 2);
						ctx.fillStyle = 'white'; ctx.fill();
					}
				} else {
					// 单击与长按：灰色描边 + NoteBackground.png + 着色后的 Circle.png
					ctx.beginPath();
					ctx.arc(x, y, noteRadius * 1.15, 0, Math.PI * 2);
					ctx.fillStyle = 'rgba(50, 50, 50, 0.6)';
					ctx.fill();

					if (this.player.texReady('NoteBackground') && this.player.texReady('Circle')) {
						const bgSz = noteRadius * 2.1;
						ctx.drawImage(this.player.textures.NoteBackground, x - bgSz/2, y - bgSz/2, bgSz, bgSz);
						const innerR = noteRadius * 0.62;
						const inSz = innerR * 2;
						const circleTex = this.player.textures.Circle;
						const tintSize = Math.min(
							circleTex.naturalWidth || 512,
							Math.max(64, Math.ceil(inSz * 1.5))
						);
						const tinted = tintImgCached(
							circleTex,
							noteType === 0 ? noteColor : {r:255,g:255,b:255,a:255},
							tintSize,
							tintSize
						);
						ctx.drawImage(tinted, x - inSz/2, y - inSz/2, inSz, inSz);
					} else {
						ctx.beginPath(); ctx.arc(x, y, noteRadius, 0, Math.PI * 2);
						ctx.fillStyle = 'black'; ctx.fill();
						ctx.beginPath(); ctx.arc(x, y, noteRadius * 0.62, 0, Math.PI * 2);
						ctx.fillStyle = noteType === 0 ? getRGBAString(noteColor) : 'white';
						ctx.fill();
					}
				}

				ctx.restore();
			});
		}

		getHoldBodyGeometry(cvs, y, scale, tick) {
			if (tick > this.otherInfo[0]) return;

			const canvasIndex = this.otherInfo[1] !== undefined ? this.otherInfo[1] : this.foundPoints[0]?.canvasIndex || 0;
			const canvasObj = this.player.canvasInstances[canvasIndex];

			if (!canvasObj) return;

			// 计算结束位置
			const endTime = this.otherInfo[0];
			let endFp;

			// 优化：若有预计算的 HoldEndFloorPosition 则直接使用 (下标 2)
			// 与游戏 Note.otherInformations 的说明一致：2:HoldEndFloorPosition
			if (this.otherInfo[2] !== undefined) {
				endFp = this.otherInfo[2];
			} else {
				const endTimeSeconds = tickToSeconds(endTime, this.player.chart.bpmShifts, this.player.chart.bPM);
				endFp = canvasObj.speedToFP(endTimeSeconds);
			}

			const endY = (canvasObj.fp - endFp) * cvs.height * this.player.realSpeed * scale;
		
			// 长按柱体长度平滑 (与游戏的 NoteInformation.lastFrameHoldLineLength 一致)
			const targetHeight = endY - y;
			const smoothedHeight = this.lastHoldLineLength + 
				(targetHeight - this.lastHoldLineLength) * 0.2;
			this.lastHoldLineLength = smoothedHeight;
			return {
				height: smoothedHeight,
				holdWidth: 12 * scale * (cvs.width / 360)
			};
		}

		drawHoldBody(ctx, cvs, x, y, scale, color, tick, fadeAlpha = 1, geometry = null) {
			const holdGeometry = geometry || this.getHoldBodyGeometry(cvs, y, scale, tick);
			if (!holdGeometry) return;
			const { height, holdWidth } = holdGeometry;

			ctx.save();
			ctx.globalAlpha = fadeAlpha;

			// 创建由音符颜色渐变到透明的渐变 (同色，alpha 到 0)
			const colorStr = `rgba(${color.r}, ${color.g}, ${color.b}`;
			const gradient = ctx.createLinearGradient(x, y, x, y + height);
			gradient.addColorStop(0, `${colorStr}, ${color.a / 255})`);
			gradient.addColorStop(0.7, `${colorStr}, ${color.a / 255 * 0.8})`);
			gradient.addColorStop(1, `${colorStr}, 0)`); // 同色，仅透明

			ctx.fillStyle = gradient;

			// 为长按柱体绘制简单矩形 (尾部不做圆角)
			ctx.fillRect(x - holdWidth / 2, y, holdWidth, height);

			// 只描左右两条边 (不描底部/尾部)
			// 边框宽度为线宽的 0.25 倍 (非常细)
			ctx.strokeStyle = 'black';
			ctx.lineWidth = 2 * scale * (cvs.width / 360);
			ctx.beginPath();
			// 左边线
			ctx.moveTo(x - holdWidth / 2, y);
			ctx.lineTo(x - holdWidth / 2, y + height);
			// 右边线
			ctx.moveTo(x + holdWidth / 2, y);
			ctx.lineTo(x + holdWidth / 2, y + height);
			ctx.stroke();

			ctx.restore();
		}

		getHoldHeadScale(tick) {
			if (this.info.type !== 2) return 1;

			const endTime = this.otherInfo[0];
			if (endTime === undefined || tick < endTime) return 1;

			if (tick >= endTime && tick <= endTime + 0.5) {
				const easeFunc = getEaseFunc(1); // easeInQuad
				return 1 - easeFunc((tick - endTime) / 0.5);
			}

			return 0;
		}
	}

	// ============================================================
	// 9. HIT EFFECT 类
	// 音符被命中时的粒子特效
	// ============================================================

	class HitEffect {
		constructor(player, x, time, tick, isBad) {
			this.player = player;
			this.x = x;
			this.startTime = time;
			this.tick = tick;
			this.duration = HITFX_DURATION;
			this.isBad = Boolean(isBad);

			// BadHit 使用同一套动画，但精灵固定为灰色且没有粒子。
			this.color = this.isBad
				? { r: 82, g: 82, b: 82, a: 255 }
				: player.getThemeColor(tick, 2);
			this.colorStr = getRGBAString(this.color);

			// 恢复 player.js15 中普通命中的放射状迸发：仅 3-4 个方块，
			// 共用 80px 的移动距离，并以缓动方式淡出。
			this.blockCount = 0;
			this.blocks = [];
			if (!this.isBad) {
				this.blockCount = Math.floor(Math.random() * 2) + 3;
				for (let i = 0; i < this.blockCount; i++) {
					this.blocks.push({
						angle: Math.random() * 360,
						size: Math.random() * 21 + 10
					});
				}
			}

			// 恢复 player.js15 中的 RizTime 上浮圆圈。
			const challengeIndex = player.getChallengeTimeIndex(tick);
			if (challengeIndex !== -1 && !this.isBad) {
				this.riztimeCircles = [];
				const circleCount = Math.floor(Math.random() * 5) + 1;
				for (let i = 0; i < circleCount; i++) {
					this.riztimeCircles.push({
						offset: Math.random() * 150 + 200,
						offsetX: (Math.random() - 0.5) * 80,
						size: Math.random() * 5 + 5
					});
				}
			}
		}

		draw(time, tick) {
			const ctx = this.player.ctx;
			const cvs = this.player.canvas;
			const scale = this.player.getCameraScale(tick);
			const elapsed = time - this.startTime;
			if (elapsed < 0 || elapsed > this.duration) return;

			const particleTime = elapsed / HITFX_PARTICLE_LIFETIME;
			if (!this.isBad && particleTime >= 0 && particleTime <= 1) {
				this.drawParticles(ctx, cvs, scale, particleTime);
				if (this.riztimeCircles) {
					this.drawRiztimeCircles(ctx, cvs, scale, particleTime);
				}
			}

			this.drawSprite(ctx, cvs, scale, elapsed);
		}

		drawSprite(ctx, cvs, scale, elapsed) {
			const spriteSize = (this.isBad ? BAD_HITFX_SIZE_PX : HITFX_SIZE_PX)
				* scale * (cvs.width / 360);
			const frame = Math.min(
				HITFX_FRAME_LAST,
				HITFX_FRAME_FIRST + Math.floor(elapsed * HITFX_FPS)
			);

			ctx.save();
			ctx.globalAlpha = (this.color.a === undefined ? 255 : this.color.a) / 255;
			if (this.player.texReady('HitFX')) {
				const tinted = tintAtlasFrame(this.player.textures.HitFX, frame, this.color);
				ctx.drawImage(tinted, this.x - spriteSize / 2, -spriteSize / 2, spriteSize, spriteSize);
			} else {
				// 图集尚未加载完成时，保留一个小型后备图形以保证可见
				const progress = Math.min(1, elapsed / this.duration);
				ctx.strokeStyle = this.colorStr;
				ctx.lineWidth = Math.max(1, 8 * (1 - progress) * scale * (cvs.width / 360));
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

		drawParticles(ctx, cvs, scale, t) {
			const easePos = getEaseFunc(11)(t);
			const easeFade = getEaseFunc(10)(t);

			for (const block of this.blocks) {
				const angle = block.angle * Math.PI / 180;
				const particleRadius = (block.size / 2) * scale * (cvs.width / 360) * (1 - easeFade);
				const distance = easePos * 80 * scale * (cvs.width / 360);

				const px = this.x + distance * Math.cos(angle);
				const py = distance * Math.sin(angle);
				const alpha = 1 - easeFade;

				ctx.save();
				ctx.globalAlpha = alpha;
				ctx.fillStyle = this.colorStr;
				ctx.beginPath();
				ctx.arc(px, py, Math.max(1, particleRadius), 0, Math.PI * 2);
				ctx.fill();
				ctx.restore();
			}
		}

		drawRiztimeCircles(ctx, cvs, scale, t) {
			const posT = Math.min(1, t * 0.6);
			const easePos = getEaseFunc(11)(posT);
			const easeFade = getEaseFunc(10)(Math.min(1, t * 0.9));

			for (const circle of this.riztimeCircles) {
				const size = circle.size * scale * (cvs.width / 360);
				const upwardOffset = easePos * circle.offset * scale * (cvs.width / 360);
				const horizontalOffset = circle.offsetX * scale * (cvs.width / 360);
				const x = this.x + horizontalOffset;
				const y = -upwardOffset;

				const currentSize = size * (1 - easeFade);
				let alpha = 1 - easeFade;
				alpha *= this.player.getEdgeFadeAlpha(y);

				if (currentSize > 0 && alpha > 0) {
					const colorWithAlpha = {
						r: this.color.r,
						g: this.color.g,
						b: this.color.b,
						a: Math.round(this.color.a * alpha)
					};

					ctx.save();
					ctx.fillStyle = getRGBAString(colorWithAlpha);
					ctx.beginPath();
					ctx.arc(x, y, Math.max(1, currentSize / 2), 0, Math.PI * 2);
					ctx.fill();
					ctx.restore();
				}
			}
		}
	}

	// ============================================================
	// 10. 初始化
	// 页面加载时初始化所有播放器实例
	// ============================================================

	function initAllPlayers() {
		const containers = document.querySelectorAll('.rizplayer-container');
		containers.forEach(container => {
			if (!container.rizPlayerInstance) {
				container.rizPlayerInstance = new RizPlayer(container);
			}
		});
	}

	// DOM 就绪时初始化
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initAllPlayers);
	} else {
		initAllPlayers();
	}

	// 挂接到 MediaWiki 的内容加载流程
	if (typeof mw !== 'undefined' && mw.hook) {
		mw.hook('wikipage.content').add(function($content) {
			$content.find('.rizplayer-container').each(function() {
				if (!this.rizPlayerInstance) {
					this.rizPlayerInstance = new RizPlayer(this);
				}
			});
		});
	}

})();
