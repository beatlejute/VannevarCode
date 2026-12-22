// Reports native provider availability for manual binding checks.
import {getWinLocksProvider} from './win-locks.mjs';
const result = getWinLocksProvider();
if (result.ok) {
    console.log(JSON.stringify({ok: true, provider: {name: result.provider.name, version: result.provider.version, apiVersion: result.provider.apiVersion, platform: result.provider.platform, arch: result.provider.arch, nativeAbi: result.provider.nativeAbi}}));
} else {
    console.log(JSON.stringify({ok: false, code: result.error?.code || 'PROVIDER_UNAVAILABLE', reason: result.error?.reason || 'provider unavailable'}));
}
