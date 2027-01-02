/**
 * Assert mode: every decision of every engine in the process is reached both
 * ways, from the index and by rescanning, and a difference is a deny that
 * says so. Load this file before the program:
 *
 *     NODE_OPTIONS="--import=$PWD/test/assert-incremental.ts" npm test
 *     node --import ./test/assert-incremental.ts test/conformance.ts "$DOGWOOD_REPO"
 *
 * It is a module to load and not an environment variable on purpose: the
 * engine reads nothing from the environment, and the published package has
 * no such switch (`src/internal/assert-incremental.ts` is an inert stub there).
 */
import { unsafeAssertIncremental } from '../src/internal/assert-incremental.ts';

unsafeAssertIncremental(true);
