import {test} from 'node:test';

// Only native Windows can exercise the kernel lock and Job Object providers.
export const windowsTest = process.platform === 'win32' ? test :
    (name, run) => test(name, {skip: 'Requires Windows native providers'}, run);
