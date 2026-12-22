// Guardian bootstrap and authenticated pipe client. The guardian helper runs
// outside managed runtime Jobs, pulls exact Job duplicates from this EH and
// publishes completion receipts when the owner is lost.

import {spawn} from 'node:child_process';
import net from 'node:net';
import {randomInt, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const GUARDIAN_PROTOCOL_VERSION = 1;
export const GUARDIAN_BOOTSTRAP_TIMEOUT_MS = 5000;
export const GUARDIAN_EXIT_TIMEOUT_MS = 5000;
const HELPER_PATH = fileURLToPath(new URL('./guardian-helper.mjs', import.meta.url));

export class GuardianError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'GuardianError';
        this.code = code;
        this.detail = detail;
    }
}

function pipeServerName(guardianInstanceId) {
    if (typeof guardianInstanceId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(guardianInstanceId)) {
        throw new GuardianError('INVALID_ARGUMENT', 'guardianInstanceId is invalid');
    }
    return `\\\\.\\pipe\\vannevar-guardian-${guardianInstanceId}`;
}

function connectNamedPipe(pipeName, timeoutMs = GUARDIAN_BOOTSTRAP_TIMEOUT_MS, child = null) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        let stopped = false;
        let timer = null;
        const finish = (error, socket) => {
            if (stopped) {
                if (socket) socket.destroy();
                return;
            }
            stopped = true;
            if (timer) clearTimeout(timer);
            if (error) reject(error);
            else resolve(socket);
        };
        const attempt = () => {
            if (stopped) return;
            if (child && child.exitCode !== null) {
                finish(new GuardianError('GUARDIAN_EXIT_EARLY', `guardian exited with code ${child.exitCode}`));
                return;
            }
            if (Date.now() > deadline) {
                finish(new GuardianError('GUARDIAN_CONNECT_TIMEOUT', 'guardian pipe did not become ready'));
                return;
            }
            const socket = net.connect(pipeName);
            socket.once('connect', () => {
                socket.removeAllListeners('error');
                finish(null, socket);
            });
            socket.once('error', () => {
                socket.destroy();
                timer = setTimeout(attempt, 25);
            });
        };
        attempt();
    });
}

class PipeChannel {
    #socket;
    #buffer = '';
    #pending = [];
    #closed = false;

    constructor(socket) {
        this.#socket = socket;
        socket.on('data', (chunk) => this.#onData(chunk));
        socket.on('error', () => this.#failAll(new GuardianError('GUARDIAN_CHANNEL_ERROR', 'pipe channel error')));
        socket.on('close', () => {
            this.#closed = true;
            this.#failAll(new GuardianError('GUARDIAN_CHANNEL_CLOSED', 'guardian channel closed'));
        });
    }

    #onData(chunk) {
        this.#buffer += chunk.toString('utf8');
        for (;;) {
            const idx = this.#buffer.indexOf('\n');
            if (idx < 0) break;
            const line = this.#buffer.slice(0, idx);
            this.#buffer = this.#buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch {
                continue;
            }
            const waiter = this.#pending.shift();
            if (waiter) waiter.resolve(message);
        }
    }

    #failAll(error) {
        const waiters = this.#pending.splice(0);
        for (const waiter of waiters) waiter.reject(error);
    }

    readOne(timeoutMs = GUARDIAN_BOOTSTRAP_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            if (this.#closed) return reject(new GuardianError('GUARDIAN_CHANNEL_CLOSED', 'channel closed'));
            let timer = null;
            const waiter = {
                resolve: (value) => {
                    if (timer) clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    if (timer) clearTimeout(timer);
                    reject(error);
                },
            };
            this.#pending.push(waiter);
            timer = setTimeout(() => {
                const index = this.#pending.indexOf(waiter);
                if (index >= 0) this.#pending.splice(index, 1);
                reject(new GuardianError('GUARDIAN_RESPONSE_TIMEOUT', 'no response from guardian'));
            }, timeoutMs);
        });
    }

    async sendAndWait(message, timeoutMs = GUARDIAN_BOOTSTRAP_TIMEOUT_MS) {
        if (this.#closed) throw new GuardianError('GUARDIAN_CHANNEL_CLOSED', 'channel closed');
        const response = this.readOne(timeoutMs);
        this.#socket.write(`${JSON.stringify(message)}\n`);
        return await response;
    }

    close() {
        this.#closed = true;
        try {
            this.#socket.destroy();
        } catch {}
    }
}

async function handshakeOwner(channel, {guardianInstanceId, hostAuthority, installBinding, providerControlRootId, ehInstanceId, pid, creationTime}) {
    const challengeMessage = await channel.readOne();
    if (challengeMessage?.type !== 'challenge') {
        throw new GuardianError('HANDSHAKE_FAILED', 'guardian did not send challenge');
    }
    const reply = await channel.sendAndWait({
        type: 'handshake',
        mode: 'owner',
        challenge: challengeMessage.challenge,
        ehInstanceId,
        pid,
        creationTime,
        hostAuthority,
        installBinding,
        providerControlRootId,
    });
    if (reply?.type !== 'handshake_ok') {
        throw new GuardianError('HANDSHAKE_FAILED', reply?.error || 'owner handshake rejected');
    }
    return reply;
}

async function handshakeRecovery(channel, {hostAuthority, installBinding, providerControlRootId, pid, creationTime}) {
    const challengeMessage = await channel.readOne();
    if (challengeMessage?.type !== 'challenge') {
        throw new GuardianError('HANDSHAKE_FAILED', 'guardian did not send challenge');
    }
    const reply = await channel.sendAndWait({
        type: 'handshake',
        mode: 'recovery',
        challenge: challengeMessage.challenge,
        ehInstanceId: randomUUID(),
        pid,
        creationTime,
        hostAuthority,
        installBinding,
        providerControlRootId,
    });
    if (reply?.type !== 'handshake_ok') {
        throw new GuardianError('HANDSHAKE_FAILED', reply?.error || 'recovery handshake rejected');
    }
    return reply;
}

function waitChildExit(child, timeoutMs) {
    return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
        let timer = null;
        const done = (exited) => {
            if (timer) clearTimeout(timer);
            resolve(exited);
        };
        child.once('exit', () => done(true));
        timer = setTimeout(() => done(false), timeoutMs);
    });
}

export async function createGuardian({provider, control, guardianInstanceId = randomUUID(), ownerEhInstanceId = randomUUID(), fault} = {}) {
    if (!provider || typeof provider.getProcessIdentity !== 'function') {
        throw new GuardianError('INVALID_ARGUMENT', 'createGuardian requires the win-process provider');
    }
    if (!control || typeof control.rootId !== 'string' || typeof control.rootDir !== 'string') {
        throw new GuardianError('INVALID_ARGUMENT', 'createGuardian requires provider control');
    }
    const ownerIdentity = provider.getProcessIdentity(process.pid);
    if (!ownerIdentity) throw new GuardianError('OWNER_IDENTITY_UNAVAILABLE', 'cannot read own process identity');
    const pipeName = pipeServerName(guardianInstanceId);
    const receiptsDir = path.join(control.rootDir, 'receipts', guardianInstanceId);
    let child;
    try {
        child = spawn(
            process.execPath,
            [
                HELPER_PATH,
                `vannevar-guardian-${guardianInstanceId}`,
                ownerEhInstanceId,
                String(process.pid),
                ownerIdentity.creationTime,
                guardianInstanceId,
                control.hostAuthority,
                control.installBinding,
                control.rootId,
                receiptsDir,
            ],
            {
                stdio: 'ignore',
                windowsHide: true,
                detached: true,
                cwd: path.dirname(HELPER_PATH),
            },
        );
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
        child.unref?.();
    } catch (error) {
        throw new GuardianError('GUARDIAN_SPAWN_FAILED', 'cannot spawn guardian helper', {reason: error?.message});
    }
    let helperIdentity = null;
    for (let i = 0; i < 50 && !helperIdentity; i++) {
        helperIdentity = provider.getProcessIdentity(child.pid);
        if (!helperIdentity) await new Promise((r) => setTimeout(r, 10));
    }
    const cleanupExact = async (reason) => {
        let terminate = null;
        if (helperIdentity) {
            try {
                terminate = provider.terminateExactProcess(helperIdentity, {timeoutMs: 2000});
            } catch (error) {
                terminate = {ok: false, reason: error?.code || error?.message};
            }
        }
        const exited = await waitChildExit(child, 2000);
        if (!exited && child.exitCode === null) {
            try {
                child.kill('SIGKILL');
            } catch {}
            await waitChildExit(child, 1000);
        }
        return {
            terminatedExactIdentity: Boolean(terminate?.ok),
            terminate,
            exited: child.exitCode !== null || child.signalCode !== null,
            reason,
        };
    };
    try {
        if (fault) {
            const result = await fault('afterSpawnBeforeIdentity', {pid: child.pid});
            if (result === 'throw') throw new GuardianError('BOOTSTRAP_ABORTED', 'bootstrap abort before identity');
        }
        if (!helperIdentity) {
            throw new GuardianError('GUARDIAN_IDENTITY_UNAVAILABLE', 'cannot read helper process identity');
        }
        if (fault) {
            const result = await fault('afterIdentity', {pid: child.pid, identity: helperIdentity});
            if (result === 'throw') throw new GuardianError('BOOTSTRAP_ABORTED', 'bootstrap abort after identity');
        }
        const socket = await connectNamedPipe(pipeName, GUARDIAN_BOOTSTRAP_TIMEOUT_MS, child);
        const channel = new PipeChannel(socket);
        if (fault) {
            const result = await fault('afterConnect', {pid: child.pid, identity: helperIdentity});
            if (result === 'throw') {
                channel.close();
                throw new GuardianError('BOOTSTRAP_ABORTED', 'bootstrap abort after connect');
            }
        }
        const handshake = await handshakeOwner(channel, {
            guardianInstanceId,
            hostAuthority: control.hostAuthority,
            installBinding: control.installBinding,
            providerControlRootId: control.rootId,
            ehInstanceId: ownerEhInstanceId,
            pid: process.pid,
            creationTime: ownerIdentity.creationTime,
        });
        if (fault) {
            const result = await fault('afterHandshake', {pid: child.pid, identity: helperIdentity});
            if (result === 'throw') {
                channel.close();
                throw new GuardianError('BOOTSTRAP_ABORTED', 'bootstrap abort after handshake');
            }
        }
        return new Guardian({
            provider,
            channel,
            child,
            guardianInstanceId,
            ownerEhInstanceId,
            helperIdentity,
            handshake,
            cleanupExact,
        });
    } catch (error) {
        const cleanup = await cleanupExact(error.code || 'BOOTSTRAP_FAILED');
        if (error instanceof GuardianError) {
            error.detail = {...error.detail, cleanup};
        }
        throw error;
    }
}

export class Guardian {
    #provider;
    #channel;
    #child;
    #helperIdentity;
    #cleanupExact;
    #closed = false;

    constructor({provider, channel, child, guardianInstanceId, ownerEhInstanceId, helperIdentity, handshake, cleanupExact}) {
        this.#provider = provider;
        this.#channel = channel;
        this.#child = child;
        this.#helperIdentity = helperIdentity;
        this.#cleanupExact = cleanupExact;
        this.guardianInstanceId = guardianInstanceId;
        this.ownerEhInstanceId = ownerEhInstanceId;
        this.handshake = handshake;
        Object.seal(this);
    }

    get helperPid() {
        return this.#child.pid;
    }

    get closed() {
        return this.#closed;
    }

    describe() {
        return Object.freeze({
            guardianInstanceId: this.guardianInstanceId,
            ownerEhInstanceId: this.ownerEhInstanceId,
            protocolVersion: GUARDIAN_PROTOCOL_VERSION,
            helperPid: this.#child.pid,
            helperIdentity: this.#helperIdentity,
            mode: 'owner',
            pipeExposed: false,
            duplicatePrivilege: 'trusted guardian provider performs receiver-pull DuplicateHandle; PROCESS_DUP_HANDLE privilege is not a sandbox',
        });
    }

    async registerJob({job, runtimeId, generation, launchRef, transferId = randomUUID()}) {
        if (this.#closed) throw new GuardianError('GUARDIAN_CLOSED', 'guardian client is closed');
        if (!job || typeof job.isOpen !== 'function' || !job.isOpen()) {
            throw new GuardianError('INVALID_ARGUMENT', 'registerJob requires an open OpaqueJob');
        }
        const sourceHandle = this.#provider.exportJobHandleForTrustedTransfer(job);
        const response = await this.#channel.sendAndWait({
            type: 'register_job',
            transferId,
            sourceHandle,
            runtimeId,
            generation,
            launchRef,
        });
        return response;
    }

    async ackTransfer(transferId) {
        return this.#channel.sendAndWait({type: 'ack_transfer', transferId});
    }

    async status() {
        return this.#channel.sendAndWait({type: 'status'});
    }

    async getReceipt(runtimeId) {
        return this.#channel.sendAndWait({type: 'get_receipt', runtimeId});
    }

    async request(message) {
        if (this.#closed) throw new GuardianError('GUARDIAN_CLOSED', 'guardian client is closed');
        return this.#channel.sendAndWait(message);
    }

    async shutdown({timeoutMs = GUARDIAN_EXIT_TIMEOUT_MS} = {}) {
        if (this.#closed) return {closed: true};
        let response = null;
        try {
            response = await this.#channel.sendAndWait({type: 'shutdown'}, 1000);
        } catch {}
        this.#closed = true;
        this.#channel.close();
        const exited = await waitChildExit(this.#child, timeoutMs);
        if (!exited) {
            await this.#cleanupExact('exit_timeout');
            return {closed: true, response, exited: false, exitTimeout: true};
        }
        return {closed: true, response, exited: true};
    }

    async destroy() {
        if (this.#closed) return {closed: true, alreadyClosed: true};
        this.#closed = true;
        this.#channel.close();
        const cleanup = await this.#cleanupExact('destroyed');
        return {closed: true, ...cleanup};
    }
}

export async function connectRecoveryGuardian({
    guardianInstanceId,
    hostAuthority,
    installBinding,
    providerControlRootId,
    provider,
    pid = process.pid,
    creationTime,
} = {}) {
    if (!provider || typeof provider.getProcessIdentity !== 'function') {
        throw new GuardianError('INVALID_ARGUMENT', 'connectRecoveryGuardian requires the win-process provider');
    }
    const identity = creationTime ? {pid, creationTime} : provider.getProcessIdentity(pid);
    if (!identity) throw new GuardianError('RECOVERY_IDENTITY_UNAVAILABLE', 'cannot read recovery EH identity');
    const pipeName = pipeServerName(guardianInstanceId);
    const socket = await connectNamedPipe(pipeName, GUARDIAN_BOOTSTRAP_TIMEOUT_MS);
    const channel = new PipeChannel(socket);
    try {
        const handshake = await handshakeRecovery(channel, {
            hostAuthority,
            installBinding,
            providerControlRootId,
            pid: identity.pid,
            creationTime: identity.creationTime,
        });
        return new RecoveryGuardian({channel, guardianInstanceId, handshake, identity});
    } catch (error) {
        channel.close();
        throw error;
    }
}

export class RecoveryGuardian {
    #channel;
    #closed = false;

    constructor({channel, guardianInstanceId, handshake, identity}) {
        this.#channel = channel;
        this.guardianInstanceId = guardianInstanceId;
        this.handshake = handshake;
        this.identity = identity;
        Object.seal(this);
    }

    describe() {
        return Object.freeze({
            guardianInstanceId: this.guardianInstanceId,
            protocolVersion: GUARDIAN_PROTOCOL_VERSION,
            mode: 'recovery',
            pipeExposed: false,
            allowedCommands: ['status', 'get_receipt'],
        });
    }

    async status() {
        return this.#channel.sendAndWait({type: 'status'});
    }

    async getReceipt(runtimeId) {
        return this.#channel.sendAndWait({type: 'get_receipt', runtimeId});
    }

    async request(message) {
        if (this.#closed) throw new GuardianError('GUARDIAN_CLOSED', 'recovery client is closed');
        return this.#channel.sendAndWait(message);
    }

    close() {
        this.#closed = true;
        this.#channel.close();
    }
}
