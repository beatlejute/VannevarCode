// Surface failing test lines as public check annotations on hosted runners.
import {readFileSync} from 'node:fs';

const text = readFileSync(process.argv[2] || '', 'utf8');
const lines = text.split(/\r?\n/);
const selected = lines
    .filter((line) => /^(?:not ok\b|# fail\b|✖|FAIL\b)|AssertionError|(?:^|\s)(?:Type|Reference|Syntax|Range|Timeout)Error:|ERR_[A-Z_]+|^\s+at\s|^\s*mode:|^denials|permission_denials|^\s*code:/.test(line))
    .slice(0, 50);
const fallback = lines.filter((line) => line.trim()).slice(-12);
const messages = selected.length ? selected : fallback;
for (const message of messages) {
    console.log(`::error::${message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').slice(0, 1200)}`);
}
