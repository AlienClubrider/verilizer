import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureLines } from '../../src/adapters/docker.js';

test('a failed build reports what went wrong, not the Dockerfile excerpt', () => {
  const out = [
    '#10 [build 4/4] RUN gradle bootJar',
    '#10 21.09 FAILURE: Build failed with an exception.',
    '#10 21.09 * What went wrong:',
    "#10 21.09 Execution failed for task ':bootJar'.",
    '#10 21.09    > Main class name has not been configured and it could not be resolved from classpath /src/build/classes',
    '#10 DONE 0.1s',
    '   5 |     COPY . .',
    '   6 | >>> RUN gradle bootJar',
    'ERROR: failed to build: failed to solve: process "/bin/sh -c gradle bootJar" did not complete successfully: exit code: 1',
  ];
  assert.deepEqual(failureLines(out), [
    'FAILURE: Build failed with an exception.',
    '* What went wrong:',
    "Execution failed for task ':bootJar'.",
    '   > Main class name has not been configured and it could not be resolved from classpath /src/build/classes',
    'ERROR: failed to build: failed to solve: process "/bin/sh -c gradle bootJar" did not complete successfully: exit code: 1',
  ]);
});

test('with no telling line, the last lines are kept', () => {
  assert.deepEqual(failureLines(['a', 'b', 'c']), ['a', 'b', 'c']);
});
