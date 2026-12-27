/**
 * @license
 * Copyright 2017 Google Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { CDPSessionEvent } from '../api/CDPSession.js';
import { ARIAQueryHandler } from '../common/AriaQueryHandler.js';
import { DEBUG_PREFIXES } from '../common/Debug.js';
import { EventEmitter } from '../common/EventEmitter.js';
import { LazyArg } from '../common/LazyArg.js';
import { scriptInjector } from '../common/ScriptInjector.js';
import { PuppeteerURL, SOURCE_URL_REGEX, getSourcePuppeteerURLIfAvailable, getSourceUrlComment, isString, rebrowserGetUserGesture, rebrowserSetUserGesture, RebrowserCommandLineScript, UTILITY_WORLD_NAME, } from '../common/util.js';
import { AsyncIterableUtil } from '../util/AsyncIterableUtil.js';
import { DisposableStack, disposeSymbol } from '../util/disposable.js';
import { stringifyFunction } from '../util/Function.js';
import { Mutex } from '../util/Mutex.js';
import { Binding } from './Binding.js';
import { CdpElementHandle } from './ElementHandle.js';
import { CdpJSHandle } from './JSHandle.js';
import { addPageBinding, CDP_BINDING_PREFIX, createEvaluationError, valueFromPrimitiveRemoteObject, } from './utils.js';
let rebrowserFallbackWarned = false;
/**
 * @internal
 */
export class ExecutionContext extends EventEmitter {
    static #ariaQuerySelectorBinding;
    static getOrCreateAriaQuerySelectorBinding(logger) {
        return (this.#ariaQuerySelectorBinding ??= new Binding('__ariaQuerySelector', ARIAQueryHandler.queryOne, '', // custom init
        logger, { ownsArguments: true, ownsResult: true }));
    }
    static #ariaQuerySelectorAllBinding;
    static getOrCreateAriaQuerySelectorAllBinding(logger) {
        return (this.#ariaQuerySelectorAllBinding ??= new Binding('__ariaQuerySelectorAll', (async (element, selector) => {
            const env_1 = { stack: [], error: void 0, hasError: false };
            try {
                const stack = __addDisposableResource(env_1, new DisposableStack(), false);
                // The stack keeps these handles alive until the result array is created.
                const elements = await AsyncIterableUtil.collect(AsyncIterableUtil.map(ARIAQueryHandler.queryAll(element, selector), async (result) => {
                    return stack.use(result);
                }));
                return await element.realm.evaluateHandle((...elements) => {
                    return elements;
                }, ...elements);
            }
            catch (e_1) {
                env_1.error = e_1;
                env_1.hasError = true;
            }
            finally {
                __disposeResources(env_1);
            }
        }), '', // custom init
        logger, { ownsArguments: true, ownsResult: true }));
    }
    #client;
    #world;
    #id;
    _frameId;
    #name;
    #disposables = new DisposableStack();
    #logger;
    constructor(client, contextPayload, world, logger) {
        super(undefined, logger);
        this.#client = client;
        this.#world = world;
        this.#logger = logger;
        this.#id = contextPayload.id;
        if (contextPayload.name) {
            this.#name = contextPayload.name;
        }
        // rebrowser-patches: keep frameId to use later
        if (contextPayload.auxData?.frameId) {
            this._frameId = contextPayload.auxData?.frameId;
        }
        const clientEmitter = this.#disposables.use(new EventEmitter(this.#client));
        clientEmitter.on('Runtime.bindingCalled', this.#onBindingCalled.bind(this));
        if (process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] === '0') {
            clientEmitter.on('Runtime.executionContextDestroyed', async (event) => {
                if (event.executionContextId === this.#id) {
                    this[disposeSymbol]();
                }
            });
            clientEmitter.on('Runtime.executionContextsCleared', async () => {
                this[disposeSymbol]();
            });
        }
        clientEmitter.on('Runtime.consoleAPICalled', this.#onConsoleAPI.bind(this));
        clientEmitter.on(CDPSessionEvent.Disconnected, () => {
            this[disposeSymbol]();
        });
    }
    // Contains mapping from functions that should be bound to Puppeteer functions.
    #bindings = new Map();
    // If multiple waitFor are set up asynchronously, we need to wait for the
    // first one to set up the binding in the page before running the others.
    #mutex = new Mutex();
    async #addBinding(binding) {
        const env_2 = { stack: [], error: void 0, hasError: false };
        try {
            if (this.#bindings.has(binding.name)) {
                return;
            }
            const _ = __addDisposableResource(env_2, await this.#mutex.acquire(), false);
            try {
                await this.#client.send('Runtime.addBinding', this.#name
                    ? {
                        name: CDP_BINDING_PREFIX + binding.name,
                        executionContextName: this.#name,
                    }
                    : {
                        name: CDP_BINDING_PREFIX + binding.name,
                        executionContextId: this.#id,
                    });
                await this.evaluate(addPageBinding, 'internal', binding.name, CDP_BINDING_PREFIX);
                this.#bindings.set(binding.name, binding);
            }
            catch (error) {
                // We could have tried to evaluate in a context which was already
                // destroyed. This happens, for example, if the page is navigated while
                // we are trying to add the binding
                if (error instanceof Error) {
                    // Destroyed context.
                    if (error.message.includes('Execution context was destroyed')) {
                        return;
                    }
                    // Missing context.
                    if (error.message.includes('Cannot find context with specified id')) {
                        return;
                    }
                }
                this.#logger?.(DEBUG_PREFIXES.error)?.(error);
            }
        }
        catch (e_2) {
            env_2.error = e_2;
            env_2.hasError = true;
        }
        finally {
            __disposeResources(env_2);
        }
    }
    async #onBindingCalled(event) {
        if (event.executionContextId !== this.#id) {
            return;
        }
        let payload;
        try {
            payload = JSON.parse(event.payload);
        }
        catch {
            // The binding was either called by something in the page or it was
            // called before our wrapper was initialized.
            return;
        }
        const { type, name, seq, args, isTrivial } = payload;
        if (type !== 'internal') {
            this.emit('bindingcalled', event);
            return;
        }
        if (!this.#bindings.has(name)) {
            this.emit('bindingcalled', event);
            return;
        }
        try {
            const binding = this.#bindings.get(name);
            await binding?.run(this, seq, args, isTrivial);
        }
        catch (err) {
            this.#logger?.(DEBUG_PREFIXES.error)?.(err);
        }
    }
    get id() {
        return this.#id;
    }
    #onConsoleAPI(event) {
        if (event.executionContextId !== this.#id) {
            return;
        }
        this.emit('consoleapicalled', event);
    }
    #bindingsInstalled = false;
    #puppeteerUtil;
    /**
     * @internal
     */
    get puppeteerUtil() {
        let promise = Promise.resolve();
        // rebrowser-patches: these bindings are globals that the page can see, and only ARIA queries use them, which never run
        // in the page's own world, the one without a name (see ElementHandle.$$)
        const isPageWorld = !this.#name && process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] !== '0';
        if (!this.#bindingsInstalled && !isPageWorld) {
            promise = Promise.all([
                this.#addBindingWithoutThrowing(ExecutionContext.getOrCreateAriaQuerySelectorBinding(this.#logger)),
                this.#addBindingWithoutThrowing(ExecutionContext.getOrCreateAriaQuerySelectorAllBinding(this.#logger)),
            ]);
            this.#bindingsInstalled = true;
        }
        scriptInjector.inject(script => {
            if (this.#puppeteerUtil) {
                void this.#puppeteerUtil.then(handle => {
                    void handle.dispose();
                });
            }
            this.#puppeteerUtil = promise.then(() => {
                // rebrowser-patches: loading Puppeteer's own script is not an action
                return this.evaluateHandle(rebrowserSetUserGesture(new String(script), false));
            });
        }, !this.#puppeteerUtil);
        return this.#puppeteerUtil;
    }
    async #addBindingWithoutThrowing(binding) {
        try {
            await this.#addBinding(binding);
        }
        catch (err) {
            // If the binding cannot be added, the context is broken. We cannot
            // recover so we ignore the error.
            this.#logger?.(DEBUG_PREFIXES.error)?.(err);
        }
    }
    /**
     * Evaluates the given function.
     *
     * @example
     *
     * ```ts
     * const executionContext = await page.mainFrame().executionContext();
     * const result = await executionContext.evaluate(() => Promise.resolve(8 * 7))* ;
     * console.log(result); // prints "56"
     * ```
     *
     * @example
     * A string can also be passed in instead of a function:
     *
     * ```ts
     * console.log(await executionContext.evaluate('1 + 2')); // prints "3"
     * ```
     *
     * @example
     * Handles can also be passed as `args`. They resolve to their referenced object:
     *
     * ```ts
     * const oneHandle = await executionContext.evaluateHandle(() => 1);
     * const twoHandle = await executionContext.evaluateHandle(() => 2);
     * const result = await executionContext.evaluate(
     *   (a, b) => a + b,
     *   oneHandle,
     *   twoHandle,
     * );
     * await oneHandle.dispose();
     * await twoHandle.dispose();
     * console.log(result); // prints '3'.
     * ```
     *
     * @param pageFunction - The function to evaluate.
     * @param args - Additional arguments to pass into the function.
     * @returns The result of evaluating the function. If the result is an object,
     * a vanilla object containing the serializable properties of the result is
     * returned.
     */
    async evaluate(pageFunction, ...args) {
        return await this.#evaluate(true, pageFunction, ...args);
    }
    /**
     * Evaluates the given function.
     *
     * Unlike {@link ExecutionContext.evaluate | evaluate}, this method returns a
     * handle to the result of the function.
     *
     * This method may be better suited if the object cannot be serialized (e.g.
     * `Map`) and requires further manipulation.
     *
     * @example
     *
     * ```ts
     * const context = await page.mainFrame().executionContext();
     * const handle: JSHandle<typeof globalThis> = await context.evaluateHandle(
     *   () => Promise.resolve(self),
     * );
     * ```
     *
     * @example
     * A string can also be passed in instead of a function.
     *
     * ```ts
     * const handle: JSHandle<number> = await context.evaluateHandle('1 + 2');
     * ```
     *
     * @example
     * Handles can also be passed as `args`. They resolve to their referenced object:
     *
     * ```ts
     * const bodyHandle: ElementHandle<HTMLBodyElement> =
     *   await context.evaluateHandle(() => {
     *     return document.body;
     *   });
     * const stringHandle: JSHandle<string> = await context.evaluateHandle(
     *   body => body.innerHTML,
     *   body,
     * );
     * console.log(await stringHandle.jsonValue()); // prints body's innerHTML
     * // Always dispose your garbage! :)
     * await bodyHandle.dispose();
     * await stringHandle.dispose();
     * ```
     *
     * @param pageFunction - The function to evaluate.
     * @param args - Additional arguments to pass into the function.
     * @returns A {@link JSHandle | handle} to the result of evaluating the
     * function. If the result is a `Node`, then this will return an
     * {@link ElementHandle | element handle}.
     */
    async evaluateHandle(pageFunction, ...args) {
        return await this.#evaluate(false, pageFunction, ...args);
    }
    // rebrowser-patches: how a binding answers the page: without a user gesture (see rebrowserSetUserGesture()) and only in
    // the document that called it
    forBindingCall() {
        const evaluate = async (returnByValue, pageFunction, args) => {
            if (this.#world.context !== this) {
                throw new Error('Execution context was destroyed.');
            }
            return await this.#evaluate(returnByValue, rebrowserSetUserGesture(pageFunction, false), ...args);
        };
        const context = {
            forBindingCall: () => {
                return context;
            },
            evaluate: (pageFunction, ...args) => {
                return evaluate(true, pageFunction, args);
            },
            evaluateHandle: (pageFunction, ...args) => {
                return evaluate(false, pageFunction, args);
            },
        };
        return context;
    }
    async __re__getMainWorld({ client, frameId, isWorker = false }) {
        // rebrowser-patches: learn the main world's context id without running anything in the page, so there is
        // nothing for page scripts to notice. Only if that can't work (e.g. Chrome changes its object id format), fall back
        // to the binding handshake.
        for (let attempt = 1;; attempt++) {
            try {
                const contextId = await this.__re__getMainWorldIdByObject({ client, frameId, isWorker });
                if (contextId)
                    return contextId;
                break;
            }
            catch (error) {
                process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][getMainWorld] object lookup failed (attempt = ${attempt}):`, error);
                // A frame that goes away or navigates during the lookup is no reason for the handshake, which touches every
                // frame of the page: give up if the frame or the target is gone, else look again. Only a Chrome that doesn't know one
                // of the commands needs the handshake.
                const message = String(error?.message);
                if (/wasn't found|not (supported|implemented|allowed)/i.test(message))
                    break;
                if (attempt >= 5 || /No frame for given id|Session with given id|closed|crashed/i.test(message))
                    throw error;
            }
        }
        if (!rebrowserFallbackWarned) {
            rebrowserFallbackWarned = true;
            console.warn('[rebrowser-patches] could not look up the page\'s context id without touching the page; falling back to a binding handshake that page scripts can notice. Please report this with your Chrome version. REBROWSER_PATCHES_RUNTIME_FIX_MODE=alwaysIsolated avoids it.');
        }
        return this.__re__getMainWorldByBinding({ client, frameId, isWorker });
    }
    // A worker evaluates `this` in its only context. A frame reads `document` in Puppeteer's own world and resolves that
    // node again without a context, which lands in the frame's main world. Either way the remote object id is
    // "<isolate>.<contextId>.<id>".
    async __re__getMainWorldIdByObject({ client, frameId, isWorker }) {
        const objectGroup = 'g' + Math.random().toString(36).slice(2);
        let objectId;
        try {
            if (isWorker) {
                objectId = (await client.send('Runtime.evaluate', { expression: 'this', objectGroup })).result.objectId;
            }
            else {
                const { executionContextId } = await client.send('Page.createIsolatedWorld', { frameId, worldName: UTILITY_WORLD_NAME, grantUniveralAccess: true });
                const { result } = await client.send('Runtime.evaluate', { expression: 'document', contextId: executionContextId, objectGroup });
                const { node } = await client.send('DOM.describeNode', { objectId: result.objectId });
                objectId = (await client.send('DOM.resolveNode', { backendNodeId: node.backendNodeId, objectGroup })).object.objectId;
            }
        }
        finally {
            client.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => { });
        }
        const match = /^-?\d+\.(\d+)\.\d+$/.exec(objectId || '');
        process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][getMainWorldIdByObject] frameId = ${frameId}, objectId = ${objectId}`);
        return match ? Number(match[1]) : undefined;
    }
    async __re__getMainWorldByBinding({ client, frameId, isWorker = false }) {
        let contextId;
        let identifier;
        // random name to make it harder to detect for any 3rd party script by watching window object and events
        const randomName = [...Array(Math.floor(Math.random() * (10 + 1)) + 10)].map(() => Math.random().toString(36)[2]).join('');
        process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][getMainWorld] binding name = ${randomName}`);
        // add the binding
        await client.send('Runtime.addBinding', {
            name: randomName,
        });
        // listen for 'Runtime.bindingCalled' event
        const bindingCalledHandler = ({ name, payload, executionContextId }) => {
            process.env['REBROWSER_PATCHES_DEBUG'] && console.log('[rebrowser-patches][bindingCalledHandler]', {
                name,
                payload,
                executionContextId
            });
            if (contextId > 0) {
                // already acquired the id
                return;
            }
            if (name !== randomName) {
                // ignore irrelevant bindings
                return;
            }
            if (payload !== frameId) {
                // ignore irrelevant frames
                return;
            }
            contextId = executionContextId;
            // remove this listener
            client.off('Runtime.bindingCalled', bindingCalledHandler);
        };
        client.on('Runtime.bindingCalled', bindingCalledHandler);
        try {
            if (isWorker) {
                // workers don't support `Page.addScriptToEvaluateOnNewDocument` and `Page.createIsolatedWorld`, but there are no iframes inside of them, so it's safe to just use Runtime.evaluate
                await client.send('Runtime.evaluate', {
                    expression: `this['${randomName}']('${frameId}')`,
                });
            }
            else {
                // we could call the binding right from `addScriptToEvaluateOnNewDocument`, but this way it will be called in all existing frames and it's hard to distinguish children from the parent
                // use `window`, not `self`: pages can reassign `self` (or make it throw, e.g. LavaMoat scuttling), `window` is unforgeable
                ({ identifier } = await client.send('Page.addScriptToEvaluateOnNewDocument', {
                    source: `document.addEventListener('${randomName}', (e) => e.detail && window['${randomName}'](e.detail.frameId), { once: true })`,
                    runImmediately: true,
                }));
                // create new isolated world for this frame
                const createIsolatedWorldResult = await client.send('Page.createIsolatedWorld', {
                    frameId,
                    // use randomName for worldName to distinguish from normal utility world
                    worldName: randomName,
                    grantUniveralAccess: true,
                });
                // emit event in the specific frame from the isolated world
                await client.send('Runtime.evaluate', {
                    expression: `document.dispatchEvent(new CustomEvent('${randomName}', { detail: { frameId: '${frameId}' } }))`,
                    contextId: createIsolatedWorldResult.executionContextId,
                });
            }
        }
        finally {
            // don't leave the handshake behind: a native function with a random name on the global object is easy to spot,
            // and the binding and the listener were added to every document of this session (an event without details uses
            // up the listener)
            const ignore = () => { };
            client.off('Runtime.bindingCalled', bindingCalledHandler);
            client.send('Runtime.removeBinding', { name: randomName }).catch(ignore);
            if (identifier)
                client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(ignore);
            if (isWorker) {
                client.send('Runtime.evaluate', { expression: `delete this['${randomName}']` }).catch(ignore);
            }
            else {
                client.send('Page.addScriptToEvaluateOnNewDocument', { source: `delete window['${randomName}']; document.dispatchEvent(new CustomEvent('${randomName}'))`, runImmediately: true })
                    .then((script) => client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier }))
                    .catch(ignore);
            }
        }
        process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][getMainWorld] result:`, { contextId });
        return contextId;
    }
    async __re__getIsolatedWorld({ client, frameId, worldName }) {
        const createIsolatedWorldResult = await client.send('Page.createIsolatedWorld', {
            frameId,
            worldName,
            grantUniveralAccess: true,
        });
        process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][getIsolatedWorld] result:`, createIsolatedWorldResult);
        return createIsolatedWorldResult.executionContextId;
    }
    // rebrowser-patches: get context id if it's missing. Concurrent callers share one lookup: each one would create its own
    // isolated world, and handles from one world don't work in another.
    #acquiring;
    async acquireContextId() {
        if (this.#id < 0) {
            this.#acquiring ??= this.#acquireContextId().finally(() => {
                this.#acquiring = undefined;
            });
            await this.#acquiring;
        }
    }
    async #acquireContextId(tryCount = 1) {
        const fixMode = process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] || 'addBinding';
        process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][acquireContextId] id = ${this.#id}, name = ${this.#name}, fixMode = ${fixMode}, tryCount = ${tryCount}`);
        let contextId;
        let tryAgain = true;
        let errorMessage = 'N/A';
        if (fixMode === 'addBinding') {
            try {
                if (this.#id === -2) {
                    // isolated world
                    contextId = await this.__re__getIsolatedWorld({
                        client: this.#client,
                        frameId: this._frameId,
                        worldName: this.#name,
                    });
                }
                else {
                    // main world
                    contextId = await this.__re__getMainWorld({
                        client: this.#client,
                        frameId: this._frameId,
                        isWorker: this.#id === -3,
                    });
                }
            }
            catch (error) {
                process.env['REBROWSER_PATCHES_DEBUG'] && console.error('[rebrowser-patches][acquireContextId] error:', error);
                errorMessage = error.message;
                if (error instanceof Error) {
                    if (error.message.includes('No frame for given id found') ||
                        error.message.includes('Target closed') ||
                        error.message.includes('Session closed')) {
                        // target doesn't exist anymore, don't try again
                        tryAgain = false;
                    }
                }
                this.#logger?.(DEBUG_PREFIXES.error)?.(error);
            }
        }
        else if (fixMode === 'alwaysIsolated') {
            if (this.#id === -3) {
                throw new Error('[rebrowser-patches] web workers are not supported in alwaysIsolated mode');
            }
            contextId = await this.__re__getIsolatedWorld({
                client: this.#client,
                frameId: this._frameId,
                worldName: this.#name,
            });
        }
        else if (fixMode === 'enableDisable') {
            const executionContextCreatedHandler = ({ context }) => {
                process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][executionContextCreated] this.#id = ${this.#id}, name = ${this.#name}, contextId = ${contextId}, event.context.id = ${context.id}`);
                if (contextId > 0) {
                    // already acquired the id
                    return;
                }
                if (this.#id === -1) {
                    // main world of this frame
                    if (context.auxData && context.auxData['isDefault'] && context.auxData['frameId'] === this._frameId) {
                        contextId = context.id;
                    }
                }
                else if (this.#id === -2) {
                    // utility world of this frame
                    if (this.#name === context.name && context.auxData?.['frameId'] === this._frameId) {
                        contextId = context.id;
                    }
                }
                else if (this.#id === -3) {
                    // web worker
                    contextId = context.id;
                }
            };
            this.#client.on('Runtime.executionContextCreated', executionContextCreatedHandler);
            await this.#client.send('Runtime.enable');
            await this.#client.send('Runtime.disable');
            this.#client.off('Runtime.executionContextCreated', executionContextCreatedHandler);
        }
        if (!contextId) {
            if (!tryAgain || tryCount >= 3) {
                throw new Error(`[rebrowser-patches] acquireContextId failed (tryAgain = ${tryAgain}, tryCount = ${tryCount}), errorMessage: ${errorMessage}`);
            }
            process.env['REBROWSER_PATCHES_DEBUG'] && console.log(`[rebrowser-patches][acquireContextId] failed, try again (tryCount = ${tryCount})`);
            return this.#acquireContextId(tryCount + 1);
        }
        this.#id = contextId;
    }
    async #evaluate(returnByValue, pageFunction, ...args) {
        // rebrowser-patches: the context id is missing, look it up. The next document may belong to another site, so if this one
        // is replaced meanwhile, the call must not go on there.
        if (this.#id < 0) {
            const error = await this.acquireContextId().then(() => {
                return undefined;
            }, (error) => {
                return error;
            });
            if (this.#world.context !== this ||
                error?.message.includes('No frame for given id found')) {
                throw new Error('Execution context was destroyed, most likely because of a navigation.');
            }
            if (error) {
                throw error;
            }
        }
        const sourceUrlComment = getSourceUrlComment(getSourcePuppeteerURLIfAvailable(pageFunction)?.toString() ??
            PuppeteerURL.INTERNAL_URL);
        if (isString(pageFunction)) {
            const contextId = this.#id;
            const expression = pageFunction;
            const expressionWithSourceUrl = SOURCE_URL_REGEX.test(expression)
                ? expression
                : `${expression}\n${sourceUrlComment}\n`;
            const { exceptionDetails, result: remoteObject } = await this.#client
                .send('Runtime.evaluate', {
                expression: expressionWithSourceUrl,
                contextId,
                returnByValue,
                awaitPromise: true,
                userGesture: rebrowserGetUserGesture(pageFunction, !this.#name),
                ...(pageFunction instanceof RebrowserCommandLineScript && {
                    includeCommandLineAPI: true,
                }),
            })
                .catch(rewriteError);
            if (exceptionDetails) {
                throw createEvaluationError(exceptionDetails);
            }
            if (returnByValue) {
                return valueFromPrimitiveRemoteObject(remoteObject);
            }
            return this.#world.createCdpHandle(remoteObject);
        }
        const functionDeclaration = stringifyFunction(pageFunction);
        const functionDeclarationWithSourceUrl = SOURCE_URL_REGEX.test(functionDeclaration)
            ? functionDeclaration
            : `${functionDeclaration}\n${sourceUrlComment}\n`;
        let callFunctionOnPromise;
        try {
            callFunctionOnPromise = this.#client.send('Runtime.callFunctionOn', {
                functionDeclaration: functionDeclarationWithSourceUrl,
                executionContextId: this.#id,
                // LazyArgs are used only internally and should not affect the order
                // evaluate calls for the public APIs.
                arguments: args.some(arg => {
                    return arg instanceof LazyArg;
                })
                    ? await Promise.all(args.map(arg => {
                        return convertArgumentAsync(this, arg);
                    }))
                    : args.map(arg => {
                        return convertArgument(this, arg);
                    }),
                returnByValue,
                awaitPromise: true,
                userGesture: rebrowserGetUserGesture(pageFunction, !this.#name),
            });
        }
        catch (error) {
            if (error instanceof TypeError &&
                error.message.startsWith('Converting circular structure to JSON')) {
                error.message += ' Recursive objects are not allowed.';
            }
            throw error;
        }
        const { exceptionDetails, result: remoteObject } = await callFunctionOnPromise.catch(rewriteError);
        if (exceptionDetails) {
            throw createEvaluationError(exceptionDetails);
        }
        if (returnByValue) {
            return valueFromPrimitiveRemoteObject(remoteObject);
        }
        return this.#world.createCdpHandle(remoteObject);
        async function convertArgumentAsync(context, arg) {
            if (arg instanceof LazyArg) {
                arg = await arg.get(context);
            }
            return convertArgument(context, arg);
        }
        function convertArgument(context, arg) {
            if (typeof arg === 'bigint') {
                return { unserializableValue: `${arg.toString()}n` };
            }
            if (Object.is(arg, -0)) {
                return { unserializableValue: '-0' };
            }
            if (Object.is(arg, Infinity)) {
                return { unserializableValue: 'Infinity' };
            }
            if (Object.is(arg, -Infinity)) {
                return { unserializableValue: '-Infinity' };
            }
            if (Object.is(arg, NaN)) {
                return { unserializableValue: 'NaN' };
            }
            const objectHandle = arg && (arg instanceof CdpJSHandle || arg instanceof CdpElementHandle)
                ? arg
                : null;
            if (objectHandle) {
                if (objectHandle.realm !== context.#world) {
                    throw new Error('JSHandles can be evaluated only in the context they were created!');
                }
                if (objectHandle.disposed) {
                    throw new Error('JSHandle is disposed!');
                }
                if (objectHandle.remoteObject().unserializableValue) {
                    return {
                        unserializableValue: objectHandle.remoteObject().unserializableValue,
                    };
                }
                if (!objectHandle.remoteObject().objectId) {
                    return { value: objectHandle.remoteObject().value };
                }
                return { objectId: objectHandle.remoteObject().objectId };
            }
            return { value: arg };
        }
    }
    [disposeSymbol]() {
        this.#disposables.dispose();
        this.emit('disposed', undefined);
        super[disposeSymbol]();
    }
}
const rewriteError = (error) => {
    if (error.message.includes('Object reference chain is too long')) {
        return { result: { type: 'undefined' } };
    }
    if (error.message.includes("Object couldn't be returned by value")) {
        return { result: { type: 'undefined' } };
    }
    if (error.message.endsWith('Cannot find context with specified id') ||
        error.message.endsWith('Inspected target navigated or closed')) {
        throw new Error('Execution context was destroyed, most likely because of a navigation.');
    }
    throw error;
};
//# sourceMappingURL=ExecutionContext.js.map