const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const { Reticulum, Identity } = require("@reticulum/core");
const { disableReticulumStamps } = require("./helpers/reticulum-stamps.js");
const {
  deps,
  setupEmbeddedPropagationNode,
  setupEmbeddedRFedNode,
} = require("../plugin/embedded-nodes");

disableReticulumStamps();
const {
  makeEmbeddedShipTelemetryPublisher,
  DEFAULT_CHANNEL,
} = require("../plugin/rfed");

const REAL_DEPS = { ...deps };

/** Resolve once fn() is truthy, polling briefly; rejects on timeout. */
async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// --- setupEmbeddedPropagationNode -------------------------------------------

test("setupEmbeddedPropagationNode skips when disabled in config", async () => {
  const result = await setupEmbeddedPropagationNode({
    lxmf: null,
    identity: {},
    config: { embedded_nodes: { propagation: { enabled: false } } },
    dataDir: null,
    log: () => {},
  });
  assert.equal(result.node, null);
  assert.strictEqual(typeof result.teardown, "function");
});

test("setupEmbeddedPropagationNode skips when LXMF router not available", async () => {
  const result = await setupEmbeddedPropagationNode({
    lxmf: null,
    identity: {},
    config: {},
    dataDir: null,
    log: () => {},
  });
  assert.equal(result.node, null);
});

test("setupEmbeddedPropagationNode skips when storage modules not available", async () => {
  // Mock storage modules as null
  deps.loadLXMFStore = null;
  deps.saveLXMFStore = null;

  const result = await setupEmbeddedPropagationNode({
    lxmf: {},
    identity: {},
    config: { embedded_nodes: { propagation: { enabled: true } } },
    dataDir: null,
    log: () => {},
  });

  assert.equal(result.node, null);

  // Restore
  Object.assign(deps, REAL_DEPS);
});

// --- setupEmbeddedRFedNode -----------------------------------------------

test("setupEmbeddedRFedNode skips when disabled in config", async () => {
  const result = await setupEmbeddedRFedNode({
    rns: null,
    identity: {},
    config: { embedded_nodes: { rfed: { enabled: false } } },
    dataDir: null,
    log: () => {},
  });
  assert.equal(result.node, null);
  assert.strictEqual(typeof result.teardown, "function");
});

test("setupEmbeddedRFedNode skips when storage modules not available", async () => {
  // Mock storage modules as null
  deps.loadRFedStores = null;
  deps.saveRFedStores = null;

  const result = await setupEmbeddedRFedNode({
    rns: {},
    identity: {},
    config: { embedded_nodes: { rfed: { enabled: true } } },
    dataDir: null,
    log: () => {},
  });

  assert.equal(result.node, null);

  // Restore
  Object.assign(deps, REAL_DEPS);
});

// --- Configuration defaults ------------------------------------------------

test("embedded propagation enabled by default when config missing", async () => {
  // With storage modules mocked, it will fail, but we can check the behavior
  const logs = [];
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};

  const lxmf = {
    enablePropagation: async () => ({ store: { size: 0 } }),
    enableAutopeer: () => {},
    announcePropagationNode: async () => {},
  };

  const result = await setupEmbeddedPropagationNode({
    lxmf,
    identity: {},
    config: {}, // No embedded_nodes config
    dataDir: null,
    log: (msg) => logs.push(msg),
  });

  // Should attempt to start (will fail due to other issues, but enabled check passes)
  assert.ok(logs.some((l) => l.includes("propagation")));
});

test("embedded propagation installs the metered throttle gate when the policy throttles", async () => {
  const logs = [];
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};

  const lxmf = {
    enablePropagation: async (opts) => {
      lxmf.opts = opts;
      return { store: { size: 0 } };
    },
    enableAutopeer: () => {},
    announcePropagationNode: async () => {},
  };

  const result = await setupEmbeddedPropagationNode({
    lxmf,
    identity: {},
    config: {},
    dataDir: null,
    // Booting on an already-metered connection: the gate installed at
    // setup, no flip needed.
    traffic: {
      metered: true,
      throttleThirdParty: true,
      knownHashes: ["b".repeat(32)],
    },
    log: (msg) => logs.push(msg),
  });

  assert.ok(result.node);
  assert.equal(typeof lxmf.opts.ingestFilter, "function");
  assert.equal(
    lxmf.opts.ingestFilter({
      destinationHash: Buffer.from("b".repeat(32), "hex"),
    }),
    true,
    "known delivery mirrored",
  );
  assert.equal(
    lxmf.opts.ingestFilter({
      destinationHash: Buffer.from("e".repeat(32), "hex"),
    }),
    false,
    "3rd-party mirrored traffic dropped",
  );
  // identityAllowed is deliberately not touched (crew messages flow in
  // from peers; see traffic.js / work doc #47).
  assert.equal(lxmf.opts.identityAllowed, undefined);
  assert.ok(logs.some((l) => l.includes("metered throttle active")));
});

test("embedded propagation stays open when the traffic policy does not throttle", async () => {
  const logs = [];
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};

  const lxmf = {
    enablePropagation: async (opts) => {
      lxmf.opts = opts;
      return { store: { size: 0 } };
    },
    enableAutopeer: () => {},
    announcePropagationNode: async () => {},
  };

  const result = await setupEmbeddedPropagationNode({
    lxmf,
    identity: {},
    config: {},
    dataDir: null,
    traffic: {
      metered: false,
      throttleThirdParty: false,
      knownHashes: [],
    },
    log: (msg) => logs.push(msg),
  });

  assert.ok(result.node);
  assert.equal(lxmf.opts.ingestFilter, undefined, "no ingest filter installed");
  assert.ok(!logs.some((l) => l.includes("metered throttle")));
});

test("embedded RFed enabled by default when config missing", async () => {
  const logs = [];
  deps.loadRFedStores = async () => ({
    itemStore: { entriesOldestFirst: () => [] },
    subscriptions: { exportRecords: () => [] },
    deferred: { exportRecords: () => [] },
  });
  deps.saveRFedStores = async () => {};

  const rns = {};
  const identity = {};

  const result = await setupEmbeddedRFedNode({
    rns,
    identity,
    config: {}, // No embedded_nodes config
    dataDir: null,
    log: (msg) => logs.push(msg),
  });

  // Should attempt to start (will fail due to RFedNode not being available)
  assert.ok(logs.some((l) => l.includes("RFed")));
});

// --- teardown is always callable -----------------------------------------

test("setupEmbeddedPropagationNode teardown is always callable", async () => {
  const result = await setupEmbeddedPropagationNode({
    lxmf: null,
    identity: {},
    config: {},
    dataDir: null,
    log: () => {},
  });
  assert.strictEqual(typeof result.teardown, "function");
  assert.doesNotThrow(() => result.teardown());
});

test("setupEmbeddedRFedNode teardown is always callable", async () => {
  const result = await setupEmbeddedRFedNode({
    rns: null,
    identity: {},
    config: {},
    dataDir: null,
    log: () => {},
  });
  assert.strictEqual(typeof result.teardown, "function");
  assert.doesNotThrow(() => result.teardown());
});

// --- periodic re-announce --------------------------------------------------

test("setupEmbeddedPropagationNode re-announces lxmf.propagation on the interval and stops on teardown", async () => {
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};
  const announceCalls = [];
  const lxmf = {
    enablePropagation: async () => ({ store: { size: 0 } }),
    enableAutopeer: () => {},
    announcePropagationNode: async () => {
      announceCalls.push(Date.now());
    },
  };
  try {
    const result = await setupEmbeddedPropagationNode({
      lxmf,
      identity: {},
      config: {},
      dataDir: null,
      announceIntervalMs: 5,
      log: () => {},
    });
    // One announce fired at start (the explicit announcePropagationNode).
    assert.equal(announceCalls.length, 1);
    await waitFor(() => announceCalls.length >= 3);
    const countAtTeardown = announceCalls.length;
    result.teardown();
    await new Promise((resolve) => setTimeout(resolve, 18));
    assert.equal(
      announceCalls.length,
      countAtTeardown,
      "no more re-announces after teardown",
    );
  } finally {
    Object.assign(deps, REAL_DEPS);
  }
});

test("setupEmbeddedPropagationNode re-announces nothing when announceIntervalMs is 0", async () => {
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};
  const announceCalls = [];
  const lxmf = {
    enablePropagation: async () => ({ store: { size: 0 } }),
    enableAutopeer: () => {},
    announcePropagationNode: async () => {
      announceCalls.push(Date.now());
    },
  };
  try {
    const result = await setupEmbeddedPropagationNode({
      lxmf,
      identity: {},
      config: {},
      dataDir: null,
      announceIntervalMs: 0,
      log: () => {},
    });
    assert.equal(announceCalls.length, 1, "only the start announce");
    await new Promise((resolve) => setTimeout(resolve, 18));
    assert.equal(announceCalls.length, 1, "no periodic re-announce");
    result.teardown();
  } finally {
    Object.assign(deps, REAL_DEPS);
  }
});

test("setupEmbeddedPropagationNode teardown clears the initial peer-sync timer without throwing (regression)", async () => {
  // Peers configured used to declare `const _initialSync` (block-scoped)
  // then reference the undeclared `initialSync` in teardown → ReferenceError,
  // so the sync timer was never cleared and the final store persist was
  // skipped. Verify teardown now runs cleanly with peers configured.
  deps.loadLXMFStore = async () => ({ size: 0 });
  deps.saveLXMFStore = async () => {};
  const lxmf = {
    enablePropagation: async () => ({ store: { size: 0 } }),
    enableAutopeer: () => {},
    announcePropagationNode: async () => {},
    syncPeers: async () => {},
  };
  try {
    const result = await setupEmbeddedPropagationNode({
      lxmf,
      identity: {},
      config: {
        embedded_nodes: {
          propagation: {
            enabled: true,
            peers: ["ab".repeat(16)],
          },
        },
      },
      dataDir: null,
      announceIntervalMs: 0,
      log: () => {},
    });
    assert.ok(result.node, "propagation node started");
    assert.doesNotThrow(() => result.teardown());
  } finally {
    Object.assign(deps, REAL_DEPS);
  }
});

test("setupEmbeddedRFedNode re-announces the node on the interval and stops on teardown", async () => {
  deps.loadRFedStores = async () => ({
    itemStore: { entriesOldestFirst: () => [] },
    subscriptions: { exportRecords: () => [] },
    deferred: { exportRecords: () => [] },
  });
  deps.saveRFedStores = async () => {};
  const announceCalls = [];
  /** A fake RFedNode that records announce() and start(). */
  class FakeRFedNode {
    constructor() {
      this.itemStore = { entriesOldestFirst: () => [] };
      this.subscriptions = { exportRecords: () => [] };
      this.deferred = { exportRecords: () => [] };
    }
    async start() {
      await this.announce();
    }
    announce() {
      announceCalls.push(Date.now());
      return Promise.resolve();
    }
    tickMaintenance() {
      return { subscriptionsExpired: 0, deferredExpired: 0, itemsExpired: 0 };
    }
    stop() {}
  }
  const realNode = deps.RFedNode;
  deps.RFedNode = FakeRFedNode;
  try {
    const result = await setupEmbeddedRFedNode({
      rns: {},
      identity: {},
      config: { embedded_nodes: { rfed: { enabled: true } } },
      dataDir: null,
      announceIntervalMs: 5,
      log: () => {},
    });
    // One announce fired at start (RFedNode.start() → announce()).
    assert.equal(announceCalls.length, 1);
    await waitFor(() => announceCalls.length >= 3);
    const countAtTeardown = announceCalls.length;
    result.teardown();
    await new Promise((resolve) => setTimeout(resolve, 18));
    assert.equal(
      announceCalls.length,
      countAtTeardown,
      "no more re-announces after teardown",
    );
  } finally {
    deps.RFedNode = realNode;
    Object.assign(deps, REAL_DEPS);
  }
});

// --- RFed v3 config forwarding ---------------------------------------------

/**
 * A fake RFedNode that captures the constructor options so a test can assert
 * on the config forwarded to the node, records announce/start/stop, and
 * exposes the stores teardown touches.
 */
class CapturingRFedNode {
  constructor(opts) {
    CapturingRFedNode.lastOptions = opts;
    this.itemStore = { entriesOldestFirst: () => [] };
    this.subscriptions = { exportRecords: () => [] };
    this.deferred = { exportRecords: () => [] };
    // Expose the config the plugin passed so tests can read it off the node.
    this.config = opts?.config;
  }
  async start() {
    await this.announce();
  }
  announce() {
    return Promise.resolve();
  }
  tickMaintenance() {
    return { subscriptionsExpired: 0, deferredExpired: 0, itemsExpired: 0 };
  }
  stop() {}
}

/** Shared store fakes for the RFed-node tests below. */
function rfedStoreFakes() {
  deps.loadRFedStores = async () => ({
    itemStore: { entriesOldestFirst: () => [] },
    subscriptions: { exportRecords: () => [] },
    deferred: { exportRecords: () => [] },
  });
  deps.saveRFedStores = async () => {};
}

test("setupEmbeddedRFedNode forwards the v3 knobs to the RFedNode config", async () => {
  rfedStoreFakes();
  const realNode = deps.RFedNode;
  deps.RFedNode = CapturingRFedNode;
  try {
    await setupEmbeddedRFedNode({
      rns: {},
      identity: {},
      config: {
        embedded_nodes: {
          rfed: {
            enabled: true,
            name: "meri-rfed",
            stamp_cost: 18,
            stamp_flexibility: 4,
            storage_limit_mb: 250,
          },
        },
      },
      dataDir: null,
      log: () => {},
    });
    const cfg = CapturingRFedNode.lastOptions.config;
    assert.equal(cfg.name, "meri-rfed");
    assert.equal(cfg.stampCost, 18);
    assert.equal(cfg.stampFlexibility, 4);
    assert.equal(cfg.storageLimitBytes, 250 * 1000 * 1000);
    // The node takes backup registrations only when RFed §7 arrives; the
    // plugin never turns it on.
    assert.equal(cfg.backup ?? false, false);
    // The v1 federation options no longer exist in the schema and are not
    // forwarded anywhere.
    assert.equal(cfg.staticPeers, undefined);
    assert.equal(cfg.fromStaticOnly, undefined);
  } finally {
    deps.RFedNode = realNode;
    Object.assign(deps, REAL_DEPS);
  }
});

// Regression: when `storage_limit_mb` is unset, the embedded RFed node must
// still have a working byte cap. The plugin used to pass `storageLimitBytes:
// null` when the option was unset; the store only applies its 2 GiB spec
// default for `undefined` (not `null`), so `null` was read as a 0-byte cap by
// `_evictToFit` — every ingest evicted the previous blob and
// `rfedPostsStored` stayed pinned at 1. The plugin now defaults
// `storage_limit_mb` to 500 (the cap reason: blobs fetched by subscribers via
// a peered node never purge this node's own copy, so the store needs a cap to
// stay bounded). This drives the real `loadRFedStores` dataDir path (no
// storage limit set) end to end with a real Reticulum + RFedNode and publishes
// three snapshots.
test("setupEmbeddedRFedNode keeps every published post when storage_limit_mb is unset", async () => {
  Object.assign(deps, REAL_DEPS);
  assert.equal(
    typeof deps.loadRFedStores,
    "function",
    "real @reticulum/node storage available",
  );
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "signalk-rfed-storage-"),
  );
  const rns = new Reticulum({ requireDestinationProof: false });
  const identity = await Identity.generate();
  let result;
  try {
    result = await setupEmbeddedRFedNode({
      rns,
      identity,
      config: { embedded_nodes: { rfed: { enabled: true } } },
      dataDir: tmpDir,
      announceIntervalMs: 0,
      log: () => {},
    });
    assert.ok(result.node, "rfed node started");
    // The store must have the new 500 MB plugin default, not null (null was
    // the 0-byte-cap bug this test guards against).
    assert.equal(
      result.node.itemStore.storageLimitBytes,
      500 * 1000 * 1000,
      "unset storage_limit_mb uses the 500 MB default",
    );
    const publish = makeEmbeddedShipTelemetryPublisher(
      result.node,
      identity,
      DEFAULT_CHANNEL,
    );
    const packed = new Uint8Array([1, 2, 3, 4]);
    assert.equal(result.node.itemStore.entriesOldestFirst().length, 0);
    await publish(packed);
    await publish(packed);
    await publish(packed);
    assert.equal(
      result.node.itemStore.entriesOldestFirst().length,
      3,
      "every published post is retained",
    );
  } finally {
    if (result) result.teardown();
    await rns.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    Object.assign(deps, REAL_DEPS);
  }
});
