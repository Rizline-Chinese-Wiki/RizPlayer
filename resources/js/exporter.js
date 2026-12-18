/*@nomin*/
/**
 * RizPlayer 视频导出器
 * 使用 WebCodecs 与 mp4-muxer 在浏览器中编码并封装视频。
 * 视频与 AAC 音频均通过 WebCodecs 编码，无需 FFmpeg.wasm。
 *
 * 按导出时间逐帧重绘到导出画布，不录屏，也不采集预览画布。
 * 优先用 Worker 编码，减少对界面操作的阻塞。
 *
 * @version 2.3.3
 */

(function() {
	'use strict';

	// mp4-muxer 加载地址：优先使用本站资源。
	// 其余 CDN 仅作备用。
	const MP4_MUXER_CDNS = [
		'/static/mp4-muxer.min.js',
		'https://fastly.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://unpkg.com/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://esm.sh/mp4-muxer@5.1.3/build/mp4-muxer.min.js'
	];

	// “速度”档使用较低码率，“画质”档保留完整码率。
	const SPEED_BITRATE_FACTOR = 0.75;
	let exportTempSerial = 0;

	// 导出画质预设（竖屏，宽 × 高）。
	const QUALITY_PRESETS = {
		'1080p': { width: 1080, height: 1920, label: '1080p (1080×1920)' },
		'1440p': { width: 1440, height: 2560, label: '2K (1440×2560)' },
		'2160p': { width: 2160, height: 3840, label: '4K (2160×3840)' }
	};

	const FIXED_EXPORT_RATIOS = new Set(['9:16', '3:4', 'pc']);
	const EXPORT_HW_ACCEL_PREF = 'rizplayer-export-hw-accel';

	function readExportHwAccelPref() {
		try {
			const saved = window.localStorage?.getItem(EXPORT_HW_ACCEL_PREF);
			if (saved === '0' || saved === 'false') return false;
			if (saved === '1' || saved === 'true') return true;
		} catch (_) {}
		return true;
	}

	function writeExportHwAccelPref(enabled) {
		try { window.localStorage?.setItem(EXPORT_HW_ACCEL_PREF, enabled ? '1' : '0'); } catch (_) {}
	}
	const EXPORT_FRAME_RATES = [30, 60, 90, 120, 144, 165, 240];
	const MAX_CUSTOM_EXPORT_AXIS = 4096;
	const MAX_CUSTOM_EXPORT_PIXELS = 3840 * 2160;
	// 浏览器下载异步读取 OPFS 文件，立即删除会让下载失败。
	const OPFS_DOWNLOAD_LEASE_MS = 30 * 60 * 1000;
	const OPFS_DOWNLOAD_MARKER = '.download-lease';
	const OPFS_DOWNLOAD_LEASE_NAME = /^rizplayer_export_[0-9a-f_-]{1,80}[.]mp4[.]download-lease$/i;

	async function removeExportDownloadLease(root, fileName, markerName) {
		try { await root.removeEntry(fileName); }
		catch (error) { if (error.name !== 'NotFoundError') return; }
		try { await root.removeEntry(markerName); } catch (_) {}
	}

	async function reapExportDownloadLeases(root) {
		try {
			const cutoff = Date.now() - OPFS_DOWNLOAD_LEASE_MS;
			for await (const [name, handle] of root.entries()) {
				if (!OPFS_DOWNLOAD_LEASE_NAME.test(name) || handle.kind !== 'file') continue;
				try {
					const marker = await handle.getFile();
					if (marker.lastModified <= cutoff) {
						await removeExportDownloadLease(root, name.slice(0, -OPFS_DOWNLOAD_MARKER.length), name);
					}
				} catch (_) {}
			}
		} catch (_) {}
	}

	// 基准码率：1080p / 60 fps 时为 12 Mbps。
	const BASE_BITRATE = 12000000;
	const BASE_PIXELS = 1080 * 1920;
	const BASE_FPS = 60;

	/**
	 * 按分辨率和帧率计算码率。
	 */
	function calculateBitrate(width, height, fps) {
		const pixels = width * height;
		const pixelRatio = pixels / BASE_PIXELS;
		const fpsRatio = fps / BASE_FPS;
		return Math.round(BASE_BITRATE * pixelRatio * Math.sqrt(fpsRatio));
	}

	const MIB = 1024 * 1024;
	const EXPORT_STALL_MS = 90000;
	const STALL_MESSAGE = '导出长时间没有进展，已停止且未保存不完整文件。请保持页面在前台，或换用更短的区间重试。';

	function planExportWorkload({ width, height, fps, bitrate, duration, sourceDuration, includeAudio, opfs, method, memory }) {
		const frameBytes = width * height * 4;
		// 这是每页的保守预算，不是整机空闲内存；无上报时采用保守值。
		const budget = Math.min(1024, Math.max(192, (Number(memory) || 4) * 128)) * MIB;
		const count = Math.ceil(duration * fps);
		const pcm = includeAudio ? (duration + Math.max(duration, Number(sourceDuration) || 0)) * 48000 * 8 : 0;
		const metadata = 12 * MIB + count * 192;
		const encoded = duration * (bitrate + (includeAudio ? 128000 : 0)) / 8;
		// 标准路线封装时会同时持有编码包、MP4 输出缓冲和下载 Blob。
		const peak = 6 * frameBytes + pcm + metadata + encoded * 3;
		const stream = method === 'streaming' || peak > budget;
		return { stream, blocked: stream && !opfs, budget, peak };
	}

	function getSingleWorkerFrameCap(width, height) {
		return Math.max(2, Math.min(10, Math.floor(64 * MIB / (width * height * 4))));
	}

	function getEncoderQueueBound(width, height, vp9Config = null) {
		const frameBytes = width * height * 4;
		const normal = Math.max(1, Math.min(5, Math.floor(48 * MIB / frameBytes)));
		// 大画幅 VP9 原来每送一帧就等待。桌面内存充足时保留两帧，让绘制与编码重叠。
		if (vp9Config && normal === 1 && frameBytes * 2 <= 96 * MIB &&
			navigator.userAgentData?.mobile === false &&
			Number(navigator.deviceMemory) >= 8 && Number(navigator.hardwareConcurrency) >= 4) return 2;
		return normal;
	}

	function exportStalled() {
		return Object.assign(new Error(STALL_MESSAGE), { exportTimedOut: true });
	}

	function abandonWritable(writer) {
		try { return Promise.resolve(writer?.abort?.()).catch(() => {}); }
		catch (_) { return Promise.resolve(); }
	}

	function createExportWatchdog(fail) {
		let lastProgress = Date.now();
		let timer = setTimeout(check, EXPORT_STALL_MS);
		function check() {
			const remaining = EXPORT_STALL_MS - (Date.now() - lastProgress);
			if (remaining > 0) timer = setTimeout(check, remaining);
			else fail(exportStalled());
		}
		return { bump() { lastProgress = Date.now(); }, close() { clearTimeout(timer); } };
	}

	// 确认位图已入编码器、内部队列也退到低水位再发放额度，不等待可能被延后的编码包。
	function makeWorkerCredit(send) {
		let sent = 0, latest = 0, watching = false;
		return function report(encoder, submitted, limit) {
			latest = Math.max(latest, submitted);
			if (encoder.state === 'closed' || latest <= sent) return;
			if (encoder.encodeQueueSize > limit) {
				if (!watching) {
					watching = true;
					const grant = () => {
						if (encoder.encodeQueueSize > limit) return;
						encoder.removeEventListener('dequeue', grant);
						watching = false;
						if (latest > sent) { sent = latest; send(sent); }
					};
					encoder.addEventListener('dequeue', grant);
				}
				return;
			}
			sent = submitted;
			send(sent);
		};
	}

	function createExportTaskQueue(run) {
		// 用 MessageChannel 给交互和绘制让出事件循环，
		// 避免每帧受嵌套定时器的 4 ms 下限影响；没有 MessageChannel 才回退到定时器。
		const channel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
		let stopped = false, queued = false, timer = null;
		const step = () => {
			queued = false;
			timer = null;
			if (!stopped) run();
		};
		if (channel) channel.port1.onmessage = step;
		return {
			schedule() {
				if (queued || stopped) return;
				queued = true;
				if (channel) channel.port2.postMessage(0);
				else timer = setTimeout(step, 0);
			},
			close() {
				stopped = true;
				if (timer != null) clearTimeout(timer);
				channel?.port1.close();
				channel?.port2.close();
			}
		};
	}

	function createFallbackWaits(signal) {
		let encoderError = null;
		const pending = new Set();
		const cancelled = () => new Error('Export cancelled');
		const check = () => {
			if (signal.aborted) throw cancelled();
			if (encoderError) throw encoderError;
		};
		const run = (begin, release) => {
			check();
			return new Promise((resolve, reject) => {
				let done = false;
				const timer = setTimeout(() => finish(exportStalled()), EXPORT_STALL_MS);
				const finish = (error, value) => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					pending.delete(onFailure);
					signal.removeEventListener('abort', abort);
					release?.();
					if (error) reject(error);
					else resolve(value);
				};
				const onFailure = error => finish(error);
				const abort = () => finish(cancelled());
				signal.addEventListener('abort', abort, { once: true });
				pending.add(onFailure);
				try {
					Promise.resolve(begin()).then(value => finish(null, value), onFailure);
				} catch (error) {
					onFailure(error);
				}
			});
		};
		return {
			check, run,
			fail(error) {
				encoderError ||= error;
				for (const notify of pending) notify(encoderError);
			},
			dequeue(encoder, limit) {
				if (typeof encoder.addEventListener !== 'function') return run(() => encoder.flush());
				let ready;
				return run(() => new Promise(resolve => {
					ready = () => { if (encoder.encodeQueueSize <= limit) resolve(); };
					encoder.addEventListener('dequeue', ready);
					ready();
				}), () => { if (ready) encoder.removeEventListener?.('dequeue', ready); });
			}
		};
	}

	function createFallbackPacer(waits) {
		let resume = null, frames = 0, started = performance.now();
		const queue = createExportTaskQueue(() => resume?.());
		return {
			afterFrame() {
				if (++frames < 4 && performance.now() - started < 8) return null;
				return waits.run(() => new Promise(resolve => {
					resume = resolve;
					queue.schedule();
				}), () => {
					resume = null;
					started = performance.now();
					frames = 0;
				});
			},
			close() { queue.close(); resume = null; }
		};
	}

	function videoFrameTimestamp(index, fps) {
		return Math.round(index * 1000000 / fps);
	}

	function videoFrameTiming(index, fps) {
		const timestamp = videoFrameTimestamp(index, fps);
		return { timestamp, duration: videoFrameTimestamp(index + 1, fps) - timestamp };
	}

	function incompatibleCfr(message) {
		return Object.assign(new Error('恒定帧率检查未通过：' + message), { cfrUnsafe: true });
	}

	function avcDecoderIdentity(config) {
		const raw = config?.description;
		if (!raw || !config.codec) return null;
		const bytes = ArrayBuffer.isView(raw)
			? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
			: new Uint8Array(raw);
		if (!bytes.length) return null;
		return config.codec + ':' + bytes.join(',');
	}

	// 只核对实际 SPS 能否覆盖 MP4 的尺寸与帧率，不改码流，也不作为导出失败条件。
	function getAvcLevelWarning(config, fps) {
		try {
			const raw = config?.description;
			if (!raw || !Number.isFinite(fps) || fps <= 0) return null;
			const avcc = ArrayBuffer.isView(raw)
				? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
				: new Uint8Array(raw);
			// avc1 的 SPS 位于 AVCDecoderConfigurationRecord。若有多个候选 SPS，
			// 这里不猜 PPS 最终使用的是哪一个。
			if (avcc.length < 12 || avcc[0] !== 1 || (avcc[5] & 31) !== 1) return null;
			const length = (avcc[6] << 8) | avcc[7];
			if (length < 5 || 8 + length >= avcc.length || (avcc[8] & 31) !== 7) return null;
			const nal = avcc.subarray(8, 8 + length);
			const rbsp = [];
			for (let i = 1; i < nal.length; i++) {
				if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0 && nal[i + 1] <= 3) continue;
				rbsp.push(nal[i]);
			}
			let bit = 0;
			const read = n => {
				if (bit + n > rbsp.length * 8) throw new Error('Truncated SPS');
				let value = 0;
				while (n-- > 0) {
					value = value * 2 + ((rbsp[bit >> 3] >> (7 - (bit & 7))) & 1);
					bit++;
				}
				return value;
			};
			const ue = () => {
				let zeros = 0;
				while (!read(1)) if (++zeros > 30) throw new Error('Invalid SPS value');
				return 2 ** zeros - 1 + read(zeros);
			};
			const se = () => {
				const value = ue();
				return value & 1 ? (value + 1) / 2 : -value / 2;
			};
			const profile = read(8), constraints = read(8), idc = read(8);
			ue(); // seq_parameter_set_id
			if ([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144, 244].includes(profile)) {
				const chroma = ue();
				if (chroma > 3) return null;
				if (chroma === 3) read(1);
				ue(); ue(); read(1);
				if (read(1)) {
					for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
						if (!read(1)) continue;
						let last = 8, next = 8;
						for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
							if (next !== 0) next = (last + se()) & 255;
							if (next !== 0) last = next;
						}
					}
				}
			} else if (![66, 77, 88].includes(profile)) {
				return null;
			}
			ue(); // log2_max_frame_num_minus4
			const poc = ue();
			if (poc === 0) ue();
			else if (poc === 1) {
				read(1); se(); se();
				const offsets = ue();
				if (offsets > 255) return null;
				for (let i = 0; i < offsets; i++) se();
			} else if (poc !== 2) return null;
			ue(); read(1); // max_num_ref_frames / gaps_in_frame_num_value_allowed_flag
			const mbWidth = ue() + 1, mapHeight = ue() + 1;
			const mbHeight = mapHeight * (2 - read(1)); // frame_mbs_only_flag
			if (mbWidth > 4096 || mbHeight > 4096) return null;

			// ITU-T H.264 Annex A, Table A-1: [level_idc, MaxMBPS, MaxFS]。
			const levels = [
				[10, 1485, 99], [11, 3000, 396], [12, 6000, 396], [13, 11880, 396],
				[20, 11880, 396], [21, 19800, 792], [22, 20250, 1620], [30, 40500, 1620],
				[31, 108000, 3600], [32, 216000, 5120], [40, 245760, 8192], [41, 245760, 8192],
				[42, 522240, 8704], [50, 589824, 22080], [51, 983040, 36864], [52, 2073600, 36864],
				[60, 4177920, 139264], [61, 8355840, 139264], [62, 16711680, 139264]
			];
			const is1b = idc === 9 || idc === 11 && (constraints & 16) && [66, 77, 88].includes(profile);
			const declared = levels.find(level => level[0] === (is1b ? 10 : idc));
			if (!declared) return null;
			const mbPerFrame = mbWidth * mbHeight;
			const fits = ([, maxRate, maxSize]) => mbPerFrame * fps <= maxRate &&
				mbPerFrame <= maxSize && Math.max(mbWidth, mbHeight) ** 2 <= 8 * maxSize;
			if (fits(declared)) return null;
			const needed = levels.find(fits);
			if (!needed) return null;
			const label = value => (value / 10).toFixed(1);
			return { actual: is1b ? '1b' : label(idc), required: label(needed[0]) };
		} catch (_) {
			// 诊断不影响保存；不识别或不完整的参数不推断播放能力。
			return null;
		}
	}

	function createCfrVerifier(fps, totalFrames, vp9Config = null) {
		let index = 0, decoderIdentity = null, avcLevelWarning = null;
		return {
			write(muxer, chunk, meta) {
				const { timestamp, duration } = videoFrameTiming(index, fps);
				if (index >= totalFrames || chunk.timestamp !== timestamp || chunk.byteLength === 0) {
					throw incompatibleCfr('第 ' + (index + 1) + ' 帧丢失、重复或顺序异常。');
				}
				const cfg = meta?.decoderConfig;
				if (vp9Config && cfg && (cfg.codec !== vp9Config.codec ||
					(cfg.codedWidth && cfg.codedWidth !== vp9Config.width) ||
					(cfg.codedHeight && cfg.codedHeight !== vp9Config.height))) {
					throw incompatibleCfr('VP9 编码参数与所选配置不一致。');
				}
				const identity = vp9Config ? cfg?.codec : avcDecoderIdentity(cfg);
				if (identity && decoderIdentity && identity !== decoderIdentity) {
					throw incompatibleCfr('编码器在视频中途切换了视频参数。');
				}
				if (!vp9Config && !decoderIdentity && identity) avcLevelWarning = getAvcLevelWarning(cfg, fps);
				decoderIdentity ||= identity;
				if (index === 0 && chunk.type !== 'key') throw incompatibleCfr('首帧不是关键帧。');
				if (chunk.duration !== duration) {
					// 驱动有时不给 duration；按相邻整数时间戳确定，而不累加舍入误差。
					const data = new Uint8Array(chunk.byteLength);
					chunk.copyTo(data);
					chunk = new EncodedVideoChunk({ type: chunk.type, timestamp, duration, data });
				}
				muxer.addVideoChunk(chunk, meta);
				index++;
			},
			finish() {
				if (index !== totalFrames || !decoderIdentity) {
					throw incompatibleCfr('期望 ' + totalFrames + ' 帧，收到 ' + index + ' 帧，或缺少视频编码参数。');
				}
				return avcLevelWarning;
			}
		};
	}

	function verifySegmentPacketOrder(lists, segLen, fps) {
		let commonIdentity;
		let firstVideoMeta;
		for (let w = 0; w < lists.length; w++) {
			const list = lists[w];
			let identity = null, lastFrame = -1;
			for (const packet of list) {
				const frameNum = Math.round(packet.timestamp * fps / 1000000);
				if (!Number.isSafeInteger(frameNum) || frameNum <= lastFrame ||
					packet.timestamp !== videoFrameTimestamp(frameNum, fps) ||
					Math.floor(frameNum / segLen) % lists.length !== w ||
					(frameNum % segLen === 0 && packet.kind !== 'key')) {
					throw incompatibleCfr('分段编码的帧序或关键帧不兼容。');
				}
				lastFrame = frameNum;
				if (packet.meta) {
					const next = avcDecoderIdentity(packet.meta);
					if (!next || identity && next !== identity) {
						throw incompatibleCfr('同一分段编码器的 H.264 参数不一致。');
					}
					identity = next;
					if (frameNum === 0) firstVideoMeta = { decoderConfig: packet.meta };
				}
			}
			if (!list.length) continue;
			if (!identity || commonIdentity && identity !== commonIdentity) {
				throw incompatibleCfr('不同分段编码器的 H.264 参数不一致。');
			}
			commonIdentity = identity;
		}
		if (!firstVideoMeta) throw incompatibleCfr('缺少首段 H.264 参数。');
		return firstVideoMeta;
	}

	function closeEncoderQuietly(encoder) {
		if (encoder && encoder.state !== 'closed') {
			try { encoder.close(); } catch (_) {}
		}
	}

	// 按顺序探测 AVC 编码配置。各等级的编码面积有上限：
	// Level 5.2 上限为 9,437,184 像素（4096×2304）；例如 2880×3840 需探测 6.0 或以上。
	// 保留旧默认 High@L5.2 的优先级，
	// 不改变原本能成功编码的配置选择顺序。
	const AVC_CODEC_CANDIDATES = [
		'avc1.640034', // High @ Level 5.2
		'avc1.64003C', // High @ Level 6.0
		'avc1.64003D', // High @ Level 6.1
		'avc1.64003E'  // High @ Level 6.2
	];

	// 部分 Chrome 与显卡驱动组合即使支持硬件编码，也会默认走软件。
	// 因此每个等级先请求硬件编码，不可用时
	// 再让浏览器自行选择。
	const AVC_HW_PREFS = ['prefer-hardware', 'no-preference'];

	/**
	 * 探测并选择首个支持所需分辨率的 AVC 配置。
	 * 先调用 isConfigSupported 检查，不用 configure() 试错：
	 * 等级或面积不兼容可能在 configure() 后才异步报错，
	 * 导致后续 encode() 只看到编码器已关闭，
	 * 而丢失最初的失败原因。
	 *
	 * 固定使用 latencyMode: 'quality'。
	 * 'realtime' 模式允许编码器在处理不及时时丢帧，
	 * 部分 Chrome 软件 AVC 后端会因此造成导出卡顿。
	 * “速度”档通过降低码率提速，
	 * 不靠丢帧。
	 */
	async function pickAvcConfig(width, height, bitrate, fps) {
		for (const codec of AVC_CODEC_CANDIDATES) {
			for (const hwPref of AVC_HW_PREFS) {
				const config = {
					codec: codec,
					width: width,
					height: height,
					bitrate: bitrate,
					framerate: fps,
					latencyMode: 'quality',
					hardwareAcceleration: hwPref,
					avc: { format: 'avc' }
				};
				try {
					const probe = await VideoEncoder.isConfigSupported(config);
					if (probe.supported) {
						return config;
					}
				} catch (e) {
					// 探测抛错（如配置无效）时，继续尝试下一组。
				}
			}
		}
		throw avcUnsupportedError(`当前设备无法编码 ${width}×${height} 的 H.264 视频（已尝试 Level 5.2~6.2）。请降低导出分辨率或帧率。`);
	}

	function avcUnsupportedError(message) {
		return Object.assign(new Error(message), { code: 'avc-config-unsupported' });
	}

	async function getAvcFailureHint(error, width, height, bitrate, fps, signal) {
		if (error.code !== 'avc-config-unsupported' || signal.aborted) return '';
		// 仅在浏览器报告支持同一组参数时建议 VP9；探测失败不覆盖原报错。
		let timer;
		try {
			const supported = await createFallbackWaits(signal).run(() => Promise.race([
				pickVp9Config(width, height, bitrate, fps).then(() => true),
				new Promise(resolve => { timer = setTimeout(() => resolve(false), 1500); })
			]), () => clearTimeout(timer));
			return supported ? '\n也可以在「视频编码」中选择「VP9 MP4」后重试，无需降低分辨率或帧率。' : '';
		} catch (e) {
			return '';
		}
	}

	async function pickVp9Config(width, height, bitrate, fps) {
		const samplesPerSecond = width * height * fps;
		const level = samplesPerSecond <= 1800000000 && bitrate <= 240000000 ? '61' : '62';
		if (width * height > 35651584 || samplesPerSecond > 3600000000 || bitrate > 480000000) {
			throw new Error('当前参数超出 VP9 导出范围，请缩小尺寸、帧率或码率。');
		}
		const config = {
			codec: 'vp09.00.' + level + '.08', width, height, bitrate, framerate: fps,
			latencyMode: 'quality', hardwareAcceleration: 'no-preference'
		};
		if (!(await VideoEncoder.isConfigSupported(config)).supported) {
			throw new Error('当前浏览器不支持 ' + width + '×' + height + ' / ' + fps + ' 帧的 VP9 编码。');
		}
		return config;
	}

	/**
	 * 探测当前音频格式是否支持 AAC 编码。
	 * 支持则返回 AudioEncoder 配置，否则返回 null。
	 */
	async function probeAacConfig(sampleRate, numberOfChannels) {
		if (typeof AudioEncoder === 'undefined') return null;
		const config = {
			codec: 'mp4a.40.2',
			sampleRate: sampleRate,
			numberOfChannels: numberOfChannels,
			bitrate: 128000
		};
		try {
			const probe = await AudioEncoder.isConfigSupported(config);
			return probe.supported ? config : null;
		} catch (e) {
			return null;
		}
	}

	/**
	 * 将平面 Float32 的 PCM 混音按每帧 1024 个采样交错，
	 * 包成 f32 AudioData 后交给 AudioEncoder。
	 * Worker 代码需独立运行，因此保留同一循环的内联实现。
	 */
	async function encodeAllAudio(audioEncoder, channels, sampleRate, signal) {
		const numberOfChannels = channels.length;
		const totalSamples = channels[0].length;
		const frameSize = 1024;
		let fed = 0;
		for (let start = 0; start < totalSamples; start += frameSize) {
			if (signal?.aborted) throw new Error('Export cancelled');
			const n = Math.min(frameSize, totalSamples - start);
			const interleaved = new Float32Array(n * numberOfChannels);
			for (let i = 0; i < n; i++) {
				for (let ch = 0; ch < numberOfChannels; ch++) {
					interleaved[i * numberOfChannels + ch] = channels[ch][start + i];
				}
			}
			const frame = new AudioData({
				format: 'f32',
				sampleRate: sampleRate,
				numberOfFrames: n,
				numberOfChannels: numberOfChannels,
				timestamp: Math.round(start / sampleRate * 1000000),
				data: interleaved
			});
			audioEncoder.encode(frame);
			frame.close();
			if (++fed % 500 === 0) {
				await new Promise(r => setTimeout(r, 0));
			}
		}
	}

	/**
	 * 创建内联 Web Worker，避免额外 Worker 文件的加载问题。
	 */
	function createEncoderWorker(mp4MuxerUrls) {
		// 把候选 CDN 地址传给 Worker，以便回退。
		// 先将本站资源转成绝对 URL，再传入 Blob Worker。
		const urlsJson = JSON.stringify(mp4MuxerUrls.map(url => new URL(url, document.baseURI).href));
		const workerCode = `
			${videoFrameTimestamp.toString()}
			${videoFrameTiming.toString()}
			${incompatibleCfr.toString()}
			${avcDecoderIdentity.toString()}
			${getAvcLevelWarning.toString()}
			${createCfrVerifier.toString()}
			${makeWorkerCredit.toString()}
			let cfr = null, videoFailure = null;
			let muxer = null;
			let encoder = null;
			let audioEncoder = null;
			let submittedCount = 0; // 已交给 encode() 的帧数。
			let totalFrames = 0, reportEvery = 4, queueLimit = 4;
			const report = makeWorkerCredit(frameCount => self.postMessage({ type: 'progress', frameCount, totalFrames }));

			// 从本站及备用 CDN 依次加载 mp4-muxer。
			const cdnUrls = ${urlsJson};
			let loaded = false;
			for (const url of cdnUrls) {
				try {
					importScripts(url);
					if (typeof Mp4Muxer !== 'undefined') {
						loaded = true;
						break;
					}
				} catch (e) {
				}
			}
			if (!loaded) {
				self.postMessage({ type: 'error', error: '无法加载编码库，请检查网络' });
			}

			self.onmessage = async function(e) {
				const { type, data } = e.data;

				if (type === 'init') {
					if (!loaded) return;

					const { width, height, bitrate, fps, isLargeExport, audio } = data;
					totalFrames = data.totalFrames;
					cfr = createCfrVerifier(fps, totalFrames);
					reportEvery = data.reportEvery || 4;
					queueLimit = data.queueLimit || 4;

					// 小文件使用普通 MP4，大文件使用分片 MP4。
					// 仅在用户勾选音频且 AAC 编码可用时添加音轨；
					// 其余情况继续导出无声视频。
					const muxerConfig = {
						target: new Mp4Muxer.ArrayBufferTarget(),
						video: {
							codec: 'avc',
							width: width,
							height: height,
							frameRate: fps
						},
						fastStart: isLargeExport ? 'fragmented' : 'in-memory'
					};

					if (audio && typeof AudioEncoder !== 'undefined') {
						const aacConfig = {
							codec: 'mp4a.40.2',
							sampleRate: audio.sampleRate,
							numberOfChannels: audio.numberOfChannels,
							bitrate: 128000
						};
						try {
							const aacProbe = await AudioEncoder.isConfigSupported(aacConfig);
							if (aacProbe.supported) {
								audioEncoder = new AudioEncoder({
									output: (chunk, meta) => {
										muxer.addAudioChunk(chunk, meta);
									},
									error: () => {
										audioEncoder = null;
									}
								});
								await audioEncoder.configure(aacConfig);
								muxerConfig.audio = {
									codec: 'aac',
									sampleRate: audio.sampleRate,
									numberOfChannels: audio.numberOfChannels
								};
							}
						} catch (audioErr) {
							if (audioEncoder) {
								try { audioEncoder.close(); } catch (closeErr) {}
								audioEncoder = null;
							}
						}
					}
					if (audio && !audioEncoder) {
						self.postMessage({ type: 'audio-failed' });
					}

					muxer = new Mp4Muxer.Muxer(muxerConfig);

					// 创建视频编码器。
					encoder = new VideoEncoder({
						output: (chunk, meta) => {
							if (videoFailure) return;
							try { cfr.write(muxer, chunk, meta); }
							catch (error) {
								videoFailure = error;
								self.postMessage({ type: 'error', error: error.message });
							}
						},
						error: (e) => {
							self.postMessage({ type: 'error', error: e.message });
						}
					});

					// 按等级由低到高探测能容纳当前编码面积的 AVC 配置。
					// Level 5.2 上限为 9,437,184 个编码像素；更大画面需探测 Level 6.x。
					// 每个等级优先请求硬件编码，
					// 因为部分 Chrome 和驱动即使支持硬件编码，
					// 默认也可能选择软件后端。
					// 固定使用 latencyMode: 'quality'；
					// 'realtime' 在高负载时可能丢帧，导致播放卡顿。
					const avcCandidates = ['avc1.640034', 'avc1.64003C', 'avc1.64003D', 'avc1.64003E'];
					const hwPrefs = ['prefer-hardware', 'no-preference'];
					let chosenConfig = null;
					for (const codec of avcCandidates) {
						for (const hwPref of hwPrefs) {
							const cfg = {
								codec: codec,
								width: width,
								height: height,
								bitrate: bitrate,
								framerate: fps,
								latencyMode: 'quality',
								hardwareAcceleration: hwPref,
								avc: { format: 'avc' }
							};
							try {
								const probe = await VideoEncoder.isConfigSupported(cfg);
								if (probe.supported) {
									chosenConfig = cfg;
									break;
								}
							} catch (e) {
							}
						}
						if (chosenConfig) break;
					}
					if (!chosenConfig) {
						self.postMessage({ type: 'error', code: 'avc-config-unsupported', error: '当前设备无法编码 ' + width + '×' + height + ' 的 H.264 视频（已尝试 Level 5.2~6.2），请降低导出分辨率或帧率' });
						return;
					}
					self.postMessage({
						type: 'log',
						text: '编码器配置: ' + chosenConfig.codec + ' ' +
							(chosenConfig.hardwareAcceleration === 'prefer-hardware' ? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端')
					});
					await encoder.configure(chosenConfig);

					self.postMessage({ type: 'ready' });
				}

				else if (type === 'audio') {
					// BGM 和打击音的 PCM 混音由主线程一次移交。
					// Worker 随后开始编码 AAC，在任务结尾统一 flush。
					if (!audioEncoder) return;
					const channels = data.channels;
					const sampleRate = data.sampleRate;
					const numberOfChannels = channels.length;
					const totalSamples = channels[0].length;
					const frameSize = 1024;
					try {
						let fed = 0;
						for (let start = 0; start < totalSamples; start += frameSize) {
							const n = Math.min(frameSize, totalSamples - start);
							const interleaved = new Float32Array(n * numberOfChannels);
							for (let i = 0; i < n; i++) {
								for (let ch = 0; ch < numberOfChannels; ch++) {
									interleaved[i * numberOfChannels + ch] = channels[ch][start + i];
								}
							}
							const audioFrame = new AudioData({
								format: 'f32',
								sampleRate: sampleRate,
								numberOfFrames: n,
								numberOfChannels: numberOfChannels,
								timestamp: Math.round(start / sampleRate * 1000000),
								data: interleaved
							});
							audioEncoder.encode(audioFrame);
							audioFrame.close();
							// 定时让出执行权，使视频帧与音频送样交替推进。
							if (++fed % 500 === 0) {
								await new Promise(r => setTimeout(r, 0));
							}
						}
					} catch (audioErr) {
						audioEncoder = null;
						self.postMessage({ type: 'audio-failed' });
					}
				}

				else if (type === 'frame') {
					// Worker 收到移交的 ImageBitmap 后，
					// 在本线程将其封装为 VideoFrame。
					const { bitmap, timestamp, duration, keyFrame } = data;

					try {
						const frame = new VideoFrame(bitmap, {
							timestamp: timestamp,
							duration: duration
						});
						bitmap.close();

						try {
							encoder.encode(frame, { keyFrame });
						} finally {
							frame.close();
						}
						submittedCount++;

						if (submittedCount % reportEvery === 0) report(encoder, submittedCount, queueLimit);

						// 部分硬件编码器依赖定期 flush。
						// 若重排序尾帧一直留在编码器内部，
						// finish 时的最后一次 flush() 可能卡住。
						// 每提交 240 帧执行一次，
						// 在避免高频清空队列的同时保留预防措施。
						if (submittedCount % 240 === 0) {
							await encoder.flush();
						}
					} catch (e) {
						self.postMessage({ type: 'error', error: e.message });
					}
				}

				else if (type === 'finish') {
					try {
						await encoder.flush();
						if (videoFailure) throw videoFailure;
						const avcLevelWarning = cfr.finish();
						encoder.close();
						if (audioEncoder) {
							try {
								await audioEncoder.flush();
							} finally {
								audioEncoder.close();
							}
						}
						muxer.finalize();

						const buffer = muxer.target.buffer;
						self.postMessage({ type: 'done', buffer: buffer, avcLevelWarning }, [buffer]);
					} catch (e) {
						self.postMessage({ type: 'error', error: e.message });
					}
				}
			};
		`;

		const blob = new Blob([workerCode], { type: 'application/javascript' });
		return new Worker(URL.createObjectURL(blob));
	}

	/**
	 * 创建轻量的分段编码 Worker；不在 Worker 内封装。
	 * Worker 只编码视频，并把压缩包传回主线程。
	 * 编码包远小于原始位图，
	 * 可减少回传流量。
	 */
	function createSegmentEncoderWorker() {
		const workerCode = `
			${makeWorkerCredit.toString()}
			let encoder = null;
			let firstEncoderError = null;
			let submittedCount = 0, queueLimit = 3;
			const report = makeWorkerCredit(frameCount => self.postMessage({ type: 'credit', frameCount }));
			let packetBatch = [], packetTransfers = [], packetTimer = null;
			const flushPackets = () => {
				if (packetTimer != null) clearTimeout(packetTimer);
				packetTimer = null;
				if (!packetBatch.length) return;
				const batch = packetBatch, transfers = packetTransfers;
				packetBatch = []; packetTransfers = [];
				self.postMessage({ type: 'chunks', data: batch }, transfers);
			};

			self.onmessage = async function(e) {
				const { type, data } = e.data;

				if (type === 'init') {
					const { width, height, bitrate, fps } = data;
					queueLimit = data.queueLimit || 3;

					encoder = new VideoEncoder({
						output: (chunk, meta) => {
							const bytes = new Uint8Array(chunk.byteLength);
							chunk.copyTo(bytes);
							const msg = {
								type: 'chunk',
								data: {
									kind: chunk.type,
									timestamp: chunk.timestamp,
									duration: chunk.duration,
									bytes: bytes,
									meta: null
								}
							};
							const transfer = [bytes.buffer];
							if (meta && meta.decoderConfig) {
								const dc = meta.decoderConfig;
								let desc = null;
								if (dc.description) {
									const src = dc.description instanceof ArrayBuffer
										? dc.description
										: new Uint8Array(dc.description).buffer;
									desc = src.slice(0);
									transfer.push(desc);
								}
								msg.data.meta = { codec: dc.codec, description: desc };
							}
							packetBatch.push(msg.data);
							for (const bytes of transfer) packetTransfers.push(bytes);
							if (packetBatch.length >= 4) flushPackets();
							else if (packetTimer == null) packetTimer = setTimeout(flushPackets, 16);
						},
						error: (e) => {
							if (!firstEncoderError) {
								firstEncoderError = e;
								self.postMessage({ type: 'error', error: e.message });
							}
						}
					});

					// 与单 Worker 一样，由低到高探测能容纳当前编码面积的 AVC 等级，
					// 每级优先请求硬件编码。
					// 固定使用 latencyMode: 'quality'，避免 'realtime' 在高负载时丢帧。
					const avcCandidates = ['avc1.640034', 'avc1.64003C', 'avc1.64003D', 'avc1.64003E'];
					const hwPrefs = ['prefer-hardware', 'no-preference'];
					let chosenConfig = null;
					for (const codec of avcCandidates) {
						for (const hwPref of hwPrefs) {
							const cfg = {
								codec: codec,
								width: width,
								height: height,
								bitrate: bitrate,
								framerate: fps,
								latencyMode: 'quality',
								hardwareAcceleration: hwPref,
								avc: { format: 'avc' }
							};
							try {
								const probe = await VideoEncoder.isConfigSupported(cfg);
								if (probe.supported) {
									chosenConfig = cfg;
									break;
								}
							} catch (e) {
							}
						}
						if (chosenConfig) break;
					}
					if (!chosenConfig) {
						self.postMessage({ type: 'error', code: 'avc-config-unsupported', error: '当前设备无法编码 ' + width + '×' + height + ' 的 H.264 视频（已尝试 Level 5.2~6.2），请降低导出分辨率或帧率' });
						return;
					}
					self.postMessage({
						type: 'log',
						text: '编码器配置: ' + chosenConfig.codec + ' ' +
							(chosenConfig.hardwareAcceleration === 'prefer-hardware' ? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端')
					});
					await encoder.configure(chosenConfig);
					self.postMessage({ type: 'ready' });
				}

				else if (type === 'frame') {
					const { bitmap, timestamp, duration, keyFrame } = data;
					try {
						if (firstEncoderError) throw firstEncoderError;
						const frame = new VideoFrame(bitmap, {
							timestamp: timestamp,
							duration: duration
						});
						bitmap.close();
						try {
							encoder.encode(frame, { keyFrame });
						} finally {
							frame.close();
						}
						submittedCount++;
						report(encoder, submittedCount, queueLimit);
						// 保留与单 Worker 相同的定期 flush，
						// 避免部分硬件编码器积压重排序帧，
						// 导致最后一次 flush 卡住。
						if (submittedCount % 240 === 0) {
							await encoder.flush();
						}
						if (firstEncoderError) throw firstEncoderError;
					} catch (e) {
						self.postMessage({ type: 'error', error: e.message });
					}
				}

				else if (type === 'finish') {
					try {
						await encoder.flush();
						encoder.close();
						flushPackets();
						self.postMessage({ type: 'done' });
					} catch (e) {
						self.postMessage({ type: 'error', error: e.message });
					}
				}
			};
		`;

		const blob = new Blob([workerCode], { type: 'application/javascript' });
		return new Worker(URL.createObjectURL(blob));
	}

	/**
	 * 检查浏览器是否支持 Worker 编码所需的接口。
	 */
	function supportsWorkerEncoding() {
		return typeof Worker !== 'undefined' &&
			   typeof VideoEncoder !== 'undefined' &&
			   typeof VideoFrame !== 'undefined';
	}

	/**
	 * 动态加载 mp4-muxer，失败时依次尝试备用 CDN。
	 */
	async function loadMp4Muxer(signal) {
		if (window.Mp4Muxer) {
			return window.Mp4Muxer;
		}

		for (const cdnUrl of MP4_MUXER_CDNS) {
			if (signal?.aborted) throw new Error('Export cancelled');
			try {
				await new Promise((resolve, reject) => {
					const script = document.createElement('script');
					script.src = cdnUrl;
					script.onload = () => {
						if (window.Mp4Muxer) {
							resolve();
						} else {
							reject(new Error('Mp4Muxer not found'));
						}
					};
					script.onerror = () => reject(new Error('Failed to load'));
					document.head.appendChild(script);
				});
				return window.Mp4Muxer;
			} catch (e) {
				continue;
			}
		}

		throw new Error('无法加载 mp4-muxer 库，请检查网络连接');
	}

	/**
	 * 检查是否有可用于导出的 AAC 编码接口。
	 * WebCodecs AudioEncoder 直接编码 AAC，再封装入视频；
	 * 不依赖 SharedArrayBuffer 或旧的 FFmpeg.wasm 合并流程。
	 */
	function audioEncoderSupported() {
		return typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined' &&
			typeof AudioBuffer !== 'undefined' && typeof (window.AudioContext || window.webkitAudioContext) === 'function';
	}

	function trimExportHitLeadingSilence(audioCtx, buf) {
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

	/**
	 * 加载导出所需的打击音效缓冲。
	 */
	async function loadHitSoundBuffers(assetsPath, signal) {
		const sounds = ['hit', 'drag'], formats = ['wav', 'ogg'];
		const buffers = {};
		const tempCtx = new (window.AudioContext || window.webkitAudioContext)();
		try {
			// 不同音效可以并行加载；每种音效仍保持
			// 先 WAV、再 OGG、再内嵌 Base64 的回退顺序。
			await Promise.all(sounds.map(async (sound, index) => {
				if (assetsPath) {
					for (const format of formats) {
						if (signal?.aborted) throw new Error('Export cancelled');
						try {
							const response = await fetch(assetsPath + '/audio/' + sound + '.' + format, { signal });
							if (!response.ok) continue;
							const decoded = await tempCtx.decodeAudioData(await response.arrayBuffer());
							buffers[index] = trimExportHitLeadingSilence(tempCtx, decoded);
							break;
						} catch (error) {
							if (signal?.aborted) throw new Error('Export cancelled');
						}
					}
				}
				if (!buffers[index]) {
					const dataUri = typeof window !== 'undefined' ? window.RIZPLAYER_SFX?.[sound] : null;
					if (typeof dataUri === 'string' && dataUri.length > 16) {
						try {
							const clean = dataUri.includes(',') ? dataUri.slice(dataUri.indexOf(',') + 1) : dataUri;
							const bin = atob(clean);
							const bytes = new Uint8Array(bin.length);
							for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
							const decoded = await tempCtx.decodeAudioData(bytes.buffer);
							buffers[index] = trimExportHitLeadingSilence(tempCtx, decoded);
						} catch (_) {}
					}
				}
			}));
		} finally {
			try { tempCtx.close()?.catch(() => {}); } catch (_) {}
		}
		return buffers;
	}

	/**
	 * 从指定秒数起，将源音频采样叠加到混音缓冲。
 * 采样率不同时做线性重采样，再逐样本混音，
 * 避免为大量打击音符逐个创建 Web Audio 节点，
 * 减少长谱面的音效准备开销。
	 */
	function addBufferSamples(target, targetRate, srcBuffer, startTimeSec, gain, sampleOffset = 0, endSample = target.length) {
		const srcRate = srcBuffer.sampleRate;
		const ratio = srcRate / targetRate; // 每个目标采样对应的源采样步长。
		const start = Math.floor(startTimeSec * targetRate) + sampleOffset;
		if (start >= endSample) return;

		const len = srcBuffer.length;
		const srcCh = [];
		for (let c = 0; c < srcBuffer.numberOfChannels; c++) {
			srcCh.push(srcBuffer.getChannelData(c));
		}
		const tl = target.getChannelData(0);
		const tr = target.numberOfChannels > 1 ? target.getChannelData(1) : null;
		const iStart = start < 0 ? -start : 0;
		const total = Math.min(target.length - start, endSample - start, Math.floor(len / ratio));
		if (iStart >= total) return;

		for (let i = iStart; i < total; i++) {
			const spos = i * ratio;
			const i0 = Math.floor(spos);
			const i1 = Math.min(i0 + 1, len - 1);
			const fr = spos - i0;
			if (srcCh.length >= 2) {
				const l = (srcCh[0][i0] * (1 - fr) + srcCh[0][i1] * fr) * gain;
				const r = (srcCh[1][i0] * (1 - fr) + srcCh[1][i1] * fr) * gain;
				tl[start + i] += l;
				if (tr) tr[start + i] += r;
			} else {
				const v = (srcCh[0][i0] * (1 - fr) + srcCh[0][i1] * fr) * gain;
				tl[start + i] += v;
				if (tr) tr[start + i] += v;
			}
		}
	}

	/**
	 * 检查 WebCodecs 支持情况。
	 */
	function checkWebCodecsSupport() {
		if (typeof VideoEncoder === 'undefined') {
			return { supported: false, reason: '您的浏览器不支持 WebCodecs API。请使用最新版 Chrome/Edge 浏览器。' };
		}
		return { supported: true };
	}

	// Steam PC Chart.get_ChartDelay (VA 0x1803D0350)：仅读取 chartDelayMs / 1000；APK 2.8.0 忽略旧版 chart.offset。
	function getChartDelaySeconds(chart) {
		const ms = chart?.chartDelayMs;
		if (ms === undefined || ms === null || ms === '') return 0;
		const value = Number(ms);
		return Number.isFinite(value) ? value / 1000 : 0;
	}

	// 将 tick 转成秒，规则与 player.js / 官方 ProgressControl.ChartTimeToRealTime 完全一致。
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

	/**
	 * RizPlayer 导出器。
	 */
	class RizPlayerExporter {
		static supportsCustomAspectRatio = true;

		constructor(player) {
			this.player = player;
			this.isExporting = false;
			this.abortController = null;
			this.currentWorker = null; // 记录当前 Worker，方便清理。

		// 导出设置独立于预览设置，打开时读取当前播放器状态作为默认值。
		this.resolution = '1080p';
		this.artistName = '';
		this.includeWatchTransitions = true;
		this.applyPreviewDefaults();
		this.videoCodec = 'avc';
		this.encodePreference = 'speed'; // 速度档为 0.75 倍码率；画质档保留全码率。两档均不以 realtime 丢帧。
		this.exportMethod = 'standard'; // standard 为标准导出，streaming 为流式导出。
		this.useHardwareRender = readExportHwAccelPref();
		this._exportGlCanvas = null;
		this._activeExportFrameSource = null;

			// 时间范围（未设置时导出全曲）。
			this.startTime = 0;
			this.endTime = null;

			// 为混音记录打击音时间。
			this.hitSoundEvents = [];
		}

		applyPreviewDefaults(options) {
			const player = this.player;
			const label = options?.customRatio;
			const previewCustom = typeof label === 'string' && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(label)
				? label.split(':') : null;
			this.customExport = previewCustom || (player.ratio === '3:4' ? ['3', '4']
				: player.ratio === 'pc' || (player.ratio === 'auto' && player.pcMode) ? ['16', '9'] : ['9', '16']);
			this._legacyCustomExport = previewCustom && !this.supportsIndependentCustomRatio() &&
				typeof options.getCustomFrame === 'function' ? options.getCustomFrame : null;
			this.exportRatio = previewCustom && (this.supportsIndependentCustomRatio() || this._legacyCustomExport) ? 'custom'
				: FIXED_EXPORT_RATIOS.has(player.ratio) ? player.ratio
				: player.ratio === 'auto' && player.pcMode ? 'pc' : '9:16';
			// 自动预览帧率是设备侧上限，不用它提高导出的编码负担。
			this.fps = EXPORT_FRAME_RATES.includes(player.previewFpsCap) ? player.previewFpsCap : 60;
			this.noteSpeed = Number.isFinite(player.speed) && player.speed >= 1 && player.speed <= 10 ? player.speed : 6.5;
			this.sfxVolume = Number.isFinite(player.hitVolume)
				? Math.round(Math.min(1, Math.max(0, player.hitVolume)) * 100) / 100 : 1;
			this.includeAudio = audioEncoderSupported();
			this.includeTopProgress = typeof player.createExportSongProgressPainter === 'function' &&
				player._songProgressEnabled === true;
		}

		supportsHardwareRender() {
			return typeof this.player?.initExportWebGL === 'function' &&
				typeof this.player?.canHardwareExport === 'function' &&
				this.player.canHardwareExport();
		}

		syncExportHwAccelUI(dialog) {
			const hwInput = dialog?.querySelector('.rizplayer-export-hw-accel');
			const hwNote = dialog?.querySelector('.rizplayer-export-hw-note');
			const hwNoteText = dialog?.querySelector('.rizplayer-export-hw-note-text');
			if (!hwInput || !hwNote || !hwNoteText) return;
			const supported = this.supportsHardwareRender();
			hwInput.disabled = !supported;
			hwInput.checked = supported && this.useHardwareRender;
			hwNote.hidden = false;
			hwNoteText.textContent = !supported
				? '当前浏览器环境未开启 GPU 硬件加速，本次将自动使用传统 2D 软件光栅导出。'
				: hwInput.checked
					? '已开启原版 APK 同源 WebGL2 硬件加速渲染（速度更快、更贴近 APK 原生管线），与传统 2D 软件导出相比会有肉眼不可见的细微像素差异。'
					: '未开启硬件加速：将使用传统 Canvas 2D 软件光栅逐帧导出（曲线密集段耗时较长，勾选上方选项可启用 GPU 加速，两者会有肉眼不可见的细微像素差异）。';
		}

		supportsIndependentCustomRatio() {
			return typeof this.player.getCustomExportFrame === 'function' &&
				this.player.getCustomExportFrame.length >= 2;
		}

		/**
		 * 按导出比例和画质预设计算尺寸。
		 */
		getExportDimensions() {
			if (this.exportRatio === 'custom') {
				const frame = this.supportsIndependentCustomRatio()
					? this.player.getCustomExportFrame(this.resolution, this.customExport[0], this.customExport[1])
					: this._legacyCustomExport?.(this.resolution);
				if (frame?.error) throw new Error(frame.error);
				const { width, height, exactAspect } = frame || {};
				if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 ||
					height < 2 || width % 2 || height % 2 || width > MAX_CUSTOM_EXPORT_AXIS ||
					height > MAX_CUSTOM_EXPORT_AXIS || width * height > MAX_CUSTOM_EXPORT_PIXELS ||
					width / height < .249 || width / height > 4.001) {
					throw new Error('自定义导出尺寸超出支持范围，请降低分辨率或更换比例。');
				}
				return { width, height, exactAspect };
			}
			const preset = QUALITY_PRESETS[this.resolution];
			let width, height;

			if (this.exportRatio === 'pc') {
				// PC 模式为 16:9 横屏，沿用竖屏预设的高度作为横屏宽度。
				width = preset.height;
				height = Math.round(width * 9 / 16);
			} else {
				const parts = this.exportRatio.split(':').map(Number);
				const aspectRatio = parts[0] / parts[1];

				if (aspectRatio < 1) {
					height = preset.height;
					width = Math.round(height * aspectRatio);
				} else {
					width = preset.width;
					height = Math.round(width / aspectRatio);
				}
			}

			// 保证宽高为偶数，符合 H.264 编码要求。
			width = Math.round(width / 2) * 2;
			height = Math.round(height / 2) * 2;

			return { width, height };
		}

		/**
		 * 显示导出对话框。
		 */
		showExportDialog(options) {
			if (this.isExporting || this._pickingExportFile) return;
			const support = checkWebCodecsSupport();
			if (!support.supported) {
				alert(support.reason);
				return;
			}

			if (this._exportDialog?.classList.contains('visible')) return;
			this.applyPreviewDefaults(options);
			const dialog = this._exportDialog ?? (this._exportDialog = this.createExportDialog());
			if (!dialog.isConnected) this.player.container.appendChild(dialog);
			this.resetExportDialog();
			this.syncExportSettings(dialog);
			this.updateExportInfo(dialog);
			this.syncExportVisualOptions(dialog);

			this._exportDialogOpener = document.activeElement;
			dialog.querySelector('.rizplayer-export-body').scrollTop = 0;
			if (typeof dialog.showModal === 'function') {
				// 由顶层对话框盖住 Wiki 的固定导航，不受播放器祖先裁切。
				dialog.showModal();
			} else {
				this.placeLegacyExportDialog(dialog);
			}
			dialog.classList.add('visible');
			this.prefillExportArtist(dialog);
			this.bindExportDialogViewport(dialog);
			dialog.querySelector('.rizplayer-export-close').focus({ preventScroll: true });
		}

		prefillExportArtist(dialog) {
			const input = dialog.querySelector('.rizplayer-export-artist');
			const ticket = this._exportArtistPrefill = {};
			input.value = this.artistName = '';
			const apply = value => {
				if (this._exportArtistPrefill !== ticket || this.isExporting || this._pickingExportFile ||
					this._exportCompletion || input.value || typeof value !== 'string') return;
				input.value = this.artistName = value.trim();
			};
			const value = this.player.getExportSongArtist?.() ?? this.player.getWatchMetadata?.()?.artist;
			if (typeof value?.then === 'function') value.then(apply, () => {});
			else apply(value);
		}

		placeLegacyExportDialog(dialog) {
			const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
			const parent = fullscreen?.contains(this.player.container) ? fullscreen : document.body;
			if (dialog.parentElement !== parent) parent.appendChild(dialog);
		}

		bindExportDialogViewport(dialog) {
			this._unbindExportDialogViewport?.();
			const viewport = window.visualViewport;
			const body = dialog.querySelector('.rizplayer-export-body');
			let frame = null;
			let lastHeight = 0;
			const update = () => {
				frame = null;
				if (!dialog.isConnected) {
					this._unbindExportDialogViewport?.();
					return;
				}
				if (typeof dialog.showModal !== 'function') this.placeLegacyExportDialog(dialog);
				if (!viewport || !(viewport.width > 0 && viewport.height > 0)) return;
				const zoomed = viewport.scale > 1.01;
				const keyboardOpen = !zoomed && window.innerHeight > 0 && viewport.height < window.innerHeight - 40;
				if (zoomed) {
					dialog.style.setProperty('--riz-export-viewport-top', viewport.offsetTop + 'px');
					dialog.style.setProperty('--riz-export-viewport-left', viewport.offsetLeft + 'px');
					dialog.style.setProperty('--riz-export-viewport-width', viewport.width + 'px');
					dialog.style.setProperty('--riz-export-viewport-height', viewport.height + 'px');
				} else {
					dialog.style.setProperty('--riz-export-viewport-top', '0px');
					dialog.style.setProperty('--riz-export-viewport-left', '0px');
					dialog.style.setProperty('--riz-export-viewport-width', '100%');
					if (keyboardOpen) dialog.style.setProperty('--riz-export-viewport-height', viewport.height + 'px');
					else dialog.style.removeProperty('--riz-export-viewport-height');
				}
				const focused = document.activeElement;
				if (lastHeight && lastHeight > viewport.height && body.contains(focused) && focused.matches('input[type="text"]')) {
					const inputBox = focused.getBoundingClientRect();
					const bodyBox = body.getBoundingClientRect();
					if (inputBox.bottom > bodyBox.bottom - 8) body.scrollTop += inputBox.bottom - bodyBox.bottom + 8;
					else if (inputBox.top < bodyBox.top + 8) body.scrollTop += inputBox.top - bodyBox.top - 8;
				}
				lastHeight = viewport.height;
			};
			const queue = () => {
				if (frame === null) frame = requestAnimationFrame(update);
			};
			const onKeyDown = event => {
				if (event.key !== 'Escape' || event.isComposing || !dialog.contains(event.target)) return;
				// 先关导出窗口，不把 Esc 交给网页全屏的捕获快捷键。
				event.preventDefault();
				event.stopPropagation();
				if (this.isExporting) this.abortExport();
				else this.hideExportDialog();
			};
			window.addEventListener('resize', queue);
			window.addEventListener('keydown', onKeyDown, true);
			viewport?.addEventListener('resize', queue);
			viewport?.addEventListener('scroll', queue);
			document.addEventListener('fullscreenchange', queue);
			document.addEventListener('webkitfullscreenchange', queue);
			this._unbindExportDialogViewport = () => {
				if (frame !== null) cancelAnimationFrame(frame);
				window.removeEventListener('resize', queue);
				window.removeEventListener('keydown', onKeyDown, true);
				viewport?.removeEventListener('resize', queue);
				viewport?.removeEventListener('scroll', queue);
				document.removeEventListener('fullscreenchange', queue);
				document.removeEventListener('webkitfullscreenchange', queue);
				this._unbindExportDialogViewport = null;
			};
			update();
		}

		getPreviewVisualOptions() {
			return {
				mirror: this.player.watchOption?.('mirror') === true,
				songInfo: typeof this.player.watchOption !== 'function' || this.player.watchOption('hud'),
				brightness: this.normalizeExportBrightness(100 * (this.player._gestureBrightness ?? 1))
			};
		}

		normalizeExportBrightness(value) {
			const percent = Number(value);
			return Number.isFinite(percent) ? Math.round(Math.max(30, Math.min(100, percent))) : 100;
		}

		syncExportVisualOptions(dialog) {
			dialog.querySelector('.rizplayer-export-visual').hidden = typeof this.player.renderExportChart !== 'function';
			const initial = this.getPreviewVisualOptions();
			dialog.querySelector('.rizplayer-export-mirror').checked = initial.mirror;
			dialog.querySelector('.rizplayer-export-song-info').checked = initial.songInfo;
			dialog.querySelector('.rizplayer-export-brightness').value = initial.brightness;
			this.updateExportBrightnessText(dialog);
		}

		updateExportBrightnessText(dialog) {
			const input = dialog.querySelector('.rizplayer-export-brightness');
			const value = input.value + '%';
			input.setAttribute('aria-valuetext', value);
			dialog.querySelector('.rizplayer-export-brightness-val').textContent = value;
		}

		getExportVisualOptions(dialog) {
			const initial = this.getPreviewVisualOptions();
			return {
				mirror: dialog?.querySelector('.rizplayer-export-mirror')?.checked ?? initial.mirror,
				songInfo: dialog?.querySelector('.rizplayer-export-song-info')?.checked ?? initial.songInfo,
				brightness: this.normalizeExportBrightness(
					dialog?.querySelector('.rizplayer-export-brightness')?.value ?? initial.brightness
				)
			};
		}

		syncExportSettings(dialog) {
			const lookup = selector => dialog.querySelector(selector);
			const badge = lookup('.rizplayer-export-chart-badge');
			if (badge) {
				const diffLabel = typeof this.player.getEffectiveDiffDisplay === 'function'
					? this.player.getEffectiveDiffDisplay()
					: (this.player.normalDiffs?.[this.player.currentDiffIndex] || '');
				badge.textContent = diffLabel;
				badge.hidden = !diffLabel;
				const isVar = Boolean(this.player.anomalyOn && this.player.hasAnomaly);
				badge.classList.toggle('is-variant', isVar && this.player.declaredVariant !== 'cn');
				badge.classList.toggle('is-variant-cn', isVar && this.player.declaredVariant === 'cn');
			}
			const ratioSelect = lookup('.rizplayer-export-ratio');
			const customOption = ratioSelect.querySelector('option[value="custom"]');
			const independent = this.supportsIndependentCustomRatio();
			customOption.disabled = !independent && !this._legacyCustomExport;
			customOption.textContent = this._legacyCustomExport
				? '自定义 (' + this.customExport.join(':') + ')' : '自定义';
			ratioSelect.value = this.exportRatio;
			lookup('.rizplayer-export-custom-width').value = this.customExport[0];
			lookup('.rizplayer-export-custom-height').value = this.customExport[1];
			this.syncExportCustomVisibility(dialog);

			lookup('.rizplayer-export-fps').value = String(this.fps);
			const speed = lookup('.rizplayer-export-speed');
			// 精确保留模板流速；用户拖动滑块或按方向键时再按 0.1 调整。
			speed.value = String(this.noteSpeed);
			lookup('.rizplayer-export-speed-val').textContent = this.noteSpeed;
			const volume = String(Math.round(this.sfxVolume * 100));
			lookup('.rizplayer-export-sfx').value = volume;
			lookup('.rizplayer-export-sfx-val').textContent = volume + '%';
			const audio = lookup('.rizplayer-export-audio');
			audio.disabled = !this.includeAudio;
			audio.checked = this.includeAudio;
			lookup('.rizplayer-export-audio-label').textContent = this.includeAudio ? '包含音频' : '音频不可用';
			lookup('.rizplayer-sfx-row').style.display = this.includeAudio ? 'flex' : 'none';
			lookup('.rizplayer-export-top-progress').checked = this.includeTopProgress;
			this.syncExportHwAccelUI(dialog);
			const transitions = lookup('.rizplayer-export-watch-transitions');
			if (transitions) {
				transitions.disabled = !this.supportsExportWatchTransitions();
				transitions.checked = this.includeWatchTransitions && !transitions.disabled;
			}
		}

		syncExportCustomVisibility(dialog) {
			dialog.querySelector('.rizplayer-export-custom').style.display =
				this.exportRatio === 'custom' && this.supportsIndependentCustomRatio() ? 'flex' : 'none';
		}

		/**
		 * 隐藏导出对话框。
		 */
		hideExportDialog() {
			const dialog = this._exportDialog;
			if (!dialog?.classList.contains('visible')) return;
			this._unbindExportDialogViewport?.();
			this._exportArtistPrefill = null;
			this.clearExportCompletion(dialog);
			dialog.classList.remove('visible');
			if (dialog.open) dialog.close();
			if (typeof dialog.showModal !== 'function') this.player.container.appendChild(dialog);
			const opener = this._exportDialogOpener;
			this._exportDialogOpener = null;
			if (opener?.isConnected) opener.focus({ preventScroll: true });
		}

		getExportFileDiffSuffix() {
			const diffStr = this.player.normalDiffs?.[this.player.currentDiffIndex] || '';
			const parsed = typeof this.player.parseDiff === 'function' ? this.player.parseDiff(diffStr) : { variant: null, base: diffStr };
			const effVariant = parsed.variant || (this.player.anomalyOn && this.player.declaredVariant ? this.player.declaredVariant : null);
			return effVariant ? `_${effVariant}_${parsed.base || 'IN'}` : '';
		}

		/**
		 * 创建导出对话框。
		 */
		createExportDialog() {
			const native = document.createElement('dialog');
			const dialog = typeof native.showModal === 'function' ? native : document.createElement('div');
			dialog.className = 'rizplayer-export-dialog';
			dialog.setAttribute('role', 'dialog');
			dialog.setAttribute('aria-modal', 'true');
			dialog.setAttribute('aria-label', '导出视频');

			const duration = this.player.audioDuration || 180;

			dialog.innerHTML = `
				<div class="rizplayer-export-content">
					<div class="rizplayer-export-header">
						<div class="rizplayer-export-header-title">
							<span>导出视频</span>
							<span class="rizplayer-export-chart-badge" hidden></span>
						</div>
						<button class="rizplayer-export-close" aria-label="关闭导出窗口" autofocus>&times;</button>
					</div>
					<div class="rizplayer-export-body">
						<section class="rizplayer-export-completion" hidden>
							<h3 class="rizplayer-export-completion-title" tabindex="-1">导出完成</h3>
							<p class="rizplayer-export-completion-name"></p>
							<p class="rizplayer-export-completion-tip" role="status"></p>
							<p class="rizplayer-export-completion-tip rizplayer-export-avc-level-warning" hidden></p>
							<video class="rizplayer-export-completion-video" aria-label="导出视频预览" controls playsinline preload="auto" hidden></video>
						</section>
						<div class="rizplayer-export-settings">
						<div class="rizplayer-export-section">
							<div class="rizplayer-export-section-title">视频设置</div>
							<div class="rizplayer-export-grid">
								<div class="rizplayer-export-field">
									<label>分辨率</label>
									<select class="rizplayer-export-resolution">
										<option value="1080p" selected>1080p</option>
										<option value="1440p">2K</option>
										<option value="2160p">4K</option>
									</select>
								</div>
								<div class="rizplayer-export-field">
									<label>帧率</label>
									<select class="rizplayer-export-fps">
										<option value="30">30 FPS</option>
										<option value="60">60 FPS</option>
										<option value="90">90 FPS</option>
										<option value="120">120 FPS</option>
										<option value="144">144 FPS</option>
										<option value="165">165 FPS</option>
										<option value="240">240 FPS</option>
									</select>
								</div>
								<div class="rizplayer-export-field">
									<label>画面比例</label>
									<select class="rizplayer-export-ratio">
										<option value="9:16" ${this.exportRatio === '9:16' ? 'selected' : ''}>9:16</option>
										<option value="3:4" ${this.exportRatio === '3:4' ? 'selected' : ''}>3:4</option>
										<option value="pc" ${this.exportRatio === 'pc' ? 'selected' : ''}>PC (16:9)</option>
										<option value="custom">自定义</option>
									</select>
								</div>
								<div class="rizplayer-export-field">
									<label>流速</label>
									<div class="rizplayer-export-speed-wrap">
										<input type="range" class="rizplayer-export-speed" min="1" max="10" step="0.1">
										<span class="rizplayer-export-speed-val"></span>
									</div>
								</div>
							</div>
							<div class="rizplayer-export-row">
								<label>视频编码</label>
								<select class="rizplayer-export-video-codec" aria-label="视频编码">
									<option value="avc">H.264 MP4（兼容优先）</option>
									<option value="vp9">VP9 MP4（高帧率，兼容性较低）</option>
								</select>
							</div>
							<div class="rizplayer-export-vp9-compat" hidden>
								<p class="rizplayer-export-vp9-compat-note" role="status">高分辨率或高帧率的 VP9 在部分设备上回放会卡，即使文件帧率正常。</p>
								<button type="button" class="rizplayer-btn rizplayer-export-vp9-compat-apply">改用 1080p 档／最高 60 FPS</button>
							</div>
							<div class="rizplayer-export-row rizplayer-export-custom" style="display:none">
								<label>自定义宽高比</label>
								<div style="display:flex;align-items:center;gap:.35em">
									<input type="text" class="rizplayer-export-custom-width" aria-label="比例宽度" inputmode="decimal" maxlength="8" size="4" style="width:4.5em;min-width:0">
									<span aria-hidden="true">:</span>
									<input type="text" class="rizplayer-export-custom-height" aria-label="比例高度" inputmode="decimal" maxlength="8" size="4" style="width:4.5em;min-width:0">
								</div>
							</div>
							<div class="rizplayer-export-ratio-status" role="status" style="display:none"></div>
						</div>
						<div class="rizplayer-export-section">
							<div class="rizplayer-export-section-title">导出选项</div>
							<div class="rizplayer-export-row">
								<label>编码档位</label>
								<select class="rizplayer-export-encode-pref">
									<option value="speed" selected>速度优先</option>
									<option value="quality">画质优先</option>
								</select>
							</div>
							<div class="rizplayer-export-row">
								<label>导出方式</label>
								<select class="rizplayer-export-method">
									<option value="standard" selected>标准</option>
									<option value="streaming">流式 (大文件)</option>
								</select>
							</div>
							<div class="rizplayer-export-row">
								<label class="rizplayer-export-checkbox">
									<input type="checkbox" class="rizplayer-export-hw-accel">
									<span>硬件加速渲染 (WebGL2)</span>
								</label>
							</div>
							<div class="rizplayer-export-vp9-compat rizplayer-export-hw-note">
								<p class="rizplayer-export-vp9-compat-note rizplayer-export-hw-note-text" role="status"></p>
							</div>
							<div class="rizplayer-export-row">
								<label>艺术家</label>
								<input type="text" class="rizplayer-export-artist" placeholder="可选">
							</div>
						</div>
						<div class="rizplayer-export-section">
							<div class="rizplayer-export-section-title">时段与音频</div>
							<div class="rizplayer-export-row">
								<label class="rizplayer-export-checkbox">
									<input type="checkbox" class="rizplayer-export-full" checked>
									<span>导出完整视频</span>
								</label>
							</div>
							<div class="rizplayer-export-row rizplayer-time-range" style="display: none;">
								<div class="rizplayer-time-inputs">
									<input type="text" class="rizplayer-export-start-time" placeholder="0:00" value="0:00">
									<span>-</span>
									<input type="text" class="rizplayer-export-end-time" placeholder="${this.formatTime(duration)}" value="${this.formatTime(duration)}">
								</div>
							</div>
							<div class="rizplayer-export-row">
								<label class="rizplayer-export-checkbox">
									<input type="checkbox" class="rizplayer-export-audio">
									<span class="rizplayer-export-audio-label"></span>
								</label>
							</div>
							<div class="rizplayer-export-row rizplayer-sfx-row">
								<label>音效音量</label>
								<div class="rizplayer-export-sfx-wrap">
									<input type="range" class="rizplayer-export-sfx" min="0" max="100" step="1">
									<span class="rizplayer-export-sfx-val"></span>
								</div>
							</div>
						</div>
						<div class="rizplayer-export-section">
							<div class="rizplayer-export-section-title">画面效果</div>
							<div class="rizplayer-export-row">
								<label class="rizplayer-export-checkbox">
									<input type="checkbox" class="rizplayer-export-top-progress" ${typeof this.player.createExportSongProgressPainter === 'function' ? '' : 'disabled'}>
									<span>录入顶部进度条</span>
								</label>
							</div>
							<div class="rizplayer-export-row">
								<label class="rizplayer-export-checkbox" title="仅在区间包含原曲开头或结尾时，录入对应动画">
									<input type="checkbox" class="rizplayer-export-watch-transitions" checked>
									<span>录入片头片尾</span>
								</label>
							</div>
							<div class="rizplayer-export-visual">
								<div class="rizplayer-export-row">
									<label class="rizplayer-export-checkbox">
										<input type="checkbox" class="rizplayer-export-mirror">
										<span>水平翻转谱面</span>
									</label>
								</div>
								<div class="rizplayer-export-row">
									<label class="rizplayer-export-checkbox">
										<input type="checkbox" class="rizplayer-export-song-info">
										<span>底部曲目信息</span>
									</label>
								</div>
								<div class="rizplayer-export-row">
									<label>谱面亮度</label>
									<div class="rizplayer-export-speed-wrap">
										<input type="range" class="rizplayer-export-brightness" aria-label="导出谱面亮度" min="30" max="100" step="1" value="100">
										<span class="rizplayer-export-brightness-val" style="min-width:3.1em;text-align:right">100%</span>
									</div>
								</div>
							</div>
						</div>
						<div class="rizplayer-export-info">
							<span class="export-size"></span>
							<span class="export-bitrate"></span>
							<span class="export-duration">${this.formatTime(duration)}</span>
						</div>
						</div>
					</div>
					<div class="rizplayer-export-progress" style="display: none;">
						<div class="rizplayer-export-progress-bar">
							<div class="rizplayer-export-progress-fill"></div>
						</div>
						<div class="rizplayer-export-progress-text">准备中...</div>
					</div>
					<div class="rizplayer-export-footer">
						<button class="rizplayer-btn rizplayer-export-cancel">取消</button>
						<button type="button" class="rizplayer-btn rizplayer-export-start">开始导出</button>
						<button type="button" class="rizplayer-btn rizplayer-export-open" hidden>打开视频</button>
					</div>
				</div>
			`;

			// 绑定事件。
			const dismiss = () => {
				if (this.isExporting) this.abortExport();
				else this.hideExportDialog();
			};
			dialog.addEventListener('cancel', event => {
				event.preventDefault();
				dismiss();
			});
			dialog.addEventListener('keydown', event => {
				// 在导出表单中输入、滚动时不要触发播放器快捷键。
				event.stopPropagation();
			});
			dialog.querySelector('.rizplayer-export-close').addEventListener('click', dismiss);
			dialog.querySelector('.rizplayer-export-cancel').addEventListener('click', () => {
				if (this.isExporting) {
					this.abortExport();
				} else {
					this.hideExportDialog();
				}
			});
			dialog.querySelector('.rizplayer-export-start').addEventListener('click', () => this.startExport());
			dialog.querySelector('.rizplayer-export-watch-transitions').addEventListener('change', (event) => {
				this.includeWatchTransitions = event.target.checked;
				this.updateExportInfo(dialog);
			});
			dialog.querySelector('.rizplayer-export-hw-accel').addEventListener('change', (event) => {
				this.useHardwareRender = event.target.checked;
				writeExportHwAccelPref(this.useHardwareRender);
				this.syncExportHwAccelUI(dialog);
			});
			dialog.querySelector('.rizplayer-export-open').addEventListener('click', () => this.openExportedVideo());
			const preview = dialog.querySelector('.rizplayer-export-completion-video');
			const revealPreview = () => {
				if (!this.isCurrentExportPreview(preview) || preview.readyState < 2 || preview.error) return;
				this.cancelExportPreviewTimer();
				preview.hidden = false;
				dialog.querySelector('.rizplayer-export-open').disabled = false;
				dialog.querySelector('.rizplayer-export-completion-tip').textContent = '正在预览已保存的视频。';
			};
			preview.addEventListener('loadeddata', revealPreview);
			preview.addEventListener('canplay', revealPreview);
			preview.addEventListener('error', () => {
				if (!this.isCurrentExportPreview(preview) || !preview.error) return;
				this.showExportPreviewFallback(dialog, preview, '浏览器无法播放这个视频的网页预览。');
			});
			dialog.querySelector('.rizplayer-export-brightness').addEventListener('input', () => this.updateExportBrightnessText(dialog));

			dialog.querySelector('.rizplayer-export-resolution').addEventListener('change', (e) => {
				this.resolution = e.target.value;
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-fps').addEventListener('change', (e) => {
				this.fps = parseInt(e.target.value);
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-ratio').addEventListener('change', (e) => {
				const ratio = e.target.value;
				if (FIXED_EXPORT_RATIOS.has(ratio) ||
					ratio === 'custom' && (this.supportsIndependentCustomRatio() || this._legacyCustomExport)) {
					this.exportRatio = ratio;
					this.syncExportCustomVisibility(dialog);
					this.updateExportInfo(dialog);
				}
			});
			for (const [index, side] of ['width', 'height'].entries()) {
				dialog.querySelector('.rizplayer-export-custom-' + side).addEventListener('input', e => {
					this.customExport[index] = e.target.value;
					this.updateExportInfo(dialog);
				});
			}

			const speedSlider = dialog.querySelector('.rizplayer-export-speed');
			const speedVal = dialog.querySelector('.rizplayer-export-speed-val');
			speedSlider.addEventListener('input', (e) => {
				this.noteSpeed = parseFloat(e.target.value);
				speedVal.textContent = this.noteSpeed;
			});

			dialog.querySelector('.rizplayer-export-artist').addEventListener('input', (e) => {
				// 删除默认值也是用户的选择，迟到的曲目信息不能填回去。
				this._exportArtistPrefill = null;
				this.artistName = e.target.value.trim();
			});

			// 切换全曲或选定区间。
			const fullCheckbox = dialog.querySelector('.rizplayer-export-full');
			const timeRangeRow = dialog.querySelector('.rizplayer-time-range');
			fullCheckbox.addEventListener('change', (e) => {
				timeRangeRow.style.display = e.target.checked ? 'none' : 'flex';
				this.updateExportInfo(dialog);
			});

			// 起止时间输入。
			dialog.querySelector('.rizplayer-export-start-time').addEventListener('change', (e) => {
				this.startTime = this.parseTime(e.target.value);
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-end-time').addEventListener('change', (e) => {
				this.endTime = this.parseTime(e.target.value);
				this.updateExportInfo(dialog);
			});

			// 音频复选框。
			const audioCheckbox = dialog.querySelector('.rizplayer-export-audio');
			const sfxRow = dialog.querySelector('.rizplayer-sfx-row');
			audioCheckbox.addEventListener('change', (e) => {
				this.includeAudio = e.target.checked;
				if (sfxRow) sfxRow.style.display = e.target.checked ? 'flex' : 'none';
			});

			// 打击音量滑块。
			const sfxSlider = dialog.querySelector('.rizplayer-export-sfx');
			const sfxVal = dialog.querySelector('.rizplayer-export-sfx-val');
			if (sfxSlider) {
				sfxSlider.addEventListener('input', (e) => {
					this.sfxVolume = parseInt(e.target.value) / 100;
					if (sfxVal) sfxVal.textContent = e.target.value + '%';
				});
			}

		const videoCodecOption = dialog.querySelector('.rizplayer-export-video-codec');
			videoCodecOption.value = this.videoCodec;
			videoCodecOption.addEventListener('change', (e) => {
				this.videoCodec = e.target.value === 'vp9' ? 'vp9' : 'avc';
				this.updateExportInfo(dialog);
			});
			dialog.querySelector('.rizplayer-export-vp9-compat-apply').addEventListener('click', () => {
				if (this.isExporting || this._pickingExportFile ||
					!this.getVp9PlaybackAdvice(this.getValidExportFrame()).offer) return;
				this.resolution = '1080p';
				this.fps = Math.min(this.fps, 60);
				dialog.querySelector('.rizplayer-export-resolution').value = this.resolution;
				const fpsSelect = dialog.querySelector('.rizplayer-export-fps');
				fpsSelect.value = String(this.fps);
				this.updateExportInfo(dialog);
				fpsSelect.focus({ preventScroll: true });
			});

		// 选择速度档或画质档。
		dialog.querySelector('.rizplayer-export-encode-pref').addEventListener('change', (e) => {
			this.encodePreference = e.target.value;
			this.updateExportInfo(dialog);
		});

			// 选择标准或流式导出。
			dialog.querySelector('.rizplayer-export-method').addEventListener('change', (e) => {
				this.exportMethod = e.target.value;
			});

			return dialog;
		}

		/**
		 * 将秒数格式化为 MM:SS。
		 */
		formatTime(seconds) {
			const mins = Math.floor(seconds / 60);
			const secs = Math.floor(seconds % 60);
			return `${mins}:${secs.toString().padStart(2, '0')}`;
		}

		/**
		 * 将 MM:SS 或秒数字符串解析为秒数。
		 */
		parseTime(str) {
			str = str.trim();
			if (str.includes(':')) {
				const parts = str.split(':');
				return parseInt(parts[0]) * 60 + parseFloat(parts[1]);
			}
			return parseFloat(str) || 0;
		}

		/**
		 * 获取导出的起止时间。
		 */
		getExportTimeRange() {
			const dialog = this._exportDialog;
			const fullDuration = this.player.audioDuration || 180;

			if (!dialog) {
				return { start: 0, end: fullDuration };
			}

			const fullCheckbox = dialog.querySelector('.rizplayer-export-full');
			if (fullCheckbox && fullCheckbox.checked) {
				return { start: 0, end: fullDuration };
			}

			const start = Math.max(0, this.startTime);
			const end = Math.min(fullDuration, this.endTime || fullDuration);

			return { start, end: Math.max(start + 1, end) };
		}

		supportsExportWatchTransitions() {
			return typeof this.player.getExportWatchDurations === 'function' &&
				typeof this.player.createExportWatchPainter === 'function' &&
				typeof this.player.renderExportChart === 'function';
		}

		getExportWatchTimeline(start, end, dialog = this._exportDialog) {
			const fps = this.fps, bodyDuration = end - start;
			const supports = this.supportsExportWatchTransitions();
			const enabled = supports && (dialog?.querySelector('.rizplayer-export-watch-transitions')?.checked ?? this.includeWatchTransitions);
			const sourceEnd = this.player.audioDuration;
			const durations = typeof this.player.getExportWatchDurations === 'function' ? this.player.getExportWatchDurations() : null;
			const d = enabled ? durations : null;
			const count = t => Number.isFinite(t) && t > 0 ? Math.ceil(t * fps - 1e-9) : 0;
			const preRoll = Number.isFinite(durations?.preRoll) ? durations.preRoll : 3.0;
			const introReveal = Number.isFinite(durations?.introReveal) ? durations.introReveal : 2.5;
			const introSlide = Number.isFinite(durations?.introSlide) ? durations.introSlide : 2.5;
			// 任意裁剪只在实际包含曲首/曲尾时保留对应的动效与官方 3 秒前滚，不给中段另造开头结尾。
			const headFrames = start <= 1e-7 ? count(d?.intro) : 0;
			const preRollFrames = start <= 1e-7
				? count(headFrames > 0 ? Math.max(0, preRoll - introSlide) : preRoll)
				: 0;
			const tailFrames = Number.isFinite(sourceEnd) && end >= sourceEnd - 1e-7 ? count(d?.outro) : 0;
			let bodyFrames = Math.ceil(bodyDuration * fps), nativeOutro = false;
			// 原版由音频时间与剩余判定共同触发，退场可覆盖 BGM 的最后一段。
			const trigger = tailFrames ? this.player.getExportWatchOutroTiming?.(sourceEnd) : null;
			if (Number.isFinite(trigger?.audioGate) && Number.isFinite(trigger?.notesEnd)) {
				const { audioGate, notesEnd } = trigger;
				let frame = Math.max(0, Math.floor((Math.max(audioGate, notesEnd) - start) * fps));
				const ready = i => start + i / fps > audioGate && start + i / fps >= notesEnd;
				// 乘除法换回秒时，候选可能落在网格边界两侧。
				if (frame > 0 && ready(frame - 1)) frame--;
				for (let i = 0; i < 2 && !ready(frame); i++) frame++;
				if (Number.isSafeInteger(frame) && ready(frame)) {
					bodyFrames = frame;
					nativeOutro = true;
				}
			}
			const totalFrames = headFrames + preRollFrames + bodyFrames + tailFrames;
			const hasWatchOverlay = headFrames > 0 || tailFrames > 0;
			const active = hasWatchOverlay || preRollFrames > 0;
			const intro = Number.isFinite(d?.intro) ? d.intro : 5.0;
			return { start, end, fps, active, hasWatchOverlay, bodyDuration, headFrames, preRollFrames,
				intro, preRoll, introReveal, introSlide, bodyFrames, tailFrames, totalFrames, nativeOutro,
				duration: active ? totalFrames / fps : bodyDuration };
		}

		getValidExportFrame() {
			try { return this.getExportDimensions(); }
			catch (_) { return null; }
		}

		getVp9PlaybackAdvice(frame) {
			const visible = this.videoCodec === 'vp9' && !!frame &&
				(this.resolution !== '1080p' || this.fps > 60 ||
				Math.max(frame.width, frame.height) > 1920 || frame.width * frame.height > 1920 * 1440);
			return { visible, offer: visible && (this.resolution !== '1080p' || this.fps > 60) };
		}

		/** 更新导出尺寸、码率和时长提示。 */
	updateExportInfo(dialog) {
			let frame, message = '';
			try {
				frame = this.getExportDimensions();
				if (frame.exactAspect === false) message = '已取接近此比例的偶数尺寸，以便编码。';
			} catch (error) {
				message = error.message;
			}
			const compatibility = dialog.querySelector('.rizplayer-export-vp9-compat');
			if (compatibility) {
				const { visible, offer } = this.getVp9PlaybackAdvice(frame);
				compatibility.hidden = !visible;
				compatibility.querySelector('.rizplayer-export-vp9-compat-apply').hidden = !offer;
			}
			const status = dialog.querySelector('.rizplayer-export-ratio-status');
			status.textContent = message;
			status.style.display = message ? '' : 'none';
			dialog.querySelector('.rizplayer-export-start').disabled = !frame || this.isExporting;
			dialog.querySelector('.export-size').textContent = frame ? `${frame.width}×${frame.height}` : '—';
			dialog.querySelector('.export-bitrate').textContent = frame
				? `${(this.getEffectiveBitrate(frame.width, frame.height) / 1000000).toFixed(1)} Mbps` : '—';
			const { start, end } = this.getExportTimeRange();
			dialog.querySelector('.export-duration').textContent =
				this.formatTime(this.getExportWatchTimeline(start, end, dialog).duration);
	}

	/**
	 * 获取实际编码码率。“速度”档降低基准码率，
	 * “画质”档保留基准码率。
	 */
	getEffectiveBitrate(width, height) {
		const base = calculateBitrate(width, height, this.fps);
		return this.encodePreference === 'speed' ? Math.round(base * SPEED_BITRATE_FACTOR) : base;
	}

		/**
		 * 更新导出进度提示。
		 */
		updateProgress(progress, text) {
			const dialog = this._exportDialog;
			if (!dialog) return;

			const progressEl = dialog.querySelector('.rizplayer-export-progress');
			const fillEl = dialog.querySelector('.rizplayer-export-progress-fill');
			const textEl = dialog.querySelector('.rizplayer-export-progress-text');

			progressEl.style.display = 'block';
			fillEl.style.width = `${progress}%`;
			textEl.textContent = text;
		}

		/**
		 * 取消当前导出。
		 */
		abortExport() {
			if (!this.isExporting || this.abortController.signal.aborted) return;
			this.abortController.abort();
			this.updateProgress(0, '正在取消...');
			// 终止 Worker 不会收到最后一条消息，因此主动结束等待，
			// 让 finally 能恢复预览画布。
			this._abortWorkerExport?.();
		}

		/**
		 * 开始导出；优先用 Worker 编码，支持时可走流式。
		 */
		async startExport() {
			if (this.isExporting || this._pickingExportFile) return;
			if (!this.player.chart) {
				alert('请先加载谱面');
				return;
			}

			let frame;
			try { frame = this.getExportDimensions(); }
			catch (error) { alert(error.message); return; }

			const dialog = this._exportDialog;
			if (!dialog || this._exportCompletion) return;
			const visualOptions = this.getExportVisualOptions(dialog);
			const hitFxQuality = this.player.hitFxQuality;
			const artistName = dialog.querySelector('.rizplayer-export-artist')?.value?.trim() ?? this.artistName;
			const includeProgress = dialog
				?.querySelector('.rizplayer-export-top-progress')?.checked === true &&
				typeof this.player.createExportSongProgressPainter === 'function';
			const exportRatio = this.exportRatio;
			const videoCodec = this.videoCodec === 'vp9' ? 'vp9' : 'avc';
			const { start: exportStart, end: exportEnd } = this.getExportTimeRange();
			const watchTimeline = this.getExportWatchTimeline(exportStart, exportEnd, dialog);
			const exportDuration = watchTimeline.duration;
			const bitrate = this.getEffectiveBitrate(frame.width, frame.height);
			const plan = planExportWorkload({ ...frame, fps: this.fps, bitrate, duration: exportDuration,
				sourceDuration: this.player.audioDuration, includeAudio: this.includeAudio,
				opfs: typeof navigator.storage?.getDirectory === 'function',
				method: this.exportMethod, memory: navigator.deviceMemory });
			if (plan.blocked) {
				alert('这次导出需要流式写盘，当前浏览器不支持。请换用支持流式导出的浏览器，或缩短导出区间、降低分辨率后再试。');
				return;
			}
			// 先在用户点击的上下文中获取保存文件句柄。
			const diffTag = this.getExportFileDiffSuffix();
			const codecSuffix = videoCodec === 'vp9' ? '_vp9' : '';
			const suggestedName = `${this.player.songName}${diffTag}_${this.resolution}_${this.fps}fps${codecSuffix}.mp4`;
			let saveFileHandle = null;

			if (window.showSaveFilePicker) {
				this._pickingExportFile = true;
				try {
					saveFileHandle = await window.showSaveFilePicker({
						suggestedName: suggestedName,
						types: [{
							description: 'MP4 Video',
							accept: { 'video/mp4': ['.mp4'] }
						}]
					});
				} catch (e) {
					if (e.name === 'AbortError') {
						// 用户取消了保存。
						return;
					}
					// 无法获取句柄时，回退到 Blob 下载。
				} finally {
					this._pickingExportFile = false;
				}
			}

			// 清理上次导出的残留状态。
			if (this.currentWorker) {
				this.currentWorker.terminate();
				this.currentWorker = null;
			}

			this.isExporting = true;
			this._exportAvcLevelWarning = null;
			this.abortController = new AbortController();
			this.saveFileHandle = saveFileHandle; // 供封装结束后的保存流程使用。

			const startBtn = dialog.querySelector('.rizplayer-export-start');
			const cancelBtn = dialog.querySelector('.rizplayer-export-cancel');
			const formState = [...dialog.querySelectorAll('select,input')].map(control => [control, control.disabled]);
			for (const [control] of formState) control.disabled = true;

			startBtn.disabled = true;
			startBtn.textContent = '导出中...';
			cancelBtn.textContent = '取消导出';

			// 暂停正在播放的预览。
			if (this.player.isPlaying && !this.player.isPaused) {
				this.player.togglePause();
			}

			// 保存播放器原状态。
			const originalCanvas = this.player.canvas;
			const originalCtx = this.player.ctx;
			const originalRatio = this.player.ratio;
			const originalSpeed = this.player.speed;
			const originalRealSpeed = this.player.realSpeed;
			const originalPcMode = this.player.pcMode;
			const originalGameCanvas = this.player.gameCanvas;
			const originalGameCtx = this.player.gameCtx;
			const originalMirrored = Boolean(this.player._chartMirrored);

			// 预览尺寸观察和手势不能改动导出画布。
			this.player.exportMode = true;
			this.player._exportPcParticles = this.player._pcParticlesEnabled !== false;
			this.player._exportPreviewLayoutDeferred = false;

			// 应用本次导出设置。
			this.player.ratio = exportRatio;
			this.player.speed = this.noteSpeed;
			this.player.realSpeed = (((this.noteSpeed - 1) / 9) * 7 + 6) / 10;

			// 检查是否支持 Worker 编码。
			const useWorker = videoCodec === 'avc' && supportsWorkerEncoding();

			try {
			this.updateProgress(0, '正在初始化...');
			const vp9Config = videoCodec === 'vp9' ? await createFallbackWaits(this.abortController.signal).run(
				() => pickVp9Config(frame.width, frame.height, bitrate, this.fps)) : null;
			if (this.player.prepareExportHitFx) {
				await this.player.prepareExportHitFx(this.abortController.signal, hitFxQuality, watchTimeline);
			}

			// 读取导出尺寸与时间范围。
			const { width, height } = frame;
			const totalFrames = watchTimeline.totalFrames;

			this.updateProgress(2, '正在准备画布...');

			// 优先使用 OffscreenCanvas。transferToImageBitmap() 将帧转交给
			// 编码 Worker，避免每帧复制整块像素。
			// 原始 RGBA 帧在 1080p 约 8 MB；高分辨率下更大。
			// player.render() 每帧都会完整重绘，移交后清空不会影响下一帧。
			// 不支持时用普通 canvas。
			let exportCanvas;
			if (typeof OffscreenCanvas !== 'undefined') {
				exportCanvas = new OffscreenCanvas(width, height);
			} else {
				exportCanvas = document.createElement('canvas');
				exportCanvas.width = width;
				exportCanvas.height = height;
			}
			const exportCtx = exportCanvas.getContext('2d');
			const useHwGl = dialog.querySelector('.rizplayer-export-hw-accel')?.checked === true && this.supportsHardwareRender();
			this._exportVisualOptions = visualOptions;
			this._exportProgressPainter = includeProgress
				? this.player.createExportSongProgressPainter(exportCtx, width, height, {
					pcMode: exportRatio === 'pc',
					hasIntro: !!(watchTimeline.active && watchTimeline.headFrames > 0)
				}) : null;

				// 暂时换用导出画布和绘图上下文。
				this.player.canvas = exportCanvas;
				this.player.ctx = exportCtx;

				// 按所选比例启用 PC 模式。
				if (exportRatio === 'pc') {
					this.player.pcMode = true;
					// 创建 PC 模式的游戏区画布（Steam 25977441 GameSceneCanvas: 9/14.5 * gmScale）。
					const gmScale = width > 0 && height > 0 ? Math.min(1, (width / height) / (16 / 9)) : 1;
					const gameCanvas = document.createElement('canvas');
					gameCanvas.width = Math.max(1, Math.ceil(height * (9 / 14.5) * gmScale));
					gameCanvas.height = height;
					this.player.gameCanvas = gameCanvas;
					this.player.gameCtx = gameCanvas.getContext('2d');
					this.player.pinGameCanvasAspect?.(gameCanvas, width, height);
				} else {
					this.player.pcMode = false;
				}

				// 设置绘图变换。
				if (this.player.pcMode) {
					// PC 模式下，将变换设在游戏区画布上。
					const gc = this.player.gameCanvas;
					this.player.gameCtx.setTransform(1, 0, 0, 1, 0, 0);
					this.player.gameCtx.translate(gc.width / 2, gc.height / 2 + this.player.getJudgeLineOffset());
				} else {
					exportCtx.setTransform(1, 0, 0, 1, 0, 0);
					exportCtx.translate(width / 2, height / 2 + this.player.getJudgeLineOffset());
				}

				// 启用导出模式，以便记录打击音事件。
				this.player.exportMode = true;
				this.artistName = artistName;
				this.player.exportArtistName = artistName;
				if (visualOptions.songInfo) {
					const signal = this.abortController.signal;
					this.player._exportSongInfoFonts = await this.player.prepareExportSongInfo?.(artistName, signal);
					if (signal.aborted) throw new Error('Export cancelled');
				}
				this.player.hitSoundEvents = [];

				// 按官方 Chart.Mirror 仅翻转谱面 X 坐标，再用导出设置重建渲染对象。
				this.player.setChartMirrored?.(Boolean(visualOptions.mirror));
				this.player.initRenderObjects();
				this._exportGlCanvas = useHwGl ? this.player.initExportWebGL(width, height) : null;
				this._activeExportFrameSource = this._exportGlCanvas || exportCanvas;
				this.seedExportNoteStates(exportStart);

				this._exportWatchTimeline = watchTimeline.active ? watchTimeline : null;
				if (watchTimeline.hasWatchOverlay) {
					this.updateProgress(2, '正在准备片头片尾...');
					const signal = this.abortController.signal;
					this._exportWatchPainter = await createFallbackWaits(signal).run(() =>
						this.player.createExportWatchPainter(exportCtx, width, height, {
							artist: artistName, pcMode: this.player.pcMode,
							fieldWidth: this.player.pcMode && this.player.gameCanvas ? this.player.gameCanvas.width * (height / this.player.gameCanvas.height) : width,
							includeHud: visualOptions.songInfo, hudFonts: this.player._exportSongInfoFonts, signal
						})
					);
					if (typeof this._exportWatchPainter !== 'function') throw new Error('未能准备片头片尾。');
				}

				let resultBuffer;

			if (plan.stream && this.exportMethod !== 'streaming') {
				this.updateProgress(2, '本次使用低内存流式导出，原画质与帧率保持不变。');
			}

			// 提前准备 BGM 与打击音的混音数据，
			// 封装器初始化音轨时需要采样率。
			// 提前加载避免导出末尾再等待音频。
			// 音频直接编码并封装，不再交给 FFmpeg 合并。
			let audioData = null;
			if (this.includeAudio) {
				try {
					this.updateProgress(3, '正在准备音频...');
					audioData = await createFallbackWaits(this.abortController.signal).run(() =>
						this.prepareAudioForStreaming(exportStart, watchTimeline.bodyDuration, this._exportWatchTimeline));
				} catch (e) {
					// 普通混音失败沿用无音轨回退；无进展超时不能把选中的音频静默丢弃。
					if (e.exportTimedOut) throw e;
				}
			}
			if (this.abortController.signal.aborted) throw new Error('Export cancelled');
			const hasAudio = !!audioData;

			const encodeStartTime = Date.now();

			// 按设置与设备条件选择编码路径。
			if (plan.stream) {
				// 流式模式通过 OPFS 逐块写盘。
				const output = await this.encodeStreaming(
					exportCanvas, exportCtx, width, height, bitrate,
					totalFrames, exportStart, exportDuration, audioData, vp9Config
				);
				// 流式路径已完成写入和临时文件清理，不保留 OPFS 文件用于预览。
				this.player.hitSoundEvents = [];
				this.showExportCompletion(output);
				return;
			} else if (useWorker) {
				// 优先用 Worker 编码。根据设备能力和导出帧数，
				// 在单 Worker 或并行分段之间选择。
				// 并行路径不足以发挥作用时会在内部
				// 自动回退到单 Worker。
				this._lastEncodeMode = 'worker';
				try {
					resultBuffer = await this.encodeParallelWorkers(
						exportCanvas, exportCtx, width, height, bitrate,
						totalFrames, exportStart, audioData
					);
				} catch (error) {
					if (!error.cfrUnsafe || this.abortController.signal.aborted) throw error;
					console.warn('[RizPlayer导出] 分段不兼容，重新按单路恒定帧率编码', error);
					this._lastEncodeMode = 'worker (sequential retry)';
					this._abortWorkerExport = null;
					this.updateProgress(4, '正在切换单路恒定帧率编码...');
					this.player.initRenderObjects();
					this.player.hitSoundEvents = [];
					this.seedExportNoteStates(exportStart);
					resultBuffer = await this.encodeWithWorker(
						exportCanvas, exportCtx, width, height, bitrate,
						totalFrames, exportStart, audioData
					);
				}
			} else {
				// 回退到主线程编码。
				resultBuffer = await this.encodeOnMainThread(
					exportCanvas, exportCtx, width, height, bitrate,
					totalFrames, exportStart, audioData, vp9Config
				);
			}

			this.player.hitSoundEvents = [];

			const wallSeconds = (Date.now() - encodeStartTime) / 1000;
			const renderMs = this._lastRenderMs || 0;
			console.log(
				`[RizPlayer导出] ${width}×${height}@${this.fps}fps ` +
				`${this.encodePreference}档/${this._exportGlCanvas ? 'WebGL2硬件渲染' : '2D软件渲染'}/${useWorker ? (this._lastEncodeMode || 'worker') : '主线程'} | ` +
				`${totalFrames}帧 用时 ${wallSeconds.toFixed(1)}s ` +
				`(有效 ${(totalFrames / wallSeconds).toFixed(1)} fps, ` +
				`~${(totalFrames / wallSeconds / this.fps).toFixed(2)}x 实速) | ` +
				`渲染 ${(renderMs / 1000).toFixed(1)}s (${(renderMs / totalFrames).toFixed(2)}ms/帧) | ` +
				`音频: ${hasAudio ? 'AAC 直出' : '无'}`
			);

			if (this.abortController.signal.aborted) throw new Error('Export cancelled');
			// 优先写入预选文件；否则使用 Blob 下载。
			const blob = new Blob([resultBuffer], { type: 'video/mp4' });

				const output = await this.saveExportOutput(blob, suggestedName, this.abortController.signal);
				this.showExportCompletion(output);

			} catch (error) {
				const signal = this.abortController.signal;
				if (error.message !== 'Export cancelled' && !signal.aborted) {
					const hint = await getAvcFailureHint(error, frame.width, frame.height, bitrate, this.fps, signal);
					if (!signal.aborted) alert(`导出失败: ${error.message}${hint}`);
				}
				if (error.message === 'Export cancelled' || signal.aborted) this.hideExportDialog();
				this.resetExportDialog();
			} finally {
				// 无论成功、失败或取消，都恢复原画布、上下文及设置。
				this.player.canvas = originalCanvas;
				this.player.ctx = originalCtx;
				this.player.ratio = originalRatio;
				this.player.speed = originalSpeed;
				this.player.realSpeed = originalRealSpeed;
				this.player.pcMode = originalPcMode;
				this.player.gameCanvas = originalGameCanvas;
				this.player.gameCtx = originalGameCtx;

				// 重置导出模式的数据并释放导出专用 WebGL 上下文。
				this.player.destroyExportWebGL?.();
				this._exportGlCanvas = null;
				this._activeExportFrameSource = null;
				this.player.exportMode = false;
				this.player.setChartMirrored?.(originalMirrored);
				this.player.clearExportHitFx?.();
				this.player._exportPcParticles = undefined;
				this.player.exportArtistName = '';
				this.player._exportSongInfoFonts = undefined;

				// 清理 Worker 引用，再重建正常预览的渲染状态。
				this.currentWorker = null;
				this._abortWorkerExport = null;
				this._exportProgressPainter = null;
				this._exportVisualOptions = null;
				this._exportWatchTimeline = null;
				this._exportWatchPainter = null;
				try {
					this.player.initRenderObjects();
					if (this.player._exportPreviewLayoutDeferred) {
						this.player._exportPreviewLayoutDeferred = false;
						this.player.setRatio(originalRatio);
					}
				} finally {
					for (const [control, disabled] of formState) control.disabled = disabled;
					this.saveFileHandle = null;
					this.isExporting = false;
					this._exportAvcLevelWarning = null;
				}
			}
		}

		seedExportNoteStates(exportStart) {
			const { bpmShifts, bPM } = this.player.chart;
			const baseBPM = bPM || 120; // 与打击音混音使用同一个时间基准。
			const chartStart = exportStart - getChartDelaySeconds(this.player.chart);
			for (const note of this.player.noteInstances) {
				// 只跳过裁剪起点前的判定；恰好在起点的判定留给第一帧。
				if (tickToSeconds(note.info.time, bpmShifts, baseBPM) < chartStart) {
					note.isHit = true;
					note.isPlayHit = true;
				}
				// Hold 头尾独立：跨过起点的尾判定仍正常触发。
				const tailTick = note.otherInfo[0];
				if (note.info.type === 2 && Number.isFinite(tailTick) &&
					(note.shortHoldTailEffectTime ?? tickToSeconds(tailTick, bpmShifts, baseBPM)) < chartStart) {
					note.isTailHit = true;
				}
			}
		}

		renderExportFrame(songTime, videoTime, frameNum, totalFrames) {
			this.player.currentExportTime = videoTime; // 用于记录打击音相对时间。
			const visual = this._exportVisualOptions;
			const watch = this._exportWatchTimeline;
			let phase, elapsed, progressFrame = frameNum, progressCount = totalFrames;
			if (watch) {
				const preRollFrames = watch.preRollFrames || 0;
				const leadFrames = watch.headFrames + preRollFrames;
				const bodyFrame = frameNum - leadFrames;
				progressFrame = Math.max(0, bodyFrame);
				progressCount = watch.bodyFrames;
				if (frameNum < watch.headFrames) {
					phase = 'intro';
					elapsed = frameNum / watch.fps;
					const preRoll = Number.isFinite(watch.preRoll) ? watch.preRoll : 3.0;
					const introReveal = Number.isFinite(watch.introReveal) ? watch.introReveal : 2.5;
					const introSlide = Number.isFinite(watch.introSlide) ? watch.introSlide : 2.5;
					songTime = -preRoll + Math.max(0, Math.min(introSlide, elapsed - introReveal));
					if (frameNum === 0) this.player.updateNoteStatesForSeek?.(songTime);
				} else if (frameNum < leadFrames) {
					songTime = -((leadFrames - frameNum) / watch.fps);
					if (frameNum === 0) this.player.updateNoteStatesForSeek?.(songTime);
				} else if (bodyFrame >= watch.bodyFrames) {
					phase = 'outro';
					elapsed = (bodyFrame - watch.bodyFrames) / watch.fps;
					if (watch.nativeOutro) {
						songTime = watch.start + bodyFrame / watch.fps;
					} else {
						songTime = watch.end;
						if (bodyFrame === watch.bodyFrames) this.player.updateNoteStatesForSeek?.(songTime);
					}
				} else {
					songTime = watch.start + bodyFrame / watch.fps;
					if (bodyFrame === 0 && watch.headFrames && preRollFrames === 0) {
						// 冻结片头的谱面状态不能影响正片第一帧的判定和特效。
						this.player.initRenderObjects();
						this.player.hitSoundEvents = [];
						this.seedExportNoteStates(watch.start);
					}
				}
			}
			const glCanvas = this._exportGlCanvas;
			const needs2DOverlay = !!(
				phase ||
				this._exportProgressPainter ||
				(visual && (visual.brightness < 100 || (visual.songInfo && !phase)))
			);
			if (visual && typeof this.player.renderExportChart === 'function') {
				this.player.renderExportChart(songTime, watch?.nativeOutro && phase === 'outro' && elapsed > 0);
				if (glCanvas && needs2DOverlay) {
					const ctx2d = this.player.ctx;
					ctx2d.save();
					ctx2d.setTransform(1, 0, 0, 1, 0, 0);
					ctx2d.globalAlpha = 1;
					ctx2d.globalCompositeOperation = 'copy';
					ctx2d.drawImage(glCanvas, 0, 0);
					ctx2d.restore();
				}
				if (needs2DOverlay) this.drawExportVisualOptions(visual, !phase);
				this._activeExportFrameSource = (glCanvas && !needs2DOverlay) ? glCanvas : this.player.canvas;
			} else {
				this.player.render(songTime);
				if (glCanvas && (phase || this._exportProgressPainter) && this.player.canvas !== glCanvas) {
					const ctx2d = this.player.ctx;
					ctx2d.save();
					ctx2d.setTransform(1, 0, 0, 1, 0, 0);
					ctx2d.globalAlpha = 1;
					ctx2d.globalCompositeOperation = 'copy';
					ctx2d.drawImage(glCanvas, 0, 0);
					ctx2d.restore();
					this._activeExportFrameSource = this.player.canvas;
				} else {
					this._activeExportFrameSource = (glCanvas && !needs2DOverlay) ? glCanvas : this.player.canvas;
				}
			}
			if (phase && this._exportWatchPainter) {
				if (phase === 'intro' && this._exportProgressPainter) {
					const introDur = Number.isFinite(watch?.intro) ? watch.intro : 5.0;
					if (elapsed >= introDur - 0.2 - 1e-6) {
						this._exportProgressPainter(0, songTime, null, elapsed);
					}
				} else if (phase === 'outro' && this._exportProgressPainter && elapsed < 0.35) {
					this._exportProgressPainter(1, songTime, elapsed);
				}
				this._exportWatchPainter(phase, elapsed);
			} else if (this._exportProgressPainter) {
				// 不录入片头片尾进度条；正片仍按裁剪区间填满。
				this._exportProgressPainter(progressCount <= 1 ? 1 : progressFrame / (progressCount - 1), songTime);
			}
		}

		drawExportVisualOptions({ songInfo, brightness }, drawSongInfo = true) {
			const player = this.player;
			const { canvas, ctx } = player;
			const pc = player.pcMode && player.gameCanvas?.height > 0;
			const fieldWidth = pc ? player.gameCanvas.width * (canvas.height / player.gameCanvas.height) : canvas.width;
			const fieldLeft = (canvas.width - fieldWidth) / 2;
			if (brightness < 100) {
				ctx.save();
				try {
					ctx.globalAlpha = 1;
					// 与预览一致，PC 两侧不受谱面亮度影响。
					ctx.setTransform(1, 0, 0, 1, 0, 0);
					ctx.globalCompositeOperation = 'source-atop';
					ctx.fillStyle = 'rgba(0,0,0,' + ((100 - brightness) / 100) + ')';
					ctx.fillRect(fieldLeft, 0, fieldWidth, canvas.height);
				} finally {
					ctx.restore();
				}
			}
			// 曲目信息和顶部进度都在谱面效果之后绘制，不镜像也不变暗。
			if (songInfo && drawSongInfo) {
				if (pc) player._drawPCWatermark(player.currentTick, fieldLeft, fieldWidth);
				else player.drawWatermark();
			}
		}

		/**
		 * 使用 Web Worker 编码，减少对界面的阻塞。
		 */
		async encodeWithWorker(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData) {
			const cap = getSingleWorkerFrameCap(width, height);
			const reportEvery = Math.max(1, Math.min(4, Math.floor(cap / 2)));
			const signal = this.abortController.signal;
			if (signal.aborted) throw new Error('Export cancelled');

			return new Promise((resolve, reject) => {
				const worker = createEncoderWorker(MP4_MUXER_CDNS);
				this.currentWorker = worker;
				const started = performance.now(), interval = 1 / this.fps;
				const keyInterval = this.fps * 2;
				let frameNum = 0, credited = 0, maxPending = 0;
				let renderMs = 0, transferMs = 0, waitMs = 0, waitFrom = null, lastUi = 0;
				let active = false, finishing = false, settled = false, audioDegraded = false;
				const collectWait = now => {
					if (waitFrom == null) return;
					waitMs += now - waitFrom;
					waitFrom = null;
				};
				const settle = (error, buffer) => {
					if (settled) return;
					settled = true;
					watchdog.close();
					signal.removeEventListener('abort', cancel);
					queue.close();
					worker.terminate();
					this.currentWorker = null;
					this._abortWorkerExport = null;
					if (error) { reject(error); return; }
					this._lastRenderMs = renderMs;
					this._lastWorkerPhases = { renderMs, transferMs, waitMs, cap, maxPending,
						elapsedMs: performance.now() - started };
					if (audioDegraded) console.warn('[RizPlayer导出] 已输出无声视频（音频编码失败）');
					resolve(buffer);
				};
				const cancel = () => settle(new Error('Export cancelled'));
				const watchdog = createExportWatchdog(settle);
				this._abortWorkerExport = cancel;
				signal.addEventListener('abort', cancel, { once: true });

				const pump = async () => {
					if (settled || active || finishing) return;
					if (signal.aborted) { cancel(); return; }
					active = true;
					const sliceStart = performance.now();
					let batch = 0, bitmap = null;
					try {
						while (frameNum < totalFrames && frameNum - credited < cap && !settled) {
							if (signal.aborted) { cancel(); return; }
							const videoTime = frameNum * interval;
							const t0 = performance.now();
							const songTime = exportStart + videoTime;
							this.renderExportFrame(songTime, videoTime, frameNum, totalFrames);
							const t1 = performance.now();
							renderMs += t1 - t0;
							const frameSrc = this._activeExportFrameSource || exportCanvas;
							bitmap = frameSrc.transferToImageBitmap
								? frameSrc.transferToImageBitmap() : await createImageBitmap(frameSrc);
							if (settled || signal.aborted) {
								bitmap.close?.();
								if (!settled) cancel();
								return;
							}
							worker.postMessage({
								type: 'frame',
								data: {
									bitmap,
									...videoFrameTiming(frameNum, this.fps),
									keyFrame: frameNum % keyInterval === 0
								}
							}, [bitmap]);
							bitmap = null;
							transferMs += performance.now() - t1;
							frameNum++;
							maxPending = Math.max(maxPending, frameNum - credited);
							if (++batch >= 4 || performance.now() - sliceStart >= 8) break;
						}
						if (settled) return;
						if (frameNum >= totalFrames) {
							finishing = true;
							this.updateProgress(95, '正在完成编码...');
							worker.postMessage({ type: 'finish' });
						} else if (frameNum - credited < cap) {
							queue.schedule();
						} else {
							waitFrom = performance.now();
						}
					} catch (error) {
						bitmap?.close?.();
						settle(error);
					} finally {
						active = false;
					}
				};
				const queue = createExportTaskQueue(pump);

				worker.onmessage = e => {
					if (settled) return;
					const { type } = e.data;
					try {
						if (type === 'ready') {
							watchdog.bump();
							this.updateProgress(5, '正在渲染帧...');
							if (audioData) {
								const count = Math.min(audioData.numberOfChannels, 2);
								const channels = [];
								for (let ch = 0; ch < count; ch++) channels.push(audioData.getChannelData(ch));
								worker.postMessage({ type: 'audio', data: { channels, sampleRate: audioData.sampleRate } },
									channels.map(c => c.buffer));
								audioData = null;
							}
							queue.schedule();
						} else if (type === 'progress') {
							const now = performance.now();
							if (e.data.frameCount > credited) watchdog.bump();
							credited = Math.max(credited, e.data.frameCount);
							if (now - lastUi >= 200 && !finishing) {
								lastUi = now;
								const rate = credited * 1000 / Math.max(1, now - started);
								this.updateProgress(5 + credited / totalFrames * 90,
									'编码中: ' + credited + '/' + totalFrames + ' 帧 (' + rate.toFixed(0) + 'fps)');
							}
							if (!active && !finishing && frameNum - credited < cap) {
								collectWait(now);
								queue.schedule();
							}
						} else if (type === 'log') {
							console.log('[RizPlayer导出] ' + e.data.text);
						} else if (type === 'audio-failed') {
							audioDegraded = true;
							console.warn('[RizPlayer导出] 音频编码不可用，导出将不包含音频');
						} else if (type === 'done') {
							this._exportAvcLevelWarning = e.data.avcLevelWarning;
							settle(null, e.data.buffer);
						} else if (type === 'error') {
							settle(e.data.code === 'avc-config-unsupported' ? avcUnsupportedError(e.data.error) : new Error(e.data.error));
						}
					} catch (error) {
						settle(error);
					}
				};
				worker.onerror = e => settle(new Error('Worker error: ' + e.message));
				try {
					worker.postMessage({
						type: 'init',
						data: {
							width, height, bitrate, fps: this.fps, totalFrames, reportEvery,
							queueLimit: getEncoderQueueBound(width, height),
							isLargeExport: width >= 2560 || height >= 1440 || this.fps >= 120,
							audio: audioData ? { sampleRate: audioData.sampleRate,
								numberOfChannels: Math.min(audioData.numberOfChannels, 2) } : null
						}
					});
				} catch (error) {
					settle(error);
				}
			});
		}

	/**
	 * 并行分段编码：每段从关键帧开始，
	 * 段长约半秒，至少 12 帧，按顺序轮流分配给多个 Worker。
	 * 主线程仍严格按时间顺序渲染，
	 * 以免改变依赖先后顺序的谱面状态。
	 * Worker 只编码视频，各自回传压缩包；
	 * 实际编码后端由浏览器选择，并行不保证线性提速。
	 * 按 RGBA 体积限制在途帧；编码器无余量时不会越过上限。
	 * 编码包先由主线程汇总，再稳定按时间戳排序，
	 * 最后分批送入封装器。
	 */
	async encodeParallelWorkers(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData) {
		const signal = this.abortController.signal;
		if (signal.aborted) throw new Error('Export cancelled');
		const frameBytes = width * height * 4;
		const cores = navigator.hardwareConcurrency || 4;
		// 依据可用逻辑核数决定 Worker 数量，
		// 为渲染和页面留出余量。
		// 高分辨率场景额外限制并行度，
		// 避免多个编码器争用计算和内存带宽；
		// 并行编码器并非越多越快，
		// 因此最多使用四路。
		let workerCount = Math.min(4, Math.max(1, Math.floor(cores / 4)));
		if (frameBytes > 24 * 1024 * 1024) {
			// 4K 级原始帧，例如 2160×3840 的 RGBA 帧约 31.6 MiB。
			workerCount = Math.min(workerCount, 3);
		} else if (frameBytes > 12 * 1024 * 1024) {
			// 2K 级原始帧，例如 1440×2560 的 RGBA 帧约 14.1 MiB。
			workerCount = Math.min(workerCount, 4);
		}
		const rawSlots = Math.floor(144 * MIB / frameBytes);
		workerCount = Math.min(workerCount, Math.max(1, Math.floor(rawSlots / 4)));
		if (workerCount < 2 || totalFrames < 240) {
			// 帧数或可用核心不足，改用单 Worker。
			return this.encodeWithWorker(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData);
		}
		this._lastEncodeMode = 'worker×' + workerCount;

		// 每路把在途位图和编码器内部队列都计入原始帧预算。
		const perWorkerPending = Math.max(2, Math.min(10, Math.floor(rawSlots / (2 * workerCount))));
		const queueLimit = Math.max(1, Math.min(4, perWorkerPending - 1));
		// 段长同时决定并行任务粒度和关键帧间隔。
		// 主线程严格按时间顺序渲染；
		// 短段能更快把后续工作交给其他 Worker，
		// 避免首个 Worker 独占过长的输入区间。
		// 每段首帧为关键帧，
		// 便于分段编码并在合并后保留可定位的关键帧。
		const segLen = Math.max(12, Math.round(this.fps / 2));

		const frameInterval = 1 / this.fps;
		const renderStartTime = Date.now();
		let renderMs = 0;
		let encodedTotal = 0;
		let lastProgressAt = 0;

		// 主线程将混音送入 AudioEncoder，
		// 与 Worker 视频编码并行进行。
		// AAC 数据收集后在最终封装时写入。
		const audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 0;
		const aacConfig = audioData ? await probeAacConfig(audioData.sampleRate, audioChannels) : null;
		let audioChunksPromise = null;
		if (aacConfig) {
			audioChunksPromise = (async () => {
				const chunks = [];
				const waits = createFallbackWaits(signal);
				let firstMeta = null;
				const audioEncoder = new AudioEncoder({
					output: (chunk, meta) => {
						if (!firstMeta && meta && meta.decoderConfig) firstMeta = meta;
						const bytes = new Uint8Array(chunk.byteLength);
						chunk.copyTo(bytes);
						const init = { type: chunk.type, timestamp: chunk.timestamp, data: bytes };
						if (Number.isFinite(chunk.duration)) init.duration = chunk.duration;
						chunks.push(new EncodedAudioChunk(init));
					},
					error: error => waits.fail(error)
				});
				try {
					await audioEncoder.configure(aacConfig);
					const channels = [];
					for (let ch = 0; ch < audioChannels; ch++) {
						channels.push(audioData.getChannelData(ch));
					}
					await waits.run(() => encodeAllAudio(audioEncoder, channels, audioData.sampleRate, signal));
					await waits.run(() => audioEncoder.flush());
				} finally {
					closeEncoderQuietly(audioEncoder);
				}
				return { chunks, firstMeta };
			})().catch(() => null);
		}

		const workers = [];
		const submitted = new Array(workerCount).fill(0);
		const credited = new Array(workerCount).fill(0);
		const waiters = new Array(workerCount).fill(null);
		const videoChunks = Array.from({ length: workerCount }, () => []);
		const waitForSlot = w => submitted[w] - credited[w] < perWorkerPending
			? Promise.resolve() : new Promise(resolve => { waiters[w] = resolve; });
		const killAll = () => {
			for (const w of workers) w.terminate();
		};

		return new Promise((resolve, reject) => {
			let settled = false, paceWake = null;
			let muxPackets = null, muxAudioPackets = null;
			const wake = () => { const cb = paceWake; paceWake = null; cb?.(); };
			const pacer = createExportTaskQueue(wake);
			const phaseYield = () => new Promise(resolve => { paceWake = resolve; pacer.schedule(); });
			const stopPacer = () => { pacer.close(); wake(); };
			const fail = (msg) => {
				if (settled) return;
				settled = true;
				stopPacer();
				watchdog.close();
				signal.removeEventListener('abort', cancel);
				for (const list of videoChunks) list.length = 0;
				if (muxPackets) muxPackets.length = 0;
				if (muxAudioPackets) muxAudioPackets.length = 0;
				for (const resume of waiters) resume?.();
				killAll();
				reject(msg instanceof Error ? msg : new Error(msg));
			};

			const cancel = () => fail('Export cancelled');
			const watchdog = createExportWatchdog(fail);
			this._abortWorkerExport = cancel;
			if (signal.aborted) { cancel(); return; }
			signal.addEventListener('abort', cancel, { once: true });
			let readyCount = 0;
			let doneCount = 0;
			let merging = false;
			const allDone = () => {
				if (settled || merging) return;
				merging = true;
				watchdog.close();
				killAll(); // 视频包已全部到齐，先结束空闲 Worker，再封装。

				(async () => {
					const waits = createFallbackWaits(signal);
					let resume = null, batch = 0, batchStart = performance.now();
					const queue = createExportTaskQueue(() => resume?.());
					const yieldTask = () => waits.run(() => new Promise(resolve => {
						resume = resolve;
						queue.schedule();
					}), () => {
						resume = null;
						batch = 0;
						batchStart = performance.now();
					});
					const endBatch = () => ++batch >= 128 ||
						((batch & 15) === 0 && performance.now() - batchStart >= 8);
					try {
						this.updateProgress(96, '正在封装...');
						await yieldTask();
						await waits.run(() => loadMp4Muxer(signal));
						const Mp4Muxer = window.Mp4Muxer;
						const muxerConfig = {
							target: new Mp4Muxer.ArrayBufferTarget(),
							video: { codec: 'avc', width: width, height: height, frameRate: this.fps },
							fastStart: 'in-memory'
						};
						const audioResult = audioChunksPromise ? await waits.run(() => audioChunksPromise) : null;
						muxAudioPackets = audioResult?.chunks;
						if (muxAudioPackets?.length) {
							muxerConfig.audio = {
								codec: 'aac',
								sampleRate: audioData.sampleRate,
								numberOfChannels: audioChannels
							};
						}
						const muxer = new Mp4Muxer.Muxer(muxerConfig);

						// 只有每路输出都保持提交顺序且共享 H.264 参数，才可按时间拼接。
						const firstVideoMeta = verifySegmentPacketOrder(videoChunks, segLen, this.fps);
						const cfr = createCfrVerifier(this.fps, totalFrames);
						// 不用展开参数一次 push，避免超过 JS 引擎的参数上限。
						muxPackets = [];
						for (const list of videoChunks) {
							for (let i = 0; i < list.length; i++) {
								muxPackets.push(list[i]);
								list[i] = null;
								if (endBatch()) await yieldTask();
							}
							list.length = 0;
						}
						muxPackets.sort((a, b) => a.timestamp - b.timestamp);

						let metaSent = false;
						for (let i = 0; i < muxPackets.length; i++) {
							const c = muxPackets[i];
							const init = { type: c.kind, timestamp: c.timestamp, data: c.bytes };
							if (Number.isFinite(c.duration)) init.duration = c.duration;
							let meta;
							if (!metaSent && firstVideoMeta) {
								meta = firstVideoMeta;
								metaSent = true;
							}
							cfr.write(muxer, new EncodedVideoChunk(init), meta);
							muxPackets[i] = null;
							if (endBatch()) await yieldTask();
						}
						muxPackets = null;
						if (muxAudioPackets?.length) {
							for (let i = 0; i < muxAudioPackets.length; i++) {
								muxer.addAudioChunk(muxAudioPackets[i], i === 0 ? audioResult.firstMeta : undefined);
								muxAudioPackets[i] = null;
								if (endBatch()) await yieldTask();
							}
						}
						muxAudioPackets = null;
						// 封装库的同步 finalize 不能中断；
						// 进入前先让等待中的取消事件有机会执行。
						await yieldTask();
						waits.check();
						this._exportAvcLevelWarning = cfr.finish();
						muxer.finalize();

						this._lastRenderMs = renderMs;
						settled = true;
						signal.removeEventListener('abort', cancel);
						resolve(muxer.target.buffer);
					} catch (e) {
						if (signal.aborted) cancel();
						else fail(e.cfrUnsafe ? e : '封装失败: ' + e.message);
					} finally {
						queue.close();
					}
				})();
			};

			// 创建并初始化分段 Worker。
			for (let w = 0; w < workerCount; w++) {
				const worker = createSegmentEncoderWorker();
				workers.push(worker);

				worker.onmessage = (e) => {
					if (settled) return;
					const { type, data } = e.data;
					if (type === 'ready') {
						watchdog.bump();
						if (++readyCount === workerCount) {
							sendFrames();
						}
					}
					else if (type === 'credit') {
						const n = e.data.frameCount;
						if (!Number.isSafeInteger(n) || n <= credited[w] || n > submitted[w]) return;
						credited[w] = n;
						watchdog.bump();
						const resume = waiters[w];
						waiters[w] = null;
						resume?.();
					}
					else if (type === 'chunks') {
						if (data.length) watchdog.bump();
						for (const packet of data) videoChunks[w].push(packet);
						encodedTotal += data.length;
						if (encodedTotal - lastProgressAt >= 30 || encodedTotal === totalFrames) {
							lastProgressAt = encodedTotal;
							const elapsed = (Date.now() - renderStartTime) / 1000;
							const rate = elapsed > 0 ? (encodedTotal / elapsed).toFixed(0) : 0;
							const progress = 5 + (encodedTotal / totalFrames) * 90;
							this.updateProgress(progress, `并行编码中: ${encodedTotal}/${totalFrames} 帧 (${rate}fps, ${workerCount}路)`);
						}
					}
					else if (type === 'log') {
						console.log(`[RizPlayer导出] [worker${w}] ${e.data.text}`);
					}
					else if (type === 'done') {
						if (++doneCount === workerCount) {
							allDone();
						}
					}
					else if (type === 'error') {
						fail(e.data.code === 'avc-config-unsupported' ? avcUnsupportedError(e.data.error) : e.data.error);
					}
				};
				worker.onerror = (e) => fail('Worker error: ' + e.message);

				worker.postMessage({
					type: 'init',
					data: { width: width, height: height, bitrate: bitrate, fps: this.fps, queueLimit }
				});
			}

			const sendFrames = async () => {
				try {
					this.updateProgress(5, `并行渲染中 (${workerCount}路编码)...`);
					let sliceAt = performance.now(), sliceFrames = 0;
					for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
						if (signal.aborted) {
							fail('Export cancelled');
							return;
						}

						const w = Math.floor(frameNum / segLen) % workerCount;
						await waitForSlot(w);
						if (settled) return;

						const songTime = exportStart + frameNum * frameInterval;
						const videoTime = frameNum * frameInterval;

						const renderT0 = performance.now();
						this.renderExportFrame(songTime, videoTime, frameNum, totalFrames);
						renderMs += performance.now() - renderT0;

						const frameSrc = this._activeExportFrameSource || exportCanvas;
						const bitmap = frameSrc.transferToImageBitmap
							? frameSrc.transferToImageBitmap()
							: await createImageBitmap(frameSrc);
						if (settled || signal.aborted) { bitmap.close?.(); return; }
						submitted[w]++;
						try {
							workers[w].postMessage({
								type: 'frame',
								data: {
									bitmap,
									...videoFrameTiming(frameNum, this.fps),
									keyFrame: frameNum % segLen === 0
								}
							}, [bitmap]);
						} catch (error) {
							bitmap.close?.();
							throw error;
						}
						if (++sliceFrames >= 4 || performance.now() - sliceAt >= 8) {
							await phaseYield();
							sliceAt = performance.now();
							sliceFrames = 0;
						}
					}
					if (settled) return;

					// 所有帧已提交，通知各 Worker 执行 flush。
					// H.264 可能仍有重排序缓冲，需 flush 才能完整输出。
					// 以 flush 后的 done 作为完成信号；
					// 若先等 pending 清零，反而可能一直卡住。
					this.updateProgress(95, '正在完成编码...');
					for (const w of workers) {
						w.postMessage({ type: 'finish' });
					}
				} catch (e) {
					fail(e.message);
				} finally {
					stopPacer();
				}
			};
		});
	}

	/**
	 * 主线程编码的回退路径。
	 */
	async encodeOnMainThread(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData, vp9Config = null) {
		const waits = createFallbackWaits(this.abortController.signal);
		const pacer = createFallbackPacer(waits);
		const queueLimit = getEncoderQueueBound(width, height, vp9Config);
		const frameInterval = 1 / this.fps;
		const renderStartTime = Date.now();
		let encoder = null, renderMs = 0, progressAt = -Infinity;
		try {
			await waits.run(() => loadMp4Muxer(this.abortController.signal));
			const Mp4Muxer = window.Mp4Muxer;
			const audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 0;
			const aacConfig = audioData ? await waits.run(() => probeAacConfig(audioData.sampleRate, audioChannels)) : null;
			const muxerConfig = {
				target: new Mp4Muxer.ArrayBufferTarget(),
				video: { codec: vp9Config ? 'vp9' : 'avc', width, height, frameRate: this.fps },
				fastStart: 'in-memory'
			};
			if (aacConfig) {
				muxerConfig.audio = { codec: 'aac', sampleRate: audioData.sampleRate, numberOfChannels: audioChannels };
			}
			const muxer = new Mp4Muxer.Muxer(muxerConfig);
			const cfr = createCfrVerifier(this.fps, totalFrames, vp9Config);
			encoder = new VideoEncoder({
				output: (chunk, meta) => { try { cfr.write(muxer, chunk, meta); } catch (error) { waits.fail(error); } },
				error: error => waits.fail(error)
			});

			const encoderConfig = vp9Config || await waits.run(() => pickAvcConfig(width, height, bitrate, this.fps));
			const hwNote = encoderConfig.hardwareAcceleration === 'prefer-hardware'
				? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端';
			console.log('[RizPlayer导出] 编码器配置: ' + encoderConfig.codec + ' ' + hwNote);
			await waits.run(() => encoder.configure(encoderConfig));

			if (aacConfig) {
				let audioEncoder = null;
				try {
					this.updateProgress(4, '正在编码音频...');
					audioEncoder = new AudioEncoder({
						output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
						error: () => {}
					});
					await waits.run(() => audioEncoder.configure(aacConfig));
					const channels = Array.from({ length: audioChannels }, (_, ch) => audioData.getChannelData(ch));
					// 保持原有 AAC 连续送样及 flush 顺序。
					await encodeAllAudio(audioEncoder, channels, audioData.sampleRate, this.abortController.signal);
					await waits.run(() => audioEncoder.flush());
				} catch (audioErr) {
					waits.check();
					console.warn('[RizPlayer导出] 音频编码失败，输出无声视频', audioErr);
				} finally {
					closeEncoderQuietly(audioEncoder);
				}
			}

			this.updateProgress(5, '正在渲染帧...');
			for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
				waits.check();
				const songTime = exportStart + frameNum * frameInterval;
				const videoTime = frameNum * frameInterval;
				const t0 = performance.now();
				this.renderExportFrame(songTime, videoTime, frameNum, totalFrames);
				renderMs += performance.now() - t0;

				const frame = new VideoFrame(this._activeExportFrameSource || exportCanvas, videoFrameTiming(frameNum, this.fps));
				try {
					encoder.encode(frame, { keyFrame: frameNum % (this.fps * 2) === 0 });
				} finally {
					frame.close();
				}
				if (encoder.encodeQueueSize >= queueLimit) await waits.dequeue(encoder, queueLimit - 1);
				const now = performance.now();
				if (now - progressAt >= 200) {
					progressAt = now;
					const elapsed = Math.max(.001, (Date.now() - renderStartTime) / 1000);
					const rate = frameNum > 0 ? (frameNum / elapsed).toFixed(0) : 0;
					this.updateProgress(5 + frameNum / totalFrames * 90,
						'渲染中: ' + frameNum + '/' + totalFrames + ' 帧 (' + rate + 'fps)');
				}
				if (frameNum % 240 === 0 && frameNum > 0) await waits.run(() => encoder.flush());
				const turn = pacer.afterFrame();
				if (turn) await turn;
			}
			waits.check();
			this.updateProgress(95, '正在完成编码...');
			await waits.run(() => encoder.flush());
			waits.check();
			closeEncoderQuietly(encoder);
			encoder = null;
			this.updateProgress(98, '正在生成文件...');
			this._exportAvcLevelWarning = cfr.finish();
			muxer.finalize();
			this._lastRenderMs = renderMs;
			return muxer.target.buffer;
		} finally {
			pacer.close();
			closeEncoderQuietly(encoder);
		}
	}

		/**
		 * 流式导出：将音视频编码包直接写入 OPFS 临时文件，
		 * 减少对内存中整份成片的占用。
		 */
		async encodeStreaming(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, exportDuration, audioData, vp9Config = null) {
			const waits = createFallbackWaits(this.abortController.signal);
			const pacer = createFallbackPacer(waits);
			let opfsRoot = null, fileName = null, writable = null, writableClosed = false, ownsFile = false;
			let downloadMarker = null, streamActive = true;
			let videoEncoder = null, audioEncoder = null;
			try {
			// 检查是否支持 OPFS。
			if (!navigator.storage || !navigator.storage.getDirectory) {
				throw new Error('您的浏览器不支持流式导出（需要 OPFS）。请使用标准模式或更新浏览器。');
			}

			// 加载 mp4-muxer。
			await waits.run(() => loadMp4Muxer(this.abortController.signal));
			const Mp4Muxer = window.Mp4Muxer;

			if (!Mp4Muxer.StreamTarget) {
				throw new Error('mp4-muxer 版本不支持流式写入，请使用标准模式。');
			}

			const frameInterval = 1 / this.fps;
			const renderStartTime = Date.now();
			let renderMs = 0, progressAt = -Infinity;

			// 获取 OPFS 目录并创建本次导出的临时文件。
			this.updateProgress(2, '正在准备存储空间...');
			opfsRoot = await waits.run(() => navigator.storage.getDirectory());
			waits.check();
			// 也清理此前关闭页面、来不及由计时器回收的已交接下载文件。
			void reapExportDownloadLeases(opfsRoot);
			const unique = globalThis.crypto?.randomUUID?.() || (Date.now() + '_' + ++exportTempSerial);
			fileName = 'rizplayer_export_' + unique + '.mp4';
			const fileHandle = await waits.run(() => opfsRoot.getFileHandle(fileName, { create: true }).then(handle => {
				if (!streamActive) void opfsRoot.removeEntry(fileName).catch(() => {});
				return handle;
			}));
			ownsFile = true;
			writable = await waits.run(() => fileHandle.createWritable().then(writer => {
				if (!streamActive) void abandonWritable(writer).then(() => opfsRoot.removeEntry(fileName)).catch(() => {});
				return writer;
			}));
			waits.check();

			// startExport 已完成混音，这里只探测 AAC 编码支持。
			let audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 2;
			const useAudioEncoder = !!(audioData && await waits.run(() => probeAacConfig(audioData.sampleRate, audioChannels)));
			const audioPlanes = useAudioEncoder
				? Array.from({ length: audioChannels }, (_, ch) => audioData.getChannelData(ch)) : null;

			// 编码回调不能等待磁盘；把写入按位置串行排队，达到低水位前不再渲染。
			let bytesWritten = 0, queuedWriteBytes = 0;
			let writeTail = Promise.resolve();
			const queueLimit = getEncoderQueueBound(width, height, vp9Config);
			const streamTarget = new Mp4Muxer.StreamTarget({
				onData: (data, position) => {
					waits.check();
					if (queuedWriteBytes + data.byteLength > 24 * MIB) {
						throw new Error('流式写盘没有及时跟上，已停止，未保存不完整文件。');
					}
					queuedWriteBytes += data.byteLength;
					const bytes = data.slice();
					writeTail = writeTail.then(async () => {
						if (!streamActive) return;
						waits.check();
						await writable.write({ type: 'write', position, data: bytes });
						bytesWritten = Math.max(bytesWritten, position + bytes.byteLength);
					}).finally(() => { queuedWriteBytes -= bytes.byteLength; });
					writeTail.catch(error => waits.fail(error));
				},
				chunked: true,
				chunkSize: MIB
			});

			// 创建流式封装器。
			const muxerConfig = {
				target: streamTarget,
				video: {
					codec: vp9Config ? 'vp9' : 'avc',
					width: width,
					height: height,
					frameRate: this.fps
				},
				fastStart: false // 流式模式无需 fastStart。
			};

			// 有混音数据且编码器支持时才添加 AAC 音轨。
			if (audioData && useAudioEncoder) {
				muxerConfig.audio = {
					codec: 'aac',
					sampleRate: audioData.sampleRate,
					numberOfChannels: audioChannels
				};
			}

			const muxer = new Mp4Muxer.Muxer(muxerConfig);

		// 创建视频编码器。暂存异步编码错误，
		// 再由编码流程抛出，以保留用户可见的真实错误。
		const cfr = createCfrVerifier(this.fps, totalFrames, vp9Config);
		videoEncoder = new VideoEncoder({
			output: (chunk, meta) => { try { cfr.write(muxer, chunk, meta); } catch (error) { waits.fail(error); } },
			error: error => waits.fail(error)
		});

		const videoEncoderConfig = vp9Config || await waits.run(() => pickAvcConfig(width, height, bitrate, this.fps));
		const hwNote = videoEncoderConfig.hardwareAcceleration === 'prefer-hardware'
			? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端';
		console.log(`[RizPlayer导出] 编码器配置: ${videoEncoderConfig.codec} ${hwNote}`);
		await waits.run(() => videoEncoder.configure(videoEncoderConfig));

			// 有音频时创建音频编码器。
			let audioFrameIndex = 0;
			const audioFrameSize = 1024; // AAC 每帧的采样数。
			const actualAudioSampleRate = audioData ? audioData.sampleRate : 48000;

			if (audioData && useAudioEncoder) {
				try {
					audioEncoder = new AudioEncoder({
						output: (chunk, meta) => {
							muxer.addAudioChunk(chunk, meta);
						},
						error: (e) => {
						}
					});

					await audioEncoder.configure({
						codec: 'mp4a.40.2',
						sampleRate: actualAudioSampleRate,
						numberOfChannels: audioChannels,
						bitrate: 128000
					});

					} catch (e) {
					audioEncoder = null;
				}
			}

			this.updateProgress(5, '开始流式编码...');

			// 逐帧编码。
		for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
			waits.check();

			const songTime = exportStart + frameNum * frameInterval;
			const videoTime = frameNum * frameInterval;

			// 渲染当前帧。
			const renderT0 = performance.now();
			this.renderExportFrame(songTime, videoTime, frameNum, totalFrames);
			renderMs += performance.now() - renderT0;

			// 编码当前视频帧。
			const videoFrame = new VideoFrame(this._activeExportFrameSource || exportCanvas, videoFrameTiming(frameNum, this.fps));

			const keyFrame = frameNum % (this.fps * 2) === 0;
			try {
				videoEncoder.encode(videoFrame, { keyFrame });
			} finally {
				videoFrame.close();
			}
			if (videoEncoder.encodeQueueSize >= queueLimit) await waits.dequeue(videoEncoder, queueLimit - 1);
			if (queuedWriteBytes >= 4 * MIB) await waits.run(() => writeTail);

				// 编码对应进度的音频帧。
				if (audioEncoder && audioData) {
					const actualRate = audioData.sampleRate;
					const audioTimeEnd = (frameNum + 1) * frameInterval;
					while (audioFrameIndex * audioFrameSize / actualRate < audioTimeEnd) {
						const audioStartSample = audioFrameIndex * audioFrameSize;
						if (audioStartSample >= audioData.length) break;

						const frameSamples = Math.min(audioFrameSize, audioData.length - audioStartSample);
						// 交错顺序：ch0[0]、ch1[0]、ch0[1]、ch1[1] 等。
						const audioFrameData = new Float32Array(frameSamples * audioChannels);

						for (let i = 0; i < frameSamples; i++) {
							for (let ch = 0; ch < audioChannels; ch++) {
								audioFrameData[i * audioChannels + ch] = audioPlanes[ch][audioStartSample + i];
							}
						}

						const audioFrame = new AudioData({
							format: 'f32',
							sampleRate: actualRate,
							numberOfFrames: frameSamples,
							numberOfChannels: audioChannels,
							timestamp: Math.round(audioStartSample / actualRate * 1000000),
							data: audioFrameData
						});

						try { audioEncoder.encode(audioFrame); } finally { audioFrame.close(); }
						audioFrameIndex++;
					}
				}

				// 更新进度。
				if (performance.now() - progressAt >= 200) {
					progressAt = performance.now();
					const progress = 5 + (frameNum / totalFrames) * 85;
					const elapsed = (Date.now() - renderStartTime) / 1000;
					const eta = frameNum > 0 ? (elapsed / frameNum) * (totalFrames - frameNum) : 0;
					const sizeMB = (bytesWritten / 1024 / 1024).toFixed(1);
					this.updateProgress(progress, `流式编码: ${frameNum}/${totalFrames} (${sizeMB}MB, 剩余${Math.round(eta)}秒)`);
				}

					// 定期 flush 视频，防止部分硬件编码器在长任务中卡死。
					// 这里沿用 Worker 的定期 flush 策略。
					// 不要在这里 flush 音频；AAC 需要连续采样流。
					if (frameNum % 60 === 0 && frameNum > 0) {
						await waits.run(() => videoEncoder.flush());
					}

				const turn = pacer.afterFrame();
				if (turn) await turn;
			}

		// 保留原 flush 节奏，挂起时取消可结束等待。
		this.updateProgress(92, '正在完成编码...');
		await waits.run(() => videoEncoder.flush());
		closeEncoderQuietly(videoEncoder);
		videoEncoder = null;
		waits.check();

			if (audioEncoder) {
				// 编码剩余音频。
				const actualRate = audioData.sampleRate;
				while (audioFrameIndex * audioFrameSize / actualRate < exportDuration) {
					const audioStartSample = audioFrameIndex * audioFrameSize;
					if (audioStartSample >= audioData.length) break;

					const frameSamples = Math.min(audioFrameSize, audioData.length - audioStartSample);
					// 交错顺序：ch0[0]、ch1[0]、ch0[1]、ch1[1] 等。
					const audioFrameData = new Float32Array(frameSamples * audioChannels);

					for (let i = 0; i < frameSamples; i++) {
						for (let ch = 0; ch < audioChannels; ch++) {
							audioFrameData[i * audioChannels + ch] = audioPlanes[ch][audioStartSample + i];
						}
					}

					const audioFrame = new AudioData({
						format: 'f32',
						sampleRate: actualRate,
						numberOfFrames: frameSamples,
						numberOfChannels: audioChannels,
						timestamp: Math.round(audioStartSample / actualRate * 1000000),
						data: audioFrameData
					});

					audioEncoder.encode(audioFrame);
					audioFrame.close();
					audioFrameIndex++;
				}

				await waits.run(() => audioEncoder.flush());
				closeEncoderQuietly(audioEncoder);
				audioEncoder = null;
			}

			// 完成封装。
			this.updateProgress(95, '正在完成文件...');
			this._exportAvcLevelWarning = cfr.finish();
			muxer.finalize();

			// 关闭写入流。
			await waits.run(() => writeTail);
			await waits.run(() => writable.close());
			writableClosed = true;
			waits.check();

			// 优先写入预选文件；否则使用 Blob 下载。
			this.updateProgress(98, '正在保存文件...');
			const file = await waits.run(() => fileHandle.getFile());
			waits.check();

			const diffTag = this.getExportFileDiffSuffix();
			const suggestedName = `${this.player.songName}${diffTag}_${this.resolution}_${this.fps}fps${vp9Config ? '_vp9' : ''}.mp4`;
			const output = await this.saveExportOutput(file, suggestedName, this.abortController.signal, async () => {
				// 标记只在临时文件已写好、必须交给浏览器下载时创建。
				downloadMarker = fileName + OPFS_DOWNLOAD_MARKER;
				const markerHandle = await opfsRoot.getFileHandle(downloadMarker, { create: true });
				const markerWriter = await markerHandle.createWritable();
				await markerWriter.close();
				return () => {
					ownsFile = false;
					setTimeout(() => { void removeExportDownloadLease(opfsRoot, fileName, downloadMarker); },
						OPFS_DOWNLOAD_LEASE_MS);
				};
			});

			const wallSeconds = (Date.now() - renderStartTime) / 1000;
			console.log(
				`[RizPlayer导出] ${width}×${height}@${this.fps}fps ` +
				`${this.encodePreference}档/流式 | ${totalFrames}帧 用时 ${wallSeconds.toFixed(1)}s ` +
				`(有效 ${(totalFrames / wallSeconds).toFixed(1)} fps, ` +
				`~${(totalFrames / wallSeconds / this.fps).toFixed(2)}x 实速) | ` +
				`渲染 ${(renderMs / 1000).toFixed(1)}s (${(renderMs / totalFrames).toFixed(2)}ms/帧) | ` +
				`音频: ${audioData ? 'AAC 直出' : '无'}`
			);
			return output;
			} finally {
				pacer.close();
				closeEncoderQuietly(videoEncoder);
				closeEncoderQuietly(audioEncoder);
				streamActive = false;
				// 取消或超时后不再排新写入，也不能卡在浏览器的 abort/close Promise 上。
				const abortedWrite = writable && !writableClosed ? abandonWritable(writable) : Promise.resolve();
				if (opfsRoot && ownsFile) {
					void abortedWrite.then(() => downloadMarker
						? removeExportDownloadLease(opfsRoot, fileName, downloadMarker)
						: opfsRoot.removeEntry(fileName)).catch(() => {});
				}
			}
		}

		/**
		 * 准备导出混音缓冲（BGM 与打击音）。
		 */
		async prepareAudioForStreaming(exportStart, exportDuration, watch = null) {
			let audioUrl = this.player.audioUrl;
			if (!audioUrl && this.player.getUrls) {
				const diffStr = this.player.normalDiffs?.[this.player.currentDiffIndex] || this.player.difficulties?.[this.player.currentDiffIndex] || 'IN';
				const urls = this.player.getUrls(diffStr);
				audioUrl = urls?.audio;
			}

			if (!audioUrl) return null;

			const signal = this.abortController?.signal;
			const tempCtx = new (window.AudioContext || window.webkitAudioContext)();
			let bgmBuffer;
			try {
				if (signal?.aborted) throw new Error('Export cancelled');
				const cached = this.player.audioBuffer;
				// 仅在 BGM URL 与解码采样率均匹配时复用预览缓冲。
				// HTML Audio、URL 改变或设备采样率不同时，
				// 仍走原来的请求及解码流程。
				if (this.player._previewDecodedAudioUrl === audioUrl && typeof cached?.getChannelData === 'function' &&
					cached.numberOfChannels > 0 && cached.sampleRate === tempCtx.sampleRate) {
					bgmBuffer = cached;
				} else {
					const cands = [audioUrl];
					try {
						const srcObj = new URL(audioUrl, document.baseURI);
						const aKey = srcObj.origin === 'https://pan.rizwiki.cn' && !srcObj.search
							? srcObj.pathname.match(/^\/d\/song\/([^/]+)\.mp3$/)?.[1]
							: null;
						if (aKey) {
							if (aKey !== aKey.toLowerCase()) cands.push('https://pan.rizwiki.cn/d/song/' + aKey.toLowerCase() + '.mp3');
							cands.push('https://pan.rizwiki.cn/p/song/' + aKey + '.mp3');
							if (aKey !== aKey.toLowerCase()) cands.push('https://pan.rizwiki.cn/p/song/' + aKey.toLowerCase() + '.mp3');
							const sp = window.mw?.config?.get('wgScriptPath');
							if (typeof sp === 'string') cands.push(sp + '/rest.php/rizplayer/v1/preview-audio/' + aKey);
						}
					} catch (_) {}
					let lastAudioErr = null;
					for (let ci = 0; ci < cands.length; ci++) {
						if (signal?.aborted) throw new Error('Export cancelled');
						try {
							const bytes = this.player?.readPreviewAsset
								? await this.player.readPreviewAsset(cands[ci], signal || new AbortController().signal, (resp, ctrl, idle) => {
									const ct = String(resp.headers?.get('content-type') || '').toLowerCase();
									if (ct.startsWith('application/json') || ct.startsWith('text/html')) throw new Error('Invalid audio content-type');
									return this.player._readResponseBytesIdle(resp, ctrl, idle);
								}, 15000, 20000)
								: await (async () => {
									const response = await fetch(cands[ci], { mode: 'cors', redirect: 'follow', signal });
									if (!response.ok) throw new Error('HTTP ' + response.status);
									return response.arrayBuffer();
								})();
							if (!bytes || bytes.byteLength < 1000) throw new Error('Audio file is too small');
							bgmBuffer = await tempCtx.decodeAudioData(bytes);
							break;
						} catch (err) {
							if (signal?.aborted) throw new Error('Export cancelled');
							lastAudioErr = err;
						}
					}
					if (!bgmBuffer) throw lastAudioErr || new Error('无法下载音频文件');
				}
				if (signal?.aborted) throw new Error('Export cancelled');
			} finally {
				try { tempCtx.close()?.catch(() => {}); } catch (_) {}
			}

			const sampleRate = bgmBuffer.sampleRate;
			const startSample = Math.floor(exportStart * sampleRate);
			const bodySamples = Math.max(1, Math.floor(exportDuration * sampleRate));
			const leadFrames = watch ? ((watch.headFrames || 0) + (watch.preRollFrames || 0)) : 0;
			const padding = watch ? Math.round(leadFrames / watch.fps * sampleRate) : 0;
			const bodyEnd = padding + bodySamples;
			const totalSamples = watch ? Math.max(bodyEnd, Math.floor(watch.totalFrames * sampleRate / watch.fps)) : bodySamples;
			const outroTime = watch?.nativeOutro ? watch.bodyFrames / watch.fps : Infinity;
			const outroSample = outroTime * sampleRate;
			const soundEnd = watch?.nativeOutro ? totalSamples : bodyEnd;
			const preRollSec = watch
				? (watch.start <= 1e-7 && watch.headFrames > 0
					? (Number.isFinite(watch.preRoll) ? watch.preRoll : 3.0)
					: (watch.preRollFrames || 0) / watch.fps)
				: 0;
			const mixHit = at => at >= -preRollSec && (watch?.nativeOutro ? at <= outroTime : at < exportDuration);

			// 逐采样混音，不创建 OfflineAudioContext。
			// 减少长谱面为每个打击音调度 BufferSource
			// 带来的准备开销。
			const mixedBuffer = new AudioBuffer({ numberOfChannels: 2, length: totalSamples, sampleRate });

			// 裁取指定范围的 BGM。
			for (let c = 0; c < 2; c++) {
				const src = bgmBuffer.getChannelData(Math.min(c, bgmBuffer.numberOfChannels - 1));
				const dst = mixedBuffer.getChannelData(c);
				const n = Math.min(bodySamples, Math.max(0, src.length - startSample));
				dst.set(src.subarray(startSample, startSample + n), padding);
				// 保留曲尾样本；按原版 ProgressControl::Update 随退场降低音乐增益，不淡化已经触发的打击音。
				for (let i = Math.ceil(outroSample); i < n; i++) {
					const elapsed = (i - outroSample) / sampleRate;
					dst[padding + i] *= elapsed > 1.5 ? 0 : (2.5 - elapsed) * 0.5 / 2.5;
				}
			}

			// 根据谱面预计算打击音，不依赖播放阶段记录的 hitSoundEvents。
			if (this.sfxVolume > 0 && this.player.chart) {
				try {
					const hitBuffers = await loadHitSoundBuffers(this.player.assetsPath, signal);

					// 直接从谱面提取打击事件。
					const hitEvents = [];
					const chart = this.player.chart;
					const bpmShifts = chart.bpmShifts || [];
					const baseBPM = chart.bPM || 120;
					const chartDelay = getChartDelaySeconds(chart);

					if (chart.lines) {
						for (const line of chart.lines) {
							if (line.notes) {
								for (const note of line.notes) {
									// 导出直接读取谱面，只混入 Tap、Drag 和 Hold。
									const type = note?.type;
									if (type !== 0 && type !== 1 && type !== 2) continue;
									// 将 tick 转成秒并叠加 Steam PC chartDelayMs 偏移。
									const timeInSeconds = tickToSeconds(note.time, bpmShifts, baseBPM) + chartDelay;

									const at = timeInSeconds - exportStart;
									if (!mixHit(at)) continue;
									// Drag 用独立的音效，Tap 和 Hold 共用普通打击音。
									const bufferIndex = type === 1 ? 1 : 0;
									hitEvents.push({
										time: timeInSeconds,
										type: bufferIndex
									});
								}
							}
						}
					}

					// 按时间排序，确保混音顺序一致。
					hitEvents.sort((a, b) => a.time - b.time);

					if (hitEvents.length > 0) {
						// 独立 SFX 总线做 0.85 tanh 软限幅，再叠加到未失真的原曲 BGM 上（避免压损干净原曲峰值）。
						const sfxBuffer = new AudioBuffer({ numberOfChannels: 2, length: totalSamples, sampleRate });
						for (const event of hitEvents) {
							const buffer = hitBuffers[event.type] || hitBuffers[0];
							if (!buffer) continue;

							const hitTime = event.time - exportStart;
							if (!mixHit(hitTime)) continue;

							addBufferSamples(sfxBuffer, sampleRate, buffer, hitTime, this.sfxVolume * 1.5, padding, soundEnd);
						}
						for (let c = 0; c < 2; c++) {
							const sfxCh = sfxBuffer.getChannelData(c);
							const dstCh = mixedBuffer.getChannelData(c);
							for (let i = 0; i < sfxCh.length; i++) {
								let sv = sfxCh[i];
								const asv = sv < 0 ? -sv : sv;
								if (asv > 0.85) {
									sv = (sv < 0 ? -1 : 1) * (0.85 + 0.14 * Math.tanh((asv - 0.85) / 0.14));
								}
								let v = dstCh[i] + sv;
								const av = v < 0 ? -v : v;
								if (av > 0.98) {
									v = (v < 0 ? -1 : 1) * (0.98 + 0.019 * Math.tanh((av - 0.98) / 0.019));
								}
								dstCh[i] = v;
							}
						}
					}
				} catch (e) {
					if (signal?.aborted) throw new Error('Export cancelled');
				}
			}

			return mixedBuffer;
		}

		/**
		 * 仅导出时绘制曲目信息，沿用原作样式。
		 * 在遮挡层之后绘制，确保显示在画面上层。
		 */
		drawSongInfoOverlay(ctx, width, height) {
			const scale = width / 360;
			const padding = 15 * scale;

			ctx.save();
			// 重置变换，使用画布绝对坐标。
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			// 将曲目信息绘制到上层，再分别设置各项透明度。
			ctx.globalCompositeOperation = 'source-over';
			ctx.globalAlpha = 1;

			// 优先用 rizline 字体，否则使用 sans-serif。
			const fontFamily = 'rizline, sans-serif';

			// 曲师名放在左下方、曲名上方，使用较小字号。
			const artistName = this.artistName || '';
			const bottomY = height - padding;
			if (artistName) {
				ctx.font = `300 ${9 * scale}px ${fontFamily}`;
				ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
				ctx.textAlign = 'left';
				ctx.textBaseline = 'bottom';
				ctx.fillText(artistName, padding, bottomY - 14 * scale);
			}

			// 曲名放在左下方，字号略大。
			ctx.font = `500 ${14 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
			ctx.textAlign = 'left';
			ctx.textBaseline = 'bottom';
			ctx.fillText(this.player.songName || 'Untitled', padding, bottomY);

			// 版权信息放在右下方，使用小字。
			ctx.font = `300 ${8 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(`©${new Date().getFullYear()} Pigeon Games`, width - padding, bottomY);

			ctx.restore();
		}

		async saveExportOutput(blob, suggestedName, signal, prepareBrowserDownload) {
			const checkCancelled = () => {
				if (signal?.aborted) throw new Error('Export cancelled');
			};
			checkCancelled();
			const waits = signal ? createFallbackWaits(signal) : null;
			const run = fn => waits ? waits.run(fn) : fn();
			const handle = this.saveFileHandle;
			if (handle) {
				let writable, abandoned = false;
				try {
					writable = await run(() => handle.createWritable().then(writer => {
						if (abandoned) void abandonWritable(writer);
						return writer;
					}));
					checkCancelled();
					await run(() => writable.write(blob));
					checkCancelled();
					await run(() => writable.close());
					checkCancelled();
					return { name: handle.name || suggestedName, handle };
				} catch (error) {
					abandoned = true;
					void abandonWritable(writable);
					checkCancelled();
					if (error.exportTimedOut) throw error;
					// 普通写入失败时才改走浏览器下载，不在超时或取消后再保存一份。
				}
			}

			const retainSource = await run(() => prepareBrowserDownload?.());
			checkCancelled();
			const url = URL.createObjectURL(blob);
			try {
				const link = document.createElement('a');
				link.href = url;
				link.download = suggestedName;
				link.click();
				retainSource?.();
			} finally {
				URL.revokeObjectURL(url);
			}
			return { name: suggestedName, handle: null };
		}

		showExportCompletion(output) {
			const dialog = this._exportDialog;
			const card = dialog?.querySelector('.rizplayer-export-completion');
			if (!output || !card) return;
			this._exportCompletion = output;
			card.hidden = false;
			dialog.querySelector('.rizplayer-export-settings').hidden = true;
			dialog.querySelector('.rizplayer-export-body').scrollTop = 0;
			dialog.querySelector('.rizplayer-export-progress').style.display = 'none';
			dialog.querySelector('.rizplayer-export-start').hidden = true;
			dialog.querySelector('.rizplayer-export-cancel').textContent = '关闭';
			const openButton = dialog.querySelector('.rizplayer-export-open');
			openButton.hidden = typeof output.handle?.getFile !== 'function';
			openButton.disabled = false;
			dialog.querySelector('.rizplayer-export-completion-name').textContent = output.name;
			dialog.querySelector('.rizplayer-export-completion-tip').textContent = output.handle
				? '视频已保存到你选择的位置。'
				: '已交给浏览器下载。请在浏览器的「下载内容」或设备的「下载」文件夹里打开。';
			const avcWarning = dialog.querySelector('.rizplayer-export-avc-level-warning');
			const avcLevel = this._exportAvcLevelWarning;
			avcWarning.hidden = !avcLevel;
			avcWarning.textContent = avcLevel
				? `H.264 兼容性提醒：编码器标记为 Level ${avcLevel.actual}，按此分辨率和帧率至少需要 Level ${avcLevel.required}。部分播放器可能无法流畅播放；遇到问题可尝试降低帧率或分辨率。`
				: '';
			dialog.querySelector('.rizplayer-export-completion-title').focus({ preventScroll: true });
		}

		async openExportedVideo() {
			const output = this._exportCompletion;
			const dialog = this._exportDialog;
			if (!dialog || typeof output?.handle?.getFile !== 'function') return;
			const button = dialog.querySelector('.rizplayer-export-open');
			const preview = dialog.querySelector('.rizplayer-export-completion-video');
			const tip = dialog.querySelector('.rizplayer-export-completion-tip');
			if (button.hidden || button.disabled) return;
			if (this._exportPreviewUrl) {
				preview.focus({ preventScroll: true });
				return;
			}
			button.disabled = true;
			tip.textContent = '正在打开已保存的视频…';
			try {
				const savedFile = await output.handle.getFile();
				// 关闭或再次导出后，不显示前一次异步打开的结果。
				if (this._exportCompletion !== output) return;
				// 部分系统提供的文件没有媒体类型；只规范预览的 Blob 类型，不更改保存文件。
				const mp4 = savedFile.type === 'video/mp4' ? savedFile : savedFile.slice(0, savedFile.size, 'video/mp4');
				const url = this._exportPreviewUrl = URL.createObjectURL(mp4);
				preview.src = url;
				this._exportPreviewTimer = setTimeout(() => {
					if (this.isCurrentExportPreview(preview, url) && preview.hidden) {
						this.showExportPreviewFallback(dialog, preview, '网页预览未能载入。');
					}
				}, 20000);
				const onPlaybackError = error => {
					if (error?.name === 'NotSupportedError' && this.isCurrentExportPreview(preview, url)) {
						this.showExportPreviewFallback(dialog, preview, '浏览器无法播放这个视频的网页预览。');
					}
				};
				try { preview.play()?.catch(onPlaybackError); } catch (error) { onPlaybackError(error); }
			} catch (_) {
				if (this._exportCompletion === output) {
					this.showExportPreviewFallback(dialog, preview, '浏览器无法读取刚保存的文件。');
				}
			}
		}

		isCurrentExportPreview(preview, url = this._exportPreviewUrl) {
			return !!(this._exportCompletion && url && this._exportPreviewUrl === url &&
				preview.getAttribute('src') === url);
		}

		showExportPreviewFallback(dialog, preview, message) {
			const openButton = dialog.querySelector('.rizplayer-export-open');
			const shouldMoveFocus = document.activeElement === openButton || document.activeElement === preview;
			openButton.hidden = true;
			openButton.disabled = false;
			this.releaseExportPreview(preview);
			dialog.querySelector('.rizplayer-export-completion-tip').textContent =
				message + '视频已保存。请打开系统的「文件」应用，到刚才选的保存位置打开上方文件。';
			if (shouldMoveFocus) dialog.querySelector('.rizplayer-export-cancel').focus({ preventScroll: true });
		}

		cancelExportPreviewTimer() {
			if (this._exportPreviewTimer == null) return;
			clearTimeout(this._exportPreviewTimer);
			this._exportPreviewTimer = null;
		}

		releaseExportPreview(preview) {
			this.cancelExportPreviewTimer();
			const url = this._exportPreviewUrl;
			this._exportPreviewUrl = null;
			preview.hidden = true;
			if (!url) return;
			preview.pause();
			preview.removeAttribute('src');
			preview.load();
			URL.revokeObjectURL(url);
		}

		clearExportCompletion(dialog) {
			this._exportCompletion = null;
			const card = dialog.querySelector('.rizplayer-export-completion');
			if (!card) return;
			const preview = dialog.querySelector('.rizplayer-export-completion-video');
			this.releaseExportPreview(preview);
			preview.hidden = true;
			card.hidden = true;
			dialog.querySelector('.rizplayer-export-settings').hidden = false;
			dialog.querySelector('.rizplayer-export-start').hidden = false;
			const button = dialog.querySelector('.rizplayer-export-open');
			button.hidden = true;
			button.disabled = false;
		}

		/**
		 * 重置导出对话框状态。
		 */
		resetExportDialog() {
			const dialog = this._exportDialog;
			if (!dialog) return;

			const startBtn = dialog.querySelector('.rizplayer-export-start');
			const cancelBtn = dialog.querySelector('.rizplayer-export-cancel');
			const progressEl = dialog.querySelector('.rizplayer-export-progress');
			this.clearExportCompletion(dialog);

			startBtn.disabled = false;
			startBtn.textContent = '开始导出';
			cancelBtn.textContent = '取消';
			progressEl.style.display = 'none';
		}
	}

	// 将导出器挂到 window。
	window.RizPlayerExporter = RizPlayerExporter;

})();
