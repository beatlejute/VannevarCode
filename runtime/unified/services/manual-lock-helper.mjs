// Holds one native session lock for a manual-check editor window. The parent
// window owns this child process; closing the parent closes stdin and releases
// the lock through the same Win32 provider used by the product runtime.
import {getWinLocksProvider} from './win-locks.mjs';

const lockPath = process.argv[2];
const windowId = process.argv[3] || null;
const providerResult = getWinLocksProvider();
if (!providerResult.ok) {
    console.log(JSON.stringify({ok: false, status: 'read-only/provider-unavailable', code: providerResult.error?.code || 'PROVIDER_UNAVAILABLE', reason: providerResult.error?.reason || 'provider unavailable', windowId, pid: process.pid}));
    process.exit(1);
}
try {
    const lock = providerResult.provider.openSessionLock(lockPath, {create: true});
    console.log(JSON.stringify({ok: true, status: 'writer', owner: 'this-window', writable: true, readOnly: false, windowId, pid: process.pid, helperPid: process.pid, lockPath}));
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        try { lock.release(); } catch {}
        process.exit(0);
    };
    process.stdin.resume();
    process.stdin.on('end', release);
    process.stdin.on('close', release);
    process.on('SIGTERM', release);
    process.on('SIGINT', release);
} catch (error) {
    console.log(JSON.stringify({ok: false, status: 'read-only/busy-owner', owner: 'other-window', writable: false, readOnly: true, windowId, pid: process.pid, lockPath, code: error?.code || 'LOCK_BUSY', reason: error?.message || String(error)}));
    process.exit(2);
}
