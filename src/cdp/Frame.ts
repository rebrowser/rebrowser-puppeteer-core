/**
 * @license
 * Copyright 2017 Google Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Protocol} from 'devtools-protocol';

import {firstValueFrom, from, raceWith} from '../../third_party/rxjs/rxjs.js';
import type {CDPSession} from '../api/CDPSession.js';
import type {DeviceRequestPrompt} from '../api/DeviceRequestPrompt.js';
import type {ElementHandle} from '../api/ElementHandle.js';
import type {SetContentWaitForOptions, WaitForOptions} from '../api/Frame.js';
import {Frame, FrameEvent, throwIfDetached} from '../api/Frame.js';
import type {HTTPResponse} from '../api/HTTPResponse.js';
import type {WaitTimeoutOptions} from '../api/Page.js';
import {DEBUG_PREFIXES, type Logger} from '../common/Debug.js';
import {UnsupportedOperation} from '../common/Errors.js';
import {
  fromAbortSignal,
  RebrowserCommandLineScript,
  rebrowserSetUserGesture,
  UTILITY_WORLD_NAME,
} from '../common/util.js';
import type {Realm} from '../puppeteer-core.js';
import {Deferred} from '../util/Deferred.js';
import {disposeSymbol} from '../util/disposable.js';
import {isErrorLike} from '../util/ErrorLike.js';

import {Accessibility} from './Accessibility.js';
import type {Binding} from './Binding.js';
import type {CdpPreloadScript} from './CdpPreloadScript.js';
import type {CdpDeviceRequestPromptManager} from './DeviceRequestPrompt.js';
import type {FrameManager} from './FrameManager.js';
import {FrameManagerEvent} from './FrameManagerEvents.js';
import type {IsolatedWorldChart} from './IsolatedWorld.js';
import {IsolatedWorld} from './IsolatedWorld.js';
import {MAIN_WORLD, PUPPETEER_WORLD} from './IsolatedWorlds.js';
import {
  LifecycleWatcher,
  type PuppeteerLifeCycleEvent,
} from './LifecycleWatcher.js';
import type {CdpPage} from './Page.js';
import {CDP_BINDING_PREFIX} from './utils.js';

/**
 * @internal
 */
export class CdpFrame extends Frame {
  #url = '';
  #detached = false;
  #client: CDPSession;

  _frameManager: FrameManager;
  _loaderId = '';
  // rebrowser-patches: a new frame has an empty document until its page arrives. Runtime events would tell about contexts only
  // then, or when another frame looks into the empty document before. So what runs in the frame waits for one of both.
  _rebrowserIsNew = true;
  // tells calls of exposed functions apart, see rebrowserAddPageBinding()
  _rebrowserKey?: string;
  // a frame that moves to another process starts there with an empty document, too
  _rebrowserEmptyLoaderId?: string;
  _rebrowserSetReady(isNewDocument = false): void {
    if (
      !isNewDocument &&
      (!this._rebrowserIsNew || this.worlds[MAIN_WORLD].context)
    ) {
      return;
    }
    this._rebrowserIsNew = false;
    if (process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] !== '0') {
      this.worlds[MAIN_WORLD]._rebrowserCreateContext();
      this.worlds[PUPPETEER_WORLD]._rebrowserCreateContext();
    }
  }
  // The script for new documents in Puppeteer's own world (see FrameManager) runs when the page's world is created. If that was
  // before Puppeteer connected, only what the page has put into the document can tell.
  async _rebrowserIsUsed(wait = false): Promise<boolean> {
    const client = this.#client;
    const {executionContextId} = await client.send('Page.createIsolatedWorld', {
      frameId: this._id,
      worldName: UTILITY_WORLD_NAME,
      grantUniveralAccess: true,
    });
    const {result} = await client.send(
      'Runtime.evaluate',
      {
        expression: `(empty => globalThis.usedDocument === empty || !!(empty.head?.firstChild || empty.body?.firstChild) || ${wait} && new Promise(resolve => {
          globalThis.onUsed = () => resolve(document === empty);
        }))(document)`,
        contextId: executionContextId,
        awaitPromise: wait,
        returnByValue: true,
      },
      // the page may take longer than protocolTimeout
      wait ? {timeout: 0} : undefined,
    );
    // the answer may be about the next document
    await this._frameManager._rebrowserEventsHandled();
    if (result.value === true && client === this.#client && !this.#detached) {
      this._rebrowserSetReady();
    }
    return !this._rebrowserIsNew;
  }
  #rebrowserWatching?: CDPSession;
  _rebrowserWatch(): void {
    // Runtime.enable creates the worlds of all frames, so the enableDisable mode can only wait for the page
    if (
      this.#rebrowserWatching !== this.#client &&
      process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] !== 'enableDisable'
    ) {
      this.#rebrowserWatching = this.#client;
      // If the page comes first, this fails or tells that the document is another one.
      this._rebrowserIsUsed(true).catch(() => {});
    }
  }
  _lifecycleEvents = new Set<string>();

  override _id: string;
  override _parentId?: string;
  override accessibility: Accessibility;

  worlds: IsolatedWorldChart;
  extensionWorlds: Record<string, IsolatedWorld> = {};
  #logger: Logger;

  constructor(
    frameManager: FrameManager,
    frameId: string,
    parentFrameId: string | undefined,
    client: CDPSession,
    logger: Logger,
  ) {
    super(logger);
    this._frameManager = frameManager;
    this.#url = '';
    this._id = frameId;
    this._parentId = parentFrameId;
    this.#detached = false;
    this.#client = client;
    this.#logger = logger;

    this._loaderId = '';
    this.worlds = {
      [MAIN_WORLD]: new IsolatedWorld(
        this,
        this._frameManager.timeoutSettings,
        MAIN_WORLD,
        logger,
      ),
      [PUPPETEER_WORLD]: new IsolatedWorld(
        this,
        this._frameManager.timeoutSettings,
        PUPPETEER_WORLD,
        logger,
      ),
    };

    this.accessibility = new Accessibility(
      this.worlds[MAIN_WORLD],
      frameId,
      logger,
    );

    this.on(FrameEvent.FrameSwappedByActivation, () => {
      // Emulate loading process for swapped frames.
      this._onLoadingStarted();
      this._onLoadingStopped();
    });

    this.registerWorldListeners(this.worlds[MAIN_WORLD]);
  }

  /**
   * @internal
   */
  registerWorldListeners(world: IsolatedWorld): void {
    world.emitter.on('consoleapicalled', event => {
      this._frameManager.emit(FrameManagerEvent.ConsoleApiCalled, [
        world,
        event,
      ]);
    });

    world.emitter.on('bindingcalled', event => {
      this._frameManager.emit(FrameManagerEvent.BindingCalled, [world, event]);
    });
  }

  /**
   * This is used internally in DevTools.
   *
   * @internal
   */
  _client(): CDPSession {
    return this.#client;
  }

  /**
   * Updates the frame ID with the new ID. This happens when the main frame is
   * replaced by a different frame.
   */
  updateId(id: string): void {
    this._id = id;
  }

  updateClient(client: CDPSession): void {
    // rebrowser-patches: the document that is still there keeps its contexts, the next one arrives in the new session
    this._rebrowserIsNew ||= client !== this.#client;
    this.#client = client;
  }

  override page(): CdpPage {
    return this._frameManager.page();
  }

  @throwIfDetached
  override async goto(
    url: string,
    options: {
      referer?: string;
      referrerPolicy?: string;
      timeout?: number;
      waitUntil?: PuppeteerLifeCycleEvent | PuppeteerLifeCycleEvent[];
      signal?: AbortSignal;
    } = {},
  ): Promise<HTTPResponse | null> {
    if (!this.page()._isUrlAllowed(url)) {
      throw new Error(
        `Navigation to ${url} is blocked by blocklist/allowlist rules`,
      );
    }

    const {
      referer = this._frameManager.networkManager.extraHTTPHeaders()['referer'],
      referrerPolicy = this._frameManager.networkManager.extraHTTPHeaders()[
        'referer-policy'
      ],
      waitUntil = ['load'],
      timeout = this._frameManager.timeoutSettings.navigationTimeout(),
      signal,
    } = options;
    signal?.throwIfAborted();

    let ensureNewDocumentNavigation = false;
    const watcher = new LifecycleWatcher(
      this._frameManager.networkManager,
      this,
      waitUntil,
      timeout,
      signal,
    );
    try {
      let error = await Deferred.race([
        navigate(
          this.#client,
          url,
          referer,
          referrerPolicy ? referrerPolicyToProtocol(referrerPolicy) : undefined,
          this._id,
        ),
        watcher.terminationPromise(),
      ]);
      if (!error) {
        error = await Deferred.race([
          watcher.terminationPromise(),
          ensureNewDocumentNavigation
            ? watcher.newDocumentNavigationPromise()
            : watcher.sameDocumentNavigationPromise(),
        ]);
      }
      if (error) {
        throw error;
      }
      const result = await Deferred.race<
        Error | HTTPResponse | null | undefined
      >([watcher.terminationPromise(), watcher.navigationResponse()]);
      if (result instanceof Error) {
        throw result;
      }
      return result ?? null;
    } finally {
      watcher.dispose();
    }

    async function navigate(
      client: CDPSession,
      url: string,
      referrer: string | undefined,
      referrerPolicy: Protocol.Page.ReferrerPolicy | undefined,
      frameId: string,
    ): Promise<Error | null> {
      try {
        const response = await client.send('Page.navigate', {
          url,
          referrer,
          frameId,
          referrerPolicy,
        });
        ensureNewDocumentNavigation = !!response.loaderId;
        if (response.errorText === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE') {
          return null;
        }
        return response.errorText
          ? new Error(`${response.errorText} at ${url}`)
          : null;
      } catch (error) {
        if (isErrorLike(error)) {
          return error;
        }
        throw error;
      }
    }
  }

  @throwIfDetached
  override async waitForNavigation(
    options: WaitForOptions = {},
  ): Promise<HTTPResponse | null> {
    const {
      waitUntil = ['load'],
      timeout = this._frameManager.timeoutSettings.navigationTimeout(),
      signal,
    } = options;
    const watcher = new LifecycleWatcher(
      this._frameManager.networkManager,
      this,
      waitUntil,
      timeout,
      signal,
    );
    try {
      const error = await Deferred.race([
        watcher.terminationPromise(),
        ...(options.ignoreSameDocumentNavigation
          ? []
          : [watcher.sameDocumentNavigationPromise()]),
        watcher.newDocumentNavigationPromise(),
      ]);
      if (error) {
        throw error;
      }
      const result = await Deferred.race<
        Error | HTTPResponse | null | undefined
      >([watcher.terminationPromise(), watcher.navigationResponse()]);
      if (result instanceof Error) {
        throw result;
      }
      return result || null;
    } finally {
      watcher.dispose();
    }
  }

  override get client(): CDPSession {
    return this.#client;
  }

  override mainRealm(): IsolatedWorld {
    return this.worlds[MAIN_WORLD];
  }

  override isolatedRealm(): IsolatedWorld {
    return this.worlds[PUPPETEER_WORLD];
  }

  @throwIfDetached
  override async setContent(
    html: string,
    options: SetContentWaitForOptions = {},
  ): Promise<void> {
    const {
      waitUntil = ['load'],
      timeout = this._frameManager.timeoutSettings.navigationTimeout(),
      signal,
    } = options;
    signal?.throwIfAborted();

    // We rely upon the fact that the document is reopened, which resets the
    // frame lifecycle with an "init" lifecycle event.
    // @see https://crrev.com/608658
    await firstValueFrom(
      from(this.setFrameContent(html)).pipe(raceWith(fromAbortSignal(signal))),
    );

    const watcher = new LifecycleWatcher(
      this._frameManager.networkManager,
      this,
      waitUntil,
      timeout,
      signal,
    );
    try {
      const error = await Deferred.race<void | Error | undefined>([
        watcher.terminationPromise(),
        watcher.lifecyclePromise(),
      ]);
      if (error) {
        throw error;
      }
    } finally {
      watcher.dispose();
    }
  }

  /**
   * @internal
   */
  override async setFrameContent(content: string): Promise<void> {
    // Writing the content from the page would go through document.write, which
    // makes Chrome treat parser-blocking cross-site scripts in it as an
    // intervention candidate and may block them outright.
    await this.#client.send('Page.setDocumentContent', {
      frameId: this._id,
      html: content,
    });
  }

  override url(): string {
    return this.#url;
  }

  override parentFrame(): CdpFrame | null {
    return this._frameManager._frameTree.parentFrame(this._id) || null;
  }

  override childFrames(): CdpFrame[] {
    return this._frameManager._frameTree.childFrames(this._id);
  }

  #deviceRequestPromptManager(): CdpDeviceRequestPromptManager {
    return this._frameManager._deviceRequestPromptManager(this.#client);
  }

  @throwIfDetached
  async addPreloadScript(preloadScript: CdpPreloadScript): Promise<void> {
    const parentFrame = this.parentFrame();
    if (parentFrame && this.#client === parentFrame.client) {
      return;
    }
    if (preloadScript.getIdForFrame(this)) {
      return;
    }
    const {identifier} = await this.#client.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: preloadScript.source,
        ...(preloadScript._rebrowserIsCommandLineScript && {
          includeCommandLineAPI: true,
        }),
      },
    );
    preloadScript.setIdForFrame(this, identifier);
  }

  // rebrowser-patches: for scripts of Puppeteer itself. If the document is replaced meanwhile, they go on in the next one,
  // which code of the caller must not do (see ExecutionContext.#evaluate()).
  async #rebrowserEvaluate(
    pageFunction: string | ((...args: any[]) => unknown),
    ...args: unknown[]
  ): Promise<unknown> {
    // the page that is still to come gets the scripts for new documents
    if (
      this._rebrowserIsNew &&
      process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] !== '0' &&
      !(await this._rebrowserIsUsed().catch(() => {
        return !this._rebrowserIsNew;
      }))
    ) {
      return;
    }
    for (let triesLeft = 3; ; triesLeft--) {
      const client = this.#client;
      try {
        return await this.evaluate(pageFunction, ...args);
      } catch (error) {
        if (
          !triesLeft ||
          process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] === '0' ||
          (client === this.#client &&
            !(error as Error).message.includes(
              'Execution context was destroyed',
            ))
        ) {
          throw error;
        }
      }
    }
  }

  @throwIfDetached
  async addExposedFunctionBinding(binding: Binding): Promise<void> {
    // If a frame has not started loading, it might never start. Rely on
    // addScriptToEvaluateOnNewDocument in that case.
    if (this !== this._frameManager.mainFrame() && !this._hasStartedLoading) {
      return;
    }
    const isPatched = process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] !== '0';
    await Promise.all([
      !isPatched &&
        this.#client.send('Runtime.addBinding', {
          name: CDP_BINDING_PREFIX + binding.name,
        }),
      this.#rebrowserEvaluate(
        rebrowserSetUserGesture(
          isPatched
            ? new RebrowserCommandLineScript(binding.initSource)
            : new String(binding.initSource),
          false,
        ) as string,
      )
        .then(key => {
          if (key) {
            this._rebrowserKey = String(key);
          }
        })
        .catch(error => {
          this.#logger?.(DEBUG_PREFIXES.error)?.(error);
        }),
    ]);
  }

  @throwIfDetached
  async removeExposedFunctionBinding(binding: Binding): Promise<void> {
    // If a frame has not started loading, it might never start. Rely on
    // addScriptToEvaluateOnNewDocument in that case.
    if (this !== this._frameManager.mainFrame() && !this._hasStartedLoading) {
      return;
    }
    await Promise.all([
      process.env['REBROWSER_PATCHES_RUNTIME_FIX_MODE'] === '0' &&
        this.#client.send('Runtime.removeBinding', {
          name: CDP_BINDING_PREFIX + binding.name,
        }),
      this.#rebrowserEvaluate(
        rebrowserSetUserGesture((name: string) => {
          // Removes the dangling Puppeteer binding wrapper.
          // @ts-expect-error: In a different context.
          globalThis[name] = undefined;
        }, false),
        binding.name,
      ).catch(error => {
        this.#logger?.(DEBUG_PREFIXES.error)?.(error);
      }),
    ]);
  }

  @throwIfDetached
  override async waitForDevicePrompt(
    options: WaitTimeoutOptions = {},
  ): Promise<DeviceRequestPrompt> {
    return await this.#deviceRequestPromptManager().waitForDevicePrompt(
      options,
    );
  }

  _navigated(framePayload: Protocol.Page.Frame): void {
    this._name = framePayload.name;
    this.#url = `${framePayload.url}${framePayload.urlFragment || ''}`;
  }

  _navigatedWithinDocument(url: string): void {
    this.#url = url;
  }

  _onLifecycleEvent(loaderId: string, name: string): void {
    if (
      (name === 'DOMContentLoaded' || name === 'load') &&
      loaderId !== this._rebrowserEmptyLoaderId
    ) {
      this._rebrowserSetReady();
    }
    if (name === 'init') {
      this._loaderId = loaderId;
      this._lifecycleEvents.clear();
    }
    this._lifecycleEvents.add(name);
  }

  _onLoadingStopped(): void {
    this._rebrowserSetReady();
    this._lifecycleEvents.add('DOMContentLoaded');
    this._lifecycleEvents.add('load');
  }

  _onLoadingStarted(): void {
    this._hasStartedLoading = true;
  }

  override get detached(): boolean {
    return this.#detached;
  }

  override [disposeSymbol](): void {
    if (this.#detached) {
      return;
    }
    this.#detached = true;
    this.worlds[MAIN_WORLD][disposeSymbol]();
    this.worlds[PUPPETEER_WORLD][disposeSymbol]();
    for (const extensionWorld of Object.values(this.extensionWorlds)) {
      extensionWorld[disposeSymbol]();
    }
    super[disposeSymbol]();
  }

  exposeFunction(): never {
    throw new UnsupportedOperation();
  }

  override async frameElement(): Promise<ElementHandle<HTMLIFrameElement> | null> {
    const parent = this.parentFrame();
    if (!parent) {
      return null;
    }
    const {backendNodeId} = await parent.client.send('DOM.getFrameOwner', {
      frameId: this._id,
    });
    return (await parent
      .mainRealm()
      .adoptBackendNode(backendNodeId)) as ElementHandle<HTMLIFrameElement>;
  }

  /**
   * @public
   */
  override extensionRealms(): Realm[] {
    return Object.values(this.extensionWorlds);
  }
}

/**
 * @internal
 */
export function referrerPolicyToProtocol(
  referrerPolicy: string,
): Protocol.Page.ReferrerPolicy {
  // See
  // https://chromedevtools.github.io/devtools-protocol/tot/Page/#type-ReferrerPolicy
  // We need to convert from Web-facing phase to CDP's camelCase.
  return referrerPolicy.replaceAll(/-./g, match => {
    return match[1]!.toUpperCase();
  }) as Protocol.Page.ReferrerPolicy;
}
