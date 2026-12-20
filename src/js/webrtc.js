import { logMessage, updateDcStatus } from './ui.js';
import { requestLock, releaseLock } from './utils.js';
import * as dom from './dom.js';

export const config = {
    iceServers: [
        {
            urls: 'stun:stun.relay.metered.ca:80',
        },
        {
            urls: 'stun:stun.l.google.com:19302',
        },
        {
            urls: 'turn:asia.relay.metered.ca:80',
            username: '6d55c503e6d8ff2c6dc1a46e',
            credential: 'RXwdhSgX6CHTW4hp',
        },
        {
            urls: 'turns:asia.relay.metered.ca:443?transport=tcp',
            username: '6d55c503e6d8ff2c6dc1a46e',
            credential: 'RXwdhSgX6CHTW4hp',
        },
    ],
    iceCandidatePoolSize: 10,
    iceTransportPolicy: 'all',
};

let dcBeat = null;
const DC_BEAT_MS = 10_000;
const DC_BEAT_MSG = JSON.stringify({ type: 'dc-ping' });
let save_dir = null;
const completedOPFSFiles = new Set();

function formatSpeed(bytes, startedAt) {
    const elapsedSeconds = (performance.now() - startedAt) / 1000;
    if (elapsedSeconds <= 0) return '0 KBps';

    const bytesPerSecond = bytes / elapsedSeconds;
    if (bytesPerSecond >= 1_000_000) {
        return `${(bytesPerSecond / 1_000_000).toFixed(1)} MBps`;
    }

    return `${Math.round(bytesPerSecond / 1000)} KBps`;
}

export function initPeerConnection(isLAN, iceCallback, dcCallback) {
    const pc = new RTCPeerConnection(isLAN ? { iceServers: [] } : config);

    pc.oniceconnectionstatechange = () => {
        if (
            pc.iceConnectionState === 'failed' ||
            pc.iceConnectionState === 'disconnected'
        ) {
            logMessage(
                'Connection failed. Try refreshing and reconnecting.',
                'error',
            );
        } else if (pc.iceConnectionState === 'connected') {
            logMessage('Peer-to-peer connection established!', 'info');
        }
    };

    pc.onicecandidate = (event) => {
        if (event.candidate) {
            iceCallback(event.candidate);
        }
    };

    pc.ondatachannel = (event) => {
        const dc = event.channel;
        dc.binaryType = 'arraybuffer';
        dcCallback(dc);
    };
    return pc;
}

async function uniqueHandle(dir, name) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let n = 1; ; n++) {
        try {
            await dir.getFileHandle(candidate);
            candidate = `${base} (${n})${ext}`;
        } catch {
            return dir.getFileHandle(candidate, { create: true });
        }
    }
}

async function uniqueHandleOPFS(name) {
    const opfsRoot = await navigator.storage.getDirectory();
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let n = 1; ; n++) {
        try {
            await opfsRoot.getFileHandle(candidate);
            candidate = `${base} (${n})${ext}`;
        } catch {
            return opfsRoot.getFileHandle(candidate, { create: true });
        }
    }
}

async function openWritable(fileName) {
    const handle = await uniqueHandle(save_dir, fileName);
    return handle.createWritable();
}

async function openOPFSWritable(fileName) {
    const fileHandle = await uniqueHandleOPFS(fileName);
    return [fileHandle, await fileHandle.createWritable()];
}

export function attachDcHandler(channel) {
    let pendingBuffer = [];
    let receivedfileMetadata = null;
    let receivedBytes = 0;
    let fileWritable = null;
    let fileHandle = null;
    let writeQueue = Promise.resolve();
    let receiveReady = Promise.resolve();
    let isProcessingFile = false;
    let receiveStartedAt = 0;

    async function prepareReceiveTarget(metadata) {
        fileWritable = null;
        fileHandle = null;
        writeQueue = Promise.resolve();

        const hasDirPicker = 'showDirectoryPicker' in window;

        let opfsQuota = 0;
        if (navigator.storage?.estimate) {
            const { quota = 0, usage = 0 } = await navigator.storage.estimate();
            opfsQuota = quota - usage;
        }

        // this is to clean previously sent file, in case user sends another one without reloading page.
        if (opfsQuota < metadata.fileSize && completedOPFSFiles.size > 0) {
            const root = await navigator.storage.getDirectory();
            for (const name of completedOPFSFiles) {
                await root.removeEntry(name).catch(() => {});
            }
            completedOPFSFiles.clear();

            const { quota = 0, usage = 0 } = await navigator.storage.estimate();
            opfsQuota = quota - usage;
        }

        const preferOPFS =
            (metadata.filesCount === 1 || !hasDirPicker) &&
            opfsQuota >= metadata.fileSize;

        if (preferOPFS) {
            try {
                logMessage(`Streaming to OPFS: ${metadata.fileName}`, 'info');
                [fileHandle, fileWritable] = await openOPFSWritable(
                    metadata.fileName,
                );
                return;
            } catch (err) {
                console.warn('OPFS unavailable, falling back:', err);
                fileHandle = null;
                fileWritable = null;
            }
        }

        if (!hasDirPicker) {
            logMessage('Using memory fallback for received file.', 'warning');
            pendingBuffer = new Uint8Array(metadata.fileSize);
            return;
        }

        if (save_dir) {
            try {
                fileWritable = await openWritable(metadata.fileName);
                logMessage(`Streaming to disk: ${metadata.fileName}`, 'info');
                return;
            } catch (err) {
                console.warn(
                    'Saved directory handle expired, re-prompting:',
                    err,
                );
                save_dir = null;
            }
        }

        await new Promise((resolve) => {
            const saveButton = document.createElement('button');
            saveButton.type = 'button';
            saveButton.className =
                'log-info cursor-pointer border-0 bg-transparent p-0 font-inherit underline underline-offset-2 hover:opacity-80';
            saveButton.textContent = `Choose save location: ${metadata.fileName}`;
            saveButton.onclick = async () => {
                saveButton.disabled = true;
                try {
                    dom.notify.textContent = `📌 Share this room to other device! ⤵️`;
                    dom.notify.classList.remove('hidden');

                    save_dir = await showDirectoryPicker();
                    pendingBuffer = null;
                    logMessage(
                        `Streaming to disk: ${metadata.fileName}`,
                        'info',
                    );
                    fileWritable = await openWritable(metadata.fileName);
                } catch (err) {
                    logMessage(
                        'Using memory fallback for received file.',
                        'warning',
                    );
                    console.error(err);
                    pendingBuffer = new Uint8Array(metadata.fileSize);
                    save_dir = null;
                }

                dom.notify.classList.add('hidden');

                saveButton.remove();
                resolve();
            };

            dom.messageLogEl.appendChild(saveButton);
            dom.messageLogEl.scrollTop = dom.messageLogEl.scrollHeight;
        });
    }

    function startDcBeat() {
        stopDcBeat();
        if (!channel || channel.readyState !== 'open') return;
        dcBeat = setInterval(() => {
            if (channel.readyState === 'open') channel.send(DC_BEAT_MSG);
        }, DC_BEAT_MS);
    }

    function stopDcBeat() {
        clearInterval(dcBeat);
        dcBeat = null;
    }

    channel.onopen = () => {
        updateDcStatus(true);
        document.getElementById('msg-panel').classList.remove('hidden');
        document.getElementById('list-peers').classList.remove('hidden');
        document.getElementById('file-hint').classList.add('hidden');
        startDcBeat();
    };

    channel.onmessage = async (event) => {
        const data = event.data;

        if (typeof data === 'string') {
            try {
                const msg = JSON.parse(data);

                if (msg.type === 'fileMeta') {
                    requestLock();
                    receivedfileMetadata = {
                        fileIndex: msg.fileIndex,
                        fileName: msg.fileName,
                        fileType: msg.fileType,
                        fileSize: msg.fileSize,
                        filesCount: msg.filesCount,
                    };
                    receiveStartedAt = 0;
                    receiveReady = prepareReceiveTarget(receivedfileMetadata);
                    await receiveReady;
                    channel.send(JSON.stringify({ type: 'file-ready' }));
                }
            } catch (err) {
                logMessage('Peer: ' + event.data);
                console.error(err);
            }
            return;
        }

        if (data instanceof ArrayBuffer) {
            await receiveReady;

            if (!receivedfileMetadata || (!pendingBuffer && !fileWritable)) {
                console.warn('Got file blob before metadata, buffering...');
                return;
            }

            const chunk = new Uint8Array(data);
            if (!receiveStartedAt) receiveStartedAt = performance.now();
            if (fileWritable) {
                writeQueue = writeQueue.then(() => fileWritable.write(chunk));
                await writeQueue;
            } else {
                pendingBuffer.set(chunk, receivedBytes);
            }
            receivedBytes += chunk.byteLength;
            if (dom.fileProg) {
                const percent = Math.min(
                    100,
                    (receivedBytes / receivedfileMetadata.fileSize) * 100,
                );
                const speed = formatSpeed(receivedBytes, receiveStartedAt);
                dom.fileProgDiv.classList.remove('hidden');
                dom.fileProg.textContent = `${receivedfileMetadata.fileName.slice(0, 50)} - ${percent.toFixed(1)}% (${speed})`;
                dom.progFill.style.width = `${percent}%`;
            }
            if (receivedBytes >= receivedfileMetadata.fileSize) {
                if (dom.fileProg) {
                    dom.fileProg.textContent =
                        'processing wait & check logs...';
                }
                if (!isProcessingFile) {
                    isProcessingFile = true;
                    setTimeout(() => {
                        processReceivedFile().catch((err) => {
                            logMessage(`File receive failed: ${err}`, 'error');
                            isProcessingFile = false;
                            releaseLock();
                        });
                    }, 0);
                }
            }
            return;
        }

        logMessage('Peer: ' + event.data);
    };

    channel.onerror = (err) => {
        updateDcStatus(false);
        console.error('Data channel error: ' + err, 'warning');
        stopDcBeat();
    };

    async function processReceivedFile() {
        if (save_dir && !fileHandle) {
            await writeQueue;
            await fileWritable.close();
            logMessage(`File saved: ${receivedfileMetadata.fileName}`, 'info');
            fileWritable = null;
            receivedfileMetadata = null;
            receivedBytes = 0;
            receiveStartedAt = 0;
            isProcessingFile = false;
            if (dom.fileProg) {
                dom.fileProg.textContent = 'processing wait & check logs...';
            }
            channel.send(JSON.stringify({ type: 'file-ack' }));
            releaseLock();
            return;
        }

        let blob = null;

        if (fileHandle) {
            await writeQueue;
            await fileWritable.close();
            fileWritable = null;
            blob = await fileHandle.getFile();
        } else {
            blob = new Blob([pendingBuffer], {
                type: receivedfileMetadata.fileType,
            });
        }
        pendingBuffer = null;
        if (dom.fileProg) {
            dom.fileProg.textContent = 'File received!';
        }

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = receivedfileMetadata.fileName;

        const panel = document.getElementById('side-panel');
        if (panel) {
            panel.appendChild(a);
            logMessage(`File ready: ${receivedfileMetadata.fileName}`, 'info');
        } else {
            document.body.appendChild(a);
            logMessage(
                `File ready: ${receivedfileMetadata.fileName} (added to body)`,
                'warning',
            );
        }
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5_000);

        if (fileHandle) {
            completedOPFSFiles.add(fileHandle.name);
            fileHandle = null;
        }

        receivedfileMetadata = null;
        receivedBytes = 0;
        receiveStartedAt = 0;
        isProcessingFile = false;
        if (dom.fileProg) {
            dom.fileProg.textContent = 'processing wait & check logs...';
        }
        channel.send(JSON.stringify({ type: 'file-ack' }));
        releaseLock();
    }

    channel.onclose = () => {
        updateDcStatus(false);
        stopDcBeat();
    };
}

export function sendDcMessage(dc) {
    const message = dom.messageInput.value.trim();
    if (!message || !dc || dc.readyState !== 'open') return;
    dc.send(message);
    logMessage(`You: ${message}`, 'info');
    dom.messageInput.value = '';
    dom.messageInput.value = '';
}

const waitForDrain = (dc) =>
    new Promise((resolve, reject) => {
        const cleanup = () => {
            dc.removeEventListener('bufferedamountlow', onLow);
            dc.removeEventListener('close', onClose);
        };
        const onLow = () => {
            cleanup();
            resolve();
        };
        const onClose = () => {
            cleanup();
            reject(new Error('DataChannel closed'));
        };
        dc.addEventListener('bufferedamountlow', onLow);
        dc.addEventListener('close', onClose);
    });

export async function sendFiles(dc, fileMetadata) {
    const filesCount = fileMetadata?.filesCount ?? 0;
    const files = Array.from({ ...fileMetadata, length: filesCount });
    if (files.length == 0) {
        logMessage('Please select a file!');
        return;
    }
    await requestLock();
    const READ_BLOCK = 8 * 1024 * 1024;
    const CHUNK_SIZE = 64 * 1024;
    const HIGH_WATER_MARK = 8 * 1024 * 1024;
    const LOW_WATER_MARK = 1 * 1024 * 1024;
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;

    const readBlock = async (file, start) =>
        new Uint8Array(
            await file.slice(start, start + READ_BLOCK).arrayBuffer(),
        );

    try {
        for (const [index, file] of Array.from(files).entries()) {
            let offset = 0;
            let sendStartedAt = 0;
            let next = readBlock(file, 0);

            fileMetadata = {
                fileIndex: index,
                fileName: file.name,
                fileType: file.type,
                fileSize: file.size,
                filesCount: filesCount,
            };
            const metadata = {
                type: 'fileMeta',
                ...fileMetadata,
            };
            dc.send(JSON.stringify(metadata));
            await waitForDcMessage(dc, 'file-ready');
            sendStartedAt = performance.now();

            while (offset < file.size) {
                const block = await next;

                offset += block.byteLength;
                if (offset < file.size) next = readBlock(file, offset);

                for (let i = 0; i < block.byteLength; i += CHUNK_SIZE) {
                    if (dc.bufferedAmount > HIGH_WATER_MARK)
                        await waitForDrain(dc);

                    dc.send(block.subarray(i, i + CHUNK_SIZE));
                }

                dom.fileProgDiv.classList.remove('hidden');
                const progress = (offset / file.size) * 100;
                const delivered = offset - dc.bufferedAmount;
                const speed = formatSpeed(delivered, sendStartedAt);
                dom.progFill.style.width = `${progress}%`;
                dom.fileProg.textContent = `File ${index + 1} - ${progress.toFixed(1)}% (${speed})`;
            }
            if (file.size > 0) await waitForDcMessage(dc, 'file-ack');
            const finalSpeed = formatSpeed(file.size, sendStartedAt);
            dom.fileProg.textContent =
                offset === file.size
                    ? `File Sent! (${finalSpeed})`
                    : `File ${index + 1} - ${progress.toFixed(1)}% (${finalSpeed})`;

            if (offset === file.size) logMessage(`Sent file: ${file.name}`);
        }
    } catch (err) {
        console.error('erroring sending the file:', err);
    } finally {
        releaseLock();
        fileMetadata = null;
    }
}

function waitForDcMessage(dc, type) {
    return new Promise((resolve) => {
        const handler = (event) => {
            if (typeof event.data !== 'string') return;

            try {
                const msg = JSON.parse(event.data);
                if (msg.type === type) {
                    dc.removeEventListener('message', handler);
                    resolve();
                }
            } catch (err) {}
        };

        dc.addEventListener('message', handler);
    });
}

export async function makeCall(pc, onDataChannel) {
    try {
        const dc = pc.createDataChannel('data channel');
        dc.binaryType = 'arraybuffer';
        onDataChannel(dc);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        return { offer, dc };
    } catch (err) {
        console.error(`Error creating connection: ${err}`, 'error');
        return { offer: null, dc: null };
    }
}
