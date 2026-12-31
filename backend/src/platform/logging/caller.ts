import { fileURLToPath } from 'node:url';

/**
 * Where a log call was made: the source file with its line, and the
 * function. Both are read from the call stack when a line is written, so no
 * log call has to name itself and the names cannot go out of date.
 *
 * The containers run compiled code with `--enable-source-maps` (see the
 * Dockerfile), so a frame there already names the TypeScript file and line.
 */

/** The folder that holds `src` (and `dist` in a container), ending in `/`. */
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Frames that belong to logging itself: Node, pino and our logger. */
const NOT_THE_CALLER = /^node:|\/node_modules\/|\/platform\/logging\//;

/** `at ScanService.start (/app/src/modules/scan/scan.service.ts:96:17)`, or without a name. */
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?([^()]+?):(\d+):\d+\)?$/;

/** `file` and `function` of the code that is logging right now. */
export function callerFields(): { file?: string; function?: string } {
  return callerOf(new Error().stack ?? '');
}

/** The first frame of `stack` that is not part of logging. Empty when there is none. */
export function callerOf(stack: string, root = ROOT): { file?: string; function?: string } {
  for (const text of stack.split('\n')) {
    const frame = FRAME.exec(text);
    if (!frame) continue;
    const [, called, path = '', line = ''] = frame;
    if (NOT_THE_CALLER.test(path)) continue;
    // `[as x]` is how the function was called, not its name. A callback
    // without a name has a file only.
    const name = called?.replace(/ \[as .+\]$/, '');
    return {
      file: sourceFile(path, line, root),
      ...(name !== undefined && !name.includes('<anonymous>') && { function: name }),
    };
  }
  return {};
}

/**
 * `/app/src/modules/scan/scan.service.ts`, line 452, becomes
 * `modules/scan/scan.service.ts:452`. A `.js` path means the frame was not
 * mapped to the source: it is shown as the `.ts` file, without the line,
 * which would be a line of the compiled file.
 */
function sourceFile(path: string, line: string, root: string): string {
  const inside = path.startsWith(root)
    ? path.slice(root.length).replace(/^(?:src|dist)\//, '')
    : path.slice(path.lastIndexOf('/') + 1);
  return inside.endsWith('.js') ? inside.replace(/\.js$/, '.ts') : `${inside}:${line}`;
}
