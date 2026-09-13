/**
 * RizPlayer 视频导出器
 * 使用 WebCodecs API + mp4-muxer 在客户端完成视频编码
 * 视频与 AAC 音频均使用 WebCodecs 编码（无需 FFmpeg.wasm）
 *
 * 策略：直接从播放器的画布抓取帧，而不是重新渲染一遍
 * 使用 Web Worker 进行编码，避免阻塞 UI
 * 什么你问是谁写的？当然是我们的gemini 2.5 pro大人
 * @version 2.3.0
 */

(function() {
	'use strict';

	// mp4-muxer 的 CDN 地址
	const MP4_MUXER_CDNS = [
		'/static/mp4-muxer.min.js',
		'https://fastly.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://unpkg.com/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
		'https://esm.sh/mp4-muxer@5.1.3/build/mp4-muxer.min.js'
	];

	// “速度优先”档位下采用的码率系数（“画质优先”档位保持完整码率）
	const SPEED_BITRATE_FACTOR = 0.75;

	// 导出画质预设（竖屏模式：宽 x 高）
	const QUALITY_PRESETS = {
		'1080p': { width: 1080, height: 1920, label: '1080p (1080×1920)' },
		'1440p': { width: 1440, height: 2560, label: '2K (1440×2560)' },
		'2160p': { width: 2160, height: 3840, label: '4K (2160×3840)' }
	};

	// 基准码率：1080p @ 60fps 下为 12 Mbps
	const BASE_BITRATE = 12000000;
	const BASE_PIXELS = 1080 * 1920;
	const BASE_FPS = 60;

	/**
	 * 根据分辨率和帧率计算智能码率
	 */
	function calculateBitrate(width, height, fps) {
		const pixels = width * height;
		const pixelRatio = pixels / BASE_PIXELS;
		const fpsRatio = fps / BASE_FPS;
		return Math.round(BASE_BITRATE * pixelRatio * Math.sqrt(fpsRatio));
	}

	/**
	 * 判断本设备上“内存内并行编码”这条路径是否安全。
	 * deviceMemory 被刻意当作粗略提示：浏览器与 GPU 设置都不是前提条件，
	 * 未知设备则给予一个保守的上限。流式导出仍然是长时长或高内存
	 * 导出任务的回退方案。
	 */
	function canUseParallelMemory(width, height, totalFrames, estimatedBytes) {
		const frameBytes = width * height * 4;
		const reportedMemory = Number(navigator.deviceMemory) || 4;
		const memoryBudget = Math.min(2048, Math.max(384, reportedMemory * 256)) * 1024 * 1024;
		const rawFrameBudget = Math.min(768 * 1024 * 1024, memoryBudget * 0.35);
		const minimumFrames = Math.min(totalFrames, 8);

		// 并行封装器会把已编码的输出一直保留到 finalize。这里为原始帧
		// 预留空间，同时给页面和渲染器留出余量。
		return frameBytes * minimumFrames <= rawFrameBudget &&
			estimatedBytes <= memoryBudget * 0.65;
	}

	// AVC 编码器候选列表，按顺序尝试。每个等级限制了最大编码面积：
	// Level 5.2 = 9437184 px（4096x2304），所以例如 2880x3840
	// 需要 6.0 以上。保留历史默认值（High@L5.2）在最前，
	// 以维持此前可正常工作的导出行为。
	const AVC_CODEC_CANDIDATES = [
		'avc1.640034', // High 档 @ Level 5.2 级
		'avc1.64003C', // High 档 @ Level 6.0 级
		'avc1.64003D', // High 档 @ Level 6.1 级
		'avc1.64003E'  // High 档 @ Level 6.2 级
	];

	// 某些 Chrome/驱动组合即使有可用的硬件编码器也会默认走软件编码；
	// 先探测硬件可以在存在时白捡 GPU 的速度，
	// 不存在时则透明地回退。
	const AVC_HW_PREFS = ['prefer-hardware', 'no-preference'];

	/**
	 * 探测编码器支持情况，并挑选第一个能处理目标尺寸的 AVC 配置。
	 * 询问 isConfigSupported 是唯一可靠的检查手段：
	 * configure() 会在之后异步地报告等级/面积不匹配，此前这会表现为一句
	 * 误导性的 "Cannot call 'encode' on a closed codec"——那时编码器其实
	 * 已经死掉了。
	 *
	 * latencyMode 被硬性固定为 'quality'：在 'realtime' 模式下，
	 * 编码器（尤其是 Chrome 的软件 AVC）在跟不上时是允许丢弃输入帧的，
	 * 这会让导出的视频出现肉眼可见的卡顿。
	 * “速度优先”档位的速度来自更低的码率，
	 * 而绝不来自丢帧。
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
					// 探测过程抛异常了（例如配置非法）—— 尝试下一个候选
				}
			}
		}
		throw new Error(`当前设备无法编码 ${width}×${height} 的 H.264 视频（已尝试 Level 5.2~6.2）。请降低导出分辨率或帧率。`);
	}

	/**
	 * 探测给定格式下是否支持 AAC 编码。
	 * 可用时返回 AudioEncoder 配置，否则返回 null。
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
	 * 把整段 PCM 混音（分声道的 Float32 数据）以交错的 1024 采样 f32
	 * AudioData 帧喂给 AudioEncoder。编码 Worker 内保留了这个循环的内联
	 * 副本，因为它自身的源码必须自包含。
	 */
	async function encodeAllAudio(audioEncoder, channels, sampleRate) {
		const numberOfChannels = channels.length;
		const totalSamples = channels[0].length;
		const frameSize = 1024;
		let fed = 0;
		for (let start = 0; start < totalSamples; start += frameSize) {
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
	 * 创建用于编码的内联 Web Worker（避免单独文件的加载问题）
	 */
	function createEncoderWorker(mp4MuxerUrls) {
		// 把所有 CDN 地址都传给 Worker 以便回退
		const urlsJson = JSON.stringify(mp4MuxerUrls);
		const workerCode = `
			let muxer = null;
			let encoder = null;
			let audioEncoder = null;
			let submittedCount = 0; // 已提交给 encode() 的帧数
			let totalFrames = 0;

			// 尝试从多个 CDN 加载 mp4-muxer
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

					// 封装器配置：小体积导出用普通 MP4，大体积导出用分片 MP4。
					// 只有在请求了音频并且编码器支持时才会挂上 AAC 轨道；
					// 否则导出继续以纯视频进行。
					const muxerConfig = {
						target: new Mp4Muxer.ArrayBufferTarget(),
						video: {
							codec: 'avc',
							width: width,
							height: height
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

					// 创建编码器
					encoder = new VideoEncoder({
						output: (chunk, meta) => {
							muxer.addVideoChunk(chunk, meta);
						},
						error: (e) => {
							self.postMessage({ type: 'error', error: e.message });
						}
					});

					// 挑选能容纳目标面积的最低 AVC 等级
					// （Level 5.2 上限为 9437184 个编码像素，
					// 更大的导出需要 6.x）。每个等级都先探测硬件加速：
					// 某些 Chrome/驱动组合即使有可用的硬件编码器
					// 也会默认走软件。
					// latencyMode 保持 'quality' —— 'realtime' 会让编码器在负载
					// 下丢弃输入帧，从而使导出视频出现肉眼可见的卡顿。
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
						self.postMessage({ type: 'error', error: '当前设备无法编码 ' + width + '×' + height + ' 的 H.264 视频（已尝试 Level 5.2~6.2），请降低导出分辨率或帧率' });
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
					// 混合后的 PCM（BGM + 打击音），由主线程一次性转移过来。
					// 立刻编码为 AAC 数据块；在 finish 时刷新。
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
							// 周期性让出执行权，好让视频帧可以被交错处理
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
					// 帧以转移过来的 ImageBitmap 形式到达；
					// 在 Worker 内部把它包装成 VideoFrame。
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

						// 每 10 帧上报一次进度
						if (submittedCount % 10 === 0) {
							self.postMessage({
								type: 'progress',
								frameCount: submittedCount,
								totalFrames: totalFrames
							});
						}

						// 周期性 flush 在某些硬件编码器上是承重的：
						// 没有它，编码器会一直把重排尾帧留在流水线里，
						// 最终在 'finish' 时的 flush() 会死锁（大约在结束前
						// 20-30 帧处）。每提交 240 帧 flush 一次，既保留这张
						// 安全网，又把流水线的排空频率降低到 1/4。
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
						self.postMessage({ type: 'done', buffer: buffer }, [buffer]);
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
	 * 为并行路径创建一个精简的分段编码 Worker：内部没有封装器
	 * （由主线程封装），它只负责编码帧并把编码后的数据块字节回传。
	 * 编码产物体积远小于原始帧，所以传字节而不是传位图，
	 * 能让跨线程通信的开销保持很低。
	 */
	function createSegmentEncoderWorker() {
		const workerCode = `
			let encoder = null;
			let firstEncoderError = null;
			let firstMetaSent = false;
			let submittedCount = 0;

			self.onmessage = async function(e) {
				const { type, data } = e.data;

				if (type === 'init') {
					const { width, height, bitrate, fps } = data;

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
							if (!firstMetaSent && meta && meta.decoderConfig) {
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
								firstMetaSent = true;
							}
							self.postMessage(msg, transfer);
						},
						error: (e) => {
							if (!firstEncoderError) firstEncoderError = e;
						}
					});

					// 与单 Worker 路径相同的等级阶梯：能容纳该面积的最低 AVC
					// 等级，优先请求硬件，latencyMode 固定为 'quality'
					// （realtime 会在负载下丢帧）。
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
						self.postMessage({ type: 'error', error: '当前设备无法编码 ' + width + '×' + height + ' 的 H.264 视频（已尝试 Level 5.2~6.2），请降低导出分辨率或帧率' });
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
						// 周期性 flush 安全网
						// （原理同单 Worker 路径：某些硬件编码器
						// 没有它就会卡住最终的 flush）。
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
	 * 检查是否支持 Web Worker 编码（VideoFrame 可转移）
	 */
	function supportsWorkerEncoding() {
		return typeof Worker !== 'undefined' &&
			   typeof VideoEncoder !== 'undefined' &&
			   typeof VideoFrame !== 'undefined';
	}

	/**
	 * 动态加载 mp4-muxer 库，并带回退 CDN
	 */
	async function loadMp4Muxer() {
		if (window.Mp4Muxer) {
			return window.Mp4Muxer;
		}

		for (const cdnUrl of MP4_MUXER_CDNS) {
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
	 * 导出时可用的 AAC 音频编码是否可用。
	 * 音频直接用 WebCodecs 的 AudioEncoder 封装（不需要 SharedArrayBuffer
	 * —— 旧的 FFmpeg.wasm 合并阶段已在性能重构中移除）。
	 */
	function audioEncoderSupported() {
		return typeof AudioEncoder !== 'undefined';
	}

	/**
	 * 加载用于导出的打击音缓冲
	 */
	async function loadHitSoundBuffers(assetsPath) {
		const sounds = ['hit', 'drag'];
		const formats = ['wav', 'ogg'];
		const buffers = {};

		// 创建离线音频上下文用于解码
		const tempCtx = new (window.AudioContext || window.webkitAudioContext)();

		for (let i = 0; i < sounds.length; i++) {
			for (const format of formats) {
				if (buffers[i]) break;
				try {
					const url = `${assetsPath}/audio/${sounds[i]}.${format}`;
					const response = await fetch(url);
					if (response.ok) {
						const data = await response.arrayBuffer();
						buffers[i] = await tempCtx.decodeAudioData(data);
					}
				} catch (e) {
					// 尝试下一个格式
				}
			}
		}

		tempCtx.close();
		return buffers;
	}

	/**
	 * 把源缓冲的采样按 startTimeSec 混入混音缓冲。
 * 手工做采样混合（采样率不同时做线性重采样）—— 比调度成千上万个
 * Web Audio 节点快得多，后者会让打击音渲染
 * 在长谱面上耗时 20s 以上。
	 */
	function addBufferSamples(target, targetRate, srcBuffer, startTimeSec, gain) {
		const srcRate = srcBuffer.sampleRate;
		const ratio = srcRate / targetRate; // 每个目标采样对应的源索引步长
		const start = Math.floor(startTimeSec * targetRate);
		if (start >= target.length) return;

		const len = srcBuffer.length;
		const srcCh = [];
		for (let c = 0; c < srcBuffer.numberOfChannels; c++) {
			srcCh.push(srcBuffer.getChannelData(c));
		}
		const tl = target.getChannelData(0);
		const tr = target.numberOfChannels > 1 ? target.getChannelData(1) : null;
		const total = Math.min(target.length - start, Math.floor(len / ratio));

		for (let i = 0; i < total; i++) {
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
	 * 检查 WebCodecs 支持情况
	 */
	function checkWebCodecsSupport() {
		if (typeof VideoEncoder === 'undefined') {
			return { supported: false, reason: '您的浏览器不支持 WebCodecs API。请使用最新版 Chrome/Edge 浏览器。' };
		}
		return { supported: true };
	}

	/**
	 * RizPlayer 导出器类
	 */
	class RizPlayerExporter {
		constructor(player) {
			this.player = player;
			this.isExporting = false;
			this.abortController = null;
			this.currentWorker = null; // 记录当前 Worker 以便清理

		// 导出设置
		this.resolution = '1080p';
		this.fps = 60;
		this.includeAudio = audioEncoderSupported();
		this.sfxVolume = 0.5;  // 打击音音量（0-1）
		this.artistName = '';
		this.exportRatio = player.ratio || '9:16';
		this.noteSpeed = player.speed || 10;
		this.encodePreference = 'speed'; // 'speed'（实时，0.75 倍码率）或 'quality'
		this.exportMethod = 'standard'; // 'standard' 或 'streaming'

			// 时间范围（null = 完整视频）
			this.startTime = 0;
			this.endTime = null;

			// 用于混音的打击音时间数据
			this.hitSoundEvents = [];
		}

		/**
		 * 根据导出比例和分辨率获取导出尺寸
		 */
		getExportDimensions() {
			const preset = QUALITY_PRESETS[this.resolution];
			let width, height;

			if (this.exportRatio === 'pc') {
				// PC 模式：16:9 横屏（用竖屏的高度作为横屏的宽度）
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

			// 保证宽高为偶数（H.264 的要求）
			width = Math.round(width / 2) * 2;
			height = Math.round(height / 2) * 2;

			return { width, height };
		}

		/**
		 * 显示导出对话框
		 */
		showExportDialog() {
			const support = checkWebCodecsSupport();
			if (!support.supported) {
				alert(support.reason);
				return;
			}

			let dialog = this.player.container.querySelector('.rizplayer-export-dialog');
			if (!dialog) {
				dialog = this.createExportDialog();
				this.player.container.appendChild(dialog);
			}

			this.updateExportInfo(dialog);
			dialog.classList.add('visible');
		}

		/**
		 * 隐藏导出对话框
		 */
		hideExportDialog() {
			const dialog = this.player.container.querySelector('.rizplayer-export-dialog');
			if (dialog) {
				dialog.classList.remove('visible');
			}
		}

		/**
		 * 创建导出对话框的 HTML
		 */
		createExportDialog() {
			const dialog = document.createElement('div');
			dialog.className = 'rizplayer-export-dialog';

			const { width, height } = this.getExportDimensions();
			const bitrate = calculateBitrate(width, height, this.fps);
			const duration = this.player.audioDuration || 180;

			dialog.innerHTML = `
				<div class="rizplayer-export-content">
					<div class="rizplayer-export-header">
						<span>导出视频</span>
						<button class="rizplayer-export-close">&times;</button>
					</div>
					<div class="rizplayer-export-body">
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
										<option value="60" selected>60 FPS</option>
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
									</select>
								</div>
								<div class="rizplayer-export-field">
									<label>流速</label>
									<div class="rizplayer-export-speed-wrap">
										<input type="range" class="rizplayer-export-speed" min="1" max="20" step="0.5" value="${this.noteSpeed}">
										<span class="rizplayer-export-speed-val">${this.noteSpeed}</span>
									</div>
								</div>
							</div>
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
								<label>艺术家</label>
								<input type="text" class="rizplayer-export-artist" placeholder="可选">
							</div>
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
									<input type="checkbox" class="rizplayer-export-audio" ${audioEncoderSupported() ? 'checked' : 'disabled'}>
									<span>${audioEncoderSupported() ? '包含音频' : '音频不可用'}</span>
								</label>
							</div>
							<div class="rizplayer-export-row rizplayer-sfx-row" ${audioEncoderSupported() ? '' : 'style="display:none"'}>
								<label>音效音量</label>
								<div class="rizplayer-export-sfx-wrap">
									<input type="range" class="rizplayer-export-sfx" min="0" max="100" step="5" value="50">
									<span class="rizplayer-export-sfx-val">50%</span>
								</div>
							</div>
						</div>
						<div class="rizplayer-export-info">
							<span class="export-size">${width}×${height}</span>
							<span class="export-bitrate">${(bitrate / 1000000).toFixed(1)}Mbps</span>
							<span class="export-duration">${this.formatTime(duration)}</span>
						</div>
						<div class="rizplayer-export-progress" style="display: none;">
							<div class="rizplayer-export-progress-bar">
								<div class="rizplayer-export-progress-fill"></div>
							</div>
							<div class="rizplayer-export-progress-text">准备中...</div>
						</div>
					</div>
					<div class="rizplayer-export-footer">
						<button class="rizplayer-btn rizplayer-export-cancel">取消</button>
						<button class="rizplayer-btn rizplayer-export-start">开始导出</button>
					</div>
				</div>
			`;

			// 绑定事件
			dialog.querySelector('.rizplayer-export-close').addEventListener('click', () => this.hideExportDialog());
			dialog.querySelector('.rizplayer-export-cancel').addEventListener('click', () => {
				if (this.isExporting) {
					this.abortExport();
				} else {
					this.hideExportDialog();
				}
			});
			dialog.querySelector('.rizplayer-export-start').addEventListener('click', () => this.startExport());

			dialog.querySelector('.rizplayer-export-resolution').addEventListener('change', (e) => {
				this.resolution = e.target.value;
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-fps').addEventListener('change', (e) => {
				this.fps = parseInt(e.target.value);
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-ratio').addEventListener('change', (e) => {
				this.exportRatio = e.target.value;
				this.updateExportInfo(dialog);
			});

			const speedSlider = dialog.querySelector('.rizplayer-export-speed');
			const speedVal = dialog.querySelector('.rizplayer-export-speed-val');
			speedSlider.addEventListener('input', (e) => {
				this.noteSpeed = parseFloat(e.target.value);
				speedVal.textContent = this.noteSpeed;
			});

			dialog.querySelector('.rizplayer-export-artist').addEventListener('input', (e) => {
				this.artistName = e.target.value.trim();
			});

			// 时间范围开关
			const fullCheckbox = dialog.querySelector('.rizplayer-export-full');
			const timeRangeRow = dialog.querySelector('.rizplayer-time-range');
			fullCheckbox.addEventListener('change', (e) => {
				timeRangeRow.style.display = e.target.checked ? 'none' : 'flex';
				this.updateExportInfo(dialog);
			});

			// 时间输入框
			dialog.querySelector('.rizplayer-export-start-time').addEventListener('change', (e) => {
				this.startTime = this.parseTime(e.target.value);
				this.updateExportInfo(dialog);
			});

			dialog.querySelector('.rizplayer-export-end-time').addEventListener('change', (e) => {
				this.endTime = this.parseTime(e.target.value);
				this.updateExportInfo(dialog);
			});

			// 音频复选框
			const audioCheckbox = dialog.querySelector('.rizplayer-export-audio');
			const sfxRow = dialog.querySelector('.rizplayer-sfx-row');
			audioCheckbox.addEventListener('change', (e) => {
				this.includeAudio = e.target.checked;
				if (sfxRow) sfxRow.style.display = e.target.checked ? 'flex' : 'none';
			});

			// 打击音音量滑块
			const sfxSlider = dialog.querySelector('.rizplayer-export-sfx');
			const sfxVal = dialog.querySelector('.rizplayer-export-sfx-val');
			if (sfxSlider) {
				sfxSlider.addEventListener('input', (e) => {
					this.sfxVolume = parseInt(e.target.value) / 100;
					if (sfxVal) sfxVal.textContent = e.target.value + '%';
				});
			}

		// 编码档位下拉框（速度 / 画质）
		dialog.querySelector('.rizplayer-export-encode-pref').addEventListener('change', (e) => {
			this.encodePreference = e.target.value;
			this.updateExportInfo(dialog);
		});

			// 导出方式下拉框
			dialog.querySelector('.rizplayer-export-method').addEventListener('change', (e) => {
				this.exportMethod = e.target.value;
			});

			return dialog;
		}

		/**
		 * 把秒数格式化为 MM:SS
		 */
		formatTime(seconds) {
			const mins = Math.floor(seconds / 60);
			const secs = Math.floor(seconds % 60);
			return `${mins}:${secs.toString().padStart(2, '0')}`;
		}

		/**
		 * 把 MM:SS 或秒数解析为数字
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
		 * 获取导出时间范围
		 */
		getExportTimeRange() {
			const dialog = this.player.container.querySelector('.rizplayer-export-dialog');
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

		/**
		 * 更新导出信息显示
		 */
	updateExportInfo(dialog) {
		const { width, height } = this.getExportDimensions();
		const bitrate = this.getEffectiveBitrate(width, height);
		const { start, end } = this.getExportTimeRange();
		const exportDuration = end - start;

		dialog.querySelector('.export-size').textContent = `${width}×${height}`;
		dialog.querySelector('.export-bitrate').textContent = `${(bitrate / 1000000).toFixed(1)} Mbps`;
		dialog.querySelector('.export-duration').textContent = this.formatTime(exportDuration);
	}

	/**
	 * 编码实际使用的码率：“速度优先”档位会削减基准码率
	 *（画面几乎无差别，编码速度却明显更快）。
	 */
	getEffectiveBitrate(width, height) {
		const base = calculateBitrate(width, height, this.fps);
		return this.encodePreference === 'speed' ? Math.round(base * SPEED_BITRATE_FACTOR) : base;
	}

		/**
		 * 更新进度显示
		 */
		updateProgress(progress, text) {
			const dialog = this.player.container.querySelector('.rizplayer-export-dialog');
			if (!dialog) return;

			const progressEl = dialog.querySelector('.rizplayer-export-progress');
			const fillEl = dialog.querySelector('.rizplayer-export-progress-fill');
			const textEl = dialog.querySelector('.rizplayer-export-progress-text');

			progressEl.style.display = 'block';
			fillEl.style.width = `${progress}%`;
			textEl.textContent = text;
		}

		/**
		 * 中止导出
		 */
		abortExport() {
			if (this.abortController) {
				this.abortController.abort();
			}
			if (this.currentWorker) {
				this.currentWorker.terminate();
				this.currentWorker = null;
			}
			this.isExporting = false;
			this.resetExportDialog();
			this.hideExportDialog();
		}

		/**
		 * 开始视频导出 —— 使用 Web Worker 编码以避免阻塞 UI
		 */
		async startExport() {
			if (this.isExporting) return;
			if (!this.player.chart) {
				alert('请先加载谱面');
				return;
			}

			// 优先获取文件保存句柄（必须处于用户手势的上下文中）
			const suggestedName = `${this.player.songName}_${this.resolution}_${this.fps}fps.mp4`;
			let saveFileHandle = null;

			if (window.showSaveFilePicker) {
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
						// 用户取消了
						return;
					}
					// 将回退到 blob 下载
				}
			}

			// 清理上一次导出残留的状态
			if (this.currentWorker) {
				this.currentWorker.terminate();
				this.currentWorker = null;
			}

			this.isExporting = true;
			this.abortController = new AbortController();
			this.saveFileHandle = saveFileHandle; // 保存起来供后续使用

			const dialog = this.player.container.querySelector('.rizplayer-export-dialog');
			const startBtn = dialog.querySelector('.rizplayer-export-start');
			const cancelBtn = dialog.querySelector('.rizplayer-export-cancel');

			startBtn.disabled = true;
			startBtn.textContent = '导出中...';
			cancelBtn.textContent = '取消导出';

			// 暂停当前播放
			if (this.player.isPlaying && !this.player.isPaused) {
				this.player.togglePause();
			}

			// 保存播放器的原始状态
			const originalCanvas = this.player.canvas;
			const originalCtx = this.player.ctx;
			const originalRatio = this.player.ratio;
			const originalSpeed = this.player.speed;
			const originalRealSpeed = this.player.realSpeed;
			const originalPcMode = this.player.pcMode;
			const originalGameCanvas = this.player.gameCanvas;
			const originalGameCtx = this.player.gameCtx;

			// 把导出设置应用到播放器
			this.player.ratio = this.exportRatio;
			this.player.speed = this.noteSpeed;
			this.player.realSpeed = (215 / 32 + this.noteSpeed) * (10 / 129);

			// 检查是否支持 Worker 编码
			const useWorker = supportsWorkerEncoding();

			try {
			this.updateProgress(0, '正在初始化...');

			// 获取尺寸和时间范围
			const { width, height } = this.getExportDimensions();
			const bitrate = this.getEffectiveBitrate(width, height);
			const { start: exportStart, end: exportEnd } = this.getExportTimeRange();
			const exportDuration = exportEnd - exportStart;
			const totalFrames = Math.ceil(exportDuration * this.fps);

			this.updateProgress(2, '正在准备画布...');

			// 优先使用 OffscreenCanvas：transferToImageBitmap() 以移动语义把帧
			// 交给编码 Worker，而不需要每帧完整拷贝一次
			//（1080p 下 RGBA 帧约 8MB，4K 下约 44MB）。player.render() 每帧都会
			// 完整重绘，所以 transfer 之后的隐式清空是安全的。
			// 普通 <canvas> 保留作为回退方案。
			let exportCanvas;
			if (typeof OffscreenCanvas !== 'undefined') {
				exportCanvas = new OffscreenCanvas(width, height);
			} else {
				exportCanvas = document.createElement('canvas');
				exportCanvas.width = width;
				exportCanvas.height = height;
			}
			const exportCtx = exportCanvas.getContext('2d');

				// 临时替换播放器的 canvas/ctx
				this.player.canvas = exportCanvas;
				this.player.ctx = exportCtx;

				// 需要时配置 PC 模式的导出
				if (this.exportRatio === 'pc') {
					this.player.pcMode = true;
					// 为 PC 模式渲染创建游戏画布
					const gameCanvas = document.createElement('canvas');
					gameCanvas.width = Math.round(height * 9 / 16);
					gameCanvas.height = height;
					this.player.gameCanvas = gameCanvas;
					this.player.gameCtx = gameCanvas.getContext('2d');
				} else {
					this.player.pcMode = false;
				}

				// 设置变换
				if (this.player.pcMode) {
					// PC 模式下由游戏画布承担变换
					const gc = this.player.gameCanvas;
					this.player.gameCtx.setTransform(1, 0, 0, 1, 0, 0);
					this.player.gameCtx.translate(gc.width / 2, gc.height / 2 + this.player.getJudgeLineOffset());
				} else {
					exportCtx.setTransform(1, 0, 0, 1, 0, 0);
					exportCtx.translate(width / 2, height / 2 + 200 * (height / 640));
				}

				// 开启导出模式以收集打击音事件
				this.player.exportMode = true;
				this.player.exportArtistName = this.artistName;
				this.player.hitSoundEvents = [];

				// 重新初始化渲染对象
				this.player.initRenderObjects();

				let resultBuffer;

			// 根据工作量和设备内存选择路线，而不是根据某个 GPU 设置。
			// 当封装结果和一个小尺寸原始帧窗口能装进浏览器的内存预算时，
			// 并行编码是安全的；否则用 OPFS 让内存占用保持平坦。
			const estimatedBytes = (bitrate / 8) * exportDuration;
			const canParallelMemory = canUseParallelMemory(
				width, height, totalFrames, estimatedBytes
			);
			const hasOpfs = !!(navigator.storage && navigator.storage.getDirectory);
			const autoStream = this.exportMethod !== 'streaming' &&
				!canParallelMemory && hasOpfs;
			if (autoStream) {
				this.updateProgress(2, '当前设备将使用低内存流式导出...');
			} else if (!canParallelMemory && !hasOpfs && this.exportMethod !== 'streaming') {
				console.warn('[RizPlayer导出] 当前浏览器不支持OPFS，将使用内存模式；请避免同时运行大型任务');
			}

			// 预先准备好混合音频（BGM + 打击音）。编码器初始化时封装器
			// 就需要知道采样率，而现在完成混音也能让音频拉取避开导出的
			// 关键尾部阶段。音频在各条编码路径中被直接封装
			// （没有 FFmpeg 阶段）。
			let audioData = null;
			if (this.includeAudio) {
				try {
					this.updateProgress(3, '正在准备音频...');
					audioData = await this.prepareAudioForStreaming(exportStart, exportDuration);
				} catch (e) {
					// 不带音频继续（与旧的合并路径相同的降级方式）
				}
			}
			const hasAudio = !!audioData;

			const encodeStartTime = Date.now();

			// 根据导出方式设置选择编码方式
			if (this.exportMethod === 'streaming' || autoStream) {
				// 流式模式：通过 OPFS 直接编码到磁盘
				await this.encodeStreaming(
					exportCanvas, exportCtx, width, height, bitrate,
					totalFrames, exportStart, exportDuration, audioData
				);
				// 流式模式自己处理了包括下载在内的所有事情，所以这里提前返回
				// 清理工作在 finally 块中处理
				this.player.exportMode = false;
				this.player.hitSoundEvents = [];
				this.updateProgress(100, '导出完成!');
				setTimeout(() => {
					this.hideExportDialog();
					this.resetExportDialog();
				}, 1500);
				return;
			} else if (useWorker) {
				// 基于 Worker 的编码。软件 H.264 每个编码器只吃单核，
				// 所以在多核机器上并行分段路径要快好几倍；
				// 当机器核数或导出任务太小时，
				// 它会在内部回退到单 Worker 路径。
				this._lastEncodeMode = 'worker';
				resultBuffer = await this.encodeParallelWorkers(
					exportCanvas, exportCtx, width, height, bitrate,
					totalFrames, exportStart, audioData
				);
			} else {
				// 回退到主线程编码
				resultBuffer = await this.encodeOnMainThread(
					exportCanvas, exportCtx, width, height, bitrate,
					totalFrames, exportStart, audioData
				);
			}

			this.player.exportMode = false;
			this.player.hitSoundEvents = [];

			const wallSeconds = (Date.now() - encodeStartTime) / 1000;
			const renderMs = this._lastRenderMs || 0;
			console.log(
				`[RizPlayer导出] ${width}×${height}@${this.fps}fps ` +
				`${this.encodePreference}档/${useWorker ? (this._lastEncodeMode || 'worker') : '主线程'} | ` +
				`${totalFrames}帧 用时 ${wallSeconds.toFixed(1)}s ` +
				`(有效 ${(totalFrames / wallSeconds).toFixed(1)} fps, ` +
				`~${(totalFrames / wallSeconds / this.fps).toFixed(2)}x 实速) | ` +
				`渲染 ${(renderMs / 1000).toFixed(1)}s (${(renderMs / totalFrames).toFixed(2)}ms/帧) | ` +
				`音频: ${hasAudio ? 'AAC 直出' : '无'}`
			);

			// 使用预先获取的句柄保存文件，否则回退到 blob 下载
			const blob = new Blob([resultBuffer], { type: 'video/mp4' });

				if (this.saveFileHandle) {
					// 使用开始时（用户手势上下文中）获取的文件句柄
					try {
						const writable = await this.saveFileHandle.createWritable();
						await writable.write(blob);
						await writable.close();
					} catch (e) {
						// 回退到 blob 下载
						const suggestedName = `${this.player.songName}_${this.resolution}_${this.fps}fps.mp4`;
						const url = URL.createObjectURL(blob);
						const a = document.createElement('a');
						a.href = url;
						a.download = suggestedName;
						a.click();
						URL.revokeObjectURL(url);
					}
				} else {
					// 回退到 blob 下载
					const suggestedName = `${this.player.songName}_${this.resolution}_${this.fps}fps.mp4`;
					const url = URL.createObjectURL(blob);
					const a = document.createElement('a');
					a.href = url;
					a.download = suggestedName;
					a.click();
					URL.revokeObjectURL(url);
				}

				this.updateProgress(100, '导出完成!');

				setTimeout(() => {
					this.hideExportDialog();
					this.resetExportDialog();
				}, 1500);

			} catch (error) {
				if (error.message !== 'Export cancelled') {
					alert(`导出失败: ${error.message}`);
				}
				this.resetExportDialog();
			} finally {
				// 始终恢复原来的 canvas/ctx 和各项设置
				this.player.canvas = originalCanvas;
				this.player.ctx = originalCtx;
				this.player.ratio = originalRatio;
				this.player.speed = originalSpeed;
				this.player.realSpeed = originalRealSpeed;
				this.player.pcMode = originalPcMode;
				this.player.gameCanvas = originalGameCanvas;
				this.player.gameCtx = originalGameCtx;

				// 重置导出模式相关属性
				this.player.exportMode = false;
				this.player.exportArtistName = '';

				// 清理 Worker 引用
				this.currentWorker = null;

				// 为正常播放重新初始化
				this.player.initRenderObjects();

				this.isExporting = false;
			}
		}

		/**
		 * 使用 Web Worker 编码（不阻塞主线程）
		 */
		async encodeWithWorker(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData) {
			// 背压队列按像素数而非固定帧数来计算容量：
			// 每个待处理的 RGBA 帧占 width*height*4 字节，所以固定上限 120 帧
			// 在 4K 下意味着约 5GB（内存抖动），而在 1080p 下却几乎不占什么。
			// 约 512MB 的余量足以让编码器持续有输入，同时不会引发交换。
			const frameBytes = width * height * 4;
			const maxPendingFrames = Math.max(4, Math.floor((512 * 1024 * 1024) / frameBytes));
			const pendingWaitMs = 5;

			return new Promise((resolve, reject) => {
				const worker = createEncoderWorker(MP4_MUXER_CDNS);
				this.currentWorker = worker; // 保存引用以便清理
			const frameInterval = 1 / this.fps;
			const renderStartTime = Date.now();
			let frameNum = 0;
			let pendingFrames = 0; // 记录正在处理中的帧数
			let renderMs = 0; // 遥测：主线程渲染耗时
			let audioDegraded = false;

			worker.onmessage = async (e) => {
				const { type, data } = e.data;

				if (type === 'ready') {
					this.updateProgress(5, '正在渲染帧...');

					// 先把混合好的 PCM 交给 Worker（单次零拷贝转移）；
					// 它会把 AAC 编码进封装器，
					// 而视频帧在之后陆续流入。
					if (audioData) {
						const channelCount = Math.min(audioData.numberOfChannels, 2);
						const channels = [];
						for (let ch = 0; ch < channelCount; ch++) {
							channels.push(audioData.getChannelData(ch));
						}
						worker.postMessage({
							type: 'audio',
							data: { channels: channels, sampleRate: audioData.sampleRate }
						}, channels.map(c => c.buffer));
						audioData = null; // 缓冲已被转移走；释放引用
					}

					// 开始发送帧
					sendNextFrame();
				}
			else if (type === 'progress') {
				// 未完成数量：已发送减去已提交（Worker 每 10 帧才上报一次，
				// 所以绝不能按固定值递减）
				pendingFrames = Math.max(0, frameNum - e.data.frameCount);
				const progress = 5 + (e.data.frameCount / totalFrames) * 90;
				const elapsed = (Date.now() - renderStartTime) / 1000;
				const eta = e.data.frameCount > 0 ? (elapsed / e.data.frameCount) * (totalFrames - e.data.frameCount) : 0;
				const rate = e.data.frameCount > 0 ? (e.data.frameCount / elapsed).toFixed(0) : 0;
				this.updateProgress(progress, `编码中: ${e.data.frameCount}/${totalFrames} 帧 (${rate}fps, 剩余 ${Math.round(eta)}秒)`);
			}
				else if (type === 'log') {
					console.log('[RizPlayer导出] ' + e.data.text);
				}
				else if (type === 'audio-failed') {
					audioDegraded = true;
					console.warn('[RizPlayer导出] 音频编码不可用，导出将不包含音频');
				}
				else if (type === 'done') {
					this.currentWorker = null;
					worker.terminate();
					this._lastRenderMs = renderMs;
					if (audioDegraded) {
						console.warn('[RizPlayer导出] 已输出无声视频（音频编码失败）');
					}
					resolve(e.data.buffer);
				}
				else if (type === 'error') {
					this.currentWorker = null;
					worker.terminate();
					reject(new Error(e.data.error));
				}
			};

			worker.onerror = (e) => {
				this.currentWorker = null;
				worker.terminate();
				reject(new Error('Worker error: ' + e.message));
			};

			const sendNextFrame = async () => {
				if (this.abortController.signal.aborted) {
					this.currentWorker = null;
					worker.terminate();
					reject(new Error('Export cancelled'));
					return;
				}

				if (frameNum >= totalFrames) {
					this.updateProgress(95, '正在完成编码...');
					worker.postMessage({ type: 'finish' });
					return;
				}

				// 背压：在途积压达到上限时阻塞等待。
				while (pendingFrames >= maxPendingFrames) {
					if (this.abortController.signal.aborted) {
						this.currentWorker = null;
						worker.terminate();
						reject(new Error('Export cancelled'));
						return;
					}
					await new Promise(r => setTimeout(r, pendingWaitMs));
				}

				// 渲染一帧
				const songTime = exportStart + frameNum * frameInterval;
				const videoTime = frameNum * frameInterval;

				const renderT0 = performance.now();
				this.player.currentExportTime = videoTime; // 用于收集打击音
				this.player.render(songTime);
				renderMs += performance.now() - renderT0;

				// 以可转移的 ImageBitmap 形式把帧交给 Worker。
				// transferToImageBitmap（OffscreenCanvas）移动缓冲区而不是拷贝它；
				// 画布随后从干净状态开始下一帧的绘制，这是安全的，
				// 因为 render() 本来就会重绘每一个像素。
				try {
					const bitmap = exportCanvas.transferToImageBitmap
						? exportCanvas.transferToImageBitmap()
						: await createImageBitmap(exportCanvas);
					pendingFrames++;
					worker.postMessage({
						type: 'frame',
						data: {
							bitmap: bitmap,
							timestamp: Math.round(videoTime * 1000000),
							duration: Math.round(frameInterval * 1000000),
							keyFrame: frameNum % (this.fps * 2) === 0
						}
					}, [bitmap]);
				} catch (e) {
				}

				frameNum++;

				// 更新渲染进度
				if (frameNum % 10 === 0) {
					const elapsed = (Date.now() - renderStartTime) / 1000;
					const rate = (frameNum / elapsed).toFixed(0);
					const progress = 5 + (frameNum / totalFrames) * 45;
					this.updateProgress(progress, `渲染中: ${frameNum}/${totalFrames} 帧 (${rate}fps)`);
				}

				// 让出给事件循环，好让进度更新和 Worker 消息得以流转
				setTimeout(sendNextFrame, 0);
			};

			// 初始化 Worker
			// 大体积导出（2K+ 或 120fps+）使用分片模式以减少内存占用
			const isLargeExport = (width >= 2560 || height >= 1440 || this.fps >= 120);
			worker.postMessage({
				type: 'init',
				data: {
					width: width,
					height: height,
					bitrate: bitrate,
					fps: this.fps,
					totalFrames: totalFrames,
					isLargeExport: isLargeExport,
					audio: audioData ? {
						sampleRate: audioData.sampleRate,
						numberOfChannels: Math.min(audioData.numberOfChannels, 2)
					} : null
				}
			});
		});
	}

	/**
	 * 并行分段编码：把时间轴切分成按关键帧对齐的 2 秒分段，
	 * 并在 N 个分段 Worker 上并行编码。软件 H.264（OpenH264）
	 * 每个编码器大约占用一个核心，所以在多核机器上
	 * N 个并行编码器能把吞吐量提升接近 N 倍 ——
	 * 在硬件编码器不可用时（Windows 上的 Chrome/Edge 很常见），
	 * 这正是让导出速度超过实时的原因。渲染仍然
	 * 在主线程上串行进行（场景状态对顺序敏感），只是依次喂给
	 * 每个分段的 Worker；在途原始帧总量由一个约 512MB 的共享预算限制。
	 * 编码后的数据块回传到主线程，
	 * 最后按时间戳顺序封装。
	 */
	async encodeParallelWorkers(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData) {
		const frameBytes = width * height * 4;
		const cores = navigator.hardwareConcurrency || 4;
		// 软件 H.264 大约每个编码器吃 1 个核心，所以按机器核数扩展，
		// 同时为渲染和浏览器自身留出余量。大分辨率会被削减，
		// 以保持在原始帧的内存预算之内。
		// 在一台 16 核/32 线程的机器上实测：4 个编码器约等效 80fps，
		// 而 6 个反而掉回约 75fps（多出来的 Worker 与渲染争抢计算和
		// 内存带宽），所以 4 就是最优值。
		let workerCount = Math.min(4, Math.max(1, Math.floor(cores / 4)));
		if (frameBytes > 24 * 1024 * 1024) {
			// 4K 级别（2160×3840 下每帧约 44MB）
			workerCount = Math.min(workerCount, 3);
		} else if (frameBytes > 12 * 1024 * 1024) {
			// 2K 级别（1440×2560 下每帧约 14.7MB）
			workerCount = Math.min(workerCount, 4);
		}
		if (workerCount < 2 || totalFrames < 240) {
			// 工作量或核心数不足以支撑这套管线的开销
			return this.encodeWithWorker(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData);
		}
		this._lastEncodeMode = 'worker×' + workerCount;

		// 在途的原始帧才是内存开销所在：给总预算设上限，再在
		// Worker 之间分摊。每个 Worker 都需要足够的余量来容纳两三个分段，
		// 这样主线程才能跑到前面去，让每个编码器都保持忙碌，
		// 而不是被最慢的那个拖着走。
		const totalFrameBudget = Math.max(workerCount * 4, Math.floor((768 * 1024 * 1024) / frameBytes));
		const perWorkerPending = Math.max(4, Math.floor(totalFrameBudget / workerCount));
		// 分段长度是并行度的粒度，而不只是关键帧的节拍：
		// 帧是严格按顺序渲染的，所以正是较短的分段才能让所有 Worker
		// 同时都有活干（若用 2 秒分段，主线程在给 Worker 0 填充时，
		// 其余的还在空转）。每个分段都以一个关键帧开头，
		// 因此每一段都能独立解码，
		// 合并后的码流也就能按这个频率进行跳转。
		const segLen = Math.max(12, Math.round(this.fps / 2));

		const frameInterval = 1 / this.fps;
		const renderStartTime = Date.now();
		let renderMs = 0;
		let encodedTotal = 0;
		let lastProgressAt = 0;

		// 音频：AAC 在主线程上与渲染并行编码
		//（AudioEncoder.encode 开销很小；浏览器会在内部线程上执行它）。
		// 数据块在此收集，并在 finalize 时封装。
		const audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 0;
		const aacConfig = audioData ? await probeAacConfig(audioData.sampleRate, audioChannels) : null;
		let audioChunksPromise = null;
		if (aacConfig) {
			audioChunksPromise = (async () => {
				const chunks = [];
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
					error: () => {}
				});
				await audioEncoder.configure(aacConfig);
				const channels = [];
				for (let ch = 0; ch < audioChannels; ch++) {
					channels.push(audioData.getChannelData(ch));
				}
				await encodeAllAudio(audioEncoder, channels, audioData.sampleRate);
				try {
					await audioEncoder.flush();
				} finally {
					audioEncoder.close();
				}
				return { chunks, firstMeta };
			})().catch(() => null);
		}

		const workers = [];
		const pending = new Array(workerCount).fill(0);
		const waiters = Array.from({ length: workerCount }, () => []);
		const videoChunks = Array.from({ length: workerCount }, () => []);
		let firstVideoMeta = null;
		let failed = null;

		const signalChunk = (w) => {
			pending[w] = Math.max(0, pending[w] - 1);
			const resolve = waiters[w].shift();
			if (resolve) resolve();
		};
		// 背压等待器。数据块是消费信号，但编码器可能会把重排尾帧
		// 保留一段时间，所以用超时来重新检查，而不是无限期等待
		//（队列上限是一道内存护栏，不是一道硬性屏障）。
		const waitForSlot = (w) => {
			if (pending[w] < perWorkerPending) return Promise.resolve();
			return new Promise(resolve => {
				let done = false;
				const wake = () => {
					if (done) return;
					done = true;
					resolve();
				};
				waiters[w].push(wake);
				setTimeout(wake, 250);
			});
		};
		const killAll = () => {
			for (const w of workers) w.terminate();
		};

		return new Promise((resolve, reject) => {
			let settled = false;
			const fail = (msg) => {
				if (settled) return;
				settled = true;
				killAll();
				reject(new Error(msg));
			};

			let readyCount = 0;
			let doneCount = 0;
			const allDone = () => {
				if (settled) return;
				settled = true;

				// 合并：每个 Worker 的数据块按时间戳递增；做一次全局的
				// 时间戳排序即可得到正确的码流顺序。
				const merged = [];
				for (const list of videoChunks) merged.push(...list);
				merged.sort((a, b) => a.timestamp - b.timestamp);

				(async () => {
					try {
						this.updateProgress(96, '正在封装...');
						await loadMp4Muxer();
						const Mp4Muxer = window.Mp4Muxer;
						const muxerConfig = {
							target: new Mp4Muxer.ArrayBufferTarget(),
							video: { codec: 'avc', width: width, height: height },
							fastStart: 'in-memory'
						};
						const audioResult = audioChunksPromise ? await audioChunksPromise : null;
						if (audioResult && audioResult.chunks.length > 0) {
							muxerConfig.audio = {
								codec: 'aac',
								sampleRate: audioData.sampleRate,
								numberOfChannels: audioChannels
							};
						}
						const muxer = new Mp4Muxer.Muxer(muxerConfig);

						let metaSent = false;
						for (const c of merged) {
							const init = { type: c.kind, timestamp: c.timestamp, data: c.bytes };
							if (Number.isFinite(c.duration)) init.duration = c.duration;
							let meta;
							if (!metaSent && firstVideoMeta) {
								meta = firstVideoMeta;
								metaSent = true;
							}
							muxer.addVideoChunk(new EncodedVideoChunk(init), meta);
						}
						if (audioResult && audioResult.chunks.length > 0) {
							let audioMetaSent = false;
							for (const c of audioResult.chunks) {
								muxer.addAudioChunk(c, audioMetaSent ? undefined : audioResult.firstMeta);
								audioMetaSent = true;
							}
						}
						muxer.finalize();

						this._lastRenderMs = renderMs;
						resolve(muxer.target.buffer);
					} catch (e) {
						fail('封装失败: ' + e.message);
					}
				})();
			};

			// 创建并初始化所有分段 Worker
			for (let w = 0; w < workerCount; w++) {
				const worker = createSegmentEncoderWorker();
				workers.push(worker);

				worker.onmessage = (e) => {
					const { type, data } = e.data;
					if (type === 'ready') {
						if (++readyCount === workerCount) {
							sendFrames();
						}
					}
					else if (type === 'chunk') {
						videoChunks[w].push(data);
						if (!firstVideoMeta && data.meta) {
							// 在本侧重构 decoderConfig（description 是作为
							// ArrayBuffer 副本转移过来的）
							firstVideoMeta = {
								decoderConfig: {
									codec: data.meta.codec,
									description: data.meta.description
								}
							};
						}
						signalChunk(w);
						encodedTotal++;
						if (encodedTotal - lastProgressAt >= 30 || encodedTotal === totalFrames) {
							lastProgressAt = encodedTotal;
							const elapsed = (Date.now() - renderStartTime) / 1000;
							const rate = elapsed > 0 ? (encodedTotal / elapsed).toFixed(0) : 0;
							const progress = 5 + (encodedTotal / totalFrames) * 90;
							this.updateProgress(progress, `并行编码中: ${encodedTotal}/${totalFrames} 帧 (${rate}fps, ${workerCount}路)`);
						}
					}
					else if (type === 'log') {
						console.log(`[RizPlayer导出] [worker${w}] ${data.text}`);
					}
					else if (type === 'done') {
						if (++doneCount === workerCount) {
							allDone();
						}
					}
					else if (type === 'error') {
						fail(data.error);
					}
				};
				worker.onerror = (e) => fail('Worker error: ' + e.message);

				worker.postMessage({
					type: 'init',
					data: { width: width, height: height, bitrate: bitrate, fps: this.fps }
				});
			}

			const sendFrames = async () => {
				try {
					this.updateProgress(5, `并行渲染中 (${workerCount}路编码)...`);
					for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
						if (this.abortController.signal.aborted) {
							fail('Export cancelled');
							return;
						}

						const w = Math.floor(frameNum / segLen) % workerCount;
						await waitForSlot(w);
						if (failed || settled) return;

						const songTime = exportStart + frameNum * frameInterval;
						const videoTime = frameNum * frameInterval;

						const renderT0 = performance.now();
						this.player.currentExportTime = videoTime;
						this.player.render(songTime);
						renderMs += performance.now() - renderT0;

						const bitmap = exportCanvas.transferToImageBitmap
							? exportCanvas.transferToImageBitmap()
							: await createImageBitmap(exportCanvas);
						pending[w]++;
						workers[w].postMessage({
							type: 'frame',
							data: {
								bitmap: bitmap,
								timestamp: Math.round(videoTime * 1000000),
								duration: Math.round(frameInterval * 1000000),
								keyFrame: frameNum % segLen === 0
							}
						}, [bitmap]);
					}

					// 所有帧都已提交：让每个 Worker 都去 flush。数据块在 flush
					// 之前无法完全排空（H.264 会保留一段重排尾帧），所以
					// flush 之后的 'done' 才是完成信号 —— 先等 pending==0
					// 会直接死锁。
					this.updateProgress(95, '正在完成编码...');
					for (const w of workers) {
						w.postMessage({ type: 'finish' });
					}
				} catch (e) {
					fail(e.message);
				}
			};
		});
	}

	/**
	 * 回退方案：在主线程上编码
	 */
	async encodeOnMainThread(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, audioData) {
		// 固定节奏：队列深度现在通过 encodeQueueSize 来处理（平滑的
		// 背压，而不是每 N 帧就把流水线彻底排空一次）。
		// 周期性 flush 仍然作为长间隔的安全网保留 ——
		// 它在某些硬件编码器上是承重的（如果编码过程中从不 flush，
		// 最终那次 flush 会死锁）。
		const progressInterval = 10;
		const flushInterval = 240;

		// 在主线程上加载 mp4-muxer
		await loadMp4Muxer();
		const Mp4Muxer = window.Mp4Muxer;

		const frameInterval = 1 / this.fps;
		const renderStartTime = Date.now();
		let renderMs = 0;

		// 先探测 AAC，这样封装器才知道是否存在音轨
		const audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 0;
		const aacConfig = audioData ? await probeAacConfig(audioData.sampleRate, audioChannels) : null;

		// 创建封装器
		const muxerConfig = {
			target: new Mp4Muxer.ArrayBufferTarget(),
			video: {
				codec: 'avc',
				width: width,
				height: height
			},
			fastStart: 'in-memory'
		};
		if (aacConfig) {
			muxerConfig.audio = {
				codec: 'aac',
				sampleRate: audioData.sampleRate,
				numberOfChannels: audioChannels
			};
		}
		const muxer = new Mp4Muxer.Muxer(muxerConfig);

	// 创建编码器。错误回调是异步触发的（常常紧跟在 configure 之后，
	// 原因是配置不受支持）；把第一个错误捕获下来，再从编码循环里重新
	// 抛出，这样真正的原因就不会丢失。
	let firstEncoderError = null;
	const encoder = new VideoEncoder({
		output: (chunk, meta) => {
			muxer.addVideoChunk(chunk, meta);
		},
		error: (e) => {
			if (!firstEncoderError) firstEncoderError = e;
		}
	});

	const encoderConfig = await pickAvcConfig(width, height, bitrate, this.fps);
	// hardwareAcceleration 是偏好而非保证：WebCodecs 不暴露实际后端，
	// 浏览器可在 GPU 会话不可用时静默回退软编（实测部分机型会如此）
	const hwNote = encoderConfig.hardwareAcceleration === 'prefer-hardware'
		? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端';
	console.log(`[RizPlayer导出] 编码器配置: ${encoderConfig.codec} ${hwNote}`);
	await encoder.configure(encoderConfig);

	// 先把混合音频编码掉：它与视频循环相互独立，
	// 所以现在把 AAC 处理完，能让后面的整条流水线只关心视频。
	if (aacConfig) {
		try {
			this.updateProgress(4, '正在编码音频...');
			const audioEncoder = new AudioEncoder({
				output: (chunk, meta) => {
					muxer.addAudioChunk(chunk, meta);
				},
				error: () => {}
			});
			await audioEncoder.configure(aacConfig);
			const channels = [];
			for (let ch = 0; ch < audioChannels; ch++) {
				channels.push(audioData.getChannelData(ch));
			}
			await encodeAllAudio(audioEncoder, channels, audioData.sampleRate);
			try {
				await audioEncoder.flush();
			} finally {
				audioEncoder.close();
			}
		} catch (audioErr) {
			console.warn('[RizPlayer导出] 音频编码失败，输出无声视频', audioErr);
		}
	}

	this.updateProgress(5, '正在渲染帧...');

	for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
		if (this.abortController.signal.aborted) {
			encoder.close();
			throw new Error('Export cancelled');
		}
		if (firstEncoderError) {
			throw firstEncoderError;
		}

		const songTime = exportStart + frameNum * frameInterval;
		const videoTime = frameNum * frameInterval;

		const renderT0 = performance.now();
		this.player.currentExportTime = videoTime; // 用于收集打击音
		this.player.render(songTime);
		renderMs += performance.now() - renderT0;

		const frame = new VideoFrame(exportCanvas, {
			timestamp: Math.round(videoTime * 1000000),
			duration: Math.round(frameInterval * 1000000)
		});

		const keyFrame = frameNum % (this.fps * 2) === 0;
		try {
			encoder.encode(frame, { keyFrame });
		} finally {
			frame.close();
		}

			// 平滑背压：让硬件保持有输入但有界。dequeue 事件让编码器
			// 无需排空流水线的 flush 就能发出就绪信号；
			// 不支持它的引擎则在积压过多时回退到 flush。
			if (encoder.encodeQueueSize > 8) {
				if (typeof encoder.addEventListener === 'function') {
					await new Promise(r => encoder.addEventListener('dequeue', r, { once: true }));
				} else if (encoder.encodeQueueSize > 64) {
					await encoder.flush();
				}
			}

			// 更新进度并让出给 UI
			if (frameNum % progressInterval === 0) {
				const progress = 5 + (frameNum / totalFrames) * 90;
				const elapsed = (Date.now() - renderStartTime) / 1000;
				const eta = frameNum > 0 ? (elapsed / frameNum) * (totalFrames - frameNum) : 0;
				const rate = frameNum > 0 ? (frameNum / elapsed).toFixed(0) : 0;
				this.updateProgress(progress, `渲染中: ${frameNum}/${totalFrames} 帧 (${rate}fps, 剩余 ${Math.round(eta)}秒)`);
				await new Promise(r => setTimeout(r, 0));
			}

			// 周期性 flush 安全网（见上方注释）
			if (frameNum % flushInterval === 0 && frameNum > 0) {
				await encoder.flush();
			}
		}

	this.updateProgress(95, '正在完成编码...');

	try {
		await encoder.flush();
	} finally {
		encoder.close();
	}
	if (firstEncoderError) {
		throw firstEncoderError;
	}

	this.updateProgress(98, '正在生成文件...');

	muxer.finalize();

	this._lastRenderMs = renderMs;
	return muxer.target.buffer;
}

		/**
		 * 流式导出：把视频+音频直接编码到 OPFS 文件
		 * 该方法通过把数据块流式写入磁盘来降低内存占用
		 */
		async encodeStreaming(exportCanvas, exportCtx, width, height, bitrate, totalFrames, exportStart, exportDuration, audioData) {
			// 检查 OPFS 支持
			if (!navigator.storage || !navigator.storage.getDirectory) {
				throw new Error('您的浏览器不支持流式导出（需要 OPFS）。请使用标准模式或更新浏览器。');
			}

			// 加载 mp4-muxer
			await loadMp4Muxer();
			const Mp4Muxer = window.Mp4Muxer;

			if (!Mp4Muxer.StreamTarget) {
				throw new Error('mp4-muxer 版本不支持流式写入，请使用标准模式。');
			}

			const frameInterval = 1 / this.fps;
			const renderStartTime = Date.now();
			let renderMs = 0;

			// 获取 OPFS 目录并创建文件
			this.updateProgress(2, '正在准备存储空间...');
			const opfsRoot = await navigator.storage.getDirectory();
			const fileName = `rizplayer_export_${Date.now()}.mp4`;
			const fileHandle = await opfsRoot.getFileHandle(fileName, { create: true });
			const writable = await fileHandle.createWritable();

			// 音频已由 startExport 混好；这里只需探测编码器支持
			let audioChannels = audioData ? Math.min(audioData.numberOfChannels, 2) : 2;
			const useAudioEncoder = !!(audioData && await probeAacConfig(audioData.sampleRate, audioChannels));

			// 为 mp4-muxer 创建 StreamTarget
			let bytesWritten = 0;
			const streamTarget = new Mp4Muxer.StreamTarget({
				onData: (data, position) => {
					// 把数据块流式写入可写流
					writable.seek(position);
					writable.write(data);
					bytesWritten = Math.max(bytesWritten, position + data.byteLength);
				},
				chunked: true,
				chunkSize: 1024 * 1024 // 1MB 数据块
			});

			// 使用流式目标创建封装器
			const muxerConfig = {
				target: streamTarget,
				video: {
					codec: 'avc',
					width: width,
					height: height
				},
				fastStart: false // 流式写入不需要
			};

			// 如果有音频数据且编码器支持，则添加音轨
			if (audioData && useAudioEncoder) {
				muxerConfig.audio = {
					codec: 'aac',
					sampleRate: audioData.sampleRate,
					numberOfChannels: audioChannels
				};
			}

			const muxer = new Mp4Muxer.Muxer(muxerConfig);

		// 创建视频编码器。异步的编码器失败会被捕获，并从编码循环中
		// 重新抛出，好让真正的原因能传达给用户。
		let firstEncoderError = null;
		const videoEncoder = new VideoEncoder({
			output: (chunk, meta) => {
				muxer.addVideoChunk(chunk, meta);
			},
			error: (e) => {
				if (!firstEncoderError) firstEncoderError = e;
			}
		});

		const videoEncoderConfig = await pickAvcConfig(width, height, bitrate, this.fps);
		const hwNote = videoEncoderConfig.hardwareAcceleration === 'prefer-hardware'
			? '已请求GPU加速（实际由浏览器决定）' : '浏览器自选后端';
		console.log(`[RizPlayer导出] 编码器配置: ${videoEncoderConfig.codec} ${hwNote}`);
		await videoEncoder.configure(videoEncoderConfig);

			// 如果有音频则创建音频编码器
			let audioEncoder = null;
			let audioFrameIndex = 0;
			const audioFrameSize = 1024; // AAC 帧大小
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

			// 编码各帧
		for (let frameNum = 0; frameNum < totalFrames; frameNum++) {
			if (this.abortController.signal.aborted) {
				// 中止时清理
				videoEncoder.close();
				if (audioEncoder) audioEncoder.close();
				await writable.close();
				await opfsRoot.removeEntry(fileName);
				throw new Error('Export cancelled');
			}
			if (firstEncoderError) {
				videoEncoder.close();
				if (audioEncoder) audioEncoder.close();
				try { await writable.close(); } catch (e) {}
				try { await opfsRoot.removeEntry(fileName); } catch (e) {}
				throw firstEncoderError;
			}

			const songTime = exportStart + frameNum * frameInterval;
			const videoTime = frameNum * frameInterval;

			// 渲染一帧
			const renderT0 = performance.now();
			this.player.currentExportTime = videoTime;
			this.player.render(songTime);
			renderMs += performance.now() - renderT0;

			// 编码视频帧
			const videoFrame = new VideoFrame(exportCanvas, {
				timestamp: Math.round(videoTime * 1000000),
				duration: Math.round(frameInterval * 1000000)
			});

			const keyFrame = frameNum % (this.fps * 2) === 0;
			try {
				videoEncoder.encode(videoFrame, { keyFrame });
			} finally {
				videoFrame.close();
			}

				// 编码对应的音频帧
				if (audioEncoder && audioData) {
					const actualRate = audioData.sampleRate;
					const audioTimeEnd = (frameNum + 1) * frameInterval;
					while (audioFrameIndex * audioFrameSize / actualRate < audioTimeEnd) {
						const audioStartSample = audioFrameIndex * audioFrameSize;
						if (audioStartSample >= audioData.length) break;

						const frameSamples = Math.min(audioFrameSize, audioData.length - audioStartSample);
						// 交错格式：ch0[0], ch1[0], ch0[1], ch1[1], ...
						const audioFrameData = new Float32Array(frameSamples * audioChannels);

						for (let i = 0; i < frameSamples; i++) {
							for (let ch = 0; ch < audioChannels; ch++) {
								audioFrameData[i * audioChannels + ch] = audioData.getChannelData(ch)[audioStartSample + i];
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
				}

				// 更新进度
				if (frameNum % 10 === 0) {
					const progress = 5 + (frameNum / totalFrames) * 85;
					const elapsed = (Date.now() - renderStartTime) / 1000;
					const eta = frameNum > 0 ? (elapsed / frameNum) * (totalFrames - frameNum) : 0;
					const sizeMB = (bytesWritten / 1024 / 1024).toFixed(1);
					this.updateProgress(progress, `流式编码: ${frameNum}/${totalFrames} (${sizeMB}MB, 剩余${Math.round(eta)}秒)`);
				}

					// 周期性 flush 视频 —— 承重设计：这个硬件编码器没有
					// 周期性 flush 就会死锁（见 Worker 中的说明）。
					// （不要 flush audioEncoder —— AAC 需要连续的码流。）
					if (frameNum % 60 === 0 && frameNum > 0) {
						await videoEncoder.flush();
					}

				// 短暂让出以保证 UI 响应
				if (frameNum % 30 === 0) {
					await new Promise(r => setTimeout(r, 0));
				}
			}

		// 完成编码
		this.updateProgress(92, '正在完成编码...');
		try {
			await videoEncoder.flush();
		} finally {
			videoEncoder.close();
		}
		if (firstEncoderError) {
			if (audioEncoder) audioEncoder.close();
			try { await writable.close(); } catch (e) {}
			try { await opfsRoot.removeEntry(fileName); } catch (e) {}
			throw firstEncoderError;
		}

			if (audioEncoder) {
				// 编码剩余的音频
				const actualRate = audioData.sampleRate;
				while (audioFrameIndex * audioFrameSize / actualRate < exportDuration) {
					const audioStartSample = audioFrameIndex * audioFrameSize;
					if (audioStartSample >= audioData.length) break;

					const frameSamples = Math.min(audioFrameSize, audioData.length - audioStartSample);
					// 交错格式：ch0[0], ch1[0], ch0[1], ch1[1], ...
					const audioFrameData = new Float32Array(frameSamples * audioChannels);

					for (let i = 0; i < frameSamples; i++) {
						for (let ch = 0; ch < audioChannels; ch++) {
							audioFrameData[i * audioChannels + ch] = audioData.getChannelData(ch)[audioStartSample + i];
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

				await audioEncoder.flush();
				audioEncoder.close();
			}

			// 完成封装
			this.updateProgress(95, '正在完成文件...');
			muxer.finalize();

			// 关闭可写流
			await writable.close();

			// 使用预先获取的句柄保存文件，否则回退到 blob 下载
			this.updateProgress(98, '正在保存文件...');
			const file = await fileHandle.getFile();

			if (this.saveFileHandle) {
				// 使用开始时（用户手势上下文中）获取的文件句柄
				try {
					const saveWritable = await this.saveFileHandle.createWritable();
					await saveWritable.write(file);
					await saveWritable.close();
				} catch (e) {
					// 回退到 blob 下载
					const suggestedName = `${this.player.songName}_${this.resolution}_${this.fps}fps.mp4`;
					const url = URL.createObjectURL(file);
					const a = document.createElement('a');
					a.href = url;
					a.download = suggestedName;
					a.click();
					URL.revokeObjectURL(url);
				}
			} else {
				// 回退到 blob 下载
				const suggestedName = `${this.player.songName}_${this.resolution}_${this.fps}fps.mp4`;
				const url = URL.createObjectURL(file);
				const a = document.createElement('a');
				a.href = url;
				a.download = suggestedName;
				a.click();
				URL.revokeObjectURL(url);
			}

			// 清理 OPFS 文件
			try {
				await opfsRoot.removeEntry(fileName);
			} catch (e) {
			}

			const wallSeconds = (Date.now() - renderStartTime) / 1000;
			console.log(
				`[RizPlayer导出] ${width}×${height}@${this.fps}fps ` +
				`${this.encodePreference}档/流式 | ${totalFrames}帧 用时 ${wallSeconds.toFixed(1)}s ` +
				`(有效 ${(totalFrames / wallSeconds).toFixed(1)} fps, ` +
				`~${(totalFrames / wallSeconds / this.fps).toFixed(2)}x 实速) | ` +
				`渲染 ${(renderMs / 1000).toFixed(1)}s (${(renderMs / totalFrames).toFixed(2)}ms/帧) | ` +
				`音频: ${audioData ? 'AAC 直出' : '无'}`
			);
		}

		/**
		 * 为流式导出准备音频缓冲（BGM + 打击音混合）
		 */
		async prepareAudioForStreaming(exportStart, exportDuration) {
			let audioUrl = this.player.audioUrl;
			if (!audioUrl && this.player.getUrls) {
				const diffStr = this.player.normalDiffs?.[this.player.currentDiffIndex] || this.player.difficulties?.[this.player.currentDiffIndex] || 'IN';
				const urls = this.player.getUrls(diffStr);
				audioUrl = urls?.audio;
			}

			if (!audioUrl) return null;

			// 拉取并解码 BGM
			const audioResponse = await fetch(audioUrl);
			if (!audioResponse.ok) throw new Error('无法下载音频文件');
			const audioArrayBuffer = await audioResponse.arrayBuffer();

			const tempCtx = new (window.AudioContext || window.webkitAudioContext)();
			const bgmBuffer = await tempCtx.decodeAudioData(audioArrayBuffer);

			const sampleRate = bgmBuffer.sampleRate;
			const startSample = Math.floor(exportStart * sampleRate);
			const totalSamples = Math.max(1, Math.floor(exportDuration * sampleRate));

			// 直接用采样混合来构建混音 —— 不使用 OfflineAudioContext。
			// 调度成千上万个打击音的 BufferSource 节点会让这个阶段在长谱面上
			// 耗时 20-30 秒；手工混合几乎是瞬间完成。
			const mixedBuffer = new AudioBuffer({ numberOfChannels: 2, length: totalSamples, sampleRate });

			// 混入 BGM（裁剪到导出范围）
			for (let c = 0; c < 2; c++) {
				const src = bgmBuffer.getChannelData(Math.min(c, bgmBuffer.numberOfChannels - 1));
				const dst = mixedBuffer.getChannelData(c);
				const n = Math.min(totalSamples, Math.max(0, src.length - startSample));
				for (let i = 0; i < n; i++) {
					dst[i] = src[startSample + i];
				}
			}

			// 混入打击音 —— 从谱面数据预先计算（不依赖 hitSoundEvents）
			if (this.sfxVolume > 0 && this.player.assetsPath && this.player.chart) {
				try {
					const hitBuffers = await loadHitSoundBuffers(this.player.assetsPath);

					// 把 tick 换算为秒的辅助函数（与 player.js 相同）
					const tickToSeconds = (tick, bpmShifts, baseBPM) => {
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

						// 超出最后一个变速点
						const last = bpmShifts[bpmShifts.length - 1];
						const extraTicks = tick - last.time;
						const extraSeconds = extraTicks * (60 / (baseBPM * last.value));
						return last.floorPosition + extraSeconds;
					};

					// 直接从谱面数据中提取打击事件
					const hitEvents = [];
					const chart = this.player.chart;
					const bpmShifts = chart.bpmShifts || [];
					const baseBPM = chart.bPM || 120;

					if (chart.lines) {
						for (const line of chart.lines) {
							if (line.notes) {
								for (const note of line.notes) {
									// 把 tick 换算为秒
									const timeInSeconds = tickToSeconds(note.time, bpmShifts, baseBPM);

									// 类型：0=tap，1=drag，2=hold
									const bufferIndex = note.type === 1 ? 1 : 0;
									hitEvents.push({
										time: timeInSeconds,
										type: bufferIndex
									});
								}
							}
						}
					}

					// 按时间排序以确保顺序正确
					hitEvents.sort((a, b) => a.time - b.time);

					for (const event of hitEvents) {
						const buffer = hitBuffers[event.type] || hitBuffers[0];
						if (!buffer) continue;

						const hitTime = event.time - exportStart;
						if (hitTime < 0 || hitTime >= exportDuration) continue;

						addBufferSamples(mixedBuffer, sampleRate, buffer, hitTime, this.sfxVolume);
					}
				} catch (e) {
				}
			}

			tempCtx.close();

			return mixedBuffer;
		}

		/**
		 * 绘制歌曲信息覆盖层（仅用于导出）—— 匹配原版游戏的风格
		 * 这是在所有封面之后绘制的，所以它始终可见且位于最上层
		 */
		drawSongInfoOverlay(ctx, width, height) {
			const scale = width / 360;
			const padding = 15 * scale;

			ctx.save();
			// 重置变换以使用画布的绝对坐标
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			// 确保以完全不透明在一切内容之上绘制
			ctx.globalCompositeOperation = 'source-over';
			ctx.globalAlpha = 1;

			// 如果有 rizline 字体就使用，否则回退到 sans-serif
			const fontFamily = 'rizline, sans-serif';

			// 艺术家名 —— 左下角，字号较小且低调（在歌名上方）
			const artistName = this.artistName || '';
			const bottomY = height - padding;
			if (artistName) {
				ctx.font = `300 ${9 * scale}px ${fontFamily}`;
				ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
				ctx.textAlign = 'left';
				ctx.textBaseline = 'bottom';
				ctx.fillText(artistName, padding, bottomY - 14 * scale);
			}

			// 歌名 —— 左下角，字号稍大
			ctx.font = `500 ${14 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
			ctx.textAlign = 'left';
			ctx.textBaseline = 'bottom';
			ctx.fillText(this.player.songName || 'Untitled', padding, bottomY);

			// 版权信息 —— 右下角，字号很小且低调
			ctx.font = `300 ${8 * scale}px ${fontFamily}`;
			ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
			ctx.textAlign = 'right';
			ctx.textBaseline = 'bottom';
			ctx.fillText(`©${new Date().getFullYear()} Pigeon Games`, width - padding, bottomY);

			ctx.restore();
		}

		/**
		 * 重置导出对话框的状态
		 */
		resetExportDialog() {
			const dialog = this.player.container.querySelector('.rizplayer-export-dialog');
			if (!dialog) return;

			const startBtn = dialog.querySelector('.rizplayer-export-start');
			const cancelBtn = dialog.querySelector('.rizplayer-export-cancel');
			const progressEl = dialog.querySelector('.rizplayer-export-progress');

			startBtn.disabled = false;
			startBtn.textContent = '开始导出';
			cancelBtn.textContent = '取消';
			progressEl.style.display = 'none';
		}
	}

	// 导出到 window
	window.RizPlayerExporter = RizPlayerExporter;

})();
