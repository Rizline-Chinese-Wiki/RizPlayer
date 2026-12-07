(function () {
	'use strict';

	let coreLoadingPromise = null;

	function mountAll(root) {
		if (typeof window.__rizPlayerMount === 'function') {
			window.__rizPlayerMount(root || document);
		}
	}

	function ensureCoreLoaded() {
		if (typeof window.__rizPlayerMount === 'function') {
			mountAll(document);
			return Promise.resolve();
		}
		if (!coreLoadingPromise) {
			if (typeof mw !== 'undefined' && mw.loader && typeof mw.loader.using === 'function') {
				coreLoadingPromise = mw.loader.using('ext.rizplayer.core').then(function () {
					mountAll(document);
				}).catch(function (err) {
					coreLoadingPromise = null;
					console.error('[RizPlayer] Failed to load core module:', err);
				});
			} else {
				return Promise.resolve();
			}
		}
		return coreLoadingPromise;
	}

	function setupLazyContainers(rootEl) {
		const scope = rootEl || document;
		const containers = Array.from(scope.querySelectorAll('.rizplayer-container')).filter(function (el) {
			return !el.rizPlayerInstance;
		});
		if (!containers.length) {
			return;
		}
		if (typeof window.__rizPlayerMount === 'function') {
			mountAll(scope);
			return;
		}

		let triggered = false;
		let observer = null;
		const cleanups = [];

		function cleanup() {
			if (observer) {
				observer.disconnect();
				observer = null;
			}
			while (cleanups.length) {
				const fn = cleanups.pop();
				try {
					fn();
				} catch (e) {}
			}
		}

		function triggerLoad() {
			if (triggered) {
				return;
			}
			triggered = true;
			cleanup();
			ensureCoreLoaded();
		}

		containers.forEach(function (el) {
			const events = ['pointerdown', 'click', 'focusin'];
			events.forEach(function (evt) {
				const handler = function () {
					triggerLoad();
				};
				el.addEventListener(evt, handler, { capture: true, once: true, passive: true });
				cleanups.push(function () {
					el.removeEventListener(evt, handler, { capture: true });
				});
			});
		});

		const onBeforeUnload = function () {
			cleanup();
		};
		window.addEventListener('rizsoftnav:beforeUnload', onBeforeUnload, { once: true });
		cleanups.push(function () {
			window.removeEventListener('rizsoftnav:beforeUnload', onBeforeUnload);
		});

		if (typeof IntersectionObserver !== 'undefined') {
			observer = new IntersectionObserver(function (entries) {
				for (let i = 0; i < entries.length; i++) {
					if (entries[i].isIntersecting) {
						triggerLoad();
						return;
					}
				}
			}, { rootMargin: '450px 0px' });
			containers.forEach(function (el) {
				observer.observe(el);
			});
		} else {
			triggerLoad();
		}
	}

	if (typeof mw !== 'undefined' && mw.hook) {
		mw.hook('wikipage.content').add(function ($content) {
			const rootEl = $content && $content[0] ? $content[0] : document;
			setupLazyContainers(rootEl);
		});
	}
})();
