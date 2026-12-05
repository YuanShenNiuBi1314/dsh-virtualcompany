/**
 * Single entry point for `node tests/all.js`.
 *
 * The node:test CLI spawns one child process per file, which some sandboxes
 * block (spawn EPERM). Importing the suites keeps everything in one process.
 */

import './engine.test.js'
import './tools.test.js'
import './company.test.js'
import './ops.test.js'
import './bus.test.js'
import './owner.test.js'
import './owner-tools.test.js'
import './rust-core.test.js'
import './cadence.test.js'
