import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    BLOB_FALLBACK_MAX_BYTES,
    BLOB_FALLBACK_WARN_BYTES,
    beginStreamSaveInGesture,
    clearPreparedSaveTarget,
    createBlobWriter,
    createDownloadWriter,
    createFileSystemAccessWriter,
    createServiceWorkerWriter,
    type DownloadWriter,
    type DownloadWriterOptions,
    evaluateBlobFallback,
    GESTURE_STREAM_PREFIX,
    PREPARED_STREAM_TTL,
    prepareDiskSaveTarget,
    probeParkingSupport,
    releasePreparedStream,
    resetServiceWorkerState,
    SaveCancelledError,
    type SaveEnvironment,
    SaveTooLargeError,
    SW_PARKING_PROTOCOL,
    savedToDiskPlaceholder,
    selectSaveStrategy,
} from '@/lib/stream-saver';
import { isSavedToDisk, triggerDownload } from '@/lib/utils';

/**
 * Intercept the object-URL + anchor-click save so tests can assert whether a
 * download was triggered without happy-dom attempting a real navigation.
 */
function captureAnchorSaves() {
    const clicks: { href: string; download: string }[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => 'blob:mock');
    URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
    const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(function mockClick(this: HTMLAnchorElement) {
            clicks.push({ href: this.getAttribute('href') || '', download: this.download });
        });

    return {
        clicks,
        createObjectURL,
        restore() {
            clickSpy.mockRestore();
            URL.createObjectURL = originalCreate;
            URL.revokeObjectURL = originalRevoke;
        },
    };
}

const env = (overrides: Partial<SaveEnvironment> = {}): SaveEnvironment => ({
    hasFileSystemAccess: false,
    hasServiceWorker: false,
    isSecureContext: true,
    serviceWorkerBroken: false,
    ...overrides,
});

function stubWriter(strategy: DownloadWriter['strategy']): DownloadWriter & {
    written: number;
    closed: boolean;
    aborted: boolean;
} {
    const w = {
        strategy,
        written: 0,
        closed: false,
        aborted: false,
        write(chunk: Uint8Array) {
            w.written += chunk.length;
            return Promise.resolve();
        },
        close() {
            w.closed = true;
            return Promise.resolve();
        },
        abort() {
            w.aborted = true;
            return Promise.resolve();
        },
    };
    return w;
}

describe('selectSaveStrategy', () => {
    it('prefers the File System Access API when it is available', () => {
        expect(selectSaveStrategy(env({ hasFileSystemAccess: true, hasServiceWorker: true }))).toBe(
            'file-system-access',
        );
    });

    it('falls back to the service worker when FSA is missing (Safari/Firefox)', () => {
        expect(selectSaveStrategy(env({ hasServiceWorker: true }))).toBe('service-worker');
    });

    it('skips the service worker once registration has failed', () => {
        expect(selectSaveStrategy(env({ hasServiceWorker: true, serviceWorkerBroken: true }))).toBe(
            'blob',
        );
    });

    it('never uses a streaming writer outside a secure context', () => {
        expect(
            selectSaveStrategy(
                env({
                    hasFileSystemAccess: true,
                    hasServiceWorker: true,
                    isSecureContext: false,
                }),
            ),
        ).toBe('blob');
    });

    it('buffers in memory only when nothing else is available', () => {
        expect(selectSaveStrategy(env())).toBe('blob');
    });
});

describe('evaluateBlobFallback', () => {
    it('allows small downloads silently', () => {
        expect(evaluateBlobFallback(10 * 1024 * 1024)).toEqual({ allowed: true, warning: null });
    });

    it('warns before buffering a large download', () => {
        const decision = evaluateBlobFallback(BLOB_FALLBACK_WARN_BYTES + 1);
        expect(decision.allowed).toBe(true);
        expect(decision.allowed && decision.warning).toContain('memory');
    });

    it('warns when the size is unknown', () => {
        const decision = evaluateBlobFallback(0);
        expect(decision.allowed).toBe(true);
        expect(decision.allowed && decision.warning).toContain('unknown');
    });

    it('refuses a payload above the in-memory cap instead of crashing the tab', () => {
        // The audit's scenario: a 20GB encrypted file on a browser that cannot
        // stream to disk. Pre-fix this was accepted and OOM'd mid-download.
        const decision = evaluateBlobFallback(20 * 1024 * 1024 * 1024);
        expect(decision.allowed).toBe(false);
        expect(!decision.allowed && decision.reason).toContain('cannot stream');
    });

    it('caps exactly at BLOB_FALLBACK_MAX_BYTES', () => {
        expect(evaluateBlobFallback(BLOB_FALLBACK_MAX_BYTES).allowed).toBe(true);
        expect(evaluateBlobFallback(BLOB_FALLBACK_MAX_BYTES + 1).allowed).toBe(false);
    });
});

describe('createDownloadWriter selection', () => {
    const options: DownloadWriterOptions = { filename: 'secret.bin', expectedSize: 1024 };

    it('uses the File System Access writer when available', async () => {
        const fsa = stubWriter('file-system-access');
        const sw = vi.fn();
        const writer = await createDownloadWriter(options, {
            env: env({ hasFileSystemAccess: true, hasServiceWorker: true }),
            createFileSystemAccessWriter: () => Promise.resolve(fsa),
            createServiceWorkerWriter: sw,
            createBlobWriter: () => stubWriter('blob'),
        });
        expect(writer).toBe(fsa);
        expect(sw).not.toHaveBeenCalled();
    });

    it('falls back to the service worker when the picker cannot be shown', async () => {
        // Chrome throws SecurityError when the click's transient user
        // activation expired while metadata/URL requests were in flight.
        const swWriter = stubWriter('service-worker');
        const securityError = new Error('Must be handling a user gesture');
        securityError.name = 'SecurityError';

        const writer = await createDownloadWriter(options, {
            env: env({ hasFileSystemAccess: true, hasServiceWorker: true }),
            createFileSystemAccessWriter: () => Promise.reject(securityError),
            createServiceWorkerWriter: () => Promise.resolve(swWriter),
            createBlobWriter: () => stubWriter('blob'),
        });
        expect(writer).toBe(swWriter);
    });

    it('propagates an explicit picker cancellation instead of silently buffering', async () => {
        const abortError = new Error('The user aborted a request.');
        abortError.name = 'AbortError';
        const blob = vi.fn();

        await expect(
            createDownloadWriter(options, {
                env: env({ hasFileSystemAccess: true, hasServiceWorker: true }),
                createFileSystemAccessWriter: () => Promise.reject(abortError),
                createServiceWorkerWriter: () => Promise.resolve(stubWriter('service-worker')),
                createBlobWriter: blob,
            }),
        ).rejects.toBeInstanceOf(SaveCancelledError);
        expect(blob).not.toHaveBeenCalled();
    });

    it('falls back to buffering when service-worker registration fails', async () => {
        const blobWriter = stubWriter('blob');
        const writer = await createDownloadWriter(options, {
            env: env({ hasServiceWorker: true }),
            createServiceWorkerWriter: () => Promise.reject(new Error('registration failed')),
            createBlobWriter: () => blobWriter,
        });
        expect(writer).toBe(blobWriter);
    });

    it('refuses to buffer an oversized payload when no streaming writer exists', async () => {
        await expect(
            createDownloadWriter(
                { filename: 'huge.bin', expectedSize: 20 * 1024 * 1024 * 1024 },
                { env: env(), createBlobWriter: () => stubWriter('blob') },
            ),
        ).rejects.toBeInstanceOf(SaveTooLargeError);
    });

    it('warns the user before starting a large buffered download', async () => {
        const confirm = vi.fn(() => true);
        const onWarning = vi.fn();
        const blobWriter = stubWriter('blob');

        const writer = await createDownloadWriter(
            { filename: 'big.bin', expectedSize: BLOB_FALLBACK_WARN_BYTES * 2 },
            { env: env(), confirm, onWarning, createBlobWriter: () => blobWriter },
        );

        expect(writer).toBe(blobWriter);
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(onWarning).toHaveBeenCalledTimes(1);
    });

    it('aborts before any bytes are buffered when the user declines the warning', async () => {
        const blob = vi.fn();
        await expect(
            createDownloadWriter(
                { filename: 'big.bin', expectedSize: BLOB_FALLBACK_WARN_BYTES * 2 },
                { env: env(), confirm: () => false, createBlobWriter: blob },
            ),
        ).rejects.toBeInstanceOf(SaveCancelledError);
        expect(blob).not.toHaveBeenCalled();
    });

    it('does not prompt for a small buffered download', async () => {
        const confirm = vi.fn(() => true);
        await createDownloadWriter(
            { filename: 'small.bin', expectedSize: 1024 },
            { env: env(), confirm, createBlobWriter: () => stubWriter('blob') },
        );
        expect(confirm).not.toHaveBeenCalled();
    });
});

describe('createFileSystemAccessWriter', () => {
    let originalPicker: unknown;

    beforeEach(() => {
        originalPicker = Reflect.get(window, 'showSaveFilePicker');
        clearPreparedSaveTarget();
    });

    afterEach(() => {
        clearPreparedSaveTarget();
        if (originalPicker === undefined) {
            Reflect.deleteProperty(window, 'showSaveFilePicker');
        } else {
            Reflect.set(window, 'showSaveFilePicker', originalPicker);
        }
    });

    function installPicker() {
        const writes: Uint8Array[] = [];
        const writable = {
            write: vi.fn((data: Uint8Array) => {
                writes.push(data);
                return Promise.resolve();
            }),
            close: vi.fn(() => Promise.resolve()),
            abort: vi.fn(() => Promise.resolve()),
        };
        const picker = vi.fn(() =>
            Promise.resolve({ createWritable: () => Promise.resolve(writable) }),
        );
        Reflect.set(window, 'showSaveFilePicker', picker);
        return { writes, writable, picker };
    }

    it('streams every chunk to the writable and only commits on close', async () => {
        const { writes, writable, picker } = installPicker();
        const writer = await createFileSystemAccessWriter({ filename: 'video.mov' });

        expect(picker).toHaveBeenCalledWith({ suggestedName: 'video.mov' });
        await writer.write(new Uint8Array([1, 2, 3]));
        await writer.write(new Uint8Array([4, 5]));

        // The bytes are on disk already — nothing is retained by the writer.
        expect(writes.map((c) => [...c])).toEqual([
            [1, 2, 3],
            [4, 5],
        ]);
        expect(writable.close).not.toHaveBeenCalled();

        await writer.close();
        expect(writable.close).toHaveBeenCalledTimes(1);
    });

    it('reuses a handle pre-acquired during the click instead of re-prompting', async () => {
        const { picker, writable } = installPicker();

        // Chrome revokes transient user activation while metadata/URL requests
        // are in flight, so the picker has to be opened from the click handler.
        await expect(prepareDiskSaveTarget('video.mov')).resolves.toBe(true);
        expect(picker).toHaveBeenCalledTimes(1);

        const writer = await createFileSystemAccessWriter({ filename: 'video.mov' });
        expect(picker).toHaveBeenCalledTimes(1); // not prompted a second time

        await writer.write(new Uint8Array([1]));
        await writer.close();
        expect(writable.close).toHaveBeenCalledTimes(1);
    });

    it('reports a dismissed pre-acquisition without throwing', async () => {
        const abortError = new Error('user dismissed');
        abortError.name = 'AbortError';
        const picker = vi.fn(() => Promise.reject(abortError));
        Reflect.set(window, 'showSaveFilePicker', picker);

        await expect(prepareDiskSaveTarget('video.mov')).resolves.toBe(false);
    });

    it('does not pre-acquire when the API is unavailable', async () => {
        Reflect.deleteProperty(window, 'showSaveFilePicker');
        await expect(prepareDiskSaveTarget('video.mov')).resolves.toBe(false);
    });

    it('discards the swap file on abort and never throws', async () => {
        const { writable } = installPicker();
        writable.abort.mockRejectedValueOnce(new Error('already closed'));
        const writer = await createFileSystemAccessWriter({ filename: 'video.mov' });

        await expect(writer.abort(new Error('truncated'))).resolves.toBeUndefined();
        expect(writable.abort).toHaveBeenCalledTimes(1);
    });
});

describe('createBlobWriter', () => {
    it('holds the finished file for a user-initiated save instead of clicking itself', async () => {
        // close() runs long after the download click. Safari silently drops an
        // <a download> click outside a live user activation, so the writer
        // must never save on its own — the page saves from a fresh click.
        const saves = captureAnchorSaves();
        try {
            const writer = createBlobWriter({ filename: 'notes.txt', mimeType: 'text/plain' });
            await writer.write(new Uint8Array([1, 2]));
            await writer.close();

            expect(saves.createObjectURL).not.toHaveBeenCalled();
            expect(saves.clicks).toEqual([]);

            const held = writer.takeHeldFile?.();
            expect(held?.size).toBe(2);
            expect(held?.type).toBe('text/plain');
            // Handed over exactly once
            expect(writer.takeHeldFile?.()).toBeNull();
        } finally {
            saves.restore();
        }
    });

    it('drops everything buffered on abort so nothing is saved', async () => {
        const saves = captureAnchorSaves();
        try {
            const writer = createBlobWriter({ filename: 'notes.txt' });
            await writer.write(new Uint8Array([1, 2]));
            await writer.abort();
            expect(saves.clicks).toEqual([]);
            expect(writer.takeHeldFile?.()).toBeNull();
        } finally {
            saves.restore();
        }
    });

    it('fails mid-stream once the payload exceeds the in-memory cap', async () => {
        const writer = createBlobWriter({ filename: 'huge.bin' });

        // Normal chunks stream through untouched...
        await expect(writer.write(new Uint8Array(1024))).resolves.toBeUndefined();

        // ...but a payload that would blow past the cap is refused mid-stream
        // rather than retained until the tab dies. (Length is faked so the test
        // does not actually allocate gigabytes.)
        const overflow = { length: BLOB_FALLBACK_MAX_BYTES } as unknown as Uint8Array;
        await expect(writer.write(overflow)).rejects.toBeInstanceOf(SaveTooLargeError);
    });
});

describe('createServiceWorkerWriter', () => {
    beforeEach(() => {
        resetServiceWorkerState();
    });

    /**
     * Stands in for public/download-stream-sw.js: accepts the transferred port,
     * acknowledges the handshake, grants one credit per chunk and acknowledges
     * the close.
     */
    function fakeWorker({ ackClose = true }: { ackClose?: boolean } = {}) {
        const received: Uint8Array[] = [];
        const messages: { type?: string; id?: string }[] = [];
        let ended = false;
        let aborted = false;

        const worker = {
            postMessage(message: unknown, transfer: Transferable[]) {
                messages.push(message as { type?: string; id?: string });
                const port = transfer[0] as MessagePort | undefined;
                if (!port) {
                    return;
                }
                port.onmessage = (event: MessageEvent) => {
                    const msg = event.data;
                    if (msg.type === 'chunk') {
                        received.push(new Uint8Array(msg.chunk));
                        port.postMessage({ type: 'pull' });
                        return;
                    }
                    if (msg.type === 'end') {
                        ended = true;
                        if (ackClose) {
                            port.postMessage({ type: 'closed' });
                        }
                        return;
                    }
                    if (msg.type === 'abort') {
                        aborted = true;
                        port.postMessage({ type: 'aborted' });
                    }
                };
                port.start();
                // Initial credit + handshake, mirroring the worker's pull()
                port.postMessage({ type: 'pull' });
                port.postMessage({ type: 'ready' });
            },
        };

        return {
            worker,
            messages,
            get received() {
                return received;
            },
            get ended() {
                return ended;
            },
            get aborted() {
                return aborted;
            },
        };
    }

    it('streams chunks over the port and navigates a frame into the worker scope', async () => {
        const sw = fakeWorker();
        const opened: string[] = [];
        let frameClosed = false;

        const writer = await createServiceWorkerWriter(
            { filename: 'movie.mkv', mimeType: 'video/x-matroska' },
            {
                worker: sw.worker,
                openFrame: (url) => {
                    opened.push(url);
                    return () => {
                        frameClosed = true;
                    };
                },
            },
        );

        expect(writer.strategy).toBe('service-worker');
        expect(opened).toHaveLength(1);
        expect(opened[0]).toContain('/_stream/');

        await writer.write(new Uint8Array([9, 8, 7]));
        await writer.close();

        const delivered = sw.received.flatMap((c) => [...c]);
        expect(delivered).toEqual([9, 8, 7]);
        expect(sw.ended).toBe(true);
        expect(frameClosed).toBe(true);
    });

    it('fails closed when the worker never confirms the commit', async () => {
        // `close()` promises the save has landed — resolving on the timeout
        // would let downloadFile POST /download/complete and burn a credit for
        // a file the worker never acknowledged writing.
        const sw = fakeWorker({ ackClose: false });
        const writer = await createServiceWorkerWriter(
            { filename: 'movie.mkv' },
            { worker: sw.worker, openFrame: () => () => undefined },
        );

        vi.useFakeTimers();
        try {
            const closed = writer.close();
            const assertion = expect(closed).rejects.toThrow(/never confirmed/);
            await vi.advanceTimersByTimeAsync(30_000);
            await assertion;
        } finally {
            vi.useRealTimers();
        }
        expect(sw.ended).toBe(true);
    });

    it('signals the worker to discard the stream on abort', async () => {
        const sw = fakeWorker();
        const writer = await createServiceWorkerWriter(
            { filename: 'movie.mkv' },
            { worker: sw.worker, openFrame: () => () => undefined },
        );

        await writer.write(new Uint8Array([1]));
        await writer.abort(new Error('truncated'));
        await new Promise((r) => setTimeout(r, 0));
        expect(sw.aborted).toBe(true);
        expect(sw.ended).toBe(false);
    });
});

describe('beginStreamSaveInGesture', () => {
    beforeEach(() => {
        resetServiceWorkerState();
    });

    function recordingWorker() {
        const messages: { type?: string; id?: string }[] = [];
        const worker = {
            postMessage(message: unknown, transfer: Transferable[]) {
                messages.push(message as { type?: string; id?: string });
                const port = transfer[0] as MessagePort | undefined;
                if (!port) {
                    return;
                }
                port.onmessage = (event: MessageEvent) => {
                    if (event.data?.type === 'chunk') {
                        port.postMessage({ type: 'pull' });
                    } else if (event.data?.type === 'end') {
                        port.postMessage({ type: 'closed' });
                    }
                };
                port.start();
                port.postMessage({ type: 'pull' });
                port.postMessage({ type: 'ready' });
            },
        };
        return { worker, messages };
    }

    const swEnv = env({ hasServiceWorker: true });

    it('opens the save navigation synchronously, inside the click', () => {
        const { worker } = recordingWorker();
        const opened: string[] = [];

        const prepared = beginStreamSaveInGesture({
            env: swEnv,
            worker,
            openFrame: (url) => {
                opened.push(url);
                return () => undefined;
            },
        });

        // No await happened: this is what keeps Safari's user activation live
        expect(prepared?.state).toBe('parked');
        expect(opened).toHaveLength(1);
        expect(opened[0]).toContain(`/_stream/${GESTURE_STREAM_PREFIX}`);
        releasePreparedStream(prepared);
    });

    it('does nothing where the service worker is not the save strategy', () => {
        const { worker } = recordingWorker();
        const openFrame = vi.fn(() => () => undefined);
        expect(
            beginStreamSaveInGesture({
                env: env({ hasServiceWorker: true, hasFileSystemAccess: true }),
                worker,
                openFrame,
            }),
        ).toBeNull();
        expect(beginStreamSaveInGesture({ env: env(), worker, openFrame })).toBeNull();
        expect(openFrame).not.toHaveBeenCalled();
    });

    it('does nothing until a parking-capable worker is confirmed, leaving the late path intact', () => {
        // With no worker override this reads the probed worker, which is unset
        // after resetServiceWorkerState — exactly a returning visitor whose
        // active worker has not (yet) answered the capability probe.
        const openFrame = vi.fn(() => () => undefined);
        expect(beginStreamSaveInGesture({ env: swEnv, openFrame })).toBeNull();
        expect(beginStreamSaveInGesture({ env: swEnv, worker: null, openFrame })).toBeNull();
        expect(openFrame).not.toHaveBeenCalled();
    });

    it('feeds the parked navigation instead of opening a second, late one', async () => {
        const { worker, messages } = recordingWorker();
        const gestureUrls: string[] = [];
        let gestureFrameClosed = false;
        const prepared = beginStreamSaveInGesture({
            env: swEnv,
            worker,
            openFrame: (url) => {
                gestureUrls.push(url);
                return () => {
                    gestureFrameClosed = true;
                };
            },
        });

        const lateFrame = vi.fn(() => () => undefined);
        const writer = await createServiceWorkerWriter(
            { filename: 'secret.pdf', preparedStream: prepared },
            { openFrame: lateFrame },
        );

        expect(lateFrame).not.toHaveBeenCalled();
        const init = messages.find((m) => m.type === 'bolter-stream-init');
        expect(gestureUrls[0].endsWith(`/_stream/${init?.id}`)).toBe(true);
        expect(prepared?.state).toBe('claimed');

        await writer.write(new Uint8Array([1, 2, 3]));
        await writer.close();
        expect(gestureFrameClosed).toBe(true);

        // Claimed by the writer — releasing afterwards must not cancel it
        releasePreparedStream(prepared);
        expect(messages.some((m) => m.type === 'bolter-stream-release')).toBe(false);
    });

    it('releases an unclaimed navigation so the worker answers it with nothing', () => {
        const { worker, messages } = recordingWorker();
        const opened: string[] = [];
        let closed = false;
        const prepared = beginStreamSaveInGesture({
            env: swEnv,
            worker,
            openFrame: (url) => {
                opened.push(url);
                return () => {
                    closed = true;
                };
            },
        });

        releasePreparedStream(prepared);

        const release = messages.find((m) => m.type === 'bolter-stream-release');
        expect(release).toBeDefined();
        expect(opened[0].endsWith(`/_stream/${release?.id}`)).toBe(true);
        expect(closed).toBe(true);
        expect(prepared?.state).toBe('released');
    });

    it('keeps overlapping attempts from claiming or releasing each other', async () => {
        // Download A is still running when the user starts download B for
        // another file. A's cleanup must not 204 B's parked navigation, and A's
        // writer must not feed it.
        const { worker, messages } = recordingWorker();
        const frames: string[] = [];
        const openFrame = (url: string) => {
            frames.push(url);
            return () => undefined;
        };
        const preparedA = beginStreamSaveInGesture({ env: swEnv, worker, openFrame });
        const preparedB = beginStreamSaveInGesture({ env: swEnv, worker, openFrame });

        // A fails before its writer: its cleanup releases A only
        releasePreparedStream(preparedA);
        expect(preparedB?.state).toBe('parked');
        const releases = messages.filter((m) => m.type === 'bolter-stream-release');
        expect(releases.map((m) => m.id)).toEqual([preparedA?.id]);

        // B's writer feeds B's navigation, not A's
        const lateFrame = vi.fn(() => () => undefined);
        await createServiceWorkerWriter(
            { filename: 'b.pdf', preparedStream: preparedB },
            { openFrame: lateFrame },
        );
        const init = messages.find((m) => m.type === 'bolter-stream-init');
        expect(init?.id).toBe(preparedB?.id);
        expect(lateFrame).not.toHaveBeenCalled();
        expect(frames).toHaveLength(2);
    });

    it('does not reuse a navigation the worker has already given up on', async () => {
        const { worker, messages } = recordingWorker();
        const start = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
        const lateFrame = vi.fn(() => () => undefined);
        try {
            const prepared = beginStreamSaveInGesture({
                env: swEnv,
                worker,
                openFrame: () => () => undefined,
            });
            // Past the worker's GESTURE_WAIT_MS it has already answered 204
            clock.mockReturnValue(start + PREPARED_STREAM_TTL + 1);
            await createServiceWorkerWriter(
                { filename: 'secret.pdf', preparedStream: prepared },
                { worker, openFrame: lateFrame },
            );
        } finally {
            clock.mockRestore();
        }

        expect(messages.some((m) => m.type === 'bolter-stream-release')).toBe(true);
        expect(lateFrame).toHaveBeenCalledTimes(1);
        const init = messages.find((m) => m.type === 'bolter-stream-init');
        expect(init?.id?.startsWith(GESTURE_STREAM_PREFIX)).toBe(false);
    });
});

describe('probeParkingSupport', () => {
    it('accepts a worker that answers the capability probe', async () => {
        const worker = {
            postMessage(message: unknown, transfer: Transferable[]) {
                if ((message as { type?: string }).type === 'bolter-stream-hello') {
                    (transfer[0] as MessagePort).postMessage({
                        type: 'bolter-stream-hello',
                        parking: SW_PARKING_PROTOCOL,
                    });
                }
            },
        };
        await expect(probeParkingSupport(worker)).resolves.toBe(true);
    });

    it('rejects an older worker that ignores the probe', async () => {
        // The pre-parking worker returns early on any message but init; a click
        // must never start an early navigation it would send to the network.
        vi.useFakeTimers();
        try {
            const probe = probeParkingSupport({ postMessage: () => undefined });
            await vi.advanceTimersByTimeAsync(3_000);
            await expect(probe).resolves.toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('savedToDiskPlaceholder', () => {
    it('is an empty Blob that triggerDownload refuses to save', () => {
        const placeholder = savedToDiskPlaceholder();
        expect(placeholder.size).toBe(0);
        expect(isSavedToDisk(placeholder)).toBe(true);

        const saves = captureAnchorSaves();
        try {
            triggerDownload(placeholder, 'movie.mkv');
            // Pre-fix, downloadFile returned the real payload Blob and this
            // call was the save. Now the bytes are already on disk, so saving
            // the placeholder would replace the real file with an empty one.
            expect(saves.createObjectURL).not.toHaveBeenCalled();
            expect(saves.clicks).toEqual([]);

            // A genuine payload Blob is still saved the old way.
            triggerDownload(new Blob(['data']), 'notes.txt');
            expect(saves.clicks).toEqual([{ href: 'blob:mock', download: 'notes.txt' }]);
        } finally {
            saves.restore();
        }
    });
});
