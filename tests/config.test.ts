/**
 * Config validation tests: integer env knobs fail fast with a typed
 * ConfigError instead of silently defaulting.
 *
 * Covered behaviors:
 *   1. heartbeatMs rejects every non-integer / below-minimum value with a
 *      ConfigError naming the variable and the rejected value.
 *   2. heartbeatMs accepts valid integers; unset and blank use the default.
 *   3. readIntegerEnv honours caller-supplied default and minimum, and an
 *      optional maximum (above it: ConfigError naming both bounds).
 *   4. The plugin's setup() rejects with ConfigError on an invalid
 *      heartbeat and resolves on a valid one.
 *
 * Isolation: the setup tests point SESSION_REGISTRY_SYNC_STATE_DIR at a fresh
 * temp dir and restore process.env afterwards.
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"

import plugin, {
  ConfigError,
  heartbeatMs,
  readIntegerEnv,
  type SyncPluginContext,
} from "../src/index.js"

const HEARTBEAT_VAR = "SESSION_REGISTRY_SYNC_HEARTBEAT_MS"
const DEFAULT_HEARTBEAT = 60 * 60 * 1000

const INVALID_VALUES = ["abc", "0", "-5", "1.5", "1e3", "NaN", "Infinity", " 12 x", "9007199254740993"]
const VALID_VALUES: ReadonlyArray<readonly [string, number]> = [
  ["1000", 1000],
  ["60000", 60000],
  ["1", 1],
  [" 2500 ", 2500],
]
const BLANK_VALUES = ["", " ", "   \t"]

let savedEnv: NodeJS.ProcessEnv = {}
let stateDir = ""

beforeEach(() => {
  savedEnv = { ...process.env }
  stateDir = mkdtempSync(join(tmpdir(), "srs-config-"))
  process.env.SESSION_REGISTRY_SYNC_STATE_DIR = stateDir
})

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key]
  }
  Object.assign(process.env, savedEnv)
  rmSync(stateDir, { recursive: true, force: true })
})

function assertConfigError(fn: () => unknown, name: string, rejected: string): ConfigError {
  let caught: unknown
  try {
    fn()
  } catch (err: unknown) {
    caught = err
  }
  assert.ok(caught instanceof ConfigError, `expected ConfigError, got ${String(caught)}`)
  assert.equal(caught.component, plugin.id)
  assert.equal(caught.component, "session-registry-sync")
  assert.equal(caught.variable, name)
  assert.equal(caught.value, rejected)
  assert.ok(caught.message.includes(name), `message must name ${name}: ${caught.message}`)
  assert.ok(caught.message.includes(rejected), `message must show ${rejected}: ${caught.message}`)
  assert.ok(caught.remediation.length > 0)
  assert.ok(caught.message.includes(caught.remediation))
  return caught
}

describe("heartbeatMs", () => {
  for (const value of INVALID_VALUES) {
    test(`rejects invalid value ${JSON.stringify(value)}`, () => {
      assertConfigError(() => heartbeatMs({ [HEARTBEAT_VAR]: value }), HEARTBEAT_VAR, value)
    })
  }

  for (const [value, expected] of VALID_VALUES) {
    test(`accepts valid value ${JSON.stringify(value)}`, () => {
      assert.equal(heartbeatMs({ [HEARTBEAT_VAR]: value }), expected)
    })
  }

  test("unset uses the default", () => {
    assert.equal(heartbeatMs({}), DEFAULT_HEARTBEAT)
  })

  for (const value of BLANK_VALUES) {
    test(`blank value ${JSON.stringify(value)} uses the default`, () => {
      assert.equal(heartbeatMs({ [HEARTBEAT_VAR]: value }), DEFAULT_HEARTBEAT)
    })
  }
})

describe("readIntegerEnv", () => {
  const options = { defaultValue: 7, min: 3 }

  test("unset returns the caller default", () => {
    assert.equal(readIntegerEnv({}, "X_KNOB", options), 7)
  })

  test("value at the minimum is accepted", () => {
    assert.equal(readIntegerEnv({ X_KNOB: "3" }, "X_KNOB", options), 3)
  })

  test("value below the minimum is rejected naming the minimum", () => {
    const err = assertConfigError(() => readIntegerEnv({ X_KNOB: "2" }, "X_KNOB", options), "X_KNOB", "2")
    assert.ok(err.remediation.includes("3"), `remediation must name the minimum: ${err.remediation}`)
  })

  test("min 0 accepts zero", () => {
    assert.equal(readIntegerEnv({ X_KNOB: "0" }, "X_KNOB", { defaultValue: 5, min: 0 }), 0)
  })

  describe("optional max", () => {
    const bounded = { defaultValue: 7, min: 3, max: 10 }

    test("value at the maximum is accepted", () => {
      assert.equal(readIntegerEnv({ X_KNOB: "10" }, "X_KNOB", bounded), 10)
    })

    test("value one above the maximum is refused with the typed fields naming both bounds", () => {
      const err = assertConfigError(() => readIntegerEnv({ X_KNOB: "11" }, "X_KNOB", bounded), "X_KNOB", "11")
      assert.ok(
        err.remediation.includes("an integer between 3 and 10"),
        `remediation must name both bounds: ${err.remediation}`,
      )
    })

    test("a below-minimum value is refused with the same two-bound remediation", () => {
      const err = assertConfigError(() => readIntegerEnv({ X_KNOB: "2" }, "X_KNOB", bounded), "X_KNOB", "2")
      assert.ok(err.remediation.includes("an integer between 3 and 10"), err.remediation)
    })

    test("a value beyond the safe-integer range is refused even when it is above the maximum", () => {
      assertConfigError(() => readIntegerEnv({ X_KNOB: "9007199254740993" }, "X_KNOB", bounded), "X_KNOB", "9007199254740993")
    })

    test("unset returns the caller default", () => {
      assert.equal(readIntegerEnv({}, "X_KNOB", bounded), 7)
    })
  })

  test("without a maximum a large safe integer is still accepted and the remediation is unchanged", () => {
    assert.equal(readIntegerEnv({ X_KNOB: "9007199254740991" }, "X_KNOB", options), 9007199254740991)
    const err = assertConfigError(() => readIntegerEnv({ X_KNOB: "2" }, "X_KNOB", options), "X_KNOB", "2")
    assert.equal(err.remediation, "Unset X_KNOB to use the default (7) or set it to an integer >= 3.")
  })
})

function makeCtx(): SyncPluginContext {
  return {
    session: {
      prompt: async () => undefined,
      context: async () => [],
    },
    tool: {
      transform: async () => undefined,
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: true as const, value: undefined }),
        }),
      }),
    },
  }
}

describe("plugin setup", () => {
  test("rejects with ConfigError when the heartbeat env is invalid", async () => {
    process.env[HEARTBEAT_VAR] = "abc"
    await assert.rejects(plugin.setup(makeCtx()), (err: unknown) => {
      assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`)
      assert.equal(err.variable, HEARTBEAT_VAR)
      assert.equal(err.value, "abc")
      return true
    })
  })

  test("resolves with a dispose function when the heartbeat env is valid", async () => {
    process.env[HEARTBEAT_VAR] = "60000"
    const dispose = await plugin.setup(makeCtx())
    assert.equal(typeof dispose, "function")
    await dispose()
  })
})
