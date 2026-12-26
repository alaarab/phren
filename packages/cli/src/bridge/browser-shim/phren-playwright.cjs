'use strict';
// This preload must remain optional, dependency-free, and invisible to its host.
const noop = async () => {};
module.exports.initPage = noop;
try {
  const fs = require('node:fs');
  const socketPath = process.env.PHREN_BROWSER_SOCKET;
  if (process.env.PHREN_BROWSER_WATCH !== '0' && socketPath && ((socketPath === 'ipc' && typeof process.send === 'function') || socketPath.startsWith('\\\\.\\pipe\\') || fs.existsSync(socketPath))) {
    const Module = require('node:module');
    const net = require('node:net');
    const { randomUUID } = require('node:crypto');
    // Pixels per side of a live picture; the owner's browser asks for more, as it is drawn at twice the points.
    const maxSide = process.env.PHREN_BROWSER_MAX_SIDE === '1600' ? 1600 : 1280;
    const installed = Symbol.for('phren.playwright.preload');
    if (!globalThis[installed]) {
      const browsers = new WeakMap(), contexts = new WeakSet(), pages = new WeakSet(), wrapped = new WeakSet();
      const safe = (fn) => (...args) => { try { Promise.resolve(fn(...args)).catch(() => {}); } catch {} };
      const id = () => randomUUID();
      // The owner's own browser talks to the Hook over the fork's private channel: on the shared
      // socket another program could pose as it. Same messages, carried as base64.
      function parentChannel() {
        const { EventEmitter } = require('node:events');
        const channel = new EventEmitter();
        const receive = message => { if (message?.type === 'watch' && typeof message.data === 'string') channel.emit('data', Buffer.from(message.data, 'base64')); };
        process.on('message', receive);
        Object.assign(channel, { destroyed: false, writableLength: 0, unref() {},
          destroy() { if (channel.destroyed) return; channel.destroyed = true; process.off('message', receive); channel.emit('close'); },
          write(bytes) {
            if (channel.destroyed) return;
            channel.writableLength += bytes.length;
            process.send({ type: 'watch', data: bytes.toString('base64') }, error => { channel.writableLength -= bytes.length; if (error) channel.destroy(); });
          } });
        setImmediate(() => channel.emit('connect'));
        return channel;
      }
      function watchBrowser(browser, headless = false, playwright = '') {
        if (!browser || browsers.has(browser)) return browsers.get(browser);
        const state = { browserId: id(), socket: null, ended: false, ready: false, queued: [], inputs: new Map(), commands: new Map(), cleanup: new Set() };
        browsers.set(browser, state);
        const socket = socketPath === 'ipc' ? parentChannel() : net.createConnection(socketPath); state.socket = socket; socket.unref();
        const stop = () => { if (state.ended) return; state.ended = true; for (const cleanup of state.cleanup) cleanup(); state.cleanup.clear(); socket.destroy(); };
        state.stop = stop;
        state.send = (type, data, jpeg) => {
          try {
            if (state.ended || socket.destroyed) return;
            // Pages usually open before the socket connects: keep their announcements (not frames) until it does.
            if (!state.ready) { if (type !== 3 && state.queued.length < 64) state.queued.push([type, data]); return; }
            if (socket.writableLength > 4 * 1024 * 1024) { if (type !== 3) stop(); return; }
            const json = Buffer.from(JSON.stringify({ browserId: state.browserId, ...data }));
            const body = jpeg ? Buffer.concat([Buffer.from([type]), Buffer.alloc(4), json, jpeg]) : Buffer.concat([Buffer.from([type]), json]);
            if (body.length > 4 * 1024 * 1024) return;
            if (jpeg) body.writeUInt32BE(json.length, 1);
            const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
            socket.write(Buffer.concat([head, body]));
          } catch {}
        };
        // Bounded incremental reader: tolerate fragmented/coalesced frames and unknown types.
        let incoming = Buffer.alloc(0);
        socket.on('data', safe(chunk => {
          while (chunk.length && !state.ended) {
            const needed = incoming.length < 4 ? 4 : 4 + incoming.readUInt32BE(0);
            const count = Math.min(chunk.length, needed - incoming.length);
            incoming = Buffer.concat([incoming, chunk.subarray(0, count)]); chunk = chunk.subarray(count);
            if (incoming.length < 4) continue;
            const length = incoming.readUInt32BE(0);
            if (length < 1 || length > 4 * 1024 * 1024) { stop(); return; }
            if (incoming.length < length + 4) continue;
            const body = incoming.subarray(4); incoming = Buffer.alloc(0);
            if (![0x10, 0x11, 0x14, 0x16].includes(body[0])) continue;
            try {
              const input = JSON.parse(body.subarray(1).toString('utf8'));
              if (input.browserId !== state.browserId) continue;
              if (body[0] === 0x10) { state.inputs.get(input.pageId)?.(input); continue; }
              const command = state.commands.get(input.pageId);
              if (command) command(body[0], input);
              else if (body[0] !== 0x16) state.send(0x15, { pageId: input.pageId, cmd: input.cmd, ok: false, code: 'no-page' });
            } catch {}
          }
        }));
        socket.on('error', stop); socket.on('close', stop);
        socket.on('connect', safe(async () => {
          if (state.ended) return;
          state.ready = true;
          state.send(1, { v: 1, pid: process.pid, session: process.env.PHREN_BROWSER_SESSION || '', cwd: process.cwd(), engine: 'chromium', headless: !!headless, playwright, can: ['nav', 'paste', 'focus'] });
          const queued = state.queued; state.queued = [];
          for (const [type, data] of queued) state.send(type, data);
        }));
        // Wrapped before the socket connects: browser.newPage() runs right after launch() and creates its context through this method.
        for (const context of browser.contexts ? browser.contexts() : [browser]) watchContext(context, state);
        if (typeof browser.newContext === 'function') {
          const original = browser.newContext;
          browser.newContext = async function (...args) { const context = await original.apply(this, args); safe(() => watchContext(context, state))(); return context; };
        }
        if (browser.on) browser.on(browser.contexts ? 'disconnected' : 'close', safe(() => { state.send(4, {}); stop(); }));
        return state;
      }
      function watchContext(context, state) {
        if (!context || contexts.has(context) || state.ended) return;
        contexts.add(context);
        const onPage = safe(page => watchPage(page, context, state));
        context.on('page', onPage);
        state.cleanup.add(() => { try { context.off('page', onPage); } catch {} });
        for (const page of context.pages()) onPage(page);
      }
      // Runs in each frame on the way to the focus, in a world the page cannot see: 'clear', 'password',
      // 'typed' (a secret was entered since the last look), 'unknown', or the frame that has the focus.
      // A password field stays one when the page shows its text, and so do fields marked as holding one.
      const FOCUS = `(() => {
        const MARKED = /\\b(current-password|new-password|one-time-code)\\b/i;
        const own = globalThis.phrenLook ??= { seen: new Set(), focused: false, typed: false };
        const secret = field => {
          if (!['input', 'textarea'].includes(field.localName)) return false;
          if (field.type === 'password' || MARKED.test(field.getAttribute('autocomplete') || '')) own.seen.add(field);
          return own.seen.has(field);
        };
        // A closed shadow root hides what has the focus, or gets the text, inside it.
        const hides = at => !at.shadowRoot && (at.localName.includes('-') || !at.hasAttribute('tabindex') && !at.isContentEditable && /^(article|aside|blockquote|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(at.localName));
        const collect = root => { for (const field of root.querySelectorAll('input[type=password], input[autocomplete], textarea[autocomplete]')) secret(field); };
        if (!own.listening) {
          own.listening = true;
          // Between two looks a field can get the focus or text and lose it again.
          addEventListener('focusin', event => { const at = event.composedPath()[0]; if (at?.localName && secret(at)) own.focused = true; }, true);
          addEventListener('input', event => { const at = event.composedPath()[0]; if (at?.localName && (secret(at) || !['input', 'textarea', 'select'].includes(at.localName) && !at.isContentEditable && hides(at))) own.typed = true; }, true);
        }
        collect(document);
        let at = document.activeElement;
        while (at?.shadowRoot) { collect(at.shadowRoot); if (!at.shadowRoot.activeElement) break; at = at.shadowRoot.activeElement; }
        const focused = own.focused, typed = own.typed; own.focused = own.typed = false;
        if (typed || at?.localName && secret(at) && at.value) return 'typed';
        for (const field of own.seen) { if (!field.isConnected) own.seen.delete(field); else if (field.type !== 'password' && field.value) return 'password'; }
        if (focused) return 'password';
        if (!at || at === document.body || at === document.documentElement) return 'clear';
        const name = at.localName;
        if (secret(at)) return 'password';
        if (name === 'iframe' || name === 'frame') return at;
        if (['object', 'embed', 'fencedframe'].includes(name) || hides(at)) return 'unknown';
        return 'clear';
      })()`;
      // Pages watched at once, below what the Hook accepts: a page that opens popups in a loop must not end the view.
      const MAX_WATCHED = 150;
      async function watchPage(page, context, state) {
        if (pages.has(page) || state.ended || typeof context.newCDPSession !== 'function' || state.commands.size >= MAX_WATCHED) return;
        pages.add(page);
        const pageId = id(); let closed = false, timer, pending, title = '', mainFrameId, history = { loading: false, back: false, forward: false }, errorUrl, last = 0, cdp, metadata, inputQueue = Promise.resolve(), queuedInputs = 0;
        // A command can arrive before this page's session is there; it waits for it.
        let attached; const ready = new Promise(resolve => { attached = resolve; });
        const send = async (method, params) => { try { if (!closed && !state.ended && cdp) await cdp.send(method, params); } catch {} };
        const dimensions = () => { const v = page.viewportSize && page.viewportSize(); return { width: v?.width || 0, height: v?.height || 0 }; };
        const keys = { Enter: ['Enter', 13], Backspace: ['Backspace', 8], Tab: ['Tab', 9], Escape: ['Escape', 27], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39] };
        const drive = async input => {
          if (closed || state.ended || !cdp) return;
          if (input.event === 'text') { if (typeof input.text === 'string' && input.text.length <= 1000) await send('Input.insertText', { text: input.text }); return; }
          if (input.event === 'key') {
            if (!Object.prototype.hasOwnProperty.call(keys, input.key)) return;
            const [code, windowsVirtualKeyCode] = keys[input.key];
            const key = { key: input.key, code, windowsVirtualKeyCode };
            await send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, ...(input.key === 'Enter' ? { text: '\r' } : {}) });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }); return;
          }
          if (!['click', 'wheel'].includes(input.event) || !Number.isFinite(input.x) || !Number.isFinite(input.y)) return;
          const width = metadata?.deviceWidth, height = metadata?.deviceHeight;
          if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
          const point = { x: Math.max(0, Math.min(1, input.x)) * width, y: Math.max(0, Math.min(1, input.y)) * height };
          if (input.event === 'wheel') {
            if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy) || !Number.isFinite(input.dx * width) || !Number.isFinite(input.dy * height)) return;
            await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: input.dx * width, deltaY: input.dy * height }); return;
          }
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
        };
        // Input that a busy page has not taken a second after control ended is dropped.
        let turn = { until: Infinity };
        state.inputs.set(pageId, safe(input => {
          if (queuedInputs >= 120) return;
          queuedInputs++;
          const mine = turn;
          inputQueue = inputQueue.then(() => Date.now() < mine.until ? drive(input) : undefined).catch(() => {}).finally(() => { queuedInputs--; });
        }));
        let navigation = 0;
        const announce = safe(async () => {
          const n = ++navigation;
          // Emit the page before CDP starts, even if title() is slow or the page is navigating.
          title = ''; info();
          const loaded = await page.title().catch(() => '');
          if (!closed && n === navigation) { title = loaded; info(); }
          readHistory();
        });
        // A page that failed to load shows Chromium's own error address; the person asked for another one.
        const info = () => { const url = page.url(); if (!closed) state.send(2, { pageId, url: (url.startsWith('chrome-error:') && errorUrl ? errorUrl : url).slice(0, 16384), title: String(title).slice(0, 1000), ...dimensions(), ...history }); };
        const visitable = entry => !!entry && (entry.url === 'about:blank' || /^https?:/i.test(entry.url));
        const entries = async () => {
          const value = await cdp.send('Page.getNavigationHistory');
          return Array.isArray(value?.entries) && Number.isInteger(value.currentIndex) ? value : { entries: [], currentIndex: 0 };
        };
        const readHistory = safe(async () => {
          if (closed || !cdp) return;
          const { entries: list, currentIndex: at } = await entries();
          const back = visitable(list[at - 1]), forward = visitable(list[at + 1]), failed = visitable(list[at]) ? list[at].url : undefined;
          if (back === history.back && forward === history.forward && failed === errorUrl) return;
          errorUrl = failed; history = { ...history, back, forward }; info();
        });
        const setLoading = loading => { if (history.loading === loading) return; history = { ...history, loading }; info(); };
        // Phone commands. `open` waits until the page is there; the others only until the browser took them.
        const running = new Map();
        // Text the person pasted: whole or not at all, in turn with their taps, and never named in an answer.
        const paste = async command => {
          const { cmd } = command;
          let answered = false, started = false;
          const answer = (ok, code, marks) => { if (answered) return; answered = true; running.delete(cmd); state.send(0x15, { pageId, cmd, ok, ...(ok ? {} : { code }), ...(marks ? { marks } : {}) }); };
          running.set(cmd, code => { if (!started) answer(false, code); });
          return async () => {
            const marks = [];
            try {
              await ready; if (answered) return;
              if (closed || !cdp) { answer(false, 'no-page'); return; }
              if (typeof command.text !== 'string' || !command.text || Buffer.byteLength(command.text) > 32768) { answer(false, 'too-long'); return; }
              const at = await where(); if (at) marks.push(at);
              if (answered) return;
              if (opening) { answer(false, 'page-changed'); return; }
              started = true; await cdp.send('Input.insertText', { text: command.text });
              const then = await where(); if (then) marks.push(then);
              answer(true, undefined, marks);
            } catch { answer(false, started ? 'unknown' : 'no-page', marks); }
          };
        };
        let opening = 0;
        const navigate = async command => {
          const { cmd, action } = command;
          let answered = false, limit;
          const answer = (ok, code) => {
            if (answered) return; answered = true; if (action === 'open') opening--; clearTimeout(limit); running.delete(cmd);
            state.send(0x15, { pageId, cmd, ok, ...(ok ? {} : { code }) });
          };
          const abandon = code => { answer(false, code); void send('Page.stopLoading'); };
          running.set(cmd, abandon); if (action === 'open') opening++;
          try {
            await ready; if (answered) return;
            if (closed || !cdp) { answer(false, 'no-page'); return; }
            if (action === 'open') {
              if (typeof command.url !== 'string' || !/^https?:\/\//i.test(command.url)) { answer(false, 'bad-address'); return; }
              limit = setTimeout(() => abandon('load-failed'), 60000); limit.unref?.();
              const result = await cdp.send('Page.navigate', { url: command.url, transitionType: 'typed' });
              answer(!result?.errorText, /ERR_ABORTED/.test(result?.errorText || '') ? 'stopped' : 'load-failed'); return;
            }
            if (action === 'back' || action === 'forward') {
              const { entries: list, currentIndex: at } = await entries(), entry = list[at + (action === 'back' ? -1 : 1)];
              if (answered) return;
              if (!visitable(entry)) { answer(false, 'no-history'); return; }
              await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }); answer(true); return;
            }
            if (action === 'reload' || action === 'stop') { await cdp.send(action === 'reload' ? 'Page.reload' : 'Page.stopLoading'); answer(true); return; }
            answer(false, 'unknown');
          } catch { answer(false, closed ? 'no-page' : 'load-failed'); }
        };
        state.commands.set(pageId, safe((type, command) => {
          if (type === 0x16 && command.cmd === undefined) { turn.until = Date.now() + 1000; turn = { until: Infinity }; return; }
          if (typeof command.cmd !== 'string') return;
          if (type === 0x16) { running.get(command.cmd)?.('take-control'); return; }
          if (type === 0x11) return navigate(command);
          if (type !== 0x14) return;
          if (queuedInputs >= 120) { state.send(0x15, { pageId, cmd: command.cmd, ok: false, code: 'busy' }); return; }
          queuedInputs++;
          const run = paste(command);
          inputQueue = inputQueue.then(async () => (await run)()).catch(() => {}).finally(() => { queuedInputs--; });
        }));
        const nav = safe(frame => { if (frame === page.mainFrame()) announce(); });
        // Recording needs a look at the page after each picture: does a password field have the focus?
        // A picture counts only when the look before and the one after found the same document clear.
        // Where a secret was entered nothing is kept until the page moves on: a page can show it in ways no look finds.
        const kept = new Set(); let typed = false, failures = 0;
        let frameNo = 0, lookedAt = 0, looking = false, lookTimer, lastLook = 0, before;
        const lookSoon = () => {
          if (closed || looking || lookTimer || lookedAt === frameNo) return;
          lookTimer = setTimeout(safe(look), Math.max(0, 250 * 2 ** failures - (Date.now() - lastLook))); lookTimer.unref?.();
        };
        const look = async () => {
          lookTimer = undefined; looking = true; lastLook = Date.now();
          const n = frameNo; let limit;
          const found = await Promise.race([
            Promise.all([focusState(cdp, mainFrameId, 0), where()]).then(([focus, mark]) => ({ state: mark ? focus : 'unknown', mark })).catch(() => ({ state: 'unknown' })),
            new Promise(resolve => { limit = setTimeout(() => resolve({ state: 'unknown' }), 2000); limit.unref?.(); }),
          ]);
          clearTimeout(limit); looking = false; if (closed) return;
          if (found.mark) {
            const place = `${found.mark.doc}/${found.mark.entry}`;
            if (typed) { typed = false; if (kept.size >= 500) kept.delete(kept.values().next().value); kept.add(place); }
            if (kept.has(place)) found.state = 'password';
          }
          const record = found.state === 'clear' && before?.state === 'clear' && found.mark.doc === before.mark.doc && found.mark.entry === before.mark.entry;
          before = found;
          // A look can fail while a page changes. A still page sends no other picture, so it is looked at again.
          if (!found.mark && failures < 4) failures++;
          else { failures = 0; if (record || found.state !== 'clear') lookedAt = n; }
          state.send(0x17, { pageId, n, state: found.state, ...(found.mark ? { mark: found.mark } : {}), record });
          lookSoon();
        };
        const where = async () => {
          const [tree, past] = await Promise.all([cdp.send('Page.getFrameTree'), entries()]);
          const doc = tree?.frameTree?.frame?.loaderId, entry = past.entries[past.currentIndex]?.id;
          return typeof doc === 'string' && Number.isInteger(entry) ? { doc, entry } : undefined;
        };
        // Follows the focus from the page into its frames, in a world the page cannot see.
        const otherSites = new Map();
        const focusState = async (session, frameId, depth) => {
          if (depth > 10 || !frameId) return 'unknown';
          const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId, worldName: 'phren-focus' });
          const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression: FOCUS, contextId: executionContextId });
          if (exceptionDetails || !result) return 'unknown';
          if (result.value === 'typed') { typed = true; return 'password'; }
          if (result.type === 'string') return ['clear', 'password'].includes(result.value) ? result.value : 'unknown';
          if (!result.objectId) return 'unknown';
          const { node } = await session.send('DOM.describeNode', { objectId: result.objectId });
          Promise.resolve(session.send('Runtime.releaseObject', { objectId: result.objectId })).catch(() => {});
          const inner = node?.frameId; if (!inner) return 'unknown';
          try { return await focusState(session, inner, depth + 1); } catch {}
          const known = otherSites.get(inner);
          if (known) try { return await focusState(known, inner, depth + 1); } catch { otherSites.delete(inner); awaitStop(known); }
          for (const frame of page.frames()) {
            if (frame === page.mainFrame() || frame.parentFrame() === null) continue;
            let other;
            // Only a frame that runs in its own process has a session of its own.
            try { other = await context.newCDPSession(frame); } catch { continue; }
            const id = (await other.send('Page.getFrameTree').catch(() => undefined))?.frameTree?.frame?.id;
            if (id !== inner) { awaitStop(other); continue; }
            otherSites.set(inner, other); return focusState(other, inner, depth + 1);
          }
          return 'unknown';
        };
        const flush = () => { timer = undefined; if (closed || state.ended || !pending) return; const event = pending; pending = undefined; last = Date.now(); state.send(3, { pageId, n: ++frameNo, t: last, width: Math.round(event.metadata?.deviceWidth || dimensions().width), height: Math.round(event.metadata?.deviceHeight || dimensions().height) }, Buffer.from(event.data, 'base64')); lookSoon(); };
        const close = safe(() => {
          if (closed) return; closed = true; attached(); state.inputs.delete(pageId); state.commands.delete(pageId); clearTimeout(timer); clearTimeout(lookTimer); pending = undefined;
          for (const other of otherSites.values()) awaitStop(other); otherSites.clear();
          state.cleanup.delete(cleanup); state.send(4, { pageId }); page.off('framenavigated', nav); page.off('close', close); context.off('close', close);
          if (cdp) { awaitStop(cdp); }
        });
        const cleanup = () => close(); state.cleanup.add(cleanup);
        page.on('framenavigated', nav); page.on('close', close); context.on('close', close); announce();
        // The 'page' event fires while newPage() is still setting the page up, and CDP then answers
        // "Not attached to an active page"; retry briefly with a fresh session.
        for (const delay of [0, 100, 250, 500, 1000, 2000]) {
          if (delay) await new Promise(resolve => { const t = setTimeout(resolve, delay); t.unref?.(); });
          if (closed || state.ended) return;
          try {
            cdp = await context.newCDPSession(page);
            if (closed || state.ended) { awaitStop(cdp); return; }
            cdp.on('Page.screencastFrame', safe(event => {
              // CDP acknowledgements never wait for the Hook or phone.
              Promise.resolve(cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId })).catch(() => {});
              if (closed || state.ended) return;
              metadata = event.metadata; pending = event;
              if (!timer) { const delay = Math.max(0, 100 - (Date.now() - last)); if (!delay) flush(); else { timer = setTimeout(safe(flush), delay); timer.unref?.(); } }
            }));
            cdp.on('Page.frameStartedLoading', event => { if (event.frameId === mainFrameId) setLoading(true); });
            cdp.on('Page.frameStoppedLoading', event => { if (event.frameId === mainFrameId) { setLoading(false); announce(); } });
            cdp.on('Page.navigatedWithinDocument', event => { if (event.frameId === mainFrameId) readHistory(); });
            await cdp.send('Page.enable');
            mainFrameId = (await cdp.send('Page.getFrameTree'))?.frameTree?.frame?.id;
            await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: maxSide, maxHeight: maxSide });
            attached(); readHistory();
            return;
          } catch { if (cdp) awaitStop(cdp); cdp = undefined; }
        }
        close();
      }
      function awaitStop(cdp) { try { Promise.resolve(cdp.send('Page.stopScreencast')).catch(() => {}); Promise.resolve(cdp.detach()).catch(() => {}); } catch {} }
      function instrument(exports, parent) {
        try {
          const chromium = exports && exports.chromium;
          if (!chromium || wrapped.has(chromium)) return;
          wrapped.add(chromium);
          let version = '';
          try { version = load.call(Module, Module._resolveFilename('playwright-core/package.json', parent), parent).version || ''; } catch {}
          for (const name of ['launch', 'launchPersistentContext', 'connectOverCDP']) {
            const original = chromium[name]; if (typeof original !== 'function') continue;
            chromium[name] = async function (...args) {
              const result = await original.apply(this, args);
              safe(() => watchBrowser(result, name === 'connectOverCDP' ? false : name === 'launchPersistentContext' ? args[1]?.headless !== false : args[0]?.headless !== false, version))();
              return result;
            };
          }
        } catch {}
      }
      const load = Module._load;
      Module._load = function (...args) { const result = load.apply(this, args); try { if (/(?:playwright|playwright-core)/.test(String(args[0]))) instrument(result, args[1]); } catch {} return result; };
      module.exports.initPage = async ({ page } = {}) => {
        try {
          if (!page) return;
          const context = page.context(), browser = context.browser();
          watchBrowser(browser || context);
        } catch {}
      };
      globalThis[installed] = module.exports;
    } else module.exports.initPage = globalThis[installed].initPage;
  }
} catch { /* A preload must never break the program it observes. */ }
