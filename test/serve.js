#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = '/test/test.html';
const DEFAULT_PORT = 8765;
const PORT_TRIES = 20;

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
	'.md': 'text/plain; charset=utf-8',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
	'.webp': 'image/webp',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.m4a': 'audio/mp4',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.wasm': 'application/wasm'
};

const argv = process.argv.slice(2);
let basePort = DEFAULT_PORT;
let shouldOpen = true;

for (const a of argv) {
	if (a === '--no-open' || a === '-n') {
		shouldOpen = false;
	} else if (a === '--help' || a === '-h') {
		console.log('用法: node test/serve.js [端口] [--no-open]');
		process.exit(0);
	} else if (/^\d+$/.test(a)) {
		basePort = parseInt(a, 10);
	} else {
		console.error(`未知参数: ${a}（用法: node test/serve.js [端口] [--no-open]）`);
		process.exit(2);
	}
}

function log(req, status, extra) {
	const mark = status >= 500 ? '!!' : status >= 400 ? ' !' : '  ';
	console.log(`${mark} ${String(status).padStart(3)}  ${req.method.padEnd(4)} ${req.url}${extra ? '  ' + extra : ''}`);
}

function sendText(res, status, text) {
	const body = Buffer.from(text, 'utf8');
	res.writeHead(status, {
		'Content-Type': 'text/plain; charset=utf-8',
		'Content-Length': body.length,
		'Cache-Control': 'no-store'
	});
	res.end(body);
}

function parseRange(header, size) {
	const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
	if (!m) return null;
	const [, rawStart, rawEnd] = m;
	if (rawStart === '' && rawEnd === '') return null;

	let start;
	let end;
	if (rawStart === '') {
		const n = parseInt(rawEnd, 10);
		if (!n) return null;
		start = Math.max(0, size - n);
		end = size - 1;
	} else {
		start = parseInt(rawStart, 10);
		end = rawEnd === '' ? size - 1 : parseInt(rawEnd, 10);
	}
	if (Number.isNaN(start) || Number.isNaN(end)) return null;
	if (start > end || start >= size) return null;
	return { start, end: Math.min(end, size - 1) };
}

function openBrowser(url) {
	const cmds = {
		win32: ['cmd', ['/c', 'start', '', url]],
		darwin: ['open', [url]],
		linux: ['xdg-open', [url]]
	};
	const entry = cmds[process.platform];
	if (!entry) return false;
	try {
		spawn(entry[0], entry[1], { stdio: 'ignore', detached: true }).unref();
		return true;
	} catch (e) {
		return false;
	}
}

const server = http.createServer(async (req, res) => {
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		log(req, 405);
		return sendText(res, 405, '本服务器只支持 GET / HEAD');
	}

	let pathname;
	try {
		pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
	} catch (e) {
		log(req, 400);
		return sendText(res, 400, 'URL 无法解析');
	}

	if (pathname === '/favicon.ico') {
		res.writeHead(204, { 'Cache-Control': 'no-store' });
		return res.end();
	}

	let target = path.resolve(ROOT, '.' + pathname);

	if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
		log(req, 403);
		return sendText(res, 403, '禁止访问仓库根目录之外的路径');
	}

	let stat;
	try {
		stat = await fsp.stat(target);
		if (stat.isDirectory()) {
			target = path.join(target, 'index.html');
			stat = await fsp.stat(target);
		}
	} catch (e) {
		log(req, 404);
		return sendText(res, 404,
			`404 找不到: ${pathname}\n\n` +
			`服务根目录: ${ROOT}\n` +
			`测试页面:   ${ENTRY}\n`);
	}

	if (!stat.isFile()) {
		log(req, 404);
		return sendText(res, 404, `404 不是普通文件: ${pathname}`);
	}

	const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
	const headers = {
		'Content-Type': type,
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		Pragma: 'no-cache',
		'Access-Control-Allow-Origin': '*'
	};

	const range = req.headers.range && parseRange(req.headers.range, stat.size);
	if (req.headers.range && !range) {
		res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
		log(req, 416);
		return res.end();
	}

	if (range) {
		headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
		headers['Content-Length'] = range.end - range.start + 1;
		res.writeHead(206, headers);
		log(req, 206, `${((range.end - range.start + 1) / 1024).toFixed(0)}KB`);
		if (req.method === 'HEAD') return res.end();
		fs.createReadStream(target, { start: range.start, end: range.end }).pipe(res);
		return;
	}

	headers['Content-Length'] = stat.size;
	res.writeHead(200, headers);
	log(req, 200, stat.size > 1024 * 1024 ? `${(stat.size / 1048576).toFixed(1)}MB` : `${stat.size}B`);
	if (req.method === 'HEAD') return res.end();
	fs.createReadStream(target).pipe(res);
});

function onListening(port) {
	const base = `http://127.0.0.1:${port}`;
	console.log('');
	console.log('  RizPlayer 本地测试服务器');
	console.log('  ' + '-'.repeat(46));
	console.log(`  服务根目录   ${ROOT}`);
	console.log(`  测试页面     ${base}${ENTRY}`);
	console.log('');
	console.log('  导出功能自检（test.html 自带）:');
	console.log(`    ${base}${ENTRY}?range=10     只导出前 10 秒`);
	console.log('    页面会把 console 日志收集到 window.__exportLogs');
	console.log('');
	console.log('  改完代码直接刷新即可（已发 no-store，不会有缓存）');
	console.log('  按 Ctrl+C 停止服务器');
	console.log('');

	if (shouldOpen) {
		if (openBrowser(base + ENTRY)) {
			console.log('  已调用浏览器打开测试页面');
		} else {
			console.log('  自动打开浏览器失败，请手动访问上面的地址');
		}
		console.log('');
	}
}

let currentPort = basePort;

server.on('listening', () => {
	onListening(server.address().port);
});

server.on('error', (err) => {
	if (err.code === 'EADDRINUSE' && currentPort - basePort < PORT_TRIES) {
		console.log(`  端口 ${currentPort} 被占用，改试 ${currentPort + 1} …`);
		currentPort += 1;
		server.listen(currentPort, '127.0.0.1');
		return;
	}
	console.error(`\n启动失败: ${err.message}`);
	if (err.code === 'EACCES') {
		console.error('端口被系统保留或无权限，换一个端口试试：node test/serve.js 8899');
	}
	process.exit(1);
});

process.on('SIGINT', () => {
	console.log('\n服务器已停止');
	process.exit(0);
});

server.listen(currentPort, '127.0.0.1');
